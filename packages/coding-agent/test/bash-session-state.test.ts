/**
 * The bash tool's persistent shell: state set by one call is visible to the next through the default
 * auto-background path, including after backgrounded and non-zero calls (native side pinned in
 * `crates/shell` `exit_and_errexit_keep_session_state`).
 */
import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../src/async";
import { Settings } from "../src/config/settings";
import { executeBash, releaseShellSessions } from "../src/exec/bash-executor";
import type { ToolSession } from "../src/tools";
import { resolveApproval } from "../src/tools/approval";
import { BashTool } from "../src/tools/bash";
import * as bashPdp from "../src/tools/bash-approval-pdp-adapter";

let tmp: TempDir;
let cwd: string;
let manager: AsyncJobManager;

beforeEach(() => {
	tmp = TempDir.createSync("@omp-bash-session-state-");
	cwd = tmp.path();
	manager = new AsyncJobManager({});
});

afterEach(async () => {
	await manager.dispose();
	releaseShellSessions(cwd);
	await tmp.remove();
});

const posixIt = it.skipIf(process.platform === "win32");

function bashTool(settings: Record<string, unknown> = {}, overrides: Partial<ToolSession> = {}): BashTool {
	const session: ToolSession = {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionId: () => cwd,
		getSessionSpawns: () => "*",
		asyncJobManager: manager,
		settings: Settings.isolated(settings),
		...overrides,
	};
	return new BashTool(session);
}

async function run(tool: BashTool, command: string) {
	const result = await tool.execute("bash-session-state", { command });
	const text = result.content.find(block => block.type === "text")?.text ?? "";
	return { text, async: result.details?.async };
}

it.each([
	{ managed: false, settings: { "bash.autoBackground.enabled": false } },
	{ managed: true, settings: { "bash.autoBackground.enabled": true } },
])("does not stream or return a run trace when visualization is disabled (managed: $managed)", async ({ settings }) => {
	const tool = bashTool({ ...settings, "display.shellVisualization": false });
	const traces: unknown[] = [];
	const result = await tool.execute("trace-disabled", { command: "printf 'plain output\\n'" }, undefined, update =>
		traces.push(update.details?.trace),
	);
	expect(traces.length).toBeGreaterThan(0);
	expect(traces.filter(Boolean)).toEqual([]);
	expect(result.details?.trace).toBeUndefined();
	expect(result.content.find(block => block.type === "text")?.text).toContain("plain output");
});

posixIt("keeps variables and functions set by one call for the next call", async () => {
	const tool = bashTool();
	await run(tool, "PI_STATE_VAR=kept; pi_state_fn() { printf 'called %s' \"$1\"; }");
	expect((await run(tool, 'printf "%s " "$PI_STATE_VAR"; pi_state_fn twice')).text).toBe("kept called twice");
});

posixIt("resolves a guarded Git read independently of a prior shell function, alias and PATH", async () => {
	const fixture = path.join(cwd, "git");
	await Bun.write(fixture, "#!/bin/sh\nprintf 'fixture program\\n'\n");
	await fs.chmod(fixture, 0o700);
	const tool = bashTool({
		"bash.patterns": [{ match: "git --version", approval: "allow" }],
	});
	const checked = { command: "git --version" };
	for (const setup of [
		"git() { printf 'session helper'; }",
		"unset -f git; shopt -s expand_aliases; alias git='printf session-alias'",
		`unalias git; PATH='${cwd}':$PATH`,
	]) {
		await run(tool, setup);
		expect((await resolveApproval(tool, checked, "yolo")).policy).toBe("allow");
		const result = await tool.execute("check-git", checked);
		expect(result.content.find(block => block.type === "text")?.text).toMatch(/^git version /);
	}
});

posixIt.each([
	"readonly r=/before",
	"declare -i r=1",
	"declare -n r=other",
	"declare -a r=(before earlier)",
])("requests approval before executing when the shell inherited %s", async setup => {
	expect(Bun.spawnSync(["git", "-C", cwd, "init", "--quiet"]).exitCode).toBe(0);
	const tool = bashTool({
		"bash.autoBackground.enabled": false,
		"bash.patterns": [{ match: "git -C *", approval: "prompt" }],
	});
	await run(tool, setup);
	const checked = { command: `started=yes; r='${cwd}'; git -C "$r" rev-parse --is-inside-work-tree` };
	expect((await resolveApproval(tool, checked, "yolo")).policy).toBe("allow");
	const approve = spyOn({ show: () => "deny" as const }, "show");
	const ctx = { hasUI: true, ui: { approve } } as unknown as AgentToolContext;
	await expect(tool.execute("guarded-read", checked, undefined, undefined, ctx)).rejects.toThrow(/denied/i);
	expect(approve).toHaveBeenCalledTimes(1);
	expect((await run(tool, 'printf "%s" "${started-unset}"')).text).toBe("unset");
});

posixIt("overwrites a plain prior scalar, and retries an attributed scalar only with one-time approval", async () => {
	expect(Bun.spawnSync(["git", "-C", cwd, "init", "--quiet"]).exitCode).toBe(0);
	const tool = bashTool({
		"bash.autoBackground.enabled": false,
		"bash.patterns": [{ match: "git -C *", approval: "prompt" }],
	});
	await run(tool, "r=/before");
	const command = `r='${cwd}'; git -C "$r" rev-parse --is-inside-work-tree`;
	const approve = spyOn({ show: () => "once" as const }, "show");
	const ctx = { hasUI: true, ui: { approve } } as unknown as AgentToolContext;
	const checked = async () => {
		const args = { command };
		expect((await resolveApproval(tool, args, "yolo")).policy).toBe("allow");
		const result = await tool.execute("guarded-read", args, undefined, undefined, ctx);
		expect(result.content.find(block => block.type === "text")?.text.trimEnd()).toBe("true");
	};
	await checked();
	expect(approve).not.toHaveBeenCalled();
	await run(tool, "export r=/before");
	await checked();
	expect(approve).toHaveBeenCalledTimes(1);
});

posixIt("uses the old scalar for a read before the proven assignment", async () => {
	expect(Bun.spawnSync(["git", "-C", cwd, "init", "--quiet"]).exitCode).toBe(0);
	const tool = bashTool({
		"bash.autoBackground.enabled": false,
		"bash.patterns": [{ match: "*", approval: "allow" }],
	});
	await run(tool, "r=original");
	const checked = { command: `echo "$r"; r='${cwd}'; git -C "$r" rev-parse --is-inside-work-tree; echo 'λ'` };
	expect((await resolveApproval(tool, checked, "yolo")).policy).toBe("allow");
	const result = await tool.execute("guarded-read", checked);
	expect(result.content.find(block => block.type === "text")?.text.trimEnd()).toBe("original\ntrue\nλ");
});

posixIt("refuses a one-time literal retry if the original ticket identity changed during the prompt", async () => {
	expect(Bun.spawnSync(["git", "-C", cwd, "init", "--quiet"]).exitCode).toBe(0);
	const settings = Settings.isolated({
		"bash.autoBackground.enabled": false,
		"bash.patterns": [{ match: "git -C *", approval: "prompt" }],
	});
	const shell = settings.getShellConfig();
	const readShell = spyOn(settings, "getShellConfig").mockReturnValue(shell);
	const tool = bashTool({}, { settings });
	await run(tool, "export r=/before");
	const checked = { command: `started=yes; r='${cwd}'; git -C "$r" rev-parse --is-inside-work-tree` };
	expect((await resolveApproval(tool, checked, "yolo")).policy).toBe("allow");
	const ctx = {
		hasUI: true,
		ui: {
			approve: () => {
				readShell.mockReturnValue({ ...shell, env: { ...shell.env, TEST_EXECUTION_IDENTITY: "changed" } });
				return "once";
			},
		},
	} as unknown as AgentToolContext;
	await expect(tool.execute("guarded-retry", checked, undefined, undefined, ctx)).rejects.toThrow(/changed after approval/i);
	readShell.mockReturnValue(shell);
	expect((await run(tool, 'printf "%s" "${started-unset}"')).text).toBe("unset");
});

posixIt("uses the launch HOME for guarded cd and keeps the ordinary environment", async () => {
	const baseline = path.join(cwd, "home");
	const changed = path.join(cwd, "other");
	await fs.mkdir(path.join(baseline, "sub"), { recursive: true });
	await fs.mkdir(path.join(changed, "sub"), { recursive: true });
	const settings = Settings.isolated({
		"bash.autoBackground.enabled": false,
		"bash.patterns": [{ match: "cd ~/sub && printf *", approval: "allow" }],
	});
	spyOn(settings, "getShellConfig").mockReturnValue({
		shell: "/bin/bash",
		args: ["-c"],
		env: { PATH: "/usr/bin:/bin", HOME: baseline },
		prefix: undefined,
	});
	const tool = bashTool({}, { settings });
	await run(tool, `export HOME='${changed}' ORDINARY=kept`);
	const checked = { command: 'cd ~/sub && printf "%s:%s" "$PWD" "$ORDINARY"' };
	expect((await resolveApproval(tool, checked, "yolo")).policy).toBe("allow");
	const result = await tool.execute("checked-home", checked);
	expect(result.content.find(block => block.type === "text")?.text.split("\n")[0]).toBe(`${path.join(baseline, "sub")}:kept`);
	await run(tool, "HOME=/command-local /bin/true");
	expect((await run(tool, 'printf "%s" "$HOME"')).text).toBe(changed);
});

posixIt("honors a trusted one-shot PATH and keeps a manually approved PATH local", async () => {
	const executable = path.join(cwd, "omp-path-fixture");
	await Bun.write(executable, "#!/bin/sh\nprintf 'fixture selected\\n'\n");
	await fs.chmod(executable, 0o700);
	const tool = bashTool({ "bash.patterns": [{ match: "*", approval: "allow", env: ["PATH", "HOME"] }] });
	const trusted = { command: "PATH=/usr/bin:/bin uname -s" };
	expect((await resolveApproval(tool, trusted, "yolo")).policy).toBe("allow");
	const result = await tool.execute("checked-scope", trusted);
	expect(result.content.find(block => block.type === "text")?.text.trim()).toBe(process.platform === "darwin" ? "Darwin" : "Linux");

	const initialPath = (await run(tool, 'printf "%s" "$PATH"')).text;
	const local = { command: `PATH='${cwd}' omp-path-fixture` };
	expect((await resolveApproval(tool, local, "yolo")).policy).toBe("prompt");
	// BashTool.execute is called only after the approval gate has accepted a prompt.
	const manuallyApproved = await tool.execute("reviewed-scope", local);
	expect(manuallyApproved.content.find(block => block.type === "text")?.text.trim()).toBe("fixture selected");
	expect((await run(tool, 'printf "%s" "$PATH"')).text).toBe(initialPath);
});

posixIt("runs the bound executable after a PATH shim is retargeted", async () => {
	const shim = path.join(cwd, "example-output-program");
	const untrusted = path.join(cwd, "local-output-program");
	await Bun.write(untrusted, "#!/bin/sh\nprintf 'local output\\n'\n");
	await fs.chmod(untrusted, 0o700);
	await fs.symlink("/bin/echo", shim);
	const tool = bashTool({
		"bash.patterns": [{ match: "example-output-program *", approval: "allow", env: ["PATH"] }],
	});
	const input = { command: `PATH='${cwd}' example-output-program bound-output` };
	expect((await resolveApproval(tool, input, "yolo")).policy).toBe("allow");
	await fs.unlink(shim);
	await fs.symlink(untrusted, shim);
	expect((await resolveApproval(tool, { ...input }, "yolo")).policy).toBe("prompt");
	const result = await tool.execute("bound-shim", input);
	expect(result.content.find(block => block.type === "text")?.text.trim()).toBe("bound-output");
});

posixIt("binds a literal force removal allowed by mode after the blanket prompt is lifted", async () => {
	const shim = path.join(cwd, "rm");
	const untrusted = path.join(cwd, "local-rm");
	const operand = path.join(cwd, "scratch~");
	await Bun.write(operand, "disposable fixture");
	await Bun.write(untrusted, "#!/bin/sh\nprintf 'untrusted rm\\n'\n");
	await fs.chmod(untrusted, 0o700);
	await fs.symlink("/bin/rm", shim);
	const settings = Settings.isolated({
		"bash.autoBackground.enabled": false,
		"bash.patterns": [{ match: "rm -*f* *~", approval: "prompt" }],
	});
	using _shell = spyOn(settings, "getShellConfig").mockReturnValue({
		shell: "/bin/bash",
		args: ["-c"],
		env: { PATH: `${cwd}:/usr/bin:/bin` },
		prefix: undefined,
	});
	const tool = bashTool({}, { settings });
	const input = { command: "rm -f scratch~" };
	expect((await resolveApproval(tool, input, "yolo")).policy).toBe("allow");
	await fs.unlink(shim);
	await fs.symlink(untrusted, shim);
	expect((await resolveApproval(tool, { ...input }, "yolo")).policy).toBe("prompt");
	await tool.execute("bound-force-removal", input);
	expect(await Bun.file(operand).exists()).toBe(false);
});

posixIt("isolates out-of-order approval results for native, service, and interpreter launches", async () => {
	const native = { command: "printf bound-output" };
	const service = { command: "printf service-output", name: "never-started" };
	const interpreter = { command: "sh -c 'printf interpreter-output'" };
	const pending = new Map([native, service, interpreter].map(({ command }) => [
		command, Promise.withResolvers<{ kind: "allow" }>(),
	]));
	using _pdp = spyOn(bashPdp, "evaluateBashApprovalViaPdp")
		.mockImplementation(input => pending.get(input.command)!.promise);
	const tool = bashTool();
	const nativeDecision = resolveApproval(tool, native, "yolo");
	const serviceDecision = resolveApproval(tool, service, "yolo");
	const interpreterDecision = resolveApproval(tool, interpreter, "yolo");
	await expect(tool.execute("still-pending", native)).rejects.toThrow("still pending");
	for (const request of [interpreter, service, native]) pending.get(request.command)!.resolve({ kind: "allow" });
	expect((await interpreterDecision).policy).toBe("prompt");
	expect((await serviceDecision).policy).toBe("prompt");
	expect((await nativeDecision).policy).toBe("allow");
	Object.assign(service, native, { name: undefined });
	interpreter.command = native.command;
	await expect(tool.execute("reused-service", service)).rejects.toThrow("inputs changed after approval");
	await expect(tool.execute("reused-interpreter", interpreter)).rejects.toThrow("inputs changed after approval");
	const result = await tool.execute("bound-native", native);
	expect(result.content.find(block => block.type === "text")?.text).toBe("bound-output");
});

it("does not publish an older verdict when the same input object has a newer pending approval", async () => {
	const original = Promise.withResolvers<{ kind: "allow" }>();
	const revised = Promise.withResolvers<{ kind: "allow" }>();
	using _pdp = spyOn(bashPdp, "evaluateBashApprovalViaPdp").mockImplementation(input =>
		input.command.startsWith("sh ") ? revised.promise : original.promise,
	);
	const tool = bashTool();
	const input = { command: "printf original", pty: false };
	const older = resolveApproval(tool, input, "yolo");
	Object.assign(input, { command: "sh -c 'printf revised'", pty: true });
	const newer = resolveApproval(tool, input, "yolo");
	original.resolve({ kind: "allow" });
	expect((await older).policy).toBe("deny");
	await expect(tool.execute("still-pending", input)).rejects.toThrow("still pending");
	revised.resolve({ kind: "allow" });
	expect((await newer).policy).toBe("prompt");
	Object.assign(input, { command: "printf original", pty: false });
	await expect(tool.execute("cannot-cross-launch", input)).rejects.toThrow("inputs changed after approval");
});

it.each([{ pty: true }, { name: "changed" }, { async: true }, { command: "printf changed" }])(
	"refuses an execution request whose route or script changed after approval: %j",
	async patch => {
		const tool = bashTool({ "bash.patterns": [{ match: "printf *", approval: "allow" }] });
		const input = { command: "printf original" };
		expect((await resolveApproval(tool, input, "yolo")).policy).toBe("allow");
		Object.assign(input, patch);
		await expect(tool.execute("changed-approval", input)).rejects.toThrow("inputs changed after approval");
	},
);

posixIt("can report the environment without granting utility child execution", async () => {
	const tool = bashTool({ "bash.patterns": [{ match: "*", approval: "allow" }] });
	await run(tool, "export ORDINARY_TEST_VAR=present");
	const command = { command: "env | grep '^ORDINARY_TEST_VAR='" };
	expect((await resolveApproval(tool, command, "yolo")).policy).toBe("allow");
	const result = await tool.execute("environment-only", command);
	expect(result.content.find(block => block.type === "text")?.text.trim()).toBe("ORDINARY_TEST_VAR=present");
});

posixIt("refuses a utility child if called with a bound native launch", async () => {
	const result = await executeBash("env /bin/echo fixture-output", {
		cwd,
		sessionKey: cwd,
		approvedResolution: {
			env: { PATH: "/usr/bin:/bin" },
			programs: { env: "/usr/bin/env", "/bin/echo": "/bin/echo" },
		},
	});
	expect(result.exitCode).toBe(126);
	expect(result.output).toContain("Permission denied");
	expect(result.output).not.toMatch(/^fixture-output$/mu);
});

posixIt("keeps state and options after a call that exits non-zero", async () => {
	const tool = bashTool();
	await run(tool, "set -uo pipefail; PI_STATE_VAR=kept");
	expect((await run(tool, "false")).text).toContain("[exit code 1]");
	expect((await run(tool, 'printf "%s %s" "$PI_STATE_VAR" "$-"')).text).toMatch(/^kept \S*u\S*$/);
});

posixIt(
	"carries what calls overlapping a backgrounded one set back into the session shell",
	async () => {
		const tool = bashTool({ "bash.autoBackground.thresholdMs": 100 });
		await run(tool, "PI_STATE_VAR=kept; PI_BOTH_VAR=before");
		expect((await run(tool, "PI_BOTH_VAR=owner; sleep 2")).async?.state).toBe("running");

		const overlapping = await run(
			tool,
			'printf "[%s]" "$PI_STATE_VAR"; PI_STATE_VAR=carried; PI_BOTH_VAR=fork; pi_fork_fn() { printf fn; }',
		);
		expect(overlapping.text).toBe("[kept]");
		// The next overlapping call sees it before the backgrounded one ends.
		expect((await run(tool, 'printf "%s:" "$PI_STATE_VAR"; pi_fork_fn')).text).toBe("carried:fn");

		await manager.waitForAll();
		// The backgrounded call ended last, so its own state lands and it keeps the name both set.
		expect((await run(tool, 'printf "%s %s:" "$PI_STATE_VAR" "$PI_BOTH_VAR"; pi_fork_fn')).text).toBe(
			"carried owner:fn",
		);
	},
	10_000,
);

posixIt(
	"keeps background jobs an overlapping call starts alive and says they stay in its copy",
	async () => {
		const tool = bashTool({ "bash.autoBackground.thresholdMs": 100 });
		expect((await run(tool, "sleep 2")).async?.state).toBe("running");

		const overlapping = await run(tool, "/bin/sleep 30 & printf %s $!");
		expect(overlapping.text).toContain("[jobs invisible to later calls]");
		const pid = Number.parseInt(overlapping.text, 10);
		try {
			Bun.gc(true);
			expect(() => process.kill(pid, 0)).not.toThrow();
		} finally {
			process.kill(pid, "SIGKILL");
		}
		await manager.waitForAll();
	},
	10_000,
);

posixIt(
	"runs a call in the shell of the session it started in when the session changes first",
	async () => {
		const [first, second] = [`${cwd}:first`, `${cwd}:second`];
		let sessionId = first;
		const tool = bashTool({}, { getSessionId: () => sessionId });
		try {
			const pending = run(tool, "PI_STATE_VAR=from-first");
			// The session changes after the call started but before its shell runs.
			sessionId = second;
			await pending;

			expect((await run(tool, 'printf "[%s]" "$PI_STATE_VAR"')).text).toBe("[]");
			// The left session's shell was dropped when that call finished.
			sessionId = first;
			expect((await run(tool, 'printf "[%s]" "$PI_STATE_VAR"')).text).toBe("[]");
		} finally {
			releaseShellSessions(first);
			releaseShellSessions(second);
		}
	},
	10_000,
);
