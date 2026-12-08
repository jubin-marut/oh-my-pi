import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveApproval } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { analyzeBashApproval } from "@oh-my-pi/pi-natives";
import { Settings } from "../../src/config/settings";
import { extractCommandUnits, stripHeredocBodies } from "../../src/tools/bash-approval-guards";
import {
	buildBashAuthzenRequest,
	createDurablePdpEvaluator,
	evaluateBashApprovalViaPdp,
} from "../../src/tools/bash-approval-pdp-adapter";

function createBashTool(
	settingsOverrides: Record<string, unknown> = {},
	opts: { cwd?: string; agentDir?: string; shell?: string; env?: Record<string, string> } = {},
): BashTool {
	const settings = Settings.isolated({
		"async.enabled": false,
		"bash.autoBackground.enabled": false,
		...settingsOverrides,
	});
	spyOn(settings, "getShellConfig").mockReturnValue({
		shell: opts.shell ?? "/bin/bash",
		args: ["-c"],
		env: opts.env ?? {},
		prefix: undefined,
	});
	if (opts.agentDir !== undefined) spyOn(settings, "getAgentDir").mockReturnValue(opts.agentDir);
	return new BashTool({ settings, cwd: opts.cwd } as unknown as ConstructorParameters<typeof BashTool>[0]);
}

function withGitRepo(fn: (cwd: string, git: (args: string[]) => string) => void): void {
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
		fn(root, git);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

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
		["gh api graphql -X POST -f query='query { viewer { login } }'", "allow"],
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
	] as const)("classifies %s -> %s", (command, policy) => {
		const bash = createBashTool({ "bash.patterns": allowAll });
		expect(resolveApproval(bash, { command }, "yolo").policy).toBe(policy);
	});

	it("preserves deny precedence over semantic mutation guards", () => {
		const bash = createBashTool({
			"bash.patterns": [...allowAll, { match: "gh * PATCH *", approval: "deny" }],
		});
		expect(resolveApproval(bash, { command: "gh api -X PATCH repos/example/example" }, "yolo").policy).toBe("deny");
	});

	it("does not false-positive on shell variable destinations (extension immutability enforced at OS/Nix layer)", () => {
		const bash = createBashTool({ "bash.patterns": allowAll }, { cwd: "/tmp" });
		expect(
			resolveApproval(bash, { command: 'set -euo pipefail\nBACKUP_DIR="/tmp/b"\nmkdir -p "$BACKUP_DIR"' }, "yolo").policy,
		).toBe("allow");
	});
	it("allows git worktree list, prune, and add even with variable paths, while still prompting worktree remove", () => {
		const bash = createBashTool({ "bash.patterns": allowAll }, { cwd: "/tmp" });
		expect(resolveApproval(bash, { command: 'git -C "$r" worktree list --porcelain' }, "yolo").policy).toBe("allow");
		expect(resolveApproval(bash, { command: 'git -C "$REPO" worktree prune' }, "yolo").policy).toBe("allow");
		expect(
			resolveApproval(bash, { command: 'git -C /tmp/repo worktree add -b feat/x "$WT" origin/kstage' }, "yolo").policy,
		).toBe("allow");
		expect(resolveApproval(bash, { command: 'git -C "$r" worktree remove foo' }, "yolo").policy).toBe("prompt");
	});
	it("allows safe feature push in multiline && \\ chain with $() under git push * rule", () => {
		withGitRepo(cwd => {
			const bash = createBashTool({ "bash.patterns": [{ match: "git push *", approval: "prompt" }] }, { cwd: "/tmp" });
			const cmd = `W=${cwd} && cd "$W" && \\\necho ok && \\\ngit push -u origin feature/topic && \\\nPR=$(echo ok)`;
			expect(resolveApproval(bash, { command: cmd }, "yolo").policy).toBe("allow");
		});
	});
	it("clears the broad push prompt only for proven feature pushes with output filters", () => {
		withGitRepo((cwd, git) => {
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
				expect(resolveApproval(bash, { command }, "yolo").policy, command).toBe(policy);
			}
		});
	});
	it("preserves a filtered push proof across semicolon-separated commands", () => {
		withGitRepo((repo, git) => {
			git(["branch", "feat"]);
			const bash = createBashTool({ "bash.patterns": [{ match: "git -* push *", approval: "prompt" }] }, { cwd: "/tmp" });
			const push = "git -C $W push -q origin feat";
			const loop = `for i in $(seq 1 3); do n=$(gh api repos/example/example/actions/runs --jq '.total_count'); [ "$n" -gt 0 ] && break; sleep 20; done; echo "runs=$n"`;
			for (const [command, policy] of [
				[`git -C ${repo} push -q origin feat 2>&1 | tail -n 1; echo done`, "allow"],
				[`W=${repo}; ${push} 2>&1 | tail -n 1`, "allow"],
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
				expect(resolveApproval(bash, { command }, "yolo").policy, command).toBe(policy);
			}
			const denyApi = createBashTool(
				{ "bash.patterns": [{ match: "git -* push *", approval: "prompt" }, { match: "gh api *", approval: "deny" }] },
				{ cwd: "/tmp" },
			);
			const command = `W=${repo}; ${push} 2>&1 | tail -n 1; ${loop}`;
			expect(resolveApproval(denyApi, { command }, "yolo").policy).toBe("deny");
		});
	});
	it("proves scratch-worktree paths across loops, substitutions, and directory changes", () => {
		withGitRepo(repo => {
			const bash = createBashTool({ "bash.patterns": allowAll }, { cwd: "/tmp" });
			const preamble = `R=${repo}; L=${repo}; S=${repo}/scratch;`;
			const run =
				"git -C $R fetch -q origin; git -C $R worktree add -q --detach $S HEAD; " +
				"for d in . packages/coding-agent; do [ -e $S/$d/node_modules ] || ln -s $L/$d/node_modules $S/$d/node_modules; done; " +
				"G=viewer.generated.json; [ -e $S/$G ] || cp $L/$G $S/$G; " +
				"cd $S/packages/coding-agent && OMP_USE_LOCAL_PDP=1 timeout 20 bun test $(ls test/*.test.ts) 2>&1 | grep -E 'pass|fail'; " +
				"cd /; for d in . packages/coding-agent; do [ -L $S/$d/node_modules ] && unlink $S/$d/node_modules; done; " +
				"git -C $R worktree remove $S 2>&1 | tail -1; echo cleaned";
			for (const [command, policy] of [
				[`${preamble} ${run}`, "allow"],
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
				expect(resolveApproval(bash, { command }, "yolo").policy, command).toBe(policy);
			}
		});
	});
	it("does not substitute values for directory variables that the shell manages", () => {
		withGitRepo(repo => {
			const bash = createBashTool({ "bash.patterns": allowAll }, { cwd: "/tmp" });
			for (const variable of ["PWD", "OLDPWD"]) {
				const command = `${variable}=${repo}; cd /; git -C "$${variable}" worktree remove /tmp/scratch`;
				expect(resolveApproval(bash, { command }, "yolo").policy, variable).toBe("prompt");
			}
		});
	});
	it("keeps an absolute Git -C independent of an unproven shell cwd", () => {
		withGitRepo(repo => {
			const bash = createBashTool({ "bash.patterns": allowAll }, { cwd: "/tmp" });
			const policy = (directory: string) =>
				resolveApproval(bash, { command: `cd "$UNPROVEN"; git -C ${directory} worktree remove /tmp/scratch` }, "yolo")
					.policy;
			expect(policy(repo)).toBe("allow");
			expect(policy(path.basename(repo))).toBe("prompt");
		});
	});
	it("allows read-only git config chained with non-git commands under git config * rule, while prompting writes", () => {
		const bash = createBashTool({ "bash.patterns": [{ match: "git config *", approval: "prompt" }] }, { cwd: "/tmp" });
		expect(resolveApproval(bash, { command: "printf 'tools\\n' && git config --get user.name" }, "yolo").policy).toBe(
			"allow",
		);
		expect(resolveApproval(bash, { command: "printf 'tools\\n' && git config user.name foo" }, "yolo").policy).toBe(
			"prompt",
		);
	});
	it("allows non-force git worktree remove whose path contains -f under *-f* rule, while prompting real -f/--force", () => {
		const bash = createBashTool(
			{ "bash.patterns": [{ match: "git -C * worktree remove *-f*", approval: "prompt" }] },
			{ cwd: "/tmp" },
		);
		expect(
			resolveApproval(
				bash,
				{ command: "git -C /tmp/repo worktree remove -- /tmp/.worktrees/memory-farm-hooks-five-homes" },
				"yolo",
			).policy,
		).toBe("allow");
		expect(
			resolveApproval(bash, { command: "git -C /tmp/repo worktree remove -f /tmp/.worktrees/foo" }, "yolo").policy,
		).toBe("prompt");
	});
	it("allows git -C <dir> push -u origin <feature> under git -* push * rule, while still prompting git -c push", () => {
		withGitRepo(cwd => {
			const bash = createBashTool(
				{ "bash.patterns": [{ match: "git -* push *", approval: "prompt" }] },
				{ cwd },
			);
			expect(resolveApproval(bash, { command: `git -C ${cwd} push -u origin feature/topic` }, "yolo").policy).toBe(
				"allow",
			);
			expect(
				resolveApproval(bash, { command: "git -c user.name=x push -u origin feature/topic" }, "yolo").policy,
			).toBe("prompt");
		});
	});
	it("allows atomic multi-refspec commit-SHA feature pushes with exact force-with-lease, while prompting protected targets", () => {
		withGitRepo((cwd, git) => {
			const sha = git(["rev-parse", "HEAD"]).trim();
			const bash = createBashTool(
				{ "bash.patterns": [{ match: "git push *", approval: "prompt" }] },
				{ cwd },
			);
			expect(
				resolveApproval(
					bash,
					{
						command: `git -C ${cwd} push --force-with-lease=refs/heads/agents/topic:${sha} --atomic origin ${sha}:refs/heads/memory/backup-${sha.slice(0, 8)} ${sha}:refs/heads/agents/topic`,
					},
					"yolo",
				).policy,
			).toBe("allow");
			expect(
				resolveApproval(
					bash,
					{
						command: `git -C ${cwd} push --force-with-lease=refs/heads/main:${sha} --atomic origin ${sha}:refs/heads/main`,
					},
					"yolo",
				).policy,
			).toBe("prompt");
		});
	});
	it("allows proven feature push chained with non-git commands under broad git push * rules, while still prompting protected pushes", () => {
		withGitRepo(cwd => {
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
				resolveApproval(
					bash,
					{ command: `cd ${cwd} && echo ok && git push -u origin feature/topic` },
					"yolo",
				).policy,
			).toBe("allow");
			expect(
				resolveApproval(
					bash,
					{ command: `cd ${cwd} && echo ok && git push origin main` },
					"yolo",
				).policy,
			).toBe("prompt");
		});
	});
	it("resolves literal WT=/path assignments for git -C \"$WT\" push origin <feature>, while still prompting dynamic WT", () => {
		withGitRepo(cwd => {
			const bash = createBashTool(
				{
					"bash.allowCompoundCommands": true,
					"bash.patterns": [{ match: "git -* push *", approval: "prompt" }],
				},
				{ cwd },
			);
			expect(
				resolveApproval(
					bash,
					{ command: `WT=${cwd}\ngit -C "$WT" push -u origin feature/topic` },
					"yolo",
				).policy,
			).toBe("allow");
			expect(
				resolveApproval(
					bash,
					{ command: 'WT=$(pwd)\ngit -C "$WT" push -u origin feature/topic' },
					"yolo",
				).policy,
			).toBe("prompt");
		});
	});
	it("allows feature-branch push --delete on origin, while still prompting protected branch deletes", () => {
		withGitRepo(cwd => {
			const bash = createBashTool(
				{
					"bash.allowCompoundCommands": true,
					"bash.patterns": [{ match: "git -* push *", approval: "prompt" }],
				},
				{ cwd },
			);
			expect(
				resolveApproval(
					bash,
					{ command: `git -C ${cwd} push origin --delete oath/329-paired-runner` },
					"yolo",
				).policy,
			).toBe("allow");
			expect(
				resolveApproval(
					bash,
					{ command: `git -C ${cwd} push origin --delete main` },
					"yolo",
				).policy,
			).toBe("prompt");
		});
	});
	it("tracks cd <worktree> across multiline commit + push commands in rawSegments", () => {
		withGitRepo(cwd => {
			const bash = createBashTool(
				{
					"bash.allowCompoundCommands": true,
					"bash.patterns": [{ match: "git push *", approval: "prompt" }],
				},
				{ cwd: "/tmp" },
			);
			expect(
				resolveApproval(
					bash,
					{ command: `cd ${cwd} && git commit -m "line1\n- line2" && git push -u origin feature/topic` },
					"yolo",
				).policy,
			).toBe("allow");
		});
	});
	it("allows git reset --hard and restore inside .worktrees/ via cd or WT= var, while prompting outside .worktrees/", () => {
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
				resolveApproval(bash, { command: `cd ${wtDir} && git reset --hard origin/main` }, "yolo").policy,
			).toBe("allow");
			expect(
				resolveApproval(bash, { command: `WT=${wtDir}\ngit -C "$WT" restore --staged foo.ts` }, "yolo").policy,
			).toBe("allow");
			expect(
				resolveApproval(bash, { command: `cd ${mainDir} && git reset --hard origin/main` }, "yolo").policy,
			).toBe("prompt");
		} finally {
			fs.rmSync(wtRoot, { recursive: true, force: true });
		}
	});
	it("resolves literal W=/path && cd \"$W\" && git push in andChain", () => {
		withGitRepo(cwd => {
			const bash = createBashTool(
				{
					"bash.allowCompoundCommands": true,
					"bash.patterns": [{ match: "git push *", approval: "prompt" }],
				},
				{ cwd: "/tmp" },
			);
			expect(
				resolveApproval(bash, { command: `W=${cwd} && cd "$W" && git push -u origin feature/topic` }, "yolo").policy,
			).toBe("allow");
		});
	});
	describe("Inbox head-pinned merges", () => {
		const repo = "jubin-marut/tooling";
		const headSha = "a".repeat(40);
		const baseSha = "b".repeat(40);
		const merge = `gh pr merge 15 --repo ${repo} --merge --match-head-commit ${headSha}`;
		const pull = {
			head: { sha: headSha, ref: "topic", repo: { full_name: repo } },
			base: { sha: baseSha, ref: "main", repo: { full_name: repo } },
			changed_files: 1,
		};
		const rulesetId = 1729;
		const ruleset = {
			id: rulesetId,
			source: repo,
			source_type: "Repository",
			target: "branch",
			enforcement: "active",
			bypass_actors: [],
			conditions: { ref_name: { include: ["~ALL"], exclude: ["refs/heads/main"] } },
			rules: [{ type: "update", parameters: { update_allows_fetch_and_merge: false } }],
		};
		const files = [{ filename: "src/index.ts", status: "modified" }];
		const trustedBinary = "/usr/bin/true";
		const pullPath = `repos/${repo}/pulls/15`;
		const rulesetPath = `repos/${repo}/rulesets/${rulesetId}?includes_parents=false`;
		const filesPath = `${pullPath}/files?per_page=100`;
		const comparePath = `repos/${repo}/compare/${baseSha}...${headSha}?per_page=1`;
		const realSpawnSync = Bun.spawnSync;
		const workCedarDir = process.env.OMP_TEST_WORK_CEDAR_DIR;
		const workPdpBin = process.env.OMP_TEST_DURABLE_PDP_BIN;
		const workPdpPython = process.env.OMP_TEST_DURABLE_PDP_PYTHON ?? "python3";
		const inputFor = (command: string, baseKind: "unmatched" | "prompt" | "deny" = "unmatched") => ({
			command,
			analysis: analyzeBashApproval(command, "bash"),
			allowedEnvVars: [],
			extensionRoot: "/tmp/extensions",
			baseKind,
			basePromptMatch: baseKind === "prompt" ? "gh pr merge *" : undefined,
			matchesPattern: () => false,
		});
		let api: Map<string, unknown[]>;
		let requests: string[];
		let cedar: "allow" | "prompt" | "deny";
		let initialRole: string | undefined;
		let initialProdRepos: string | undefined;
		let initialTargets: string | undefined;

		beforeEach(() => {
			initialRole = process.env.OMP_ROLE;
			initialProdRepos = process.env.OMP_GITHUB_PROD_REPOS;
			initialTargets = process.env.OMP_GITHUB_INBOX_MERGE_TARGETS;
			process.env.OMP_ROLE = "inbox";
			delete process.env.OMP_GITHUB_PROD_REPOS;
			process.env.OMP_GITHUB_INBOX_MERGE_TARGETS = JSON.stringify([{ repo, base: "main", rulesetId }]);
			api = new Map<string, unknown[]>([
				[pullPath, [pull, pull]], [rulesetPath, [ruleset]], [filesPath, [files]], [comparePath, [files]],
			]);
			requests = [];
			cedar = "allow";
			spyOn(Bun, "which").mockReturnValue(trustedBinary);
			spyOn(Bun, "spawnSync").mockImplementation((argv, options) => {
				if (!Array.isArray(argv)) throw new Error("Expected an argument vector");
				if (workPdpBin && argv[0] === workPdpBin) return realSpawnSync([workPdpPython, ...argv], options);
				if (argv[0] === "/fixture/durable-pdp") {
					return realSpawnSync(["/usr/bin/printf", "%s", JSON.stringify({
						decision: cedar === "allow",
						context: {
							disposition: cedar,
							reason_codes: cedar === "prompt" ? ["no_matching_allow"] : ["fixture-policy"],
							obligations: [],
						},
					})]);
				}
				const apiIndex = argv.indexOf("api");
				if (argv[0] !== trustedBinary || apiIndex === -1 ||
					argv.slice(apiIndex + 1, apiIndex + 5).join(" ") !== "--hostname github.com --method GET") {
					throw new Error("Expected an explicit GitHub GET");
				}
				const endpoint = argv[apiIndex + 5]!;
				requests.push(endpoint);
				const data = api.get(endpoint)?.shift();
				return data === undefined
					? realSpawnSync(["/usr/bin/false"])
					: realSpawnSync(["/usr/bin/printf", "%s", JSON.stringify(data)]);
			});
		});

		afterEach(() => {
			spyOn(Bun, "which").mockRestore();
			spyOn(Bun, "spawnSync").mockRestore();
			if (initialRole === undefined) delete process.env.OMP_ROLE;
			else process.env.OMP_ROLE = initialRole;
			if (initialProdRepos === undefined) delete process.env.OMP_GITHUB_PROD_REPOS;
			else process.env.OMP_GITHUB_PROD_REPOS = initialProdRepos;
			if (initialTargets === undefined) delete process.env.OMP_GITHUB_INBOX_MERGE_TARGETS;
			else process.env.OMP_GITHUB_INBOX_MERGE_TARGETS = initialTargets;
		});

		const policy = (command: string) => resolveApproval(
			createBashTool({}, { cwd: "/tmp/inbox" }), { command }, "yolo",
		).policy;

		it.each([
			merge,
			merge.replace("--repo", "-R"),
			merge.replace("gh ", "ghx run work -- "),
			merge.replace("gh ", "ghx run work -- ").replace("--repo", "-R"),
		])("allows verified %s", command => {
			expect(policy(command)).toBe("allow");
			expect(requests).toEqual([pullPath, rulesetPath, filesPath, comparePath, pullPath]);
		});

		it("only supersedes a broad merge prompt, not a repo-specific one", () => {
			const generic = createBashTool({ "bash.patterns": [{ match: "gh pr merge *", approval: "prompt" }] });
			const specific = createBashTool({
				"bash.patterns": [{ match: `gh pr merge * --repo ${repo} *`, approval: "prompt" }],
			});
			expect(resolveApproval(generic, { command: merge }, "yolo").policy).toBe("allow");
			expect(resolveApproval(specific, { command: merge }, "yolo").policy).toBe("prompt");
			expect(requests).toEqual([pullPath, rulesetPath, filesPath, comparePath, pullPath]);
		});

		it("does not use evidence from github.com to approve another GitHub host", () => {
			const bash = createBashTool({}, { cwd: "/tmp", env: { GH_HOST: "github.example" } });
			expect(resolveApproval(bash, { command: merge }, "yolo").policy).toBe("prompt");
			expect(requests).toEqual([]);
		});

		it.each([
			`gh pr ready 15 --repo ${repo}`,
			`gh pr close 15 --repo ${repo}`,
			`gh pr reopen 15 --repo ${repo}`,
			`gh pr edit 15 --repo ${repo} --base production`,
			`gh pr review 15 --repo ${repo} --approve`,
			`gh pr comment 15 --repo ${repo} --body hi`,
			`gh pr create --repo ${repo} --title topic`,
			`gh pr merge 15 --repo ${repo} --body --help`,
			`true && ${merge} --admin`,
			`${merge}; gh pr ready 15 --repo ${repo}`,
			'true && gh pr "$operation" 15',
			'true && "$gh" pr merge 15',
			'true && gh "$group" merge 15',
			'echo "$(gh pr close 15)"',
			merge.replace(repo, "Marut-AI/tooling"),
			merge.replace(repo, "jubin-marut/tooling-PROD"),
			merge.replace(repo, "github.example/jubin-marut/tooling"),
			merge.replace("gh ", "ghx run personal -- "),
			merge.replace("gh ", "command gh "),
			`OMP_ROLE=inbox ${merge}`,
			merge.replace(" --merge", " --squash"),
			merge.replace(" --merge", " --rebase"),
			`${merge} --admin`,
			`${merge} --auto`,
			`${merge} --delete-branch`,
			`${merge} --body "not part of approval"`,
			merge.split(" --match-head-commit")[0]!,
			merge.replace(headSha, "abc123"),
			merge.replace(headSha, "g".repeat(40)),
			merge.replace(headSha, '"$HEAD_SHA"'),
			merge.replace("15", "feature/topic"),
			`gh pr ready 15 --repo ${repo} && ${merge}`,
			`ghx run work -- pr ready 15 --repo ${repo} && ${merge.replace("gh ", "ghx run work -- ")}`,
			`${merge} | head -1`,
			`${merge} >/tmp/merge-log`,
			`echo preface; ${merge}`,
		])("prompts without lookup for %s", command => {
			expect(policy(command)).toBe("prompt");
			expect(requests).toEqual([]);
		});

		it("does not grant by cwd, by command assignment, or to another role", () => {
			delete process.env.OMP_ROLE;
			expect(policy(merge)).toBe("prompt");
			process.env.OMP_ROLE = "omp";
			expect(policy(merge)).toBe("prompt");
			expect(policy(`OMP_ROLE=inbox ${merge}`)).toBe("prompt");
			expect(requests).toEqual([]);
		});

		it.each([
			["allow", "allow"],
			["prompt", "prompt"],
			["deny", "deny"],
		] as const)("preserves a non-Inbox operator %s rule", (approval, expected) => {
			process.env.OMP_ROLE = "omp";
			for (const command of [merge, merge.replace("gh ", "ghx run work -- "), `${merge} --delete-branch`]) {
				const bash = createBashTool({ "bash.patterns": [{ match: command, approval }] });
				expect(resolveApproval(bash, { command }, "yolo").policy).toBe(expected);
			}
			expect(requests).toEqual([]);
		});

		it.each([`${merge} --delete-branch`, "gh pr ready 15", "ghx run work -- pr edit 15 --title topic"])(
			"turns a glob allow into a prompt for an Inbox mutation: %s", command => {
				const bash = createBashTool({ "bash.patterns": [{ match: command, approval: "allow" }] });
				expect(resolveApproval(bash, { command }, "yolo").policy).toBe("prompt");
				expect(requests).toEqual([]);
			},
		);

		it.each(["gh pr view 15", "gh pr close --help", 'true && echo "gh pr close 15"'])(
			"does not prompt for a read or data containing a PR verb: %s", command => {
				expect(policy(command)).toBe("allow");
				expect(requests).toEqual([]);
			},
		);

		it.each([
			undefined,
			"[]",
			"{broken",
			JSON.stringify([{ repo: "jubin-marut/other", base: "main", rulesetId }]),
			JSON.stringify([{ repo, base: "*", rulesetId }]),
			JSON.stringify([{ repo, base: "main", rulesetId }, { repo, base: "main", rulesetId }]),
		])("prompts without a usable configured target: %s", value => {
			if (value === undefined) delete process.env.OMP_GITHUB_INBOX_MERGE_TARGETS;
			else process.env.OMP_GITHUB_INBOX_MERGE_TARGETS = value;
			expect(policy(merge)).toBe("prompt");
			expect(requests).toEqual([]);
		});

		it("prompts on an allowlist miss even for a normally non-production branch", () => {
			api.set(pullPath, [{ ...pull, base: { ...pull.base, ref: "staging" } }]);
			expect(policy(merge)).toBe("prompt");
			expect(requests).toEqual([pullPath]);
		});

		it.each([
			["a disabled ruleset", { ...ruleset, enforcement: "disabled" }],
			["an evaluation-only ruleset", { ...ruleset, enforcement: "evaluate" }],
			["a tag ruleset", { ...ruleset, target: "tag" }],
			["a different ruleset ID", { ...ruleset, id: rulesetId + 1 }],
			["a ruleset from another repo", { ...ruleset, source: "jubin-marut/other" }],
			["an inherited ruleset", { ...ruleset, source_type: "Organization" }],
			["an undisclosed bypass list", { ...ruleset, bypass_actors: undefined }],
			["a configured bypass", { ...ruleset, bypass_actors: [{ actor_id: 17 }] }],
			["a bypass for the current actor", { ...ruleset, current_user_can_bypass: "always" }],
			["a ruleset that doesn't protect newly created branches", {
				...ruleset, conditions: { ref_name: { include: ["refs/heads/production"], exclude: ["refs/heads/main"] } },
			}],
			["a ruleset excluding another branch", {
				...ruleset, conditions: { ref_name: { include: ["~ALL"], exclude: ["refs/heads/main", "refs/heads/prod"] } },
			}],
			["a ruleset with a wildcard exclusion", {
				...ruleset, conditions: { ref_name: { include: ["~ALL"], exclude: ["refs/heads/main*"] } },
			}],
			["a ruleset without a branch update restriction", { ...ruleset, rules: [{ type: "creation" }] }],
			["a ruleset whose update behavior is undisclosed", { ...ruleset, rules: [{ type: "update" }] }],
			["a ruleset allowing upstream fetch and merge", {
				...ruleset, rules: [{ type: "update", parameters: { update_allows_fetch_and_merge: true } }],
			}],
		])("prompts for %s even at the allowlisted current base", (_label, result) => {
			api.set(rulesetPath, [result]);
			expect(policy(merge)).toBe("prompt");
		});

		it("blocks the configured production repository without lookup", () => {
			process.env.OMP_GITHUB_PROD_REPOS = "another, JUBIN-MARUT/Tooling";
			expect(policy(merge)).toBe("prompt");
			expect(requests).toEqual([]);
		});

		it.each(["prod", "production", "release/current"])("prompts for a %s base", ref => {
			process.env.OMP_GITHUB_INBOX_MERGE_TARGETS = JSON.stringify([{ repo, base: ref, rulesetId }]);
			api.set(pullPath, [{ ...pull, base: { ...pull.base, ref } }]);
			expect(policy(merge)).toBe("prompt");
		});

		it.each(["staging", "kstage"])("allows a verified non-production %s base", ref => {
			process.env.OMP_GITHUB_INBOX_MERGE_TARGETS = JSON.stringify([{ repo, base: ref, rulesetId }]);
			api.set(rulesetPath, [{
				...ruleset, conditions: { ref_name: { include: ["~ALL"], exclude: [`refs/heads/${ref}`] } },
			}]);
			const pr = { ...pull, base: { ...pull.base, ref } };
			api.set(pullPath, [pr, pr]);
			expect(policy(merge)).toBe("allow");
		});

		it.each([
			["a different head", { ...pull, head: { ...pull.head, sha: "c".repeat(40) } }],
			["a fork head", { ...pull, head: { ...pull.head, repo: { full_name: "fork/tooling" } } }],
			["a different base repository", { ...pull, base: { ...pull.base, repo: { full_name: "other/tooling" } } }],
			["an ambiguous PR response", { head: { sha: headSha } }],
			["more files than the bounded lookup can verify", { ...pull, changed_files: 101 }],
		])("prompts for %s", (_label, result) => {
			api.set(pullPath, [result]);
			expect(policy(merge)).toBe("prompt");
		});

		it.each([
			"deploy/app.yml", ".github/workflows/release.yml", "infra/terraform/main.tf", "manifests/prod/app.yml",
			"policies/cedar/bash/policies.cedar", "omp/bash-approval-overrides.work.json", "nix/flake.nix",
			"bin/perms-work", "fixtures/secrets.json", ".config/nested/work-credential.json",
			"certs/server.pem", "certs/signing.key", "auth/access-token.json",
		])("prompts for a change under %s", filename => {
			api.set(filesPath, [[{ filename, status: "modified" }]]);
			expect(policy(merge)).toBe("prompt");
		});

		it("prompts for a rename out of a protected directory", () => {
			api.set(filesPath, [[{ filename: "src/new.ts", previous_filename: "deploy/old.ts", status: "renamed" }]]);
			expect(policy(merge)).toBe("prompt");
		});

		it.each([pullPath, rulesetPath, filesPath, comparePath])("prompts if a GitHub GET fails: %s", endpoint => {
			api.delete(endpoint);
			expect(policy(merge)).toBe("prompt");
		});

		it("prompts on incomplete or uncorroborated file evidence", () => {
			api.set(filesPath, [[]]);
			expect(policy(merge)).toBe("prompt");
			api.set(pullPath, [pull]);
			api.set(rulesetPath, [ruleset]);
			api.set(filesPath, [files]);
			api.set(comparePath, [[{ filename: "elsewhere/index.ts", status: "modified" }]]);
			expect(policy(merge)).toBe("prompt");
		});

		it("prompts when the PR is retargeted during verification", () => {
			api.set(pullPath, [pull, { ...pull, base: { ...pull.base, ref: "production" } }]);
			expect(policy(merge)).toBe("prompt");
		});

		it.each([
			["allow", merge, "allow"],
			// A Cedar permit cannot authorize wrong-shaped or chained Inbox PR mutations.
			["allow", `${merge} --admin`, "prompt"],
			["allow", `gh pr ready 15 --repo ${repo} && ${merge}`, "prompt"],
			["prompt", merge, "prompt"],
			["deny", merge, "deny"],
		] as const)("intersects Cedar %s with the local floor for %s", (disposition, command, expected) => {
			cedar = disposition;
			const evaluator = createDurablePdpEvaluator({ binPath: "/fixture/durable-pdp", cedarDir: "/fixture/cedar" });
			expect(evaluateBashApprovalViaPdp(inputFor(command), evaluator, () => ({
				verdict: "allow", reason: "fuzzy fixture",
			})).kind).toBe(expected);
		});

		describe.skipIf(!workCedarDir || !workPdpBin)("real Work Cedar policy", () => {
			const evaluator = createDurablePdpEvaluator({
				binPath: workPdpBin!, cedarDir: workCedarDir!, timeoutMs: 5_000,
			});

			it("changes the real Work Cedar --admin allow into an Inbox prompt", () => {
				const input = inputFor(`${merge} --admin`);
				const raw = realSpawnSync([workPdpPython, workPdpBin!, "evaluate", "--cedar-dir", workCedarDir!], {
					stdin: Buffer.from(JSON.stringify(buildBashAuthzenRequest(input))),
					stdout: "pipe",
					stderr: "pipe",
				});
				expect(raw.exitCode).toBe(0);
				const cedarResponse = JSON.parse(raw.stdout.toString());
				expect(cedarResponse.context.disposition).toBe("allow");
				expect(cedarResponse.context.reason_codes).toContain("allow-inbox-work-tooling-merge");
				expect(evaluateBashApprovalViaPdp(input, evaluator).kind).toBe("prompt");
			});

			it.each([
				[merge, "unmatched", "allow"],
				[`true && ${merge}`, "unmatched", "allow"],
				[`true && ${merge}`, "prompt", "prompt"],
				[`true && ${merge} --admin`, "unmatched", "prompt"],
				[`x; ${merge} --admin`, "unmatched", "prompt"],
				[`gh pr ready 15 --repo ${repo} && ${merge}`, "unmatched", "prompt"],
				[`${merge}; gh pr ready 15 --repo ${repo}`, "unmatched", "prompt"],
				[merge.replace(" --merge", " --squash"), "unmatched", "prompt"],
				['true && gh pr "$operation" 15', "unmatched", "prompt"],
				['true && echo "gh pr close 15"', "unmatched", "allow"],
			] as const)("evaluates %s with base %s as %s", (command, baseKind, expected) => {
				expect(evaluateBashApprovalViaPdp(inputFor(command, baseKind), evaluator).kind).toBe(expected);
			});

			it.each(["[]", JSON.stringify([{ repo, base: "*", rulesetId }])])(
				"keeps prompting with no exact target admission: %s", targets => {
					process.env.OMP_GITHUB_INBOX_MERGE_TARGETS = targets;
					expect(evaluateBashApprovalViaPdp(inputFor(merge), evaluator).kind).toBe("prompt");
					expect(requests).toEqual([]);
				},
			);

			it.each([
				[merge, "unmatched", "prompt"],
				["gh pr ready 15", "unmatched", "allow"],
				["gh pr edit 15 --title topic", "unmatched", "allow"],
				["gh pr view 15", "deny", "deny"],
			] as const)("preserves non-Inbox Cedar outcomes for %s (base %s)", (command, baseKind, expected) => {
				process.env.OMP_ROLE = "firstmate";
				expect(evaluateBashApprovalViaPdp(inputFor(command, baseKind), evaluator).kind).toBe(expected);
				expect(requests).toEqual([]);
			});
		});
	});

	it("allows proven feature-branch push and git config read, while prompting protected/tag/symlink pushes", () => {
		withGitRepo((cwd, git) => {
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
			const policy = (command: string) => resolveApproval(bash, { command }, "yolo").policy;

			// Feature branch push succeeds through broad `git push` prompt.
			expect(policy("git push origin feature/topic")).toBe("allow");
			expect(policy("git push -u origin feature/topic")).toBe("allow");
			expect(policy("git push")).toBe("allow");
			// Protected branch, tags, non-origin, and force still prompt.
			expect(policy("git push origin main")).toBe("prompt");
			expect(policy("git push origin feature/topic:main")).toBe("prompt");
			expect(policy("git push --tags origin feature/topic")).toBe("prompt");
			expect(policy("git push upstream feature/topic")).toBe("prompt");
			expect(policy("git push --force origin feature/topic")).toBe("prompt");
			// Read-only git config succeeds; write prompts.
			expect(policy("git config --get user.name")).toBe("allow");
			expect(policy("git config --list")).toBe("allow");
			expect(policy("git config user.name Evil")).toBe("prompt");
			// Scratch worktree removal whose HEAD is already on feature/topic succeeds.
			const wtDir = path.join("/tmp", `omp-v1941-wt-${Date.now()}`);
			try {
				git(["worktree", "add", "-b", "scratch-wt", wtDir]);
				expect(policy(`git worktree remove ${wtDir}`)).toBe("allow");
			} finally {
				fs.rmSync(wtDir, { recursive: true, force: true });
			}
		});
	});

	it("only auto-approves registered, unlocked review worktrees addressed by an exact remove command", () => {
		withGitRepo((cwd, git) => {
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
			const policy = (args: string) =>
				resolveApproval(bash, { command: `git -C ${cwd} worktree remove ${args}` }, "yolo").policy;
			try {
				git(["worktree", "add", "--detach", review]);
				git(["worktree", "add", "--detach", elsewhere]);
				fs.symlinkSync(elsewhere, alias);
				fs.mkdirSync(missing);
				expect(policy(`--force ${review}`)).toBe("allow");
				expect(policy(review)).toBe("allow");
				expect(policy(`--force ${alias}`)).toBe("prompt");
				expect(policy(`--force --force ${review}`)).toBe("prompt");
				expect(policy(`${review} --force`)).toBe("prompt");
				expect(policy(missing)).toBe("prompt");
				expect(policy(`--force /tmp/../tmp/${path.basename(review)}`)).toBe("prompt");
				git(["worktree", "lock", "--reason", "still in use", review]);
				expect(policy(`--force ${review}`)).toBe("prompt");
				expect(policy(review)).toBe("prompt");
			} finally {
				for (const target of [review, alias, missing, elsewhere]) fs.rmSync(target, { recursive: true, force: true });
			}
		});
	});

	it("prompts when -C is inside a review worktree retaining the only detached commit", () => {
		withGitRepo((cwd, git) => {
			const review = fs.mkdtempSync("/tmp/review-omp-");
			try {
				git(["worktree", "add", "--detach", review]);
				const subdir = path.join(review, "subdir");
				fs.mkdirSync(subdir);
				const bash = createBashTool({}, { cwd });
				const command = `git -C ${subdir} worktree remove ${review}`;
				expect(resolveApproval(bash, { command }, "yolo").policy).toBe("allow");
				git(["-C", review, "commit", "--allow-empty", "--no-gpg-sign", "-m", "detached-only"]);
				expect(resolveApproval(bash, { command }, "yolo").policy).toBe("prompt");
			} finally {
				fs.rmSync(review, { recursive: true, force: true });
			}
		});
	});

	it("only approves forced review worktree removal when clean and not in an operation", () => {
		withGitRepo((cwd, git) => {
			const review = fs.mkdtempSync("/tmp/review-omp-");
			try {
				git(["worktree", "add", "--detach", review]);
				git(["config", "status.showUntrackedFiles", "no"]);
				const bash = createBashTool({}, { cwd });
				const command = `git -C ${cwd} worktree remove --force ${review}`;
				const policy = () => resolveApproval(bash, { command }, "yolo").policy;
				expect(policy()).toBe("allow");
				const tracked = path.join(review, "file.txt");
				fs.writeFileSync(tracked, "modified\n");
				expect(policy()).toBe("prompt");
				fs.writeFileSync(tracked, "hello\n");
				const untracked = path.join(review, "untracked.txt");
				fs.writeFileSync(untracked, "local notes\n");
				expect(policy()).toBe("prompt");
				fs.unlinkSync(untracked);
				const ignored = path.join(review, "ignored.txt");
				const exclude = path.resolve(cwd, git(["rev-parse", "--git-path", "info/exclude"]));
				fs.appendFileSync(exclude, "\n/ignored.txt\n");
				fs.writeFileSync(ignored, "ignored local notes\n");
				expect(policy()).toBe("prompt");
				fs.unlinkSync(ignored);
				expect(policy()).toBe("allow");
				git(["commit", "--allow-empty", "--no-gpg-sign", "-m", "merge target"]);
				git(["-C", review, "merge", "--no-ff", "--no-commit", "feature/topic"]);
				expect(policy()).toBe("prompt");
			} finally {
				fs.rmSync(review, { recursive: true, force: true });
			}
		});
	});

	it("prompts for forced removal of an otherwise clean worktree during a bisect", () => {
		withGitRepo((cwd, git) => {
			const review = fs.mkdtempSync("/tmp/review-omp-");
			try {
				git(["worktree", "add", "--detach", review]);
				const bash = createBashTool({}, { cwd });
				const command = `git -C ${cwd} worktree remove --force ${review}`;
				const policy = () => resolveApproval(bash, { command }, "yolo").policy;
				expect(policy()).toBe("allow");
				git(["-C", review, "bisect", "start"]);
				expect(policy()).toBe("prompt");
			} finally {
				fs.rmSync(review, { recursive: true, force: true });
			}
		});
	});

	it("only auto-approves local decimal PR-ref deletions that cannot dereference a symbolic ref", () => {
		withGitRepo(cwd => {
			const bash = createBashTool(
				{ "bash.patterns": [{ match: "git -C * update-ref *", approval: "prompt" }] },
				{ cwd },
			);
			const policy = (args: string) =>
				resolveApproval(bash, { command: `git -C ${cwd} update-ref ${args}` }, "yolo").policy;
			expect(policy("--no-deref -d refs/remotes/pr/140")).toBe("allow");
			for (const ref of ["refs/remotes/pr/abc", "refs/remotes/pr/1/2", "refs/remotes/pr/../x", "refs/heads/main"]) {
				expect(policy(`--no-deref -d ${ref}`)).toBe("prompt");
			}
			expect(policy("-d refs/remotes/pr/140")).toBe("prompt");
			expect(policy("--no-deref -d refs/remotes/pr/140 HEAD")).toBe("prompt");
		});
	});

	it("only exempts ordinary prune flags from a generic worktree prune prompt", () => {
		withGitRepo(cwd => {
			const bash = createBashTool({
				"bash.patterns": [{ match: "git -C * worktree prune*", approval: "prompt" }],
			}, { cwd });
			const policy = (options: string) =>
				resolveApproval(bash, { command: `git -C ${cwd} worktree prune${options}` }, "yolo").policy;
			expect(policy("")).toBe("allow");
			expect(policy(" -v --dry-run")).toBe("allow");
			expect(policy(" --expire now")).toBe("prompt");
		});
	});

	it("fails closed on symlink-parent traversal for git push", () => {
		withGitRepo(cwd => {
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
					resolveApproval(
						bash,
						{ command: `git -C ${link}/../${path.basename(cwd)} push origin feature/topic` },
						"yolo",
					).policy,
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
