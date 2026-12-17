import { describe, expect, it, spyOn } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { BashCliPolicies } from "@oh-my-pi/pi-coding-agent/exec/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { resolveApproval } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { approvalProgramEnvironment } from "../helpers/approval-programs";

const policyProgramEnv = approvalProgramEnvironment("omp", "marut");

const CLI_POLICIES: BashCliPolicies = {
	git: {
		globalValueFlags: ["-C"],
		globalBoolFlags: ["-P", "--no-pager"],
		promptGlobalFlags: ["-c", "--git-dir", "--work-tree"],
		subcommands: {
			config: {
				allowFlags: ["--get", "--get-all", "--list", "-l"],
				default: "prompt",
			},
		},
	},
	omp: {
		subcommands: {
			config: {
				allow: ["get", "list"],
				default: "prompt",
			},
		},
	},
	marut: {
		globalValueFlags: ["-p", "--profile"],
		subcommands: {
			api: {
				allow: ["GET"],
				promptFlags: ["--allow-write"],
				default: "prompt",
			},
		},
	},
};

function makeBash(cliPolicies: BashCliPolicies = CLI_POLICIES, cwd = "/tmp") {
	const settings = Settings.isolated({
		"bash.cliPolicies": cliPolicies,
	});
	spyOn(settings, "getShellConfig").mockReturnValue({
		shell: "/bin/bash", args: ["-c"], env: policyProgramEnv, prefix: undefined,
	});
	const session = {
		cwd,
		hasUI: true,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings,
	} as unknown as ToolSession;
	return new BashTool(session);
}

async function decision(bash: BashTool, command: string) {
	const raw = await bash.approval({ command }, undefined);
	if (typeof raw === "string") return { policy: "allow", reason: undefined };
	return { policy: raw.policy ?? "prompt", reason: raw.reason };
}

describe("bash.cliPolicies argv-level approval matcher", () => {
	it("distinguishes git archive paths named 'config' from real git config writes", async () => {
		const bash = makeBash();
		expect((await decision(bash, "git -C /tmp/repo archive HEAD bin tests config roles")).policy).toBe("allow");
		expect((await decision(bash, "git -C /tmp/repo config --get user.email")).policy).toBe("allow");
		expect((await decision(bash, "git -C /tmp/repo config --list")).policy).toBe("allow");
		expect((await decision(bash, "git -C /tmp/repo config user.email x@y.com")).policy).toBe("prompt");
		expect((await decision(bash, "git -C /tmp/repo config core.hooksPath /dev/null")).policy).toBe("prompt");
	});

	it("ignores quoted prose in git commit messages while still prompting promptGlobalFlags", async () => {
		const bash = makeBash();
		expect((await decision(bash, 'git -C /tmp/repo commit -m "prune git config and push globs"')).policy).toBe("allow");
		expect((await decision(bash, 'git -c user.name=x commit -m "ok"')).policy).toBe("prompt");
		expect((await decision(bash, "git --git-dir=/tmp/x status")).policy).toBe("prompt");
	});

	it("allows omp config get/list while prompting omp config set/unset", async () => {
		const bash = makeBash();
		expect((await decision(bash, "omp config get modelRoles")).policy).toBe("allow");
		expect((await decision(bash, "omp config list")).policy).toBe("allow");
		expect((await decision(bash, "omp config set default foo")).policy).toBe("prompt");
		expect((await decision(bash, "omp config unset default")).policy).toBe("prompt");
	});

	it("cannot turn a declarative CLI match into permission for an unresolved program", async () => {
		const bash = makeBash({
			"omp-nonexistent-test-program": { subcommands: { config: { allow: ["get"], default: "prompt" } } },
		});
		expect((await decision(bash, "omp-nonexistent-test-program config get")).policy).toBe("prompt");
	});

	it("allows a certifiable marut GET pipeline, but prompts when a filter executes code or the request can write", async () => {
		const bash = makeBash();
		expect((await decision(bash, 'marut -p marutai-kstage api GET "/api/v1/orgs?limit=50" --json | head -n 1')).policy).toBe("allow");
		expect(
			(await decision(
				bash,
				'marut -p marutai-kstage api GET "/api/v1/orgs?limit=50" --json | python3 -c "import json; print(1)"',
			)).policy,
		).toBe("prompt");
		expect(
			(await decision(
				bash,
				'marut -p auditless-prod-2 api POST "/execute/query" --allow-write',
			)).policy,
		).toBe("prompt");
		expect(
			(await decision(
				bash,
				'marut -p auditless-prod-2 api GET "/execute/query" --allow-write',
			)).policy,
		).toBe("prompt");
		expect(
			(await decision(
				bash,
				'marut -p marutai-kstage api GET "/api/v1/orgs" && marut -p auditless-prod-2 api POST "/api/v1/admin"',
			)).policy,
		).toBe("prompt");
	});

	it("distinguishes unresolved git branch deletion from protected branch deletion", async () => {
		const bash = makeBash();
		const unresolved = await decision(bash, 'git -C "$BS" branch -d agents/worktree-cleanup-receipts');
		expect(unresolved.policy).toBe("prompt");
		expect(unresolved.reason).toContain("unresolved repository or arguments");

		const protectedDel = await decision(bash, "git branch -d main");
		expect(protectedDel.policy).toBe("prompt");
		expect(protectedDel.reason).toContain("protected deletion");
	});
	it("does not prompt uncertain global flag on ungoverned git subcommands, while prompting governed ones", async () => {
		const bash = makeBash();
		expect((await decision(bash, 'git --no-pager -C "$dir" status')).policy).toBe("allow");
		expect((await decision(bash, 'git -C"$dir" config user.email x@y.com')).policy).toBe("prompt");
	});
	it("prompts profile-guarded writes, following subcommand read permits for non-prod profiles", async () => {
		const cliPolicies: BashCliPolicies = {
			marut: {
				globalValueFlags: ["-p", "--profile"],
				promptGlobalFlagValuePattern: "(?:^|[-_])prod(?:$|[-_0-9])",
				subcommands: {
					api: {
						allow: ["GET"],
						allowFlags: ["--help", "-h"],
						promptFlags: ["--allow-write"],
						default: "prompt",
					},
				},
			},
		};
		const bash = makeBash(cliPolicies);
		expect((await decision(bash, "marut -p auditless-kstage-v2 api POST /deploy --allow-write")).policy).toBe(
			"prompt",
		);
		expect((await decision(bash, "marut -p dev-garuda api POST /deploy --allow-write")).policy).toBe("prompt");
		expect((await decision(bash, "marut -p auditless-prod-2 api POST /deploy --allow-write")).policy).toBe("prompt");
		expect((await decision(bash, "marut -p oath-user-prod api POST /execute/query")).policy).toBe("prompt");
		expect((await decision(bash, "marut -p auditless-prod-2 api GET /status")).policy).toBe("prompt");
		expect((await decision(bash, "marut -p auditless-kstage-v2 api GET /status")).policy).toBe("allow");
		expect((await decision(bash, "marut -p auditless-kstage-v2 api GETT /status")).policy).toBe("prompt");
		expect((await decision(bash, "marut api POST /deploy --allow-write")).policy).toBe("prompt");
		for (const form of ["-p", "--profile"]) {
			for (const profile of ["auditless-prod-2", "oath-user-prod", "$PROF"]) {
				expect((await decision(bash, `marut ${form} ${profile} api GET /status`)).policy).toBe("prompt");
				expect((await decision(bash, `marut ${form} ${profile} api POST /deploy`)).policy).toBe("prompt");
			}
		}
		expect((await decision(bash, "marut --profile=auditless-prod-2 api GET /status")).policy).toBe("prompt");
		expect((await decision(bash, "marut --profile=oath-user-prod api POST /deploy")).policy).toBe("prompt");
		expect(
			(await resolveApproval(bash, { command: "marut -p auditless-kstage-v2 api POST /deploy" }, "yolo")).policy,
		).toBe("prompt");
		expect(
			(await resolveApproval(bash, { command: "marut -p auditless-prod-2 api GET /status" }, "yolo")).policy,
		).toBe("prompt");

		const withLegacyGlob = new BashTool({
			cwd: "/tmp",
			hasUI: true,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({
				"bash.allowCompoundCommands": true,
				"bash.patterns": [{ match: "marut *--allow-write*--header*", approval: "prompt" }],
				"bash.cliPolicies": cliPolicies,
			}),
		} as unknown as ToolSession);
		expect(
			(await decision(
				withLegacyGlob,
				"echo ok && marut -p auditless-kstage-v2 api POST /deploy --allow-write --header 'X-Test: 1'",
			)).policy,
		).toBe("prompt");
		expect(
			(await decision(
				withLegacyGlob,
				"echo ok && marut -p auditless-prod-2 api POST /deploy --allow-write --header 'X-Test: 1'",
			)).policy,
		).toBe("prompt");

		const literalBasePrompt = new BashTool({
			cwd: "/tmp",
			hasUI: true,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({
				"bash.allowCompoundCommands": true,
				"bash.patterns": [{ match: "marut -p auditless-kstage-v2 api POST /deploy", approval: "prompt" }],
				"bash.cliPolicies": cliPolicies,
			}),
		} as unknown as ToolSession);
		for (const command of [
			"marut -p auditless-kstage-v2 api POST /deploy",
			"echo ok && marut -p auditless-kstage-v2 api POST /deploy",
		]) {
			expect((await decision(literalBasePrompt, command)).policy, command).toBe("prompt");
		}
	});

	it("supports deny default in cliPolicies", async () => {
		const bash = makeBash({
			danger: { subcommands: { nuke: { default: "deny" } } },
		});
		const res = await decision(bash, "danger nuke --all");
		expect(res.policy).toBe("deny");
		expect(res.reason).toContain("denied");
	});
});
