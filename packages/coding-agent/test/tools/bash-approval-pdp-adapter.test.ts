import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { Settings } from "../../src/config/settings";
import type { ExtensionRunner } from "../../src/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "../../src/extensibility/extensions/wrapper";
import type { ToolSession } from "../../src/tools";
import { BashTool } from "../../src/tools/bash";
import {
	buildBashAuthzenRequest,
	createDurablePdpEvaluator,
	evaluateBashApprovalViaPdp,
	localSemanticBashPdpEvaluator,
	type AuthzenResponse,
	type BashApprovalPdpEvaluator,
} from "../../src/tools/bash-approval-pdp-adapter";
import type { SemanticBashGuardInput } from "../../src/tools/bash-approval-guards";

function makeInput(overrides: Partial<SemanticBashGuardInput> = {}): SemanticBashGuardInput {
	return {
		command: "echo ok",
		analysis: undefined,
		allowedEnvVars: [],
		cwd: "/tmp",
		baseKind: "allow",
		matchesPattern: () => false,
		...overrides,
	};
}

describe("bash-approval-pdp-adapter (AuthZEN 1.0 seam)", () => {
	it("builds an AuthZEN 1.0 request with subject, resource, action.properties, and context", () => {
		const req = buildBashAuthzenRequest(makeInput({ command: "git status", cwd: "/tmp/repo" }));
		expect(req.subject.type).toBe("omp_session");
		expect(req.resource.type).toBe("bash_command");
		expect(req.action.name).toBe("bash.execute");
		expect(req.action.properties.command).toBe("git status");
		expect(req.action.properties.cwd).toBe("/tmp/repo");
	});

	it("preserves local semantic guard verdicts through the AuthZEN response projection", () => {
		const input = makeInput({
			command: "git -C /tmp/repo worktree remove -f /tmp/.worktrees/foo",
			baseKind: "prompt",
			basePromptMatch: "git -C * worktree remove *-f*",
		});
		const resp = localSemanticBashPdpEvaluator(buildBashAuthzenRequest(input), input);
		expect(resp.decision).toBe(false);
		expect(resp.context.disposition).toBe("unknown");
		expect(resp.context.reason_codes).toContain("no_semantic_override");
		expect(resp.context.input_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(evaluateBashApprovalViaPdp(input)).toEqual({ kind: "none" });
	});

	it("maps external PDP allow, prompt, deny, and fail-closed unknown dispositions", () => {
		const input = makeInput({ command: "echo hi" });
		const makeResp = (decision: boolean, disposition: AuthzenResponse["context"]["disposition"], reason?: string): AuthzenResponse => ({
			decision,
			context: {
				disposition,
				reason_codes: [],
				obligations: [],
				catalog_digest: "sha256:test",
				input_digest: "sha256:test",
				reason,
			},
		});

		expect(evaluateBashApprovalViaPdp(input, () => makeResp(true, "allow"))).toEqual({ kind: "allow" });
		expect(evaluateBashApprovalViaPdp(input, () => makeResp(false, "prompt", "needs approval"))).toEqual({
			kind: "prompt",
			reason: "needs approval",
		});
		expect(evaluateBashApprovalViaPdp(input, () => makeResp(false, "deny", "blocked"))).toEqual({
			kind: "deny",
			reason: "blocked",
		});
		// Unexpected UNKNOWN without no_semantic_override fails closed to prompt.
		expect(evaluateBashApprovalViaPdp(input, () => makeResp(false, "unknown"))).toEqual({
			kind: "prompt",
			reason: "PDP returned unknown disposition",
		});
	});
});

	it("createDurablePdpEvaluator fails closed to prompt on missing binary / non-zero exit", () => {
		const evaluator = createDurablePdpEvaluator({
			binPath: "/nonexistent/durable-pdp",
			cedarDir: "/tmp/no-cedar",
		});
		const res = evaluateBashApprovalViaPdp(makeInput({ command: "echo hi" }), evaluator);
		expect(res.kind).toBe("prompt");
	});

it.skipIf(process.platform === "win32")("authorizes each segment once across the wrapper and actual bash execution", async () => {
	const directory = fs.mkdtempSync("/tmp/omp-pdp-call-");
	const bin = path.join(directory, "fixture");
	const config = path.join(directory, "runtime.json");
	const calls = path.join(directory, "calls");
	const cedarDir = path.join(directory, "policies");
	const policy = path.join(cedarDir, "fixture.cedar");
	const settings = Settings.isolated({
		"tools.approvalMode": "yolo",
		shellPath: "/bin/bash",
		"async.enabled": false,
		"bash.autoBackground.enabled": false,
		"bashInterceptor.enabled": false,
	});
	const env = {
		HOME: directory,
		OMP_USE_LOCAL_PDP: "0",
		OMP_USE_DURABLE_PDP: "1",
		OMP_DURABLE_PDP_BIN: bin,
		OMP_DURABLE_PDP_CEDAR_DIR: cedarDir,
		DURABLE_PDP_CEDAR_CONFIG: config,
	};
	const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
	try {
		Object.assign(process.env, env);
		fs.mkdirSync(cedarDir);
		fs.writeFileSync(policy, "allow");
		fs.writeFileSync(path.join(cedarDir, "schema.cedarschema.json"), "{}");
		fs.writeFileSync(path.join(directory, "cedar_wasm.js"), "");
		fs.writeFileSync(path.join(directory, "cedar_wasm_bg.wasm"), "");
		fs.writeFileSync(config, JSON.stringify({ runtime_dir: directory, node: process.execPath }), { mode: 0o600 });
		fs.writeFileSync(bin, `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
if (process.argv[2] !== "evaluate") process.exit(2);
const command = JSON.parse(await Bun.stdin.text()).action.properties.command;
appendFileSync(${JSON.stringify(calls)}, command + "\\n");
const allow = readFileSync(${JSON.stringify(policy)}, "utf8") === "allow";
console.log(JSON.stringify({
	decision: allow,
	context: {
		disposition: allow ? "allow" : "deny", reason_codes: ["fixture"], obligations: [],
		catalog_digest: "sha256:fixture", input_digest: "sha256:fixture",
	},
}));`, { mode: 0o700 });
		const toolSession = {
			settings,
			cwd: directory,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
		} as unknown as ToolSession;
		const runner = {
			hasHandlers: () => false,
			consumeToolCallEmitted: () => false,
			sessionId: "pdp-call",
			cwd: directory,
			runScoped: <T>(fn: () => T): T => fn(),
		} as unknown as ExtensionRunner;
		const wrapper = new ExtensionToolWrapper(new BashTool(toolSession), runner);
		const context = { settings, cwd: directory, toolNames: ["bash"] } as AgentToolContext;
		const input = { command: "printf alpha; printf beta" };
		const result = await wrapper.execute("call-1", input, undefined, undefined, context);
		expect(result.content).toContainEqual({ type: "text", text: "alphabeta" });
		expect(fs.readFileSync(calls, "utf8").trimEnd().split("\n")).toEqual(["printf alpha", "printf beta"]);

		// An in-place policy change must invalidate an otherwise identical authorization.
		fs.writeFileSync(policy, "deny");
		await expect(wrapper.execute("call-2", input, undefined, undefined, context)).rejects.toThrow("blocked");
		expect(fs.readFileSync(calls, "utf8").trimEnd().split("\n")).toEqual([
			"printf alpha", "printf beta", "printf alpha",
		]);
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		fs.rmSync(directory, { recursive: true, force: true });
	}
});

// Run outside the test process because the evaluator blocks its own event loop.
const socketFixture = `#!${process.execPath}
import { chmodSync, writeFileSync } from "node:fs";
function decision(line) {
	const command = JSON.parse(line).action.properties.command;
	const disposition = command === "env" ? "deny" : command === "git status" ? "allow" : "prompt";
	return JSON.stringify({
		decision: disposition === "allow",
		context: {
			disposition, reason_codes: ["fixture"], obligations: [],
			catalog_digest: "sha256:fixture", input_digest: "sha256:fixture",
		},
	});
}
if (process.argv[2] === "serve") {
	const unix = process.argv[4];
	Bun.listen({
		unix,
		socket: {
			data(socket, bytes) {
				socket.end(unix.endsWith("malformed.sock") ? '{"decision":true}' : decision(bytes.toString()) + "\\n");
			},
		},
	});
	chmodSync(unix, 0o600);
	writeFileSync(unix + ".pid", String(process.pid));
} else {
	console.log(decision(await Bun.stdin.text()));
}
`;

describe.skipIf(process.platform !== "darwin" && !fs.existsSync("/usr/bin/nc"))("durable PDP socket", () => {
	async function withPdpSocket(
		name: string,
		run: (evaluator: BashApprovalPdpEvaluator, bin: string, ready: Promise<void>) => Promise<void>,
	): Promise<void> {
		const directory = fs.mkdtempSync("/tmp/omp-pdp-");
		const bin = path.join(directory, "fixture");
		const sock = path.join(directory, name);
		const pidFile = `${sock}.pid`;
		fs.writeFileSync(bin, socketFixture, { mode: 0o700 });
		const ready = Promise.withResolvers<void>();
		const watcher = fs.watch(directory, () => {
			if (fs.existsSync(pidFile)) ready.resolve();
		}, { persistent: false });
		try {
			const evaluator = createDurablePdpEvaluator({ binPath: bin, cedarDir: "/tmp", socketPath: sock });
			await run(evaluator, bin, ready.promise);
		} finally {
			watcher.close();
			if (fs.existsSync(pidFile)) process.kill(Number(fs.readFileSync(pidFile, "utf8")));
			fs.rmSync(directory, { recursive: true, force: true });
		}
	}

	it("uses one-shot on cold start, then keeps decisions available without one-shot", async () => {
		await withPdpSocket("pdp.sock", async (evaluator, bin, ready) => {
			const inputs = ["git status", "git push origin main", "env"].map(command => makeInput({ command }));
			const cold = evaluateBashApprovalViaPdp(inputs[0], evaluator);
			expect(cold).toEqual({ kind: "allow" });
			await ready;
			fs.unlinkSync(bin);
			expect(evaluateBashApprovalViaPdp(inputs[0], evaluator)).toEqual(cold);
			expect(evaluateBashApprovalViaPdp(inputs[1], evaluator).kind).toBe("prompt");
			expect(evaluateBashApprovalViaPdp(inputs[2], evaluator).kind).toBe("deny");
		});
	});

	it("rejects an incomplete socket allow and keeps the one-shot deny", async () => {
		await withPdpSocket("malformed.sock", async (evaluator, bin, ready) => {
			const input = makeInput({ command: "env" });
			expect(evaluateBashApprovalViaPdp(input, evaluator).kind).toBe("deny");
			await ready;
			expect(evaluateBashApprovalViaPdp(input, evaluator).kind).toBe("deny");
			fs.unlinkSync(bin);
			expect(evaluateBashApprovalViaPdp(input, evaluator).kind).toBe("prompt");
		});
	});
});
