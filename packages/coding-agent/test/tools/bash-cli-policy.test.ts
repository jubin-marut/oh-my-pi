import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { BashApprovalPatternRule, BashCliPolicies } from "@oh-my-pi/pi-coding-agent/exec/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { resolveApproval } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";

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

const GIT_READ_POLICIES: BashCliPolicies = {
	git: {
		...CLI_POLICIES.git!,
		subcommands: {
			config: {
				allowFlags: ["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--list", "-l"],
				allowKeyRead: {
					keyPattern: "^[A-Za-z][A-Za-z0-9-]*\\..+$",
					scopeFlags: [
						"--local",
						"--global",
						"--system",
						"--worktree",
						"--show-origin",
						"--show-scope",
						"--includes",
						"--no-includes",
						"--null",
						"-z",
						"--name-only",
						"--type=*",
						"--bool",
						"--int",
						"--bool-or-int",
						"--path",
						"--expiry-date",
						"--default=*",
					],
					verbs: { get: 1, list: 0 },
				},
				default: "prompt",
			},
			"sparse-checkout": { allow: ["list"], default: "prompt" },
		},
	},
};

function makeBash(
	cliPolicies: BashCliPolicies = CLI_POLICIES,
	cwd = "/tmp",
	patterns: BashApprovalPatternRule[] = [],
	allowCompound = false,
) {
	const settings = Settings.isolated({
		"bash.cliPolicies": cliPolicies,
		"bash.patterns": patterns,
		"bash.allowCompoundCommands": allowCompound,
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

describe("opt-in Git identity writes", () => {
	const git = GIT_READ_POLICIES.git!;
	const policies: BashCliPolicies = {
		git: {
			...git,
			subcommands: {
				...git.subcommands,
				config: {
					...git.subcommands.config,
					allowKeyWrite: { keys: ["user.name", "user.email"], scopeFlags: ["--local"], verb: "set" },
				},
			},
		},
	};
	const bash = makeBash(policies, "/private/tmp", [
		{ match: "git config *", approval: "prompt" },
		{ match: "git -C * config *", approval: "prompt" },
		{ match: "git tag *", approval: "prompt" },
	]);
	const resolve = (command: string) => resolveApproval(bash, { command }, "yolo");

	it.each([
		"git config user.email t@t",
		"git config --local user.name 'Test User'",
		"git config set user.email x",
		"git config set --local user.name 'Test User'",
		"git -C fixture config user.email x",
		"git init -q worktree; cd worktree; git config user.email t@t; git config user.name t; git commit -m test",
	])("allows %s", command => {
		expect(resolve(command).policy).toBe("allow");
	});

	it.each([
		"git config --global user.email x",
		"git config --system user.email x",
		"git config set --worktree user.email x",
		"git config --file=/tmp/x user.email x",
		"git config -f /tmp/x user.email x",
		"git config --blob=HEAD:config user.email x",
		"git config core.hooksPath /tmp/x",
		"git config include.path /tmp/x",
		"git config alias.x cmd",
		"git config gpg.program cmd",
		"git config credential.helper cmd",
		"git config diff.tool.command cmd",
		"git config --add user.email x",
		"git config --unset user.email",
		"git config --replace-all user.email x",
		"git config \"$KEY\" x",
		"git config user.name \"$VALUE\"",
		'KEY=user.email; git config "$KEY" x',
		'VALUE=t; git config user.name "$VALUE"',
		"git config set user.name x y",
		"git config user.name x --global",
		"GIT_CONFIG=/tmp/x git config user.email x",
		"export GIT_CONFIG=/tmp/x; git config user.email x",
		"git -C fixture config user.email x; git config --global user.name t",
	])("prompts for %s", command => {
		expect(resolve(command).policy).toBe("prompt");
	});

	it("keeps another shell segment's restriction after discarding the broad config prompt", () => {
		expect(resolve("git config user.email x; git tag release")).toMatchObject({
			policy: "prompt",
			reason: expect.stringContaining("git tag *"),
		});
	});

	it("allows the scoped write without a glob or permissive mode", () => {
		const withoutGlobs = makeBash(policies, "/private/tmp");
		expect(resolveApproval(withoutGlobs, { command: "git config user.email x" }, "always-ask"))
			.toMatchObject({ policy: "allow", source: "tool" });
	});

	it.each([
		["git config user.email t@t", "whoami", "prompt"],
		["git config user.email t@t", "touch /tmp/x", "prompt"],
		["git config user.email t@t", "rm /tmp/x", "deny"],
		["git config user.email t@t", "curl https://example.invalid", "prompt"],
		["git config user.email t@t", "git config credential.helper example", "prompt"],
		["git config core.sparseCheckout", "whoami", "prompt"],
		["git config core.sparseCheckout", "touch /tmp/x", "prompt"],
		["git config core.sparseCheckout", "rm /tmp/x", "deny"],
		["git config core.sparseCheckout", "curl https://example.invalid", "prompt"],
		["git config core.sparseCheckout", "git config credential.helper example", "prompt"],
	])("preserves the standalone verdict when %s is combined with %s", (config, other, expected) => {
		const tool = makeBash(policies, "/private/tmp", [
			{ match: "git config *", approval: "prompt" },
			{ match: "rm *", approval: "deny" },
			{ match: "curl *", approval: "prompt" },
		]);
		const approval = (command: string) => resolveApproval(tool, { command }, "always-ask").policy;
		expect(approval(config)).toBe("allow");
		expect(approval(other)).toBe(expected);
		for (const separator of ["\n", "; ", " && ", " || ", " | "]) {
			const command = `${config}${separator}${other}`;
			expect(approval(command), command).toBe(expected);
		}
	});

	it("uses the mode's fallback for an unmatched remainder and explicitly approves config-only lists", () => {
		expect(resolve("git config user.email t@t; whoami")).toMatchObject({ policy: "allow", source: "mode" });
		expect(
			resolveApproval(bash, { command: "git config user.email t@t; git config core.sparseCheckout" }, "always-ask"),
		).toMatchObject({ policy: "allow", source: "tool" });
	});

	it("combines a config proof with a normal compound allow, not a literal-only fallback", () => {
		const tool = makeBash(
			policies,
			"/private/tmp",
			[
				{ match: "git config *", approval: "prompt" },
				{ match: "whoami", approval: "allow" },
			],
			true,
		);
		for (const [command, expected] of [
			["git config user.email t@t && whoami", "allow"],
			["git config user.email t@t; whoami", "prompt"],
		] as const) {
			expect(resolveApproval(tool, { command }, "always-ask").policy, command).toBe(expected);
		}
	});

	it("does not exempt an unproven config write inside a substitution", () => {
		expect(
			resolve(`git config user.email t@t; printf '%s' "$(git config credential.helper example)"`).policy,
		).toBe("prompt");
	});
});

describe("Git read-only argv policy", () => {
	const bash = makeBash(GIT_READ_POLICIES);
	const resolve = (command: string) => resolveApproval(bash, { command }, "yolo");

	it.each([
		"git -C X config core.sparseCheckout",
		"git config --local --list",
		"git config --show-origin user.email",
		"git config --get-regexp '^core\\.'",
		"git config --type=bool --default=false core.sparseCheckout",
		"git config get user.name",
		"git config list --local",
		"git sparse-checkout list",
		"git -C X config core.sparseCheckout; git -C X sparse-checkout list; git -C repo config --local --list; git -C repo sparse-checkout list",
	])("allows %s", command => {
		expect(resolve(command).policy).toBe("allow");
	});

	it.each([
		"git config core.sparseCheckout true",
		"git config core.sparseCheckout=true",
		"git config --unset x",
		"git config --add a b",
		"git config --replace-all x.y z",
		"git config --rename-section x y",
		"git config --remove-section x",
		"git config --edit",
		"git config -e",
		"git config edit",
		"git config -f /tmp/x key",
		"git config --file=/tmp/x --list",
		"git config --blob=HEAD:config get user.name",
		"git config --type bool user.name",
		"git config --bool-extra core.sparseCheckout",
		"git config -zx core.sparseCheckout",
		"git config --list --unset x.y",
		"git config set a b",
		"git config unset user.name",
		"git config rename-section x y",
		"git config remove-section x",
		"git config get user.name value",
		"git config list user.name",
		"git config get $K",
		"git config --list $K",
		"git config $K",
		'git -C "$R" config core.sparseCheckout',
		"git sparse-checkout set x",
		"git sparse-checkout add x",
		"git sparse-checkout init",
		"git sparse-checkout disable",
		"git sparse-checkout reapply",
		"git -C X sparse-checkout list; git -C X sparse-checkout set x",
	])("prompts for %s", command => {
		expect(resolve(command).policy).toBe("prompt");
	});
});

function decision(bash: BashTool, command: string) {
	const raw = bash.approval({ command }, undefined);
	if (typeof raw === "string") return { policy: "allow", reason: undefined };
	return { policy: raw.policy ?? "prompt", reason: raw.reason };
}

describe("bash.cliPolicies argv-level approval matcher", () => {
	it("distinguishes git archive paths named 'config' from real git config writes", () => {
		const bash = makeBash();
		expect(decision(bash, "git -C /tmp/repo archive HEAD bin tests config roles").policy).toBe("allow");
		expect(decision(bash, "git -C /tmp/repo config --get user.email").policy).toBe("allow");
		expect(decision(bash, "git -C /tmp/repo config --list").policy).toBe("allow");
		expect(decision(bash, "git -C /tmp/repo config user.email x@y.com").policy).toBe("prompt");
		expect(decision(bash, "git -C /tmp/repo config core.hooksPath /dev/null").policy).toBe("prompt");
	});

	it("ignores quoted prose in git commit messages while still prompting promptGlobalFlags", () => {
		const bash = makeBash();
		expect(decision(bash, 'git -C /tmp/repo commit -m "prune git config and push globs"').policy).toBe("allow");
		expect(decision(bash, 'git -c user.name=x commit -m "ok"').policy).toBe("prompt");
		expect(decision(bash, "git --git-dir=/tmp/x status").policy).toBe("prompt");
	});

	it("allows omp config get/list while prompting omp config set/unset", () => {
		const bash = makeBash();
		expect(decision(bash, "omp config get modelRoles").policy).toBe("allow");
		expect(decision(bash, "omp config list").policy).toBe("allow");
		expect(decision(bash, "omp config set default foo").policy).toBe("prompt");
		expect(decision(bash, "omp config unset default").policy).toBe("prompt");
	});

	it("allows marut api GET even when piped to python3 -c with semicolons, while prompting writes and --allow-write", () => {
		const bash = makeBash();
		expect(
			decision(
				bash,
				'marut -p marutai-kstage api GET "/api/v1/orgs?limit=50" --json | python3 -c "import json; print(1)"',
			).policy,
		).toBe("allow");
		expect(
			decision(
				bash,
				'marut -p auditless-prod-2 api POST "/execute/query" --allow-write',
			).policy,
		).toBe("prompt");
		expect(
			decision(
				bash,
				'marut -p auditless-prod-2 api GET "/execute/query" --allow-write',
			).policy,
		).toBe("prompt");
		expect(
			decision(
				bash,
				'marut -p marutai-kstage api GET "/api/v1/orgs" && marut -p auditless-prod-2 api POST "/api/v1/admin"',
			).policy,
		).toBe("prompt");
	});

	it("distinguishes unresolved git branch deletion from protected branch deletion", () => {
		const bash = makeBash();
		const unresolved = decision(bash, 'git -C "$BS" branch -d agents/worktree-cleanup-receipts');
		expect(unresolved.policy).toBe("prompt");
		expect(unresolved.reason).toContain("unresolved repository or arguments");

		const protectedDel = decision(bash, "git branch -d main");
		expect(protectedDel.policy).toBe("prompt");
		expect(protectedDel.reason).toContain("protected deletion");
	});
	it("does not prompt uncertain global flag on ungoverned git subcommands, while prompting governed ones", () => {
		const bash = makeBash();
		expect(decision(bash, 'git --no-pager -C "$dir" status').policy).toBe("allow");
		expect(decision(bash, 'git -C"$dir" config user.email x@y.com').policy).toBe("prompt");
	});
	it("gates only prod profiles when promptGlobalFlagValuePattern is set, allowing non-prod kstage/dev writes", () => {
		const bash = makeBash({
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
		});
		expect(decision(bash, "marut -p auditless-kstage-v2 api POST /deploy --allow-write").policy).toBe("allow");
		expect(decision(bash, "marut -p dev-garuda api POST /deploy --allow-write").policy).toBe("allow");
		expect(decision(bash, "marut -p auditless-prod-2 api POST /deploy --allow-write").policy).toBe("prompt");
		expect(decision(bash, "marut -p oath-user-prod api POST /execute/query").policy).toBe("prompt");
		expect(decision(bash, "marut -p auditless-prod-2 api GET /status").policy).toBe("allow");
		expect(decision(bash, "marut api POST /deploy --allow-write").policy).toBe("prompt");
		expect(decision(bash, 'marut -p "$PROF" api POST /deploy --allow-write').policy).toBe("prompt");
		const withLegacyGlob = new BashTool({
			cwd: "/tmp",
			hasUI: true,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({
				"bash.allowCompoundCommands": true,
				"bash.patterns": [{ match: "marut *--allow-write*--header*", approval: "prompt" }],
				"bash.cliPolicies": {
					marut: {
						globalValueFlags: ["-p", "--profile"],
						promptGlobalFlagValuePattern: "(?:^|[-_])prod(?:$|[-_0-9])",
						subcommands: {
							api: { allow: ["GET"], promptFlags: ["--allow-write"], default: "prompt" },
						},
					},
				},
			}),
		} as unknown as ToolSession);
		expect(
			decision(
				withLegacyGlob,
				"echo ok && marut -p auditless-kstage-v2 api POST /deploy --allow-write --header 'X-Test: 1'",
			).policy,
		).toBe("allow");
		expect(
			decision(
				withLegacyGlob,
				"echo ok && marut -p auditless-prod-2 api POST /deploy --allow-write --header 'X-Test: 1'",
			).policy,
		).toBe("prompt");
	});

	it("supports deny default in cliPolicies", () => {
		const bash = makeBash({
			danger: { subcommands: { nuke: { default: "deny" } } },
		});
		const res = decision(bash, "danger nuke --all");
		expect(res.policy).toBe("deny");
		expect(res.reason).toContain("denied");
	});
});
