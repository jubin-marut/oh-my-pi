import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { resolveApproval } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { analyzeBashApproval } from "@oh-my-pi/pi-natives";
import * as ompUtils from "@oh-my-pi/pi-utils";
import * as launchEnv from "@oh-my-pi/pi-utils/env";
import { Settings } from "../../src/config/settings";
import { releaseShellSessions } from "../../src/exec/bash-executor";
import type { ExtensionRunner } from "../../src/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "../../src/extensibility/extensions/wrapper";
import * as workerClient from "../../src/subprocess/worker-client";
import { extractCommandUnits, stripHeredocBodies } from "../../src/tools/bash-approval-guards";
import * as bashPdp from "../../src/tools/bash-approval-pdp-adapter";
import {
	buildBashAuthzenRequest,
	createDurablePdpEvaluator,
	evaluateBashApprovalViaPdp,
	localSemanticBashPdpEvaluator,
	type BashApprovalPdpEvaluator,
} from "../../src/tools/bash-approval-pdp-adapter";
import type { BashToolDetails } from "../../src/tools/details/bash";
import { approvalProgramEnvironment } from "../helpers/approval-programs";

const policyProgramEnv = approvalProgramEnvironment("gh", "ghx");

function createBashTool(
	settingsOverrides: Record<string, unknown> = {},
	opts: { cwd?: string; agentDir?: string; shell?: string; env?: Record<string, string>; sessionId?: string } = {},
): BashTool {
	const settings = Settings.isolated({
		"async.enabled": false,
		"bash.autoBackground.enabled": false,
		...settingsOverrides,
	});
	spyOn(settings, "getShellConfig").mockReturnValue({
		shell: opts.shell ?? "/bin/bash",
		args: ["-c"],
		env: opts.env ?? policyProgramEnv,
		prefix: undefined,
	});
	if (opts.agentDir !== undefined) spyOn(settings, "getAgentDir").mockReturnValue(opts.agentDir);
	return new BashTool({
		settings, cwd: opts.cwd, getSessionFile: () => null, getSessionId: () => opts.sessionId,
	} as unknown as ConstructorParameters<typeof BashTool>[0]);
}

async function withRole(role: string | undefined, run: () => Promise<void>): Promise<void> {
	const getLaunchEnvValue = launchEnv.getLaunchEnvValue;
	const readLaunchEnv = spyOn(launchEnv, "getLaunchEnvValue").mockImplementation(name =>
		name === "OMP_ROLE" ? role : getLaunchEnvValue(name),
	);
	try {
		await run();
	} finally {
		readLaunchEnv.mockRestore();
	}
}

async function withGitRepo(fn: (cwd: string, git: (args: string[]) => string) => Promise<void>): Promise<void> {
	const root = fs.realpathSync(fs.mkdtempSync("/tmp/omp-v1941-guards-"));
	const git = (args: string[]) => {
		const res = Bun.spawnSync(["git", "-C", root, ...args], {
			env: {
				...process.env,
				GIT_AUTHOR_NAME: "Test",
				GIT_AUTHOR_EMAIL: "test@example.com",
				GIT_COMMITTER_NAME: "Test",
				GIT_COMMITTER_EMAIL: "test@example.com",
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
		return res.stdout.toString().trim();
	};
	try {
		git(["init", "-b", "feature/topic"]);
		fs.writeFileSync(path.join(root, "file.txt"), "hello\n");
		git(["add", "file.txt"]);
		git(["commit", "--no-gpg-sign", "-m", "init"]);
		git(["remote", "add", "origin", "https://example.invalid/repo.git"]);
		await fn(root, git);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

/** Isolate optional tools in the same trusted profile layout used at launch. */
function approvalFixtureEnv(home: string, ...programs: string[]): Record<string, string> {
	const bin = path.join(home, ".nix-profile", "bin");
	fs.mkdirSync(bin, { recursive: true });
	for (const name of programs) {
		fs.writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	}
	return { HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH ?? "/usr/bin:/bin"}` };
}

it("keeps Windows alias and drive PATH lookups inconclusive", async () => {
	const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
	Object.defineProperty(process, "platform", { value: "win32" });
	try {
		const bash = createBashTool({}, { shell: "C:\\tools\\bash.exe", env: { PATH: "C:\\tools;D:\\bin" } });
		expect((await resolveApproval(bash, { command: "omp69_windows_alias" }, "yolo")).policy).toBe("allow");
		expect((await resolveApproval(bash, { command: "omp69_windows_alias" }, "always-ask")).policy).toBe("prompt");
	} finally {
		Object.defineProperty(process, "platform", platform);
	}
});

it.each(["command omp69_missing_operand", "builtin omp69_missing_operand", "command -v printf; command omp69_missing_operand"])(
	"retains the launch prompt without linting the dispatch prefix in %s",
	async command => {
		const bash = createBashTool({ "bash.direnv": "off" }, { shell: "/bin/sh", env: { PATH: "/usr/bin:/bin" } });
		for (const mode of ["yolo", "always-ask"] as const) {
			const decision = await resolveApproval(bash, { command }, mode);
			expect(decision.policy).toBe("prompt");
			expect(decision.reason ?? "").not.toContain("is not a command");
		}
	},
);

describe("unknown Bash command heads at the approval gate", () => {
	it.skipIf(process.platform === "win32").each(["always-ask", "yolo"] as const)("reports missing heads to the model in %s mode", async mode => {
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-missing-command-")));
		try {
			const binary = path.join(cwd, "local-program");
			fs.writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
			const shell = path.join(cwd, "bash");
			fs.symlinkSync("/bin/bash", shell);
			fs.writeFileSync(path.join(cwd, ".bashrc"), "omp69_startup_fn() { printf startup; }\n");
			const bash = createBashTool({
				"bashInterceptor.enabled": false,
				"launch.enabled": true,
				"bash.allowCompoundCommands": true,
				"bash.patterns": [
					{ match: "printf *", approval: "allow" },
					{ match: "local-program *", approval: "allow" },
					{ match: "./* *", approval: "allow" },
					{ match: `${cwd}/*`, approval: "allow" },
					{ match: "ln *", approval: "allow" },
					{ match: "echo forbidden", approval: "deny" },
					{ match: "echo protected", approval: "prompt" },
				],
			}, { cwd, shell, env: { HOME: cwd, PATH: `${cwd}:/usr/bin:/bin` }, sessionId: cwd });
			const prompts: string[] = [];
			let accept = false;
			const runner = {
				cwd,
				hasHandlers: () => false,
				hasSessionApproval: () => false,
				hasUI: () => true,
				getUIContext: () => ({
					approve: async ({ full }: { full: string }) => {
						prompts.push(full);
						return accept ? "once" as const : "deny" as const;
					},
				}),
				waitForToolApprovalPreview: async () => {},
				consumeToolCallEmitted: () => false,
				runScoped: <T>(fn: () => T): T => fn(),
			} as unknown as ExtensionRunner;
			const tool = new ExtensionToolWrapper<typeof bash.parameters, BashToolDetails>(bash, runner);
			const settings = Settings.isolated({ "tools.approvalMode": mode });
			const restricted = Settings.isolated({ "tools.approvalMode": mode, "tools.restrictedFolders": [cwd] });

			const run = async (command: string, options: { approve?: boolean; restricted?: boolean; pty?: true } = {}) => {
				accept = options.approve ?? false;
				prompts.length = 0;
				const mock = createMockModel({
					responses: [{
						content: [{ type: "toolCall", name: "bash", arguments: { command, ...(options.pty && { pty: true }) } }],
					}, { content: ["Done"] }],
				});
				const messages = await agentLoop(
					[{ role: "user", content: "Run the command", timestamp: Date.now() }],
					{ systemPrompt: [], messages: [], tools: [tool] },
					{
						model: mock.model,
						convertToLlm: messages => messages as Message[],
						getToolContext: toolCall => ({ settings: options.restricted ? restricted : settings, toolCall }) as AgentToolContext,
					},
					undefined,
					mock.stream,
				).result();
				const result = messages.find(message => message.role === "toolResult");
				if (!result || result.role !== "toolResult") throw new Error(`Missing Bash result for ${command}`);
				return {
					isError: result.isError,
					text: result.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n"),
				};
			};

			const startup = await run("omp69_startup_fn");
			expect(startup.isError).toBe(mode === "always-ask");
			expect(startup.text).not.toContain("is not a command");
			expect(prompts).toHaveLength(mode === "yolo" ? 0 : 1);
			expect(prompts.join("\n")).not.toContain("is not a command");

			expect(await run("printf %s 'k=a;b;c'")).toEqual({ isError: false, text: "k=a;b;c" });
			expect(prompts).toEqual([]);
			expect(await run("omp69_startup_fn", { approve: true })).toEqual({ isError: false, text: "startup" });

			const pty = await run("omp69_pty_missing", { pty: true });
			expect(pty.text).not.toContain("Command not run:");
			expect(prompts).toHaveLength(mode === "yolo" ? 0 : 1);
			if (mode === "yolo") expect(pty.text).toContain("omp69_pty_missing");

			expect((await run(
				"omp69_session_fn() { printf 'function:%s' \"$1\"; }; shopt -s expand_aliases; alias omp69_session_alias='printf alias'",
				{ approve: true },
			)).isError).toBe(false);
			expect(await run("omp69_session_fn hello", { approve: true })).toEqual({ isError: false, text: "function:hello" });
			expect(prompts, prompts.join("\n")).toHaveLength(mode === "yolo" ? 0 : 1);
			expect(await run("omp69_session_alias", { approve: true })).toEqual({ isError: false, text: "alias" });
			expect(prompts, prompts.join("\n")).toHaveLength(mode === "yolo" ? 0 : 1);

			const split = await run("printf %s k=a;b;c");
			expect(split.isError).toBe(true);
			expect(split.text).toContain("Command not run: `b`, `c` are not commands");
			expect(split.text).toContain("Quote the whole argument");
			expect(prompts).toEqual([]);

			const missing = path.join(cwd, "absent-program");
			for (const command of [
				`${missing} run`, `${binary} run`, "./missing-program run", "./local-program run",
				`PATH=${cwd} omp69_scoped_missing`, `PATH=${cwd} local-program run`,
				`ln -s /bin/true ${missing} && ${missing}`,
			]) {
				expect((await run(command, { restricted: true })).isError, command).toBe(true);
				expect(prompts, command).toHaveLength(1);
				expect(prompts[0], command).not.toContain("is not a command");
			}
			for (const command of ["./missing-program run", "./local-program run", `${binary} run`, `${missing} run`]) {
				expect((await run(command)).isError, command).toBe(true);
				expect(prompts, command).toHaveLength(1);
				expect(prompts[0], command).not.toContain("is not a command");
			}

			expect((await run(`ln -s /bin/true ${missing} && ${missing}`)).isError).toBe(true);
			expect(prompts).toHaveLength(1);
			expect(prompts[0]).toContain("could not bind every invocation");
			expect(await Bun.file(missing).exists()).toBe(false);

			for (const restrictions of [undefined, { cwd, restrictedFolders: [cwd] }]) {
				expect(await resolveApproval(bash, { command: "printf %s k=a;b;c" }, "yolo", { bash: "prompt" }, undefined, restrictions))
					.toMatchObject({ policy: "prompt", reason: expect.stringContaining("`b`, `c` are not commands") });
			}
			expect(await resolveApproval(
				bash, { command: "printf %s k=a;b;c" }, "yolo", {}, undefined, { cwd, restrictedFolders: [cwd] },
			)).toMatchObject({ policy: "prompt", source: "restriction" });

			expect(await run("b; echo forbidden")).toMatchObject({
				isError: true,
				text: expect.stringContaining("Blocked by bash pattern: echo forbidden"),
			});
			expect(prompts).toEqual([]);

			for (const command of ["local-program run", "./local-program run", "local-program run; b", "b; local-program run",
				"b; echo protected", "PATH=.; local-program run"]) {
				expect((await run(command)).isError, command).toBe(true);
				expect(prompts, command).toHaveLength(1);
				if (command.includes("b;") || command.endsWith("; b")) {
					expect(prompts[0], command).toContain("`b` is not a command");
				} else {
					expect(prompts[0], command).not.toContain("is not a command");
				}
			}

			for (const command of ["demo_fn() { printf ready; }; demo_fn", "alias demo_alias='printf ready'; demo_alias", "$X args"]) {
				expect((await run(command)).isError, command).toBe(true);
				expect(prompts, command).toHaveLength(1);
				expect(prompts[0], command).toContain("Changing shell command resolution or sourcing another script");
			}

			const bin = path.join(cwd, "retained-bin");
			fs.mkdirSync(bin);
			fs.writeFileSync(path.join(bin, "omp69_retained_exe"), "#!/bin/sh\nprintf retained\n", { mode: 0o700 });
			expect((await run(`export PATH=${bin}:$PATH`, { approve: true })).isError).toBe(false);
			const retained = await run("omp69_retained_exe");
			expect(retained.isError).toBe(mode === "always-ask");
			expect(retained.text).not.toContain("is not a command");
			expect(prompts).toHaveLength(mode === "yolo" ? 0 : 1);
			expect(prompts.join("\n")).not.toContain("is not a command");
			expect(await run("omp69_retained_exe", { approve: true })).toEqual({ isError: false, text: "retained" });
		} finally {
			releaseShellSessions(cwd);
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});
});

describe("v19.4.1 semantic bash approval guards", () => {
	const allowAll = [
		"gh *",
		"ghx *",
		"git *",
		"cp *",
		"cat *",
		"printf *",
		"rm *",
		"mv *",
		"ls *",
		"wc *",
		"rg *",
		"readlink *",
	].map(match => ({ match, approval: "allow" }));

	it.each([
		["ghx run example -- api -X PATCH repos/example/example", "prompt"],
		["gh api repos/example/example -f name=value", "prompt"],
		["gh api repos/example/example --input fixture.json", "prompt"],
		["ghx run example -- api --input=fixture.json repos/example/example", "prompt"],
		["gh api --method GET repos/example/example -f name=value", "allow"],
		["gh api --input - --method GET repos/example/example", "allow"],
		["ghx run example -- api -X GET repos/example/example -f name=value", "allow"],
		["gh api repos/example/example -- -f", "allow"],
		["gh api repos/example/example -- --input", "allow"],
		["gh pr merge 1 --repo example/example --squash", "prompt"],
		['gh api repos/example/example --method "$method"', "prompt"],
		['ghx run "$account" -- api -X DELETE repos/example/example', "prompt"],
		["ghx run example -- pr merge 1", "prompt"],
		["gh pr view 1 --json title", "allow"],
		["gh api graphql -f query='query { viewer { login } }'", "allow"],
		["gh api graphql -f query='{ repository(owner: \"org\", name: \"repo\") { name } }'", "allow"],
		["gh api graphql -X POST -f query='query { viewer { login } }'", "prompt"],
		["gh api graphql -f query='mutation { addComment(input: {}) { clientMutationId } }'", "prompt"],
		["gh api graphql -f query='query { a } mutation { b }'", "prompt"],
		["gh api graphql -F query=@query.graphql", "prompt"],
		["gh api graphql --input body.json", "prompt"],
		['gh api graphql -f query="$q"', "prompt"],
		["ghx run example -- api repos/example/example/git/trees/main?recursive=1 --jq '.tree[].path'", "allow"],
		["echo '=== header ==='\ngh pr view 124 --repo example/example --json number,state,title", "allow"],
		["git -C /tmp/synthetic-approval-review commit --no-gpg-sign -m 'line1\n\nline2'", "allow"],
		["mkdir -p /tmp/synthetic-scratch\ngh api repos/example/example", "allow"],
		["ghx run work -- api 'repos/example/example/contents/a.md?ref=abc123' --jq '{path,sha}'; echo done", "allow"],
		["git -C /tmp/synthetic-approval-review rev-parse HEAD; echo ok | jq -c '.[]'", "allow"],
		["git branch -D main", "prompt"],
		["git branch --delete -- production", "prompt"],
		["git branch -dr origin/main", "prompt"],
		['git branch -d "$branch"', "prompt"],
		["git branch -D feature/topic", "allow"],
		["git branch --sort refname -D main", "prompt"],
		["git branch --list main", "allow"],
		["git -C /tmp/synthetic-approval-review branch --delete -- refs/heads/release/topic", "prompt"],
		["git -C /tmp/synthetic-approval-review branch --list release/topic", "allow"],
		["git push origin feature/topic -qf", "prompt"],
		["git push origin +feature/topic", "prompt"],
		["git push --force origin feature/topic", "prompt"],
	] as const)("classifies %s -> %s", async (command, policy) => {
		const bash = createBashTool({ "bash.patterns": allowAll });
		expect((await resolveApproval(bash, { command }, "yolo")).policy).toBe(policy);
	});

	describe("typed Work PR author and editor admission", () => {
		const lint = createBashTool({ "bash.patterns": [...allowAll, { match: "gh pr merge *", approval: "allow" }] });
		it.each([
			["gh pr create --repo jubin-marut/f2 --base main --fill", "allow"],
			["gh -R jubin-marut/f2 pr create --base main --fill --draft --head agents/native-pr", "allow"],
			[
				"gh pr -R jubin-marut/f2 create --base main --title 'typed guard' --body 'from parsed argv' --assignee @me",
				"allow",
			],
			["gh pr create --repo=jubin-marut/f2 --base=main --fill --title override --body explanation", "allow"],
			["gh pr create -Rjubin-marut/f2 -Bmain -f -d", "allow"],
			["gh pr create -R=jubin-marut/f2 -B=main -fd", "allow"],
			["command -- gh pr edit -R jubin-marut/f2 137 --body correction", "allow"],
			["gh pr edit 137 -Rjubin-marut/f2 --title correction --base main", "allow"],
			["gh pr edit --repo jubin-marut/f2 --title correction", "allow"],
			["ghx run work -- pr create --repo jubin-marut/f2 --base main --fill", "allow"],
			["/usr/local/bin/gh pr create -Rjubin-marut/f2 -B main -t typed -b body -H agents/pr -a @me", "prompt"],
			["gh pr create --base main --fill", "prompt"],
			["gh pr create -R other/f2 -B main --fill", "prompt"],
			["gh pr create -R jubin-marut-other/f2 -B main --fill", "prompt"],
			["gh pr create -R https://github.com/jubin-marut/f2 -B main --fill", "prompt"],
			["gh pr create -Rjubin-marut/f2 --base production --fill", "prompt"],
			["gh pr create -Rjubin-marut/f2 -Bproduction --fill", "prompt"],
			["gh pr create -Rjubin-marut/f2 -dBproduction --fill", "prompt"],
			["gh pr create -Rjubin-marut/f2 -B main --fill -fR other/f2", "prompt"],
			["gh -Rjubin-marut/f2 -R other/f2 pr create -Bmain --fill", "prompt"],
			["gh -Rjubin-marut/f2 pr -R other/f2 create -Bmain --fill", "prompt"],
			["gh pr create -Rjubin-marut/f2 -Rother/f2 -Bmain --fill", "prompt"],
			["gh pr create --repo=jubin-marut/f2 --repo=other/f2 --base=main --fill", "prompt"],
			["gh pr create --repo jubin-marut --base main --fill", "prompt"],
			["gh pr create --repo --base main --fill", "prompt"],
			["gh pr create -Rjubin-marut/f2 -Bmain --fill=false", "prompt"],
			["gh pr create -Rjubin-marut/f2 -Bmain --fill --web", "prompt"],
			["gh pr create -Rjubin-marut/f2 -Bmain --fill -w", "prompt"],
			["gh pr create -Rjubin-marut/f2 -Bmain --fill --editor", "prompt"],
			["gh pr create -Rjubin-marut/f2 -Bmain --fill -e", "prompt"],
			["gh pr create -Rjubin-marut/f2 -Bmain --fill -r octocat", "prompt"],
			["gh pr create -Rjubin-marut/f2 -Bmain --fill --reviewer @copilot", "prompt"],
			['gh pr create -Rjubin-marut/f2 -Bmain --title "$title"', "prompt"],
			["gh pr create -Rjubin-marut/f2 -Bmain --title", "prompt"],
			["gh pr edit -Rjubin-marut/f2 https://github.com/jubin-marut/f2/pull/137 --title correction", "prompt"],
			["gh pr edit -Rjubin-marut/f2 0 --title correction", "prompt"],
			["gh pr edit -Rjubin-marut/f2 137 --title topic --title other", "prompt"],
			["gh pr edit -Rjubin-marut/f2 137 --base production --title topic", "prompt"],
			["gh pr new -Rjubin-marut/f2 -Bmain", "prompt"],
			["gh pr create -Rjubin-marut/f2 --fill", "prompt"],
			["gh pr edit -Rjubin-marut/f2 137 --remove-reviewer octocat", "prompt"],
			["gh pr merge 137 -Rjubin-marut/f2", "prompt"],
			["gh pr close 137 -Rjubin-marut/f2", "prompt"],
			["gh pr ready 137 -Rjubin-marut/f2", "prompt"],
			["gh pr review 137 --approve -Rjubin-marut/f2", "prompt"],
			["ghx run example -- pr create --repo jubin-marut/f2 --base main --fill", "prompt"],
			["ghx run example -- -R jubin-marut/f2 pr create --base main --fill", "prompt"],
			["ghx run personal -- --repo=jubin-marut/f2 pr edit 137 --title correction", "prompt"],
			["gh pr create -Rjubin-marut/f2 -Bmain --fill --title topic -t topic", "prompt"],
			['ghx run "$profile" -- pr merge 137 --repo jubin-marut/f2', "prompt"],
		] as const)("%s -> %s", async (command, policy) => {
			expect((await resolveApproval(lint, { command }, "yolo")).policy, command).toBe(policy);
		});
	});
	describe("GitHub API read-only proofs under mutation prompt rules", () => {
		const genericPrompts = ["-X", "--method", "-f", "-F", "--field", "--raw-field", "--input"].flatMap(flag =>
			[`gh api ${flag}*`, `gh api * ${flag}*`].map(match => ({ match, approval: "prompt" })),
		);
		const query = "gh api graphql -f query='query { viewer { login } }' --jq '.data'";

		it.each([
			["gh api repos/example/example", "allow"],
			['gh api "repos/example/example?ref=pilot&per_page=10" --jq .name', "allow"],
			["gh api repos/example/example?ref=pilot --jq .name", "allow"],
			['gh api "repos/example/example/contents/$FILE?ref=pilot" --jq .content', "allow"],
			['gh pr view 1; gh api "repos/example/example/contents/${FILE}?ref=pilot" --jq .content; gh api "repos/example/example/commits?sha=pilot&per_page=10" --jq .', "allow"],
			["gh api -X GET repos/example/example", "allow"],
			["gh api repos/example/example --method GET", "allow"],
			["gh api repos/example/example -XGET", "allow"],
			['gh api "repos/example/example/$FILE?ref=pilot" --method=GET', "allow"],
			[query, "allow"],
			[`gh issue view 1; ${query}`, "allow"],
			["gh api graphql -F 'query={ viewer { login } }'", "allow"],
			["gh api graphql --field='query={ viewer { login } }'", "allow"],
			["gh api --raw-field 'query={ viewer { login } }' graphql", "allow"],
			["gh api graphql --raw-field='query={ viewer { login } }' -fquery='query Test { viewer { login } }'", "allow"],
			["gh api graphql -f 'query=\n # subscription mutation\n query mutation { field(text: \"mutation\") { subscription } }'", "allow"],
			["gh api graphql -f 'query=query { field(text: \"\"\"subscription\nmutation\"\"\") { ...Bits } } fragment Bits on User { login }'", "allow"],
			["gh api repos/example/example -f x=1", "prompt"],
			["gh api repos/example/example -F x=1", "prompt"],
			["gh api repos/example/example --field x=1", "prompt"],
			["gh api repos/example/example --raw-field=x=1", "prompt"],
			["gh api repos/example/example --input file", "prompt"],
			["gh api repos/example/example -X POST", "prompt"],
			["gh api repos/example/example -X PATCH", "prompt"],
			["gh api repos/example/example -X PUT", "prompt"],
			["gh api repos/example/example -X DELETE", "prompt"],
			["gh api repos/example/example --method post", "prompt"],
			["gh api repos/example/example -XPOST", "prompt"],
			["gh api repos/example/example --method=POST", "prompt"],
			['gh api "repos/example/example/$FILE?ref=pilot" --method POST', "prompt"],
			['gh api "repos/example/example/$FILE?ref=pilot" -f x=1', "prompt"],
			['gh api "$ENDPOINT" --jq .name', "prompt"],
			["gh api repos/example/example/$FILE --jq .name", "prompt"],
			["gh pr view 1; gh api repos/example/example -f x=1", "prompt"],
			["gh api graphql -f query='mutation { example }'", "prompt"],
			["gh api graphql -f 'query=query Test { example } mutation Change { example }'", "prompt"],
			["gh api graphql -f 'query=query Test { example } # comment\rmutation Change { example }'", "prompt"],
			["gh api graphql -f 'query=subscription { example }'", "prompt"],
			[`${query} -f 'query=mutation { example }'`, "prompt"],
			[`${query} -f 'variables={}'`, "prompt"],
			[`${query} -X GET`, "prompt"],
			[`${query} --method=POST`, "prompt"],
			[`${query} --input file`, "prompt"],
			[`${query} --unknown`, "prompt"],
			["gh api graphql -F query=@fixture.graphql", "prompt"],
			["gh api graphql -F 'query={ field(text:\"{repo}\") }'", "prompt"],
			['gh api graphql -f query="$DOCUMENT"', "prompt"],
			["gh api graphql -f 'query=fragment Bits on User { login } query { viewer { ...Bits } }'", "prompt"],
			[`${query}; gh api repos/example/example -f x=1`, "prompt"],
		] as const)("%s → %s", async (command, policy) => {
			const bash = createBashTool({ "bash.patterns": [...genericPrompts, ...allowAll] });
			expect((await resolveApproval(bash, { command }, "yolo")).policy).toBe(policy);
		});

		it.each([
			["gh api graphql *", "prompt", query],
			["gh api graphql *", "deny", query],
			["gh api * -f*", "deny", query],
			["gh issue view *", "prompt", `gh issue view 1; ${query}`],
			["gh api * --jq*", "prompt", query],
			["gh api *-X GET*", "prompt", "gh api -X GET repos/example/example"],
		] as const)("retains %s (%s) after a generic prompt", async (match, approval, command) => {
			const bash = createBashTool({ "bash.patterns": [...genericPrompts, ...allowAll, { match, approval }] });
			expect((await resolveApproval(bash, { command }, "yolo")).policy).toBe(approval);
		});

		it("keeps the generic prompt if the named executable is untrusted", async () => {
			const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-untrusted-gh-")));
			try {
				fs.writeFileSync(path.join(cwd, "gh"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
				const bash = createBashTool({ "bash.patterns": genericPrompts }, { cwd, env: { HOME: cwd, PATH: cwd } });
				expect(await resolveApproval(bash, { command: query }, "yolo")).toMatchObject({
					policy: "prompt",
					reason: "Prompt required by bash pattern: gh api * -f*",
				});
			} finally {
				fs.rmSync(cwd, { recursive: true, force: true });
			}
		});

		it("does not classify another trusted executable invoked under the name gh", async () => {
			const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-gh-proof-")));
			try {
				const env = approvalFixtureEnv(home);
				fs.symlinkSync("/bin/sh", path.join(home, ".nix-profile", "bin", "gh"));
				const bash = createBashTool({ "bash.patterns": genericPrompts }, { env });
				expect((await resolveApproval(bash, { command: query }, "yolo")).policy).toBe("prompt");
			} finally {
				fs.rmSync(home, { recursive: true, force: true });
			}
		});

		it("sends the trusted fact to the PDP without overriding its prompt", async () => {
			const existing = bashPdp.evaluateBashApprovalViaPdp;
			const remote = spyOn(bashPdp, "evaluateBashApprovalViaPdp").mockImplementation(input =>
				existing(input, request => {
					expect(request.action.properties.githubApiRead).toBe("graphql-query");
					return {
						decision: false,
						context: {
							disposition: "prompt",
							reason_codes: ["test-required-prompt"],
							obligations: ["require_user_approval"],
							catalog_digest: "sha256:test",
							input_digest: "sha256:test",
							reason: "PDP requires approval",
						},
					};
				}),
			);
			try {
				const bash = createBashTool({ "bash.patterns": [...genericPrompts, ...allowAll] });
				expect(await resolveApproval(bash, { command: query }, "yolo")).toMatchObject({
					policy: "prompt",
					reason: "Prompt required by bash pattern: PDP requires approval",
				});
			} finally {
				remote.mockRestore();
			}
		});
	});

	it.each([
		["helper() { :; }", "prompt"],
		["true; function helper { :; }", "prompt"],
		["if true; then alias ll='ls -l'; fi", "prompt"],
		["echo ready; PATH=/usr/bin", "prompt"],
		["true && export HOME=/tmp", "prompt"],
		["true; command . ./settings.sh", "prompt"],
		["export BASH_ENV=./settings.sh", "prompt"],
		["PATH=/usr/bin printf '%s\\n' done", "allow"],
		["true; ((PATH++))", "prompt"],
		["true; let 'PATH+=1'", "prompt"],
		["printf -v PATH fixture", "prompt"],
		["read HOME", "prompt"],
		["getopts h PATH", "prompt"],
		["shopt -s expand_aliases", "prompt"],
		["trap ':' DEBUG", "prompt"],
		["hash -p /bin/false demo_program", "prompt"],
		["unset -f demo_program", "prompt"],
		["HOME=/tmp printf '%s\\n' done", "allow"],
		["command -v source; alias -p; export APP_PORT=8080", "allow"],
		["printf '%s\\n' 'source ./settings.sh' 'HOME=/tmp'", "allow"],
	] as const)("classifies resolution effects in %s -> %s", async (command, policy) => {
		for (const rules of [[], [{ match: "*", approval: "allow" }]]) {
			const bash = createBashTool({ "bash.patterns": rules });
			expect((await resolveApproval(bash, { command }, "yolo")).policy).toBe(policy);
		}
	});

	const pathArgumentSetup =
		"C=/tmp/work; git -C $C status --porcelain=v1 | head -n 3; " +
		"yq -i '.enabled = true' $C/chart/values.yaml; git -C $C diff --stat; mkdir -p $C/logs";
	const curlWithHeaderFile =
		'H=$(mktemp); curl -sS -D "$H" -o /dev/null -X POST http://127.0.0.1:12345/rpc';
	const postgresSetup =
		'set -e\npgdir=$(mktemp -d)\ninitdb -D "$pgdir/db"\npg_ctl -D "$pgdir/db" start';

	it.each([
		["literal assignment with a variable argument", "X=1; echo $X", "exec"],
		["quoted path argument", 'D=/tmp/x; ls "$D"', "exec"],
		["paths used only as arguments", pathArgumentSetup, false],
		["path used as a command name", `${pathArgumentSetup}; $C/run.sh`, true],
		["quoted command name", 'X=/bin/ls; "$X"', true],
		["substitution assigned to a header filename", curlWithHeaderFile, "exec"],
		["function added to the curl script", `${curlWithHeaderFile}\nrequest() { curl "$@"; }`, true],
		["substitution assigned to a database directory", postgresSetup, false],
		["exit trap added to the database script", `${postgresSetup}\ntrap 'pg_ctl -D "$pgdir/db" stop' EXIT`, true],
		["persistent PATH assignment", "PATH=/tmp:$PATH; git status", true],
		["exported PATH assignment", 'export PATH="/tmp:$PATH"; git status', true],
		["exported HOME assignment", "export HOME=/tmp", true],
		["declared HOME assignment", "declare HOME=/tmp", true],
		["loop writes PATH", "for PATH in /tmp; do :; done", true],
		["sourced file", "source x", true],
	] as const)("distinguishes resolution changes from data operands: %s", async (_case, command, needsFloor) => {
		const floor = "Changing shell command resolution or sourcing another script requires approval";
		for (const dialect of ["bash", "zsh"] as const) {
			const native = analyzeBashApproval(command, dialect);
			expect(native.valid).toBe(true);
			expect(native.resolutionStateChange).toBe(needsFloor === true);
			const bash = createBashTool(
				{ "bash.patterns": [] },
				{ shell: `/bin/${dialect}`, env: { PATH: "/usr/bin:/bin" } },
			);
			const decision = await bash.approval({ command });
			if (needsFloor === true) {
				expect(decision).toMatchObject({ policy: "prompt", reason: floor });
			} else if (needsFloor === "exec") {
				expect(decision).toBe("exec");
			} else {
				// Other policies (such as binding yq) may still require approval.
				expect(typeof decision === "string" ? undefined : decision.reason).not.toBe(floor);
			}
		}
	});

	it("reports a nonexistent executable even if a literal allow rule matches", async () => {
		const bash = createBashTool({
			"bash.patterns": [{ match: "omp-nonexistent-test-program get", approval: "allow" }],
		}, { shell: "/bin/sh", env: { PATH: "/usr/bin:/bin" } });
		expect(await resolveApproval(bash, { command: "omp-nonexistent-test-program get" }, "yolo")).toMatchObject({
			policy: "deny", reason: expect.stringContaining("`omp-nonexistent-test-program` is not a command"),
		});
	});

	it("requires what an allow actually launches regardless of the PDP callback path", async () => {
		const bash = createBashTool({}, { shell: "/bin/sh", env: { PATH: "/usr/bin:/bin" } });
		const remote = spyOn(bashPdp, "evaluateBashApprovalViaPdp").mockResolvedValue({ kind: "allow" });
		try {
			for (const command of ["omp-nonexistent-test-program get", "printf ready; omp-nonexistent-test-program get",
				"printf '%s' \"$(omp-nonexistent-test-program get)\""]) {
				expect(await resolveApproval(bash, { command }, "yolo"), command).toMatchObject({
					policy: "deny", reason: expect.stringContaining("`omp-nonexistent-test-program` is not a command"),
				});
			}
			for (const command of ["uname -s", "printf '%s' \"$(uname -s)\"", "printf ready"]) {
				expect((await resolveApproval(bash, { command }, "yolo")).policy, command).toBe("allow");
			}
		} finally {
			remote.mockRestore();
		}
	});

	it("does not let a policy permit override inline Python's mode or executable binding", async () => {
		const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-python-approval-")));
		try {
			const env = approvalFixtureEnv(home, "python3", "other-python");
			env.PATH = `${home}/.nix-profile/bin${path.delimiter}/usr/bin${path.delimiter}/bin`;
			const tool = createBashTool({}, { cwd: home, env });
			const inline = "python3 -c 'import sys'";
			const remote = spyOn(bashPdp, "evaluateBashApprovalViaPdp").mockResolvedValue({ kind: "allow" });
			try {
				const commands = [inline, `cd ${home} && ${inline}`];
				const restricted = createBashTool(
					{ "bash.patterns": [{ match: "python3 *", approval: "prompt" }] }, { cwd: home, env },
				);
				for (const command of commands) {
					expect((await resolveApproval(tool, { command }, "yolo")).policy, command).toBe("allow");
					expect((await resolveApproval(tool, { command }, "always-ask")).policy, command).toBe("prompt");
					expect((await resolveApproval(restricted, { command }, "yolo")).policy, command).toBe("prompt");
				}
				remote.mockImplementation(async ({ resolution }) => {
					resolution?.onExecutable("python3", path.join(home, ".nix-profile", "bin", "other-python"));
					return { kind: "allow" };
				});
				for (const command of commands) {
					expect(await resolveApproval(tool, { command }, "yolo"), command).toMatchObject({
						policy: "prompt", reason: "The shell could not bind every invocation to a trusted executable",
					});
				}
			} finally {
				remote.mockRestore();
			}
		} finally {
			fs.rmSync(home, { recursive: true, force: true });
		}
	});

	it("uses uv run's immediate child without treating option values or child arguments as executables", async () => {
		const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-uv-approval-")));
		try {
			const env = approvalFixtureEnv(home, "uv");
			env.PATH = `${home}/.nix-profile/bin${path.delimiter}/usr/bin${path.delimiter}/bin`;
			const tool = createBashTool({}, { cwd: home, env });
			for (const [launch, policy] of [
				["uv run -- echo python -c x", "allow"],
				["uv --project run echo hi", "allow"],
				["uv --project run echo python -c fixture", "allow"],
				["uv run --with python echo -c x", "allow"],
				["uv --project python run --with=python -- echo python -c x", "allow"],
				["uv run -qwecho echo python -c x", "allow"],
				["uv run python -c x", "prompt"],
				["uv run -- python -c x", "prompt"],
				["uv run --with foo python -c x", "prompt"],
				["uv --offline run --with=foo -- python -c x", "prompt"],
				["uv run --unknown echo x", "prompt"],
				["uv --unknown run echo x", "prompt"],
				['uv run --with "$package" echo x', "prompt"],
			] as const) {
				for (const command of [launch, `cd ${home} && ${launch}`]) {
					expect((await resolveApproval(tool, { command }, "yolo")).policy, command).toBe(policy);
				}
			}
		} finally {
			fs.rmSync(home, { recursive: true, force: true });
		}
	});

	it("binds static launches after cd without accepting dynamic or relative lookups", async () => {
		const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-cd-approval-")));
		try {
			const env = approvalFixtureEnv(home, "bun", "fm-durable-python", "uv");
			env.PATH = `${home}/.nix-profile/bin${path.delimiter}/usr/bin${path.delimiter}/bin`;
			const untrusted = path.join(home, "bun");
			fs.writeFileSync(untrusted, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
			const child = "bun test test/tools/approval.test.ts";
			const tool = createBashTool({}, { cwd: home, env });
			const cd = `cd ${home}`;
			const git = `git -C ${home} status --short --branch 2>&1 || true`;
			const python = `${home}/.nix-profile/bin/fm-durable-python`;
			for (const [prefix, launch] of [
				[cd, child],
				[git, `${python} --version`],
				[cd, `timeout 35 ${child}`],
				[cd, `timeout -s TERM --kill-after=1s 35 ${child}`],
				[cd, `timeout -vsTERM -k1 --foreground -- 35 ${child}`],
				[`mkdir -p ${home}/scratch; ${cd}`, `env HOME=${home}/scratch TMPDIR=${home} ${child}`],
				[cd, `env -i ${home}/.nix-profile/bin/${child}`],
				[cd, `env PATH=${env.PATH} ${child}`],
			]) {
				for (const command of [prefix, launch, `${prefix} && ${launch}`]) {
					expect((await resolveApproval(tool, { command }, "yolo")).policy, command).toBe("allow");
					expect((await resolveApproval(tool, { command }, "always-ask")).policy, command).toBe("prompt");
				}
			}
			for (const launch of [`timeout 35 ${child}`, `env HOME=${home} ${child}`]) {
				for (const approval of ["prompt", "allow"]) {
					const configured = createBashTool({ "bash.patterns": [{ match: launch, approval }] }, { cwd: home, env });
					for (const command of [launch, `${cd} && ${launch}`]) {
						expect((await resolveApproval(configured, { command }, "yolo")).policy, command).toBe("prompt");
					}
				}
			}
			const inline = `${python} -c "import psycopg; print(psycopg.__version__)"`;
			for (const command of [inline, `${git}\n${inline}`, `${cd} && ${inline}`]) {
				expect((await resolveApproval(tool, { command }, "yolo")).policy, command).toBe("allow");
				expect((await resolveApproval(tool, { command }, "always-ask")).policy, command).toBe("prompt");
			}
			for (const prefix of ["", `${cd} && `]) {
				const command = `${prefix}uv run python -c 'import sys'`;
				expect((await resolveApproval(tool, { command }, "yolo")).policy, command).toBe("prompt");
			}
			expect((await resolveApproval(tool, { command: `${git}\n${untrusted} --version` }, "yolo")).policy).toBe("prompt");
			for (const launch of [
				"./.nix-profile/bin/bun --version",
				"timeout 35 ./.nix-profile/bin/bun --version",
				"timeout 35 sh -c 'printf hello'",
				'timeout 35 "$program" --version',
				"timeout 35 eval 'printf hello'",
				"timeout 35 nohup bun --version",
				"timeout 35 command -p bun --version",
				"timeout 35 exec -a spoof bun --version",
				"timeout 35 time bun --version",
				"timeout 35 timeout 5 bun --version",
				"timeout 35 sudo bun --version",
				`timeout 35 env HOME=${home} bun --version`,
				"timeout 35 /usr/bin/git branch -D main",
				`PATH=${home} timeout 35 ${child}`,
				`env PATH=${home} ${child}`,
				`env ${untrusted} --version`,
				'env -S "bun --version"',
				`env -C ${home} ${child}`,
				"env git --version",
				"env /usr/bin/git branch -D main",
				`env -u PATH ${child}`,
				`env -i ${child}`,
				`env PATH="$other" ${child}`,
				'env "$program" --version',
				"env b?n --version",
				"env ./.nix-profile/bin/bun --version",
			]) {
				const command = `${cd} && ${launch}`;
				expect((await resolveApproval(tool, { command }, "yolo")).policy, command).toBe("prompt");
			}
			const relativePath = createBashTool({}, { cwd: home, env: { ...env, PATH: `.nix-profile/bin${path.delimiter}${env.PATH}` } });
			expect((await resolveApproval(relativePath, { command: `${cd} && ${child}` }, "yolo")).policy).toBe("prompt");
		} finally {
			fs.rmSync(home, { recursive: true, force: true });
		}
	});

	it("requires a bound launch for standalone timeout and inline shells even in yolo", async () => {
		const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-launch-fallback-")));
		try {
			const env = approvalFixtureEnv(home, "bun", "python3", "fm-durable-python");
			fs.writeFileSync(path.join(home, "python3"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
			env.PATH = `${home}/.nix-profile/bin${path.delimiter}/usr/bin${path.delimiter}/bin`;
			const allow = (match: string) => ({ match, approval: "allow" });
			const rules = ["bun *", "nohup *", "exec *", "sudo *", "bash *", "sh *", "zsh *", "dash *", "python3 *"].map(allow);
			const normal = createBashTool({ "bash.patterns": rules }, { cwd: home, env });
			const permissive = createBashTool({ "bash.patterns": [...rules, allow("timeout *")] }, { cwd: home, env });
			for (const tool of [normal, permissive]) {
				for (const launch of [
					"timeout 35 nohup bun --version",
					"timeout 35 exec -a spoof bun --version",
					"timeout 35 sudo bun --version",
					"timeout 35 timeout 5 bun --version",
					"command -- timeout 35 nohup bun --version",
					"command -p -- timeout 35 nohup bun --version",
					'timeout 35 nohup command python3 -c "print(1)"',
					'nohup env PATH=/tmp python3 -c "print(1)"',
					'./python3 -c "print(1)"',
					'bash -c "echo hi"',
					'sh -c "ls"',
					"zsh -lc 'echo hi'",
					"dash -c 'echo hi'",
					"command -- /bin/sh -c 'echo hi'",
					"command -p -- sh -c 'echo hi'",
					`sh "$mode" 'echo hi'`,
				]) {
					for (const command of [launch, `cd ${home} && ${launch}`]) {
						expect(await resolveApproval(tool, { command }, "yolo"), command).toMatchObject({
							policy: "prompt", source: "tool",
						});
					}
				}
			}
			for (const launch of [
				'python3 -c "print(1)"',
				`${home}/.nix-profile/bin/fm-durable-python -c "import sys"`,
				"timeout 35 bun --version",
			]) {
				for (const command of [launch, `cd ${home} && ${launch}`]) {
					expect(await resolveApproval(normal, { command }, "yolo"), command).toMatchObject({
						policy: "allow", tier: "exec",
					});
				}
			}
			for (const command of ["timeout --help", "command -v timeout"]) {
				expect((await resolveApproval(normal, { command }, "yolo")).policy, command).toBe("allow");
			}
		} finally {
			fs.rmSync(home, { recursive: true, force: true });
		}
	});

	it("does not use the unbound yolo fallback for rejected prefixes or wrapped shells and timeouts", async () => {
		const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-dispatch-fallback-")));
		try {
			const env = approvalFixtureEnv(home, "bun", "python3");
			env.PATH = `${home}/.nix-profile/bin${path.delimiter}/usr/bin${path.delimiter}/bin`;
			const tool = createBashTool({ "bash.patterns": [] }, { cwd: home, env });
			for (const command of [
				'command "$flag" sh -c "echo hi"',
				'command -x sh -c "echo hi"',
				'command "$flag" python3 -c "print(1)"',
				'command "$flag" timeout 35 nohup bun --version',
				'command -pv sh -c "echo hi"',
				'command -p -- command -p sh -c "echo hi"',
				'command -- -- sh -c "echo hi"',
				'builtin -- "$flag" sh -c "echo hi"',
				'nohup sh -c "echo hi"',
				'exec sh -c "echo hi"',
				'env sh -c "echo hi"',
				"env timeout 35 nohup bun --version",
				"nohup timeout 35 sudo bun --version",
				"nohup timeout 35 nohup bun --version",
				"nohup timeout 35 bun --version",
				'exec bash -c "echo hi"',
				'env FOO=1 sh -c "echo hi"',
				'nice bash -c "echo hi"',
				'time sh -c "echo hi"',
				'stdbuf -o0 bash -c "echo hi"',
				'env -S "sh -c true"',
			]) {
				expect(await resolveApproval(tool, { command }, "yolo"), command).toMatchObject({
					policy: "prompt", source: "tool",
				});
			}
			for (const command of [
				"timeout 35 bun --version",
				"command -- -- timeout 35 bun --version",
				`env HOME=${home} bun --version`,
				'python3 -c "print(1)"',
				"command -v sh",
			]) {
				expect((await resolveApproval(tool, { command }, "yolo")).policy, command).toBe("allow");
			}
		} finally {
			fs.rmSync(home, { recursive: true, force: true });
		}
	});

	it.each(["env uname -s", "/usr/bin/env uname -s", "xargs uname", "find . -exec uname \\;", "sh -c 'uname -s'"])(
		"prompts before crossing a second resolution boundary: %s",
		async command => {
			const bash = createBashTool();
			const remote = spyOn(bashPdp, "evaluateBashApprovalViaPdp").mockResolvedValue({ kind: "allow" });
			try {
				expect((await resolveApproval(bash, { command }, "yolo")).policy).toBe("prompt");
			} finally {
				remote.mockRestore();
			}
		},
	);

	describe("worktree clone approval", () => {
		const command = "git -C /tmp/omp-review.git worktree add --detach /tmp/omp-fixture-branch 62451f15fe8994ad677441ab33a8fcc5895012ac";
		const rules = [{ match: "git -C * worktree add *", approval: "allow" }];
		const cliEntry = fs.realpathSync(path.join(import.meta.dir, "../../src/cli.ts"));

		it.each(["yolo", "always-ask"] as const)("preserves the original allow in %s with clone enabled or disabled", async mode => {
			const host = spyOn(ompUtils, "workerHostEntry").mockReturnValue(cliEntry);
			try {
				for (const clone of [false, true]) {
					const bash = createBashTool({ "bash.patterns": rules, "worktree.clone": clone });
					expect(await resolveApproval(bash, { command }, mode)).toMatchObject({ policy: "allow", source: "tool" });
				}
			} finally {
				host.mockRestore();
			}
		});

		it("preserves original path and mixed-script prompts with clone enabled", async () => {
			const host = spyOn(ompUtils, "workerHostEntry").mockReturnValue(cliEntry);
			try {
				const bash = createBashTool({
					"bash.patterns": [
						{ match: "git -C * worktree add */tmp/omp-protected-tree*", approval: "prompt" },
						...rules,
						{ match: "gh pr merge *", approval: "prompt" },
					],
					"worktree.clone": true,
				});
				for (const input of [
					command.replace("/tmp/omp-fixture-branch", "/tmp/omp-protected-tree"),
					`${command} && gh pr merge 1`,
				]) {
					expect(await resolveApproval(bash, { command: input }, "yolo")).toMatchObject({
						policy: "prompt",
						reason: expect.stringContaining("bash pattern"),
					});
				}
			} finally {
				host.mockRestore();
			}
		});

		it.each([false, true])("prompts on an alternate entry (only the planned rewrite: %s)", async planOnly => {
			const host = spyOn(ompUtils, "workerHostEntry").mockReturnValue(cliEntry);
			const launcher = spyOn(workerClient, "resolveCliEntryCmd");
			const alternate = [process.execPath, import.meta.path];
			if (planOnly) launcher.mockReturnValueOnce(alternate);
			else launcher.mockReturnValue(alternate);
			try {
				const bash = createBashTool({ "bash.patterns": rules, "worktree.clone": true });
				expect(await resolveApproval(bash, { command }, "yolo")).toMatchObject({
					policy: "prompt",
					reason: expect.stringContaining("rewrite"),
				});
			} finally {
				launcher.mockRestore();
				host.mockRestore();
			}
		});
	});

	it("requires explicit approval for standard-PATH dispatch even in yolo", async () => {
		const command = "command -p printf hello";
		const guarded = createBashTool({ "bash.patterns": [{ match: "command *", approval: "allow" }] });
		expect((await resolveApproval(guarded, { command }, "yolo")).policy).toBe("prompt");
		const fallback = createBashTool({ "bash.patterns": [] });
		expect((await resolveApproval(fallback, { command }, "yolo")).policy).toBe("prompt");
		expect((await resolveApproval(fallback, { command: "command -- printf hello" }, "yolo")).policy).toBe("allow");
	});

	it("preserves deny precedence over semantic mutation guards", async () => {
		const bash = createBashTool({
			"bash.patterns": [...allowAll, { match: "gh * PATCH *", approval: "deny" }],
		});
		expect((await resolveApproval(bash, { command: "gh api -X PATCH repos/example/example" }, "yolo")).policy).toBe("deny");
	});

	it("does not false-positive on shell variable destinations (extension immutability enforced at OS/Nix layer)", async () => {
		const bash = createBashTool({ "bash.patterns": allowAll }, { cwd: "/tmp" });
		expect(
			(await resolveApproval(bash, { command: 'set -euo pipefail\nBACKUP_DIR="/tmp/b"\nmkdir -p "$BACKUP_DIR"' }, "yolo")).policy,
		).toBe("allow");
	});
	it("allows git worktree list, prune, and add even with variable paths, while still prompting worktree remove", async () => {
		const bash = createBashTool({ "bash.patterns": allowAll }, { cwd: "/tmp" });
		expect((await resolveApproval(bash, { command: 'git -C "$r" worktree list --porcelain' }, "yolo")).policy).toBe("allow");
		expect((await resolveApproval(bash, { command: 'git -C "$REPO" worktree prune' }, "yolo")).policy).toBe("allow");
		expect(
			(await resolveApproval(bash, { command: 'git -C /tmp/repo worktree add -b feat/x "$WT" origin/kstage' }, "yolo")).policy,
		).toBe("allow");
		expect((await resolveApproval(bash, { command: 'git -C "$r" worktree remove foo' }, "yolo")).policy).toBe("prompt");
	});
	it("does not take a push ref from a different command unit", async () => {
		await withGitRepo(async (repo, git) => {
			const feature = "da/work-task-unblock";
			git(["branch", feature]);
			const bash = createBashTool(
				{
					"bash.allowCompoundCommands": true,
					"bash.patterns": [{ match: "git -C * push * HEAD", approval: "prompt" }],
				},
				{ cwd: repo },
			);
			const push = `git -C ${repo} push origin`;
			const read = `git -C ${repo} rev-parse HEAD`;
			for (const separator of [" && ", " || ", " | ", "; ", "\n"]) {
				const command = `${push} ${feature}${separator}${read}`;
				expect((await resolveApproval(bash, { command }, "yolo")).policy, command).toBe("allow");
			}
			for (const command of [
				`${push} HEAD`,
				`${push} HEAD:main`,
				`${push} main && ${read}`,
				`${read} && ${push} HEAD`,
			]) {
				expect((await resolveApproval(bash, { command }, "yolo")).policy, command).toBe("prompt");
			}
		});
	});

	it("keeps full-line denies and prompts that name a shell operator", async () => {
		for (const operator of ["&&", "||", "|", ";", "&"]) {
			const bash = createBashTool({
				"bash.allowCompoundCommands": true,
				"bash.patterns": [{ match: `echo * ${operator} printf *`, approval: "prompt" }],
			});
			const command = `echo start ${operator} printf done`;
			expect((await resolveApproval(bash, { command }, "yolo")).policy, operator).toBe("prompt");
		}
		const bash = createBashTool({
			"bash.allowCompoundCommands": true,
			"bash.patterns": [{ match: "echo * done", approval: "deny" }],
		});
		expect((await resolveApproval(bash, { command: "echo start && printf done" }, "yolo")).policy).toBe("deny");
	});

	it("allows safe feature push in multiline && \\ chain with $() under git push * rule", async () => {
		await withGitRepo(async cwd => {
			const bash = createBashTool({ "bash.patterns": [{ match: "git push *", approval: "prompt" }] }, { cwd: "/tmp" });
			const cmd = `W=${cwd} && cd "$W" && \\\necho ok && \\\ngit push -u origin feature/topic && \\\nPR=$(echo ok)`;
			expect((await resolveApproval(bash, { command: cmd }, "yolo")).policy).toBe("allow");
		});
	});
	it("clears the broad push prompt only for proven feature pushes with output filters", async () => {
		await withGitRepo(async (cwd, git) => {
			git(["branch", "feat"]);
			const bash = createBashTool({ "bash.patterns": [{ match: "git push *", approval: "prompt" }] }, { cwd });
			const push = "git push -q -u origin feat";
			for (const [command, policy] of [
				[push, "allow"],
				[`${push} 2>&1 | tail -n 1`, "allow"],
				[`cd ${cwd} && ${push} 2>&1 | tail -n 1`, "allow"],
				[`BRANCH=feat && git push origin "$BRANCH" 2>&1 | head -n 1 | wc -l`, "allow"],
				[`${push} | grep -E '^https'`, "allow"],
				[`cd ${cwd} && ${push} | grep -E '^https'`, "allow"],
				[`${push} >&2 | cat | cut -c 1 | tr a-z A-Z | sort -u | uniq -c`, "allow"],
				[`${push} 2>&1 | tee out.txt`, "prompt"],
				[`${push} 2>&1 | sh`, "prompt"],
				[`${push} 2>&1 | xargs echo`, "prompt"],
				[`${push} > out.txt | tail -n 1`, "prompt"],
				[`${push} 2>&1 | tail -n 1 > out.txt`, "prompt"],
				[`${push} 2>&1 | (tail -n 1)`, "prompt"],
				[`${push} 2>&1 | tail -n "$(echo 1)"`, "prompt"],
				[`${push} 2>&1 | tail -nf 1`, "prompt"],
				[`${push} 2>&1 | tail -10f`, "prompt"],
				[`${push} 2>&1 | tail --follow=name`, "prompt"],
				[`${push} 2>&1 | grep -Er '^https'`, "prompt"],
				[`${push} 2>&1 | grep '^https' file.txt`, "prompt"],
				[`${push} 2>&1 | sort --output=out.txt`, "prompt"],
				[`${push} 2>&1 | sort -o out.txt`, "prompt"],
				[`${push} 2>&1 | uniq - out.txt`, "prompt"],
				["git push -q -u origin main 2>&1 | tail -n 1", "prompt"],
			] as const) {
				expect((await resolveApproval(bash, { command }, "yolo")).policy, command).toBe(policy);
			}
		});
	});
	it("uses only a preceding quoted literal to resolve Git read and cleanup operands", async () => {
		await withGitRepo(async repo => {
			const read = createBashTool({
				"bash.patterns": [
					{ match: "git -C *", approval: "prompt" },
					{ match: "git --git-dir *", approval: "prompt" },
				],
			}, { cwd: "/tmp" });
			for (const [args, policy] of [
				['-C "$r" rev-parse HEAD', "allow"],
				['-C "${r}" status --short', "allow"],
				['-C $r rev-parse HEAD', "prompt"],
				['--git-dir "$r" rev-parse HEAD', "prompt"],
			] as const) {
				const command = `r=${repo}; git ${args}`;
				expect((await resolveApproval(read, { command }, "yolo")).policy, command).toBe(policy);
			}
			const cleanup = createBashTool(
				{ "bash.patterns": allowAll },
				{ cwd: "/tmp", env: approvalFixtureEnv(repo, "trash") },
			);
			const preamble = "set -e; trash /tmp/review-scratch-a; trash /tmp/review-scratch-b;";
			for (const [binding, policy] of [
				[`r=${repo}`, "allow"],
				[`false && r=${repo}`, "prompt"],
				[`r=${repo}; r=/tmp`, "prompt"],
			] as const) {
				const command = `${preamble} ${binding}; git -C "$r" worktree prune; git -C "$r" branch -d da/a da/b`;
				expect((await resolveApproval(cleanup, { command }, "yolo")).policy, command).toBe(policy);
			}
		});
	});

	it("proves the fixed repository but not the generated worktree path in a scratch replay", async () => {
		await withGitRepo(async repo => {
			const command = [
				`set -u; T=${repo}; S=$(mktemp -d /tmp/omp-literal-live.XXXXXX); live=a904ab1bf95bb48a24dcb537d44d1f728bdf531d`,
				`printf 'scratch=%s\\n' "$S"`,
				'git -C "$T" worktree add -q --detach "$S" "$live" || exit',
				'if git -C "$S" cherry-pick 220e3d4f5f 4360fdcac1a3f0d86064f97dd413d7866fea6a3e ' +
					'4d4100d181c35f9103cb11a93f2fa3d947070b34 540a7ad88274bcf49004932a55a905db18122e8b 78f30c4909; ' +
					`then printf 'scratch-head='; git -C "$S" rev-parse HEAD; ` +
					'else git -C "$S" diff --name-only --diff-filter=U; git -C "$S" cherry-pick --abort; ' +
					'git -C "$T" worktree remove "$S"; exit 1; fi',
				'git -C "$T" worktree remove "$S"',
			].join("; ");
			const directory = { directory: "/tmp", sawSymlink: false, uncertain: false };
			const { units } = extractCommandUnits(command, analyzeBashApproval(command, "bash"), directory);
			const removal = units.at(-1);
			expect(removal?.argv).toEqual(["git", "-C", repo, "worktree", "remove", "$S"]);
			expect(removal?.unknown).toEqual([5]);
			const bash = createBashTool({ "bash.patterns": allowAll }, { cwd: "/tmp" });
			expect((await resolveApproval(bash, { command }, "yolo")).policy).toBe("prompt");
		});
	});

	it("preserves a filtered push proof across semicolon-separated commands", async () => {
		await withGitRepo(async (repo, git) => {
			git(["branch", "feat"]);
			const env = approvalFixtureEnv(repo, "gh");
			const bash = createBashTool({ "bash.patterns": [{ match: "git -* push *", approval: "prompt" }] }, { cwd: "/tmp", env });
			const push = 'git -C "$W" push -q origin feat';
			const loop = `for i in $(seq 1 3); do n=$(gh api repos/example/example/actions/runs --jq '.total_count'); [ "$n" -gt 0 ] && break; sleep 20; done; echo "runs=$n"`;
			for (const [command, policy] of [
				[`git -C ${repo} push -q origin feat 2>&1 | tail -n 1; echo done`, "allow"],
				[`W=${repo}; ${push} 2>&1 | tail -n 1`, "allow"],
				[`W=${repo}; git -C $W push -q origin feat 2>&1 | tail -n 1`, "prompt"],
				[`echo ready; W=${repo}; ${push} 2>&1 | tail -n 1`, "allow"],
				[`false && W=${repo}; ${push} 2>&1 | tail -n 1`, "prompt"],
				[`${push} 2>&1 | tail -n 1; W=${repo}; echo done`, "prompt"],
				[`if false; then echo ready; W=${repo}; echo ready; fi; ${push} 2>&1 | tail -n 1`, "prompt"],
				[`echo ready; W=$(pwd); ${push} 2>&1 | tail -n 1`, "prompt"],
				[`echo ready; W=${repo}; W=/tmp; ${push} 2>&1 | tail -n 1`, "prompt"],
				[`echo ready; W=${repo}; export W=/tmp; ${push} 2>&1 | tail -n 1`, "prompt"],
				[`echo ready; W=${repo}; read W; ${push} 2>&1 | tail -n 1`, "prompt"],
				[`echo ready; W=${repo}; printf 'counter %n' W; ${push} 2>&1 | tail -n 1`, "prompt"],
				[`echo ready; W=${repo}; printf "$format" W; ${push} 2>&1 | tail -n 1`, "prompt"],
				[`echo ready; W=${repo}; eval :; ${push} 2>&1 | tail -n 1`, "prompt"],
				[`echo ready; W=${repo}; source /dev/null; ${push} 2>&1 | tail -n 1`, "prompt"],
				[`W=${repo}; ${push} 2>&1 | tail -n 1; ${loop}`, "allow"],
				[`W=${repo}; echo ready; ${push} 2>&1 | tail -n 1; echo done`, "allow"],
				[`W=${repo} && echo ready && ${push} 2>&1 | tail -n 1`, "allow"],
				[`PATH=/usr/bin:/bin; git -C ${repo} push -q origin feat 2>&1 | tail -n 1`, "prompt"],
				[`export PATH=/usr/bin:/bin; git -C ${repo} push -q origin feat 2>&1 | tail -n 1`, "prompt"],
				[`PATH=/usr/bin:/bin git -C ${repo} push -q origin feat 2>&1 | tail -n 1`, "prompt"],
				[`GIT_EXEC_PATH=/usr/libexec/git-core && git -C ${repo} push -q origin feat 2>&1 | tail -n 1`, "prompt"],
				[`alias diagnostic=true; git -C ${repo} push -q origin feat 2>&1 | tail -n 1`, "prompt"],
				[`W=${repo}; ${push} 2>&1 | tail -n 1; echo 'rm -rf /'`, "allow"],
				[`W=${repo}; ${push} 2>&1 | tail -n 1; r\\m -rf '/'`, "deny"],
				[`W=${repo}; ${push} 2>&1 | tail -n 1; gh api -X POST repos/example/example`, "prompt"],
				[`W=${repo}; ${push} 2>&1 | tail -n 1 | tee out.txt; echo done`, "prompt"],
				[`W=${repo}; ${push} 2>&1 | tail -n 1 > out.txt; echo done`, "prompt"],
				[`W=${repo}; echo $(echo start; ${push} 2>&1 | tail -n 1; echo done)`, "prompt"],
			] as const) {
				expect((await resolveApproval(bash, { command }, "yolo")).policy, command).toBe(policy);
			}
			const denyApi = createBashTool(
				{ "bash.patterns": [{ match: "git -* push *", approval: "prompt" }, { match: "gh api *", approval: "deny" }] },
				{ cwd: "/tmp", env },
			);
			const command = `W=${repo}; ${push} 2>&1 | tail -n 1; ${loop}`;
			expect((await resolveApproval(denyApi, { command }, "yolo")).policy).toBe("deny");
		});
	});
	it("keeps the worktree cwd through external commands before a feature push", async () => {
		await withGitRepo(async repo => {
			const bash = createBashTool({ "bash.patterns": [{ match: "git push *", approval: "prompt" }] }, { cwd: "/tmp" });
			const prelude = [
				`WT=${repo}`,
				'cd "$WT"',
				"git cherry-pick 1234567 2345678 3456789",
				"uname -s",
				"test -d .",
			];
			const push = "git push -u origin feature/topic";
			const create = 'gh pr create --repo example/project --base kstage --head feature/topic --title "Test" --body "Test"';
			for (const [flags, intervening, policy] of [
				["set -e", [], "allow"],
				["set -e -o pipefail", [], "allow"],
				["set -e", ["export WT=/tmp"], "prompt"],
				["set -e", ["eval :"], "prompt"],
				["set -e", ["source /dev/null"], "prompt"],
				["set -e", ["pushd /tmp"], "prompt"],
				["set -e", ['cd /tmp || cd "$WT"'], "prompt"],
			] as const) {
				const command = [flags, ...prelude, ...intervening, push, create].join("\n");
				expect((await resolveApproval(bash, { command }, "yolo")).policy, [flags, ...intervening].join("; ")).toBe(policy);
			}
			const repoScript = [...prelude, "./.github/scripts/no-platform-refs.sh", push].join("\n");
			expect((await resolveApproval(bash, { command: repoScript }, "yolo")).policy).toBe("prompt");
		});
	});
	it("preserves cwd across redirected commands only on paths where cd succeeded", async () => {
		await withGitRepo(async repo => {
			const bash = createBashTool({ "bash.patterns": [{ match: "git push *", approval: "prompt" }] }, { cwd: "/tmp" });
			const publish = 'git add a b && git commit -q -m "x" && git push -u origin feature/topic 2>&1 | tail -n 2';
			for (const [setup, policy] of [
				[`cd ${repo} && ls .github 2>/dev/null &&`, "allow"],
				[`set -e; cd ${repo}; ls .github 2>/dev/null;`, "allow"],
				[`cd ${repo} && ls .github 2>&1 &&`, "allow"],
				[`cd ${repo} && ls .github 2>/dev/null;`, "prompt"],
				[`set -e; cd ${repo}/file.txt && ls .github 2>/dev/null;`, "prompt"],
			] as const) {
				expect((await resolveApproval(bash, { command: `${setup} ${publish}` }, "yolo")).policy, setup).toBe(policy);
			}
		});
	});
	it("requires proof of the cwd after a shell list that can continue after cd fails", async () => {
		await withGitRepo(async repo => {
			const patterns = { "bash.patterns": [{ match: "git push *", approval: "prompt" }] };
			const bash = createBashTool(patterns, { cwd: repo });
			const unmatched = createBashTool({ "bash.patterns": [{ match: "echo *", approval: "prompt" }] });
			const push = "git push -u origin feature/topic";
			const missing = path.join(repo, "not-a-directory");
			for (const setup of [
				`cd ${missing} && false;`,
				`cd ${repo} && true;`,
				`cd ${repo} || true;`,
				`cd ${repo};`,
			]) {
				const command = `${setup} ${push}`;
				expect((await resolveApproval(bash, { command }, "yolo")).policy, setup).toBe("prompt");
				expect((await resolveApproval(unmatched, { command }, "yolo")).policy, setup).toBe("prompt");
			}
			for (const setup of [`set -e; cd ${repo};`, `cd ${repo} &&`]) {
				expect((await resolveApproval(bash, { command: `${setup} ${push}` }, "yolo")).policy, setup).toBe("allow");
			}
		});
	});
	it("proves scratch-worktree paths across loops, substitutions, and directory changes", async () => {
		await withGitRepo(async repo => {
			const bash = createBashTool({ "bash.patterns": allowAll }, { cwd: "/tmp" });
			const preamble = `R=${repo}; L=${repo}; S=${repo}/scratch;`;
			const run =
				'git -C "$R" fetch -q origin; git -C "$R" worktree add -q --detach "$S" HEAD; ' +
				"for d in . packages/coding-agent; do [ -e $S/$d/node_modules ] || ln -s $L/$d/node_modules $S/$d/node_modules; done; " +
				"G=viewer.generated.json; [ -e $S/$G ] || cp $L/$G $S/$G; " +
				`cd "$S/packages/coding-agent" && ls test/*.test.ts 2>&1 | grep -E 'pass|fail'; ` +
				"cd /; for d in . packages/coding-agent; do [ -L $S/$d/node_modules ] && unlink $S/$d/node_modules; done; " +
				'git -C "$R" worktree remove "$S" 2>&1 | tail -1; echo cleaned';
			const wrapped = run.replace("ls test/*.test.ts", "timeout 20 ls test/*.test.ts");
			for (const [command, policy] of [
				[`${preamble} ${run}`, "allow"],
				[`${preamble} ${wrapped}`, "prompt"],
				[`${preamble} ${run}; R=${repo}`, "prompt"],
				[`${preamble} ${run}; for R in example; do echo ready; done`, "prompt"],
				[`${preamble} ${run}; eval :`, "prompt"],
				[`${preamble} ${run}; source /dev/null`, "prompt"],
				[`${preamble} ${run}; diagnostic() { :; }`, "prompt"],
				[`${preamble} ${run}; read R`, "prompt"],
				[`${preamble} ${run}; export R`, "prompt"],
				[`${preamble} ${run}; printf -v R %s ready`, "prompt"],
				[`${preamble} ${run}; read NOTE`, "allow"],
			] as const) {
				expect((await resolveApproval(bash, { command }, "yolo")).policy, command).toBe(policy);
			}
		});
	});
	it("does not substitute values for directory variables that the shell manages", async () => {
		await withGitRepo(async repo => {
			const bash = createBashTool({ "bash.patterns": allowAll }, { cwd: "/tmp" });
			for (const variable of ["PWD", "OLDPWD"]) {
				const command = `${variable}=${repo}; cd /; git -C "$${variable}" worktree remove /tmp/scratch`;
				expect((await resolveApproval(bash, { command }, "yolo")).policy, variable).toBe("prompt");
			}
		});
	});
	it("keeps an absolute Git -C independent of an unproven shell cwd", async () => {
		await withGitRepo(async repo => {
			const bash = createBashTool({ "bash.patterns": allowAll }, { cwd: "/tmp" });
			const policy = async (directory: string) =>
				(await resolveApproval(bash, { command: `cd "$UNPROVEN"; git -C ${directory} worktree remove /tmp/scratch` }, "yolo"))
					.policy;
			expect(await policy(repo)).toBe("allow");
			expect(await policy(path.basename(repo))).toBe("prompt");
		});
	});
	it("allows read-only git config chained with non-git commands under git config * rule, while prompting writes", async () => {
		const bash = createBashTool({ "bash.patterns": [{ match: "git config *", approval: "prompt" }] }, { cwd: "/tmp" });
		expect((await resolveApproval(bash, { command: "printf 'tools\\n' && git config --get user.name" }, "yolo")).policy).toBe(
			"allow",
		);
		expect((await resolveApproval(bash, { command: "printf 'tools\\n' && git config user.name foo" }, "yolo")).policy).toBe(
			"prompt",
		);
	});
	it("allows non-force git worktree remove whose path contains -f under *-f* rule, while prompting real -f/--force", async () => {
		const bash = createBashTool(
			{ "bash.patterns": [{ match: "git -C * worktree remove *-f*", approval: "prompt" }] },
			{ cwd: "/tmp" },
		);
		expect(
			(await resolveApproval(
				bash,
				{ command: "git -C /tmp/repo worktree remove -- /tmp/.worktrees/memory-farm-hooks-five-homes" },
				"yolo",
			)).policy,
		).toBe("allow");
		expect(
			(await resolveApproval(bash, { command: "git -C /tmp/repo worktree remove -f /tmp/.worktrees/foo" }, "yolo")).policy,
		).toBe("prompt");
	});
	it("allows git -C <dir> push -u origin <feature> under git -* push * rule, while still prompting git -c push", async () => {
		await withGitRepo(async cwd => {
			const bash = createBashTool(
				{ "bash.patterns": [{ match: "git -* push *", approval: "prompt" }] },
				{ cwd },
			);
			expect((await resolveApproval(bash, { command: `git -C ${cwd} push -u origin feature/topic` }, "yolo")).policy).toBe(
				"allow",
			);
			expect(
				(await resolveApproval(bash, { command: "git -c user.name=x push -u origin feature/topic" }, "yolo")).policy,
			).toBe("prompt");
		});
	});
	it.each([
		["git -C", (repo: string) => `git -C ${repo} push`],
		["leading absolute cd", (repo: string) => `cd ${repo} && git push`],
		["leading relative cd", (repo: string) => `cd ${path.basename(repo)} && git push`],
	] as const)("preserves the feature push proof with output-only redirects and %s", async (_form, prefix) => {
		await withGitRepo(async (repo, git) => {
			for (const branch of ["main", "staging", "prod"]) git(["branch", branch]);
			git(["tag", "v1"]);
			git(["remote", "add", "other", "https://example.invalid/other.git"]);
			const bash = createBashTool(
				{
					"bash.patterns": [
						{ match: "git push *", approval: "prompt" },
						{ match: "git -* push *", approval: "prompt" },
					],
				},
				{ cwd: path.dirname(repo) },
			);
			const push = prefix(repo);
			const feature = "-u origin feature/topic";
			for (const redirect of ["", " 2>&1", " 1>&2", " >&2", " 2>/dev/null", " 2>/dev/null 1>&2"]) {
				const command = `${push} ${feature}${redirect}`;
				expect((await resolveApproval(bash, { command }, "yolo")).policy, command).toBe("allow");
			}
			for (const args of [
				"origin main",
				"origin staging",
				"origin prod",
				"--force origin feature/topic",
				"--no-verify origin feature/topic",
				"--tags origin",
				"origin refs/tags/v1",
				"origin :feature/topic",
				"--delete origin prod",
				"other feature/topic",
				"origin $BRANCH",
			]) {
				const command = `${push} ${args} 2>&1`;
				expect((await resolveApproval(bash, { command }, "yolo")).policy, command).toBe("prompt");
			}
			for (const redirect of ["2>push.log", ">&push.log", "2>&1 >push.log", "&>push.log"]) {
				const command = `${push} ${feature} ${redirect}`;
				expect((await resolveApproval(bash, { command }, "yolo")).policy, command).toBe("prompt");
			}
		});
	});
	it("preserves an independent prompt in a chain with a proven feature push", async () => {
		await withGitRepo(async repo => {
			for (const allowCompound of [false, true]) {
				const bash = createBashTool(
					{
						"bash.allowCompoundCommands": allowCompound,
						"bash.patterns": [
							{ match: "git push *", approval: "prompt" },
							{ match: "git -* push *", approval: "prompt" },
							{ match: "echo review", approval: "prompt" },
							{ match: "git push * --quiet", approval: "prompt" },
						],
					},
					{ cwd: path.dirname(repo) },
				);
				for (const [command, policy] of [
					[`git -C ${repo} push origin feature/topic 2>&1 && echo review`, "prompt"],
					[`cd ${repo} && git push origin feature/topic && echo review`, "prompt"],
					[`cd ${repo} && git push origin feature/topic 2>&1 && echo review`, "prompt"],
					[`echo review && git -C ${repo} push origin feature/topic 2>&1`, "prompt"],
					[`git -C ${repo} push origin feature/topic 2>&1 && git -C ${repo} log --grep push HEAD`, "prompt"],
					[`cd ${repo} && git push origin feature/topic --quiet 2>&1`, "prompt"],
					[`git -C ${repo} push origin feature/topic 2>&1 && echo "$(echo review)"`, "prompt"],
					[`git -C ${repo} push origin feature/topic 2>&1 && echo done`, "allow"],
				] as const) {
					expect((await resolveApproval(bash, { command }, "yolo")).policy, command).toBe(policy);
				}
				const command = `git -C ${repo} push origin feature/topic 2>&1 && echo done`;
				expect((await resolveApproval(bash, { command }, "always-ask")).policy).toBe("prompt");
			}
		});
	});
	it("exempts only the leading cd that proves the push's directory from the approval mode", async () => {
		await withGitRepo(async repo => {
			const bash = createBashTool(
				{
					"bash.patterns": [
						{ match: "git push *", approval: "prompt" },
						{ match: "git -* push *", approval: "prompt" },
					],
				},
				{ cwd: path.dirname(repo) },
			);
			const push = "push origin feature/topic 2>&1";
			for (const [command, strictPolicy] of [
				[`git -C ${repo} ${push} && cd ..`, "prompt"],
				[`cd ${repo} && git ${push} && cd ${repo}`, "prompt"],
				[`cd ${repo} && git -C ${repo} ${push}`, "prompt"],
				[`cd ${repo} && git ${push}`, "allow"],
				[`cd ${repo} && git -C . ${push}`, "allow"],
			] as const) {
				expect((await resolveApproval(bash, { command }, "always-ask")).policy, command).toBe(strictPolicy);
				expect((await resolveApproval(bash, { command }, "yolo")).policy, command).toBe("allow");
			}
		});
	});
	it("keeps assignment-only and redirect-only clauses subject to the approval mode", async () => {
		await withGitRepo(async repo => {
			const bash = createBashTool(
				{ "bash.patterns": [{ match: "git -* push *", approval: "prompt" }] },
				{ cwd: path.dirname(repo) },
			);
			const push = `git -C ${repo} push origin feature/topic`;
			for (const command of [
				`${push} 2>&1 && X=1`,
				`${push} 2>&1 && > f`,
				`${push} 2>&1 && >f`,
				`${push}; X=1`,
			]) {
				expect((await resolveApproval(bash, { command }, "always-ask")).policy, command).toBe("prompt");
				expect((await resolveApproval(bash, { command }, "yolo")).policy, command).toBe("allow");
			}
		});
	});
	it("does not infer a cwd from a non-leading, expanded, or non-conditional cd before an output-redirected push", async () => {
		await withGitRepo(async repo => {
			const bash = createBashTool(
				{ "bash.patterns": [{ match: "git push *", approval: "prompt" }] },
				{ cwd: path.dirname(repo) },
			);
			for (const setup of ["cd $VAR &&", `cd ${repo}* &&`, `cd ${repo};`, `true && cd ${repo} &&`]) {
				const command = `${setup} git push -u origin feature/topic 2>&1`;
				expect((await resolveApproval(bash, { command }, "yolo")).policy, command).toBe("prompt");
			}
		});
	});
	it.each(["yolo", "always-ask"] as const)("requires an exact same-branch lease in %s", async mode => {
		await withGitRepo(async (repo, git) => {
			const branch = "feature/topic";
			const ref = `refs/heads/${branch}`;
			const sha = git(["rev-parse", "HEAD"]);
			const tracked = `refs/remotes/origin/${branch}`;
			git(["update-ref", tracked, sha]);
			git(["branch", "feature/other"]);
			git(["tag", "v1"]);
			git(["remote", "add", "other", "https://example.invalid/other.git"]);
			const bash = createBashTool(
				{ "bash.patterns": [{ match: "git -* push *", approval: "prompt" }] },
				{ cwd: path.dirname(repo) },
			);
			for (const [args, policy] of [
				[`origin ${branch}`, "allow"],
				[`--force-with-lease=${branch}:${sha} origin ${branch}`, "prompt"],
				[`--force-with-lease=${branch}: origin ${branch}`, "prompt"],
				[`--force-with-lease=${ref}:${sha} origin ${branch}`, "allow"],
				[`--force-with-lease=${ref} origin ${branch}`, "prompt"],
				[`--force-with-lease=${ref}: origin ${branch}`, "prompt"],
				[`--force-with-lease=${ref}:${sha.slice(0, 7)} origin ${branch}`, "prompt"],
				[`origin ${branch}:${ref}`, "allow"],
				[`origin ${ref}:${ref}`, "allow"],
				[`--force-if-includes origin ${branch}`, "prompt"],
				[`--force-with-lease origin ${branch}`, "prompt"],
				[`--force-with-lease=${branch} origin ${branch}`, "prompt"],
				[`--force-if-includes --force-with-lease=${ref}:${sha} origin ${branch}`, "prompt"],
				[`--force-with-lease=refs/heads/feature/missing:${sha} origin feature/missing`, "prompt"],
				[`--force-with-lease=${ref}:${sha}a origin ${branch}`, "prompt"],
				[`--force-with-lease=refs/heads/feature/other:${sha} origin ${branch}`, "prompt"],
				[`--force-with-lease=refs/tags/${branch}:${sha} origin ${branch}`, "prompt"],
				[`--force-with-lease=refs/remotes/${branch}:${sha} origin ${branch}`, "prompt"],
				[`--force-with-lease=refs/heads/:${sha} origin ${branch}`, "prompt"],
				[`--force-with-lease=refs/heads/${ref}:${sha} origin ${branch}`, "prompt"],
				[`--force-with-lease=${ref}:HEAD~1 origin ${branch}`, "prompt"],
				[`--force-with-lease=${ref}:main origin ${branch}`, "prompt"],
				[`--force-with-lease=${ref}:$SHA origin ${branch}`, "prompt"],
				[`--force-with-lease=${ref}:${sha} other ${branch}`, "prompt"],
				[`--force-with-lease=${ref}:${sha} origin +${ref}:${ref}`, "prompt"],
				[`--force-with-lease=${ref}:${sha} --force origin ${branch}`, "prompt"],
				[`--force-with-lease= origin ${branch}`, "prompt"],
				[`--force-with-lease=${ref}:${"f".repeat(40)} origin ${branch}`, "prompt"],
				[`origin ${branch}:refs/heads/feature/other`, "prompt"],
				[`origin HEAD:${ref}`, "prompt"],
				[`origin ${branch} feature/other`, "prompt"],
				[`--force origin ${branch}`, "prompt"],
				[`-f origin ${branch}`, "prompt"],
				[`origin +${ref}:${ref}`, "prompt"],
				[`origin :${branch}`, "prompt"],
				["--delete origin main", "prompt"],
				["--mirror origin", "prompt"],
				["--all origin", "prompt"],
				["--tags origin", "prompt"],
				["origin refs/tags/v1", "prompt"],
				[`other ${branch}`, "prompt"],
				["origin $BRANCH", "prompt"],
				[`--no-verify origin ${branch}`, "prompt"],
				[`-o value origin ${branch}`, "prompt"],
				[`--push-option=value origin ${branch}`, "prompt"],
			] as const) {
				const command = `git -C ${repo} push ${args}`;
				expect((await resolveApproval(bash, { command }, mode)).policy, command).toBe(policy);
			}
			for (const name of ["main", "master", "trunk", "staging", "kstage", "prod", "production", "release/v1"]) {
				git(["branch", name]);
				const command = `git -C ${repo} push origin refs/heads/${name}:refs/heads/${name}`;
				const leased = `git -C ${repo} push --force-with-lease=refs/heads/${name}:${sha} origin ${name}`;
				expect((await resolveApproval(bash, { command: leased }, mode)).policy, leased).toBe("prompt");
				expect((await resolveApproval(bash, { command }, mode)).policy, command).toBe("prompt");
			}
			const lease = `--force-with-lease=${ref}:${sha} origin ${branch}`;
			const decision = async (args: string) =>
				(await resolveApproval(bash, { command: `git -C ${repo} push ${args}` }, mode)).policy;
			git(["update-ref", "-d", tracked]);
			expect(await decision(lease)).toBe("prompt");
			git(["commit", "--allow-empty", "--no-gpg-sign", "-m", "advance tracking"]);
			git(["update-ref", tracked, git(["rev-parse", "HEAD"])]);
			git(["tag", `origin/${branch}`, sha]);
			expect(await decision(lease)).toBe("prompt");
			git(["tag", "-d", `origin/${branch}`]);
			git(["update-ref", tracked, sha]);
			for (const tag of [branch, ref]) {
				git(["tag", tag, sha]);
				expect(await decision(lease), tag).toBe("prompt");
				git(["tag", "-d", tag]);
			}
			for (const [key, value] of [
				["remote.origin.fetch", `+${ref}:refs/remotes/other/${branch}`],
				["remote.pushDefault", "other"],
				["remote.origin.mirror", "true"],
				["remote.origin.push", `${ref}:refs/heads/main`],
				["remote.origin.pushurl", "https://other.example/repo.git"],
				["url.https://other.example/.pushInsteadOf", "https://example.invalid/"],
			]) {
				git(["config", "--add", key!, value!]);
				expect(await decision(lease), key).toBe("prompt");
				git(["config", "--fixed-value", "--unset-all", key!, value!]);
			}
			git(["config", "push.default", "upstream"]);
			expect(await decision(lease)).toBe("prompt");
			git(["config", `branch.${branch}.remote`, "origin"]);
			git(["config", `branch.${branch}.merge`, "refs/heads/main"]);
			git(["config", `branch.${branch}.pushRemote`, "other"]);
			git(["switch", "feature/other"]);
			expect(await decision(`origin ${branch}`)).toBe("prompt");
			expect(await decision(lease)).toBe("prompt");
			expect(await decision(`origin ${branch}:${ref}`)).toBe("allow");
			expect(await decision(`--force-with-lease=${ref}:${sha} origin ${branch}:${ref}`)).toBe("allow");
			git(["config", `branch.${branch}.merge`, ref]);
			expect(await decision(lease)).toBe("allow");
			expect(await decision(`origin ${branch}`)).toBe("allow");
			git(["config", "push.default", "tracking"]);
			expect(await decision(lease)).toBe("allow");
			git(["branch", "heads/topic"]);
			git(["update-ref", "refs/remotes/origin/heads/topic", sha]);
			git(["config", "branch.heads/topic.remote", "origin"]);
			git(["config", "branch.heads/topic.merge", "refs/heads/main"]);
			expect(await decision(`--force-with-lease=refs/heads/heads/topic:${sha} origin heads/topic`)).toBe("prompt");
			const nested = `refs/heads/${ref}`;
			git(["update-ref", nested, sha]);
			expect(await decision(`origin ${nested}:${nested}`)).toBe("allow");
			expect(await decision(lease)).toBe("allow");
			git(["tag", sha]);
			expect(await decision(lease)).toBe("prompt");
		});
	});
	it.each(["yolo", "always-ask"] as const)("prompts for explicit destinations Git can resolve to other refs in %s", async mode => {
		await withGitRepo(async (repo, git) => {
			const remote = path.join(repo, "remote.git");
			const branch = "feature/topic";
			const ref = `refs/heads/${branch}`;
			const sha = git(["rev-parse", "HEAD"]);
			git(["clone", "--bare", repo, remote]);
			git(["remote", "set-url", "origin", remote]);
			git([`--git-dir=${remote}`, "update-ref", "-d", `refs/heads/${branch}`]);
			git([`--git-dir=${remote}`, "update-ref", `refs/tags/${branch}`, sha]);
			git([`--git-dir=${remote}`, "update-ref", `refs/tags/${ref}`, sha]);
			git([`--git-dir=${remote}`, "update-ref", "refs/heads/main", sha]);
			git(["commit", "--allow-empty", "--no-gpg-sign", "-m", "next"]);
			git(["branch", "heads/main"]);
			git(["config", "push.default", "upstream"]);
			git(["config", `branch.${branch}.remote`, "origin"]);
			git(["config", `branch.${branch}.merge`, "refs/heads/main"]);
			expect(git(["push", "--dry-run", "--porcelain", "origin", branch])).toContain(`${ref}:refs/heads/main`);
			git(["config", "push.default", "simple"]);
			const lease = `--force-with-lease=${branch}:${sha}`;
			const qualifiedLease = `--force-with-lease=${ref}:${sha}`;
			expect(git(["push", "--dry-run", "--porcelain", lease, "origin", `${branch}:${branch}`])).toContain(
				`refs/heads/${branch}:refs/tags/${branch}`,
			);
			expect(git(["push", "--dry-run", "--porcelain", qualifiedLease, "origin", `${ref}:${ref}`])).toContain(
				`${ref}:refs/tags/${ref}`,
			);
			expect(git(["push", "--dry-run", "--porcelain", "origin", "heads/main:heads/main"])).toContain(
				"refs/heads/heads/main:refs/heads/main",
			);
			const bash = createBashTool(
				{ "bash.patterns": [{ match: "git -* push *", approval: "prompt" }] },
				{ cwd: path.dirname(repo) },
			);
			for (const args of [
				`origin ${branch}:${branch}`,
				`${lease} origin ${branch}:${branch}`,
				`${qualifiedLease} origin ${ref}:${ref}`,
				`${qualifiedLease} origin ${branch}`,
				"origin heads/main:heads/main",
				`--force-with-lease=heads/main:${sha} origin heads/main`,
			]) {
				const command = `git -C ${repo} push ${args}`;
				expect((await resolveApproval(bash, { command }, mode)).policy, command).toBe("prompt");
			}
		});
	});
	it("a short branch lease cannot force-update Git's nested destination alias", async () => {
		await withGitRepo(async (repo, git) => {
			const branch = "feature/topic";
			const ref = `refs/heads/${branch}`;
			const nested = `refs/heads/${ref}`;
			const remote = path.join(repo, "remote.git");
			const old = git(["rev-parse", "HEAD"]);
			git(["commit", "--allow-empty", "--no-gpg-sign", "-m", "next"]);
			const next = git(["rev-parse", "HEAD"]);
			git(["clone", "--bare", repo, remote]);
			git(["remote", "set-url", "origin", remote]);
			git([`--git-dir=${remote}`, "update-ref", "-d", ref]);
			git([`--git-dir=${remote}`, "update-ref", nested, old]);
			const dryRun = (...options: string[]) => Bun.spawnSync(
				["git", "-C", repo, "push", "--dry-run", "--porcelain", ...options, "origin", branch],
				{ stdout: "pipe", stderr: "pipe" },
			);
			for (const opts of [[], [`--force-with-lease=${branch}:${old}`]]) {
				const result = dryRun(...opts);
				expect(result.exitCode).toBe(0);
				expect(result.stdout.toString()).toContain(`\n \t${ref}:${nested}\t`);
			}
			git([`--git-dir=${remote}`, "update-ref", nested, next]);
			git(["update-ref", ref, old]);
			const lease = `--force-with-lease=${branch}:${next}`;
			for (const opts of [[], [lease]]) {
				const result = dryRun(...opts);
				expect(result.exitCode).toBe(1);
				expect(result.stdout.toString()).toContain(`\n!\t${ref}:${nested}\t[rejected] (non-fast-forward)`);
			}
			git([`--git-dir=${remote}`, "update-ref", "-d", nested]);
			git([`--git-dir=${remote}`, "update-ref", ref, next]);
			const canonical = dryRun(lease);
			expect(canonical.exitCode).toBe(0);
			expect(canonical.stdout.toString()).toContain(`\n+\t${ref}:${ref}\t`);
		});
	});
	it.each(["yolo", "always-ask"] as const)("checks every destination in an atomic commit-SHA push in %s", async mode => {
		await withGitRepo(async (cwd, git) => {
			const sha = git(["rev-parse", "HEAD"]);
			const branch = "agents/topic";
			const ref = `refs/heads/${branch}`;
			const tracking = `refs/remotes/origin/${branch}`;
			const backupBranch = `memory/backup-${sha.slice(0, 8)}`;
			const leased = `${sha}:${ref}`;
			const backup = `${sha}:refs/heads/${backupBranch}`;
			git(["update-ref", tracking, sha]);
			git(["update-ref", "refs/remotes/origin/agents/unrelated", sha]);
			const broadPrompt = createBashTool(
				{ "bash.patterns": [{ match: "git -* push *", approval: "prompt" }] },
				{ cwd },
			);
			const approval = async (expectation: string, policy: "allow" | "prompt") => {
				const command = `git -C ${cwd} push --atomic --force-with-lease=${ref}:${expectation} origin ${backup} ${leased}`;
				expect((await resolveApproval(broadPrompt, { command }, mode)).policy, command).toBe(policy);
			};
			await approval(sha, "allow");
			await approval("", "prompt");
			await approval(sha.slice(0, 7), "prompt");
			git(["commit", "--allow-empty", "--no-gpg-sign", "-m", "advance tracking"]);
			git(["update-ref", tracking, git(["rev-parse", "HEAD"])]);
			git(["tag", `origin/${branch}`, sha]);
			await approval(sha, "prompt");
			git(["tag", "-d", `origin/${branch}`]);
			git(["update-ref", tracking, sha]);
			for (const tag of [branch, ref, `refs/heads/${backupBranch}`]) {
				git(["tag", tag, sha]);
				await approval(sha, "prompt");
				git(["tag", "-d", tag]);
			}
			const unconfigured = createBashTool({}, { cwd });
			for (const args of [
				`--force-with-lease=${branch}:${sha} origin ${leased} ${backup}`,
				`--force-with-lease=${branch}: origin ${leased} ${backup}`,
				`--force-with-lease=${ref} origin ${leased} ${backup}`,
				`--force-with-lease origin ${leased} ${backup}`,
				`--force-with-lease=refs/heads/main:${sha} origin ${leased} ${sha}:refs/heads/main`,
				`--force-with-lease=${ref}:${sha} origin ${leased} ${sha}:refs/heads/main`,
				`--force-with-lease=refs/heads/agents/unrelated:${sha} origin ${leased} ${backup}`,
				`--force-with-lease=refs/heads/agents/topic:${"f".repeat(40)} origin ${leased} ${backup}`,
				`--force-with-lease=refs/heads/kstage:${sha} origin ${leased} ${sha}:refs/heads/kstage`,
				`--force-with-lease=refs/heads/release/1:${sha} origin ${leased} ${sha}:refs/heads/release/1`,
				`--force-with-lease=refs/tags/agents/topic:${sha} origin ${leased} ${backup}`,
				`--force-with-lease=refs/remotes/agents/topic:${sha} origin ${leased} ${backup}`,
				`--force-with-lease=refs/heads/:${sha} origin ${leased} ${backup}`,
				`--force-with-lease=refs/heads/refs/heads/agents/topic:${sha} origin ${leased} ${backup}`,
				`--force-with-lease=refs/heads/agents/topic:${sha} origin ${leased} ${sha}:refs/heads/refs/heads/agents/topic`,
				`--force-with-lease=refs/heads/agents/topic:HEAD~1 origin ${leased} ${backup}`,
				`--force-with-lease=refs/heads/agents/topic:main origin ${leased} ${backup}`,
				`--force-with-lease=refs/heads/agents/topic:$SHA origin ${leased} ${backup}`,
				`--force-with-lease=refs/heads/agents/topic:${sha} other ${leased} ${backup}`,
				`--force-with-lease=refs/heads/agents/topic:${sha} origin +${leased} ${backup}`,
				`--force-with-lease=refs/heads/agents/topic:${sha} --force origin ${leased} ${backup}`,
			]) {
				const command = `git push --atomic ${args}`;
				expect((await resolveApproval(unconfigured, { command }, mode)).policy, command).toBe("prompt");
			}
		});
	});
	it("an atomic lease does not force-update its unleased backup branch", async () => {
		await withGitRepo(async (repo, git) => {
			const leased = "refs/heads/agents/topic";
			const backup = "refs/heads/memory/backup";
			const remote = path.join(repo, "remote.git");
			const old = git(["rev-parse", "HEAD"]);
			git(["commit", "--allow-empty", "--no-gpg-sign", "-m", "advance"]);
			const next = git(["rev-parse", "HEAD"]);
			git(["clone", "--bare", repo, remote]);
			git(["remote", "set-url", "origin", remote]);
			git([`--git-dir=${remote}`, "update-ref", leased, next]);
			git([`--git-dir=${remote}`, "update-ref", backup, next]);
			const result = Bun.spawnSync([
				"git", "-C", repo, "push", "--dry-run", "--porcelain", "--atomic",
				`--force-with-lease=agents/topic:${next}`, "origin", `${old}:${leased}`, `${old}:${backup}`,
			]);
			expect(result.exitCode).toBe(1);
			expect(result.stdout.toString()).toContain(`\n!\t${old}:${backup}\t[rejected] (non-fast-forward)`);
		});
	});
	it("allows proven feature push chained with non-git commands under broad git push * rules, while still prompting protected pushes", async () => {
		await withGitRepo(async cwd => {
			const bash = createBashTool(
				{
					"bash.allowCompoundCommands": true,
					"bash.patterns": [
						{ match: "git push *", approval: "prompt" },
						{ match: "git -* push *", approval: "prompt" },
					],
				},
				{ cwd },
			);
			expect(
				(await resolveApproval(
					bash,
					{ command: `cd ${cwd} && echo ok && git push -u origin feature/topic` },
					"yolo",
				)).policy,
			).toBe("allow");
			expect(
				(await resolveApproval(
					bash,
					{ command: `cd ${cwd} && echo ok && git push origin main` },
					"yolo",
				)).policy,
			).toBe("prompt");
		});
	});
	it("resolves literal WT=/path assignments for git -C \"$WT\" push origin <feature>, while still prompting dynamic WT", async () => {
		await withGitRepo(async cwd => {
			const bash = createBashTool(
				{
					"bash.allowCompoundCommands": true,
					"bash.patterns": [{ match: "git -* push *", approval: "prompt" }],
				},
				{ cwd },
			);
			expect(
				(await resolveApproval(
					bash,
					{ command: `WT=${cwd}\ngit -C "$WT" push -u origin feature/topic` },
					"yolo",
				)).policy,
			).toBe("allow");
			expect(
				(await resolveApproval(
					bash,
					{ command: 'WT=$(pwd)\ngit -C "$WT" push -u origin feature/topic' },
					"yolo",
				)).policy,
			).toBe("prompt");
		});
	});
	it("allows feature-branch push --delete on origin, while still prompting protected branch deletes", async () => {
		await withGitRepo(async cwd => {
			const bash = createBashTool(
				{
					"bash.allowCompoundCommands": true,
					"bash.patterns": [{ match: "git -* push *", approval: "prompt" }],
				},
				{ cwd },
			);
			expect(
				(await resolveApproval(
					bash,
					{ command: `git -C ${cwd} push origin --delete oath/329-paired-runner` },
					"yolo",
				)).policy,
			).toBe("allow");
			expect(
				(await resolveApproval(
					bash,
					{ command: `git -C ${cwd} push origin --delete main` },
					"yolo",
				)).policy,
			).toBe("prompt");
		});
	});
	it("keeps expansions local to the command unless they can change shell state", async () => {
		await withGitRepo(async repo => {
			const bash = createBashTool({
				"bash.allowCompoundCommands": true,
				"bash.patterns": [
					{ match: "git -* push *", approval: "prompt" },
					{ match: "git push *", approval: "prompt" },
				],
			}, { cwd: repo });
			const remove = `git -C ${repo} push origin --delete omp/a omp/b`;
			const push = `git -C ${repo} push origin feature/topic`;
			const andChain = `ls -d /x/{a,b} 2>/dev/null && ${remove}`;
			const units = extractCommandUnits(andChain, analyzeBashApproval(andChain), {
				directory: repo, uncertain: false, sawSymlink: false,
			}).units;
			expect(units[0]).toMatchObject({ argv: ["ls", "-d", "/x/{a,b}"], unknown: [2] });
			for (const [command, policy] of [
				[`ls -d /x/{a,b} 2>/dev/null; ${remove}`, "allow"],
				[andChain, "allow"],
				[`ls *; ${push}`, "allow"],
				[`ls "$X" 2>/dev/null; ${push}`, "allow"],
				["cd /x/{a,b}; git push origin feature/topic", "prompt"],
				['export X={a,b}; git -C "$X" push origin feature/topic', "prompt"],
				[`ls "\${X:=/tmp}" 2>/dev/null; ${push}`, "prompt"],
				[`ls -d /x/{a,b} {FD}>/dev/null; ${push}`, "prompt"],
			] as const) {
				expect((await resolveApproval(bash, { command }, "yolo")).policy, command).toBe(policy);
			}
		});
	});
	it("tracks cd <worktree> across multiline commit + push commands in rawSegments", async () => {
		await withGitRepo(async cwd => {
			const bash = createBashTool(
				{
					"bash.allowCompoundCommands": true,
					"bash.patterns": [{ match: "git push *", approval: "prompt" }],
				},
				{ cwd: "/tmp" },
			);
			expect(
				(await resolveApproval(
					bash,
					{ command: `cd ${cwd} && git commit -m "line1\n- line2" && git push -u origin feature/topic` },
					"yolo",
				)).policy,
			).toBe("allow");
		});
	});
	it("allows git reset --hard and restore inside .worktrees/ via cd or WT= var, while prompting outside .worktrees/", async () => {
		const wtRoot = fs.realpathSync(fs.mkdtempSync("/tmp/omp-wt-test-"));
		const wtDir = path.join(wtRoot, ".worktrees", "feature-x");
		const mainDir = path.join(wtRoot, "main-checkout");
		fs.mkdirSync(wtDir, { recursive: true });
		fs.mkdirSync(mainDir, { recursive: true });
		try {
			const bash = createBashTool(
				{
					"bash.allowCompoundCommands": true,
					"bash.patterns": [
						{ match: "git reset*--hard*", approval: "prompt" },
						{ match: "git -C * restore *", approval: "prompt" },
					],
				},
				{ cwd: "/tmp" },
			);
			expect(
				(await resolveApproval(bash, { command: `cd ${wtDir} && git reset --hard origin/main` }, "yolo")).policy,
			).toBe("allow");
			expect(
				(await resolveApproval(bash, { command: `WT=${wtDir}\ngit -C "$WT" restore --staged foo.ts` }, "yolo")).policy,
			).toBe("allow");
			expect(
				(await resolveApproval(bash, { command: `cd ${mainDir} && git reset --hard origin/main` }, "yolo")).policy,
			).toBe("prompt");
		} finally {
			fs.rmSync(wtRoot, { recursive: true, force: true });
		}
	});
	it("resolves literal W=/path && cd \"$W\" && git push in andChain", async () => {
		await withGitRepo(async cwd => {
			const bash = createBashTool(
				{
					"bash.allowCompoundCommands": true,
					"bash.patterns": [{ match: "git push *", approval: "prompt" }],
				},
				{ cwd: "/tmp" },
			);
			expect(
				(await resolveApproval(bash, { command: `W=${cwd} && cd "$W" && git push -u origin feature/topic` }, "yolo")).policy,
			).toBe("allow");
		});
	});
	it.each(["allow", "prompt", "deny"] as const)("preserves a non-Inbox work merge %s rule", async approval => {
		await withRole("firstmate", async () => {
			const bash = createBashTool({
				"bash.patterns": [{ match: "ghx run work -- pr merge * --repo jubin-marut/*", approval }],
			}, { cwd: "/tmp" });
			const command = "ghx run work -- pr merge 15 --repo jubin-marut/tooling --merge --delete-branch";
			expect((await resolveApproval(bash, { command }, "yolo")).policy).toBe(approval);
			const other = command.replace("jubin-marut/tooling", "Marut-AI/platform");
			expect((await resolveApproval(bash, { command: other }, "yolo")).policy).toBe("prompt");
		});
	});

	describe("Inbox PR mutation refusal floor", () => {
		const repo = "jubin-marut/tooling";
		const sha = "a1".repeat(20);
		const pinned = `gh pr merge 15 --repo ${repo} --merge --match-head-commit ${sha}`;
		const quoted = `'gh' 'pr' "merge" '15' "--repo" "${repo}" '--merge' "--match-head-commit" '${sha}'`;
		const protectedRepo = "jubin-marut/oh-my-pi";
		const protectedHead = "5d20f7ea83b61d06a149e8c01d8851fb0dbada29";
		const protectedMerge = `gh pr merge 55 --repo ${protectedRepo} --merge --match-head-commit ${protectedHead}`;
		const mergeCommands = [
			protectedMerge,
			protectedMerge.replace(` --match-head-commit ${protectedHead}`, ""),
			protectedMerge.replace(protectedRepo, "Marut-AI/platform"),
			protectedMerge.replace(protectedHead, protectedHead.slice(1)),
			pinned,
			quoted,
		];
		async function withTrustedGh(run: (home: string, bin: string) => Promise<void>) {
			const home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-gh-"));
			const bin = path.join(home, ".nix-profile", "bin");
			const homedir = spyOn(os, "homedir").mockReturnValue(home);
			try {
				fs.mkdirSync(bin, { recursive: true });
				fs.writeFileSync(path.join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
				await run(home, bin);
			} finally {
				homedir.mockRestore();
				fs.rmSync(home, { recursive: true, force: true });
			}
		}
		const admin = `${pinned} --admin`;
		const ready = `gh pr ready 15 --repo ${repo}`;
		const ambiguous = 'true && gh pr "$operation" 15';
		const ghx = pinned.replace("gh ", "ghx run work -- ");
		const unrelated = 'true && echo "gh pr close 15"';
		const readCommands = ["gh pr view 15", "gh pr close --help", unrelated];
		const inputFor = (
			command: string,
			baseKind: "unmatched" | "prompt" | "deny" = "unmatched",
			searchPath?: string,
		) => ({
			command,
			analysis: analyzeBashApproval(command, "bash"),
			allowedEnvVars: [],
			searchPath,
			extensionRoot: "/tmp/extensions",
			baseKind,
			basePromptMatch: baseKind === "prompt" ? "gh pr merge*" : undefined,
			matchesPattern: () => false,
		});
		const cedarAllow = () => ({
			decision: true,
			context: {
				disposition: "allow" as const,
				reason_codes: ["fixture-allow"],
				obligations: [],
				catalog_digest: "sha256:fixture",
				input_digest: "sha256:fixture",
			},
		});

		async function assertMergePrompts(evaluator: BashApprovalPdpEvaluator) {
			await withTrustedGh(async (home, bin) => {
				for (const role of [undefined, "inbox"]) {
					await withRole(role, async () => {
						for (const cwd of [path.join(home, "roles", "inbox"), home]) {
							for (const command of mergeCommands) {
								const input = { ...inputFor(command, "prompt", bin), cwd };
								expect([command, (await evaluateBashApprovalViaPdp(input, evaluator)).kind])
									.toEqual([command, "prompt"]);
							}
						}
					});
				}
			});
		}

		it("prompts for protected and other raw merges with local policy", async () => {
			await assertMergePrompts(localSemanticBashPdpEvaluator);
		});

		it("prompts for protected PR #55 regardless of launch role or cwd", async () => {
			await withTrustedGh(async (home, bin) => {
				const inbox = path.join(home, "roles", "inbox");
				const other = path.join(home, "project");
				for (const cwd of [inbox, other]) fs.mkdirSync(cwd, { recursive: true });
				const probe = `
					import { analyzeBashApproval } from ${JSON.stringify(import.meta.resolve("@oh-my-pi/pi-natives"))};
					import { buildBashAuthzenRequest, evaluateBashApprovalViaPdp, localSemanticBashPdpEvaluator } from
						${JSON.stringify(import.meta.resolve("../../src/tools/bash-approval-pdp-adapter"))};
					const command = ${JSON.stringify(protectedMerge)};
					const input = {
						command, analysis: analyzeBashApproval(command, "bash"), cwd: process.cwd(),
						searchPath: process.env.PATH, allowedEnvVars: [], extensionRoot: process.cwd(),
						baseKind: "prompt", basePromptMatch: "gh pr merge*", matchesPattern: () => false,
					};
					const result = await evaluateBashApprovalViaPdp(input, localSemanticBashPdpEvaluator);
					console.log(buildBashAuthzenRequest(input).subject.type, result.kind);
				`;
				for (const cwd of [inbox, other]) {
					for (const role of [undefined, "inbox"]) {
						const run = Bun.spawnSync([process.execPath, "--no-env-file", "--eval", probe], {
							cwd,
							env: { HOME: home, PATH: bin, OMP_ROLE: role },
							stderr: "pipe",
						});
						expect(run.exitCode, run.stderr.toString()).toBe(0);
						const [subject, verdict] = run.stdout.toString().trim().split(" ");
						expect(subject === "durable_role").toBe(role === "inbox");
						expect(verdict).toBe("prompt");
					}
				}
			});
		});

		it("keeps the operator merge prompt and deny with a trusted gh", async () => {
			await withRole("inbox", () => withTrustedGh(async (home, bin) => {
				const env = { PATH: bin, HOME: home };
				for (const [match, approval, expected] of [
					["gh pr merge*", "prompt", "prompt"],
					["gh pr merge *", "allow", "prompt"],
					[`gh pr merge * --repo ${repo} *`, "prompt", "prompt"],
					["gh pr merge*", "deny", "deny"],
				]) {
					const tool = createBashTool({ "bash.patterns": [{ match, approval }] }, { cwd: home, env });
					expect([match, approval, (await resolveApproval(tool, { command: pinned }, "yolo")).policy])
						.toEqual([match, approval, expected]);
				}
				const shadow = path.join(home, "bin");
				fs.mkdirSync(shadow);
				fs.writeFileSync(path.join(shadow, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
				const tool = createBashTool({}, { cwd: home, env: { ...env, PATH: `${shadow}:${bin}` } });
				expect((await resolveApproval(tool, { command: pinned }, "yolo")).policy).toBe("prompt");
			}));
		});

		const ambiguousRepoCommands = ["--repo", "-R"].flatMap(flag => [
			`pr merge 15 ${flag} "" --merge`,
			`pr ${flag} "" merge 15 --merge`,
			`pr merge 15 ${flag} --merge`,
			`pr ${flag} --merge`,
			`pr merge 15 ${flag} --help`,
		]);
		it.each([
			...ambiguousRepoCommands.flatMap(command => [`gh ${command}`, `ghx run work -- ${command}`]),
			"gh -R x pr merge 15",
			"gh --repo=x pr --repo= merge 15",
			"gh -Rx pr merge 15",
			"gh pr merge 15 --body --help",
			"gh pr merge 15 -- --help",
			"gh pr --web merge 15",
			"gh pr --bogus merge 15",
			"gh pr --bogus view 15",
		])("prompts despite injected Cedar allow: %s", async command => {
			await withRole("inbox", async () => {
				expect((await evaluateBashApprovalViaPdp(inputFor(command), cedarAllow)).kind).toBe("prompt");
			});
		});

		it.each([
			"gh pr merge 15 --help",
			"gh pr ready 15 -h",
			"gh pr merge 15 --body explanation --help",
			"ghx run work -- pr --repo x merge 15 --help",
			"gh pr --web view 15",
			"gh pr -w view 15",
			"gh pr --name-only diff 15",
			"gh pr --watch=false checks 15",
			...["view", "list", "diff", "checks", "status"].flatMap(command => [
				`gh pr ${command}`,
				`gh --repo=x pr -R x ${command}`,
				`ghx run work -- pr --repo x ${command}`,
			]),
		])("preserves injected Cedar allow for reads and standalone help: %s", async command => {
			await withRole("inbox", async () => {
				expect((await evaluateBashApprovalViaPdp(inputFor(command), cedarAllow)).kind).toBe("allow");
			});
		});

		it.each([
			ghx,
			admin,
			ready,
			"gh pr close 15",
			"gh pr reopen 15",
			"gh pr create --title topic",
			"ghx run work -- pr edit 15 --title topic",
			"gh pr review 15 --approve",
			"gh pr comment 15 --body hi",
			"gh pr merge 15 --body --help",
			`true && ${admin}`,
			`${ready} && ${pinned}`,
			`${pinned}; ${ready}`,
			`true && ${pinned}`,
			ambiguous,
			'true && "$gh" pr merge 15',
			'true && gh "$group" merge 15',
			'echo "$(gh pr close 15)"',
		])("requires approval despite an operator allow: %s", async command => {
			await withRole("inbox", async () => {
				const bash = createBashTool({ "bash.patterns": [{ match: command, approval: "allow" }] }, { cwd: "/tmp" });
				expect((await resolveApproval(bash, { command }, "yolo")).policy).toBe("prompt");
			});
		});

		it.each(readCommands)("keeps Inbox reads and ordinary shell data allowed: %s", async command => {
			await withRole("inbox", async () => {
				expect((await resolveApproval(createBashTool({}, { cwd: "/tmp" }), { command }, "yolo")).policy).toBe("allow");
			});
		});

		it("does not derive Inbox identity from cwd or command assignments", async () => {
			await withRole(undefined, async () => {
				const bash = createBashTool({}, { cwd: "/tmp/inbox" });
				expect((await resolveApproval(bash, { command: `OMP_ROLE=inbox ${ready}` }, "yolo")).policy).toBe("allow");
			});
		});

		const cedarDir = process.env.OMP_TEST_WORK_CEDAR_DIR;
		const binPath = process.env.OMP_TEST_DURABLE_PDP_BIN;
		const socketPath = process.env.DURABLE_PDP_TEST_SOCKET;
		describe.skipIf(!cedarDir || !binPath || !socketPath)("real Work Cedar policy", () => {
			const makeEvaluator = () => createDurablePdpEvaluator({ binPath: binPath!, cedarDir: cedarDir!, socketPath });

			it("prompts for protected and other raw merges with the Work Cedar policy", async () => {
				await assertMergePrompts(makeEvaluator());
			});

			it("overrides deliberately permissive Cedar fixture verdicts for all Inbox PR units", async () => {
				const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-inbox-cedar-"));
				try {
					// Binding the socket must not change the watched policy directory.
					const fixturePolicy = path.join(fixtureDir, "policy");
					fs.mkdirSync(fixturePolicy);
					for (const file of ["schema.cedarschema.json", "entities.json"]) {
						fs.copyFileSync(path.join(cedarDir!, file), path.join(fixturePolicy, file));
					}
					fs.writeFileSync(path.join(fixturePolicy, "policies.cedar"), `
@id("fixture-permit-inbox")
@disposition("allow")
permit (principal == durable_role::"inbox", action == Action::"bash.execute", resource);
`);
					const fixtureSocket = path.join(fixtureDir, "pdp.sock");
					const daemon = Bun.spawn([binPath!, "serve", "--socket", fixtureSocket, "--cedar-dir", fixturePolicy], {
						stdio: ["ignore", "ignore", "ignore"],
					});
					try {
						const deadline = performance.now() + 3_000;
						for (;;) {
							const entry = await fs.promises.lstat(fixtureSocket).catch(() => undefined);
							if (entry?.isSocket() && (entry.mode & 0o777) === 0o600) break;
							if (daemon.exitCode !== null || performance.now() >= deadline) {
								throw new Error("Permissive fixture Cedar socket did not start");
							}
							await Bun.sleep(10);
						}
						const permissive = createDurablePdpEvaluator({ binPath: binPath!, cedarDir: fixturePolicy, socketPath: fixtureSocket });
						await withRole("inbox", async () => {
							for (const command of [admin, `true && ${admin}`, `${ready} && ${pinned}`, ambiguous]) {
								const input = inputFor(command);
								const cedar = await permissive(buildBashAuthzenRequest(input), input);
								expect(cedar.context.disposition).toBe("allow");
								expect(cedar.context.reason_codes).toContain("fixture-permit-inbox");
								expect((await evaluateBashApprovalViaPdp(input, permissive)).kind).toBe("prompt");
							}
						});
					} finally {
						daemon.kill();
						await daemon.exited;
					}
				} finally {
					fs.rmSync(fixtureDir, { recursive: true, force: true });
				}
			}, 10_000);

			it.each([
				ghx, pinned.replace(" --merge", " --squash"), `true && ${pinned}`, `true && ${admin}`,
				`x; ${admin}`, `${ready} && ${pinned}`, `${pinned}; ${ready}`, ambiguous, "gh pr edit 15 --title topic",
			])("prompts for Inbox command %s", async command => {
				await withRole("inbox", async () => {
					expect((await evaluateBashApprovalViaPdp(inputFor(command), makeEvaluator())).kind).toBe("prompt");
				});
			});

			it("keeps unrelated Cedar permits and hard denials intact", async () => {
				await withRole("inbox", async () => {
					const evaluator = makeEvaluator();
					expect((await evaluateBashApprovalViaPdp(inputFor(unrelated), evaluator)).kind).toBe("allow");
					expect((await evaluateBashApprovalViaPdp(inputFor(pinned, "deny"), evaluator)).kind).toBe("deny");
				});
			});

			it("does not send covered mutations to the fuzzy fallback", async () => {
				await withRole("inbox", async () => {
					expect((await evaluateBashApprovalViaPdp(inputFor(ready, "prompt"), makeEvaluator(), () => {
						throw new Error("Fuzzy approval must not decide an Inbox PR mutation");
					})).kind).toBe("prompt");
				});
			});

			it.each([[pinned, "prompt"], [ready, "allow"], ["gh pr edit 15 --title topic", "allow"]] as const)(
				"preserves non-Inbox Cedar outcomes for %s", async (command, expected) => {
					await withRole("firstmate", async () => {
						expect((await evaluateBashApprovalViaPdp(inputFor(command), makeEvaluator())).kind).toBe(expected);
					});
				},
			);
		});
	});

	it("allows proven feature-branch push and git config read, while prompting protected/tag/symlink pushes", async () => {
		await withGitRepo(async (cwd, git) => {
			const bash = createBashTool(
				{
					"bash.allowCompoundCommands": true,
					"bash.patterns": [
						{ match: "git push *", approval: "prompt" },
						{ match: "git push", approval: "prompt" },
						{ match: "git config *", approval: "prompt" },
						{ match: "git worktree remove *", approval: "prompt" },
					],
				},
				{ cwd },
			);
			const policy = async (command: string) => (await resolveApproval(bash, { command }, "yolo")).policy;

			// Feature branch push succeeds through broad `git push` prompt.
			expect(await policy("git push origin feature/topic")).toBe("allow");
			expect(await policy("git push -u origin feature/topic")).toBe("allow");
			expect(await policy("git push")).toBe("allow");
			// Protected branch, tags, non-origin, and force still prompt.
			expect(await policy("git push origin main")).toBe("prompt");
			expect(await policy("git push origin feature/topic:main")).toBe("prompt");
			expect(await policy("git push --tags origin feature/topic")).toBe("prompt");
			expect(await policy("git push upstream feature/topic")).toBe("prompt");
			expect(await policy("git push --force origin feature/topic")).toBe("prompt");
			// Read-only git config succeeds; write prompts.
			expect(await policy("git config --get user.name")).toBe("allow");
			expect(await policy("git config --list")).toBe("allow");
			expect(await policy("git config user.name Evil")).toBe("prompt");
			// Scratch worktree removal whose HEAD is already on feature/topic succeeds.
			const wtDir = path.join("/tmp", `omp-v1941-wt-${Date.now()}`);
			try {
				git(["worktree", "add", "-b", "scratch-wt", wtDir]);
				expect(await policy(`git worktree remove ${wtDir}`)).toBe("allow");
			} finally {
				fs.rmSync(wtDir, { recursive: true, force: true });
			}
		});
	});

	it("only auto-approves registered, unlocked review worktrees addressed by an exact remove command", async () => {
		await withGitRepo(async (cwd, git) => {
			const review = fs.mkdtempSync("/tmp/review-omp-");
			const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "omp-outside-review-"));
			const alias = `${review}-alias`;
			const missing = `${review}-unregistered`;
			const bash = createBashTool({
				"bash.patterns": [
					{ match: "git -C * worktree remove *..*", approval: "prompt" },
					{ match: "git -C * worktree remove *--force*", approval: "prompt" },
				],
			}, { cwd });
			const policy = async (args: string) =>
				(await resolveApproval(bash, { command: `git -C ${cwd} worktree remove ${args}` }, "yolo")).policy;
			try {
				git(["worktree", "add", "--detach", review]);
				git(["worktree", "add", "--detach", elsewhere]);
				fs.symlinkSync(elsewhere, alias);
				fs.mkdirSync(missing);
				expect(await policy(`--force ${review}`)).toBe("allow");
				expect(await policy(review)).toBe("allow");
				expect(await policy(`--force ${alias}`)).toBe("prompt");
				expect(await policy(`--force --force ${review}`)).toBe("prompt");
				expect(await policy(`${review} --force`)).toBe("prompt");
				expect(await policy(missing)).toBe("prompt");
				expect(await policy(`--force /tmp/../tmp/${path.basename(review)}`)).toBe("prompt");
				git(["worktree", "lock", "--reason", "still in use", review]);
				expect(await policy(`--force ${review}`)).toBe("prompt");
				expect(await policy(review)).toBe("prompt");
			} finally {
				for (const target of [review, alias, missing, elsewhere]) fs.rmSync(target, { recursive: true, force: true });
			}
		});
	});

	it("prompts when -C is inside a review worktree retaining the only detached commit", async () => {
		await withGitRepo(async (cwd, git) => {
			const review = fs.mkdtempSync("/tmp/review-omp-");
			try {
				git(["worktree", "add", "--detach", review]);
				const subdir = path.join(review, "subdir");
				fs.mkdirSync(subdir);
				const bash = createBashTool({}, { cwd });
				const command = `git -C ${subdir} worktree remove ${review}`;
				expect((await resolveApproval(bash, { command }, "yolo")).policy).toBe("allow");
				git(["-C", review, "commit", "--allow-empty", "--no-gpg-sign", "-m", "detached-only"]);
				expect((await resolveApproval(bash, { command }, "yolo")).policy).toBe("prompt");
			} finally {
				fs.rmSync(review, { recursive: true, force: true });
			}
		});
	});

	it("only approves forced review worktree removal when clean and not in an operation", async () => {
		await withGitRepo(async (cwd, git) => {
			const review = fs.mkdtempSync("/tmp/review-omp-");
			try {
				git(["worktree", "add", "--detach", review]);
				git(["config", "status.showUntrackedFiles", "no"]);
				const bash = createBashTool({}, { cwd });
				const command = `git -C ${cwd} worktree remove --force ${review}`;
				const policy = async () => (await resolveApproval(bash, { command }, "yolo")).policy;
				expect(await policy()).toBe("allow");
				const tracked = path.join(review, "file.txt");
				fs.writeFileSync(tracked, "modified\n");
				expect(await policy()).toBe("prompt");
				fs.writeFileSync(tracked, "hello\n");
				const untracked = path.join(review, "untracked.txt");
				fs.writeFileSync(untracked, "local notes\n");
				expect(await policy()).toBe("prompt");
				fs.unlinkSync(untracked);
				const ignored = path.join(review, "ignored.txt");
				const exclude = path.resolve(cwd, git(["rev-parse", "--git-path", "info/exclude"]));
				fs.appendFileSync(exclude, "\n/ignored.txt\n");
				fs.writeFileSync(ignored, "ignored local notes\n");
				expect(await policy()).toBe("prompt");
				fs.unlinkSync(ignored);
				expect(await policy()).toBe("allow");
				git(["commit", "--allow-empty", "--no-gpg-sign", "-m", "merge target"]);
				git(["-C", review, "merge", "--no-ff", "--no-commit", "feature/topic"]);
				expect(await policy()).toBe("prompt");
			} finally {
				fs.rmSync(review, { recursive: true, force: true });
			}
		});
	});

	it("prompts for forced removal of an otherwise clean worktree during a bisect", async () => {
		await withGitRepo(async (cwd, git) => {
			const review = fs.mkdtempSync("/tmp/review-omp-");
			try {
				git(["worktree", "add", "--detach", review]);
				const bash = createBashTool({}, { cwd });
				const command = `git -C ${cwd} worktree remove --force ${review}`;
				const policy = async () => (await resolveApproval(bash, { command }, "yolo")).policy;
				expect(await policy()).toBe("allow");
				git(["-C", review, "bisect", "start"]);
				expect(await policy()).toBe("prompt");
			} finally {
				fs.rmSync(review, { recursive: true, force: true });
			}
		});
	});

	it("only auto-approves local decimal PR-ref deletions that cannot dereference a symbolic ref", async () => {
		await withGitRepo(async cwd => {
			const bash = createBashTool(
				{ "bash.patterns": [{ match: "git -C * update-ref *", approval: "prompt" }] },
				{ cwd },
			);
			const policy = async (args: string) =>
				(await resolveApproval(bash, { command: `git -C ${cwd} update-ref ${args}` }, "yolo")).policy;
			expect(await policy("--no-deref -d refs/remotes/pr/140")).toBe("allow");
			for (const ref of ["refs/remotes/pr/abc", "refs/remotes/pr/1/2", "refs/remotes/pr/../x", "refs/heads/main"]) {
				expect(await policy(`--no-deref -d ${ref}`)).toBe("prompt");
			}
			expect(await policy("-d refs/remotes/pr/140")).toBe("prompt");
			expect(await policy("--no-deref -d refs/remotes/pr/140 HEAD")).toBe("prompt");
		});
	});

	it("only exempts ordinary prune flags from a generic worktree prune prompt", async () => {
		await withGitRepo(async cwd => {
			const bash = createBashTool({
				"bash.patterns": [{ match: "git -C * worktree prune*", approval: "prompt" }],
			}, { cwd });
			const policy = async (options: string) =>
				(await resolveApproval(bash, { command: `git -C ${cwd} worktree prune${options}` }, "yolo")).policy;
			expect(await policy("")).toBe("allow");
			expect(await policy(" -v --dry-run")).toBe("allow");
			expect(await policy(" --expire now")).toBe("prompt");
		});
	});

	it("fails closed on symlink-parent traversal for git push", async () => {
		await withGitRepo(async cwd => {
			const linkParent = fs.realpathSync(fs.mkdtempSync("/tmp/omp-v1941-sym-"));
			try {
				const link = path.join(linkParent, "link");
				fs.symlinkSync(cwd, link);
				const bash = createBashTool(
					{
						"bash.patterns": [{ match: "git push *", approval: "prompt" }],
					},
					{ cwd: linkParent },
				);
				// Traversing `..` through a symlink fails closed.
				expect(
					(await resolveApproval(
						bash,
						{ command: `git -C ${link}/../${path.basename(cwd)} push origin feature/topic` },
						"yolo",
					)).policy,
				).toBe("prompt");
			} finally {
				fs.rmSync(linkParent, { recursive: true, force: true });
			}
		});
	});
});

describe("heredoc payloads are data, never command units", () => {
	const unitsOf = (command: string) =>
		extractCommandUnits(command, analyzeBashApproval(command, "bash"), {
			directory: "/tmp",
			sawSymlink: false,
			uncertain: false,
		}).units.map(unit => unit.text);

	it("drops payload lines with apostrophes and keeps later quoted arguments intact", () => {
		const command = [
			"cat > /tmp/x.md <<'EOF'",
			"v3.1 assumed the producer's identity. It doesn't hold.",
			"- attach facts to Neon's wake summary",
			"EOF",
			'mcp__durable_ack id "posted: facts for Neon\'s summary." >/dev/null && echo ok',
		].join("\n");
		const units = unitsOf(command);
		expect(units.some(text => text.includes("producer's") || text.includes("wake summary"))).toBe(false);
		expect(units).toContain('mcp__durable_ack id "posted: facts for Neon\'s summary." >/dev/null');
		expect(units).toContain("echo ok");
	});

	it("handles <<- tab stripping, a spaced delimiter, several heredocs and here-strings", () => {
		expect(stripHeredocBodies("cat <<-END\n\tbody's\n\tEND\necho done")).toBe("cat <<-END\necho done");
		expect(stripHeredocBodies("cat << EOF\nit's\nEOF\necho done")).toBe("cat << EOF\necho done");
		expect(stripHeredocBodies('a <<A && b <<"B"\none\nA\ntwo\nB\necho done')).toBe('a <<A && b <<"B"\necho done');
		expect(stripHeredocBodies('grep x <<<"it\'s"\necho done')).toBe('grep x <<<"it\'s"\necho done');
	});

	it("returns undefined for an unclosed heredoc so the caller keeps its fallback", () => {
		expect(stripHeredocBodies("cat <<EOF\nnever closed")).toBeUndefined();
		expect(stripHeredocBodies("cat <<")).toBeUndefined();
	});
});
