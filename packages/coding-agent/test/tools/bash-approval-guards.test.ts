import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { resolveApproval } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { Settings } from "../../src/config/settings";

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

	it("guards managed extension destinations and enclosing tree removals without blocking reads", () => {
		const cwd = fs.realpathSync(fs.mkdtempSync("/tmp/omp-v1941-ext-"));
		try {
			const agentDir = path.join(cwd, ".test-agent");
			const root = path.join(agentDir, "extensions");
			fs.mkdirSync(root, { recursive: true });
			const bash = createBashTool({ "bash.patterns": allowAll }, { cwd, agentDir });
			const policy = (command: string) => resolveApproval(bash, { command }, "yolo").policy;

			expect(policy("printf hello > .test-agent/extensions/new.ts")).toBe("prompt");
			expect(policy("wc -l .test-agent/extensions/a.ts > .test-agent/extensions/count")).toBe("prompt");
			expect(policy(`cp fixture.ts ${root}/new.ts`)).toBe("prompt");
			expect(policy(`command -- cp fixture.ts ${root}/new.ts`)).toBe("prompt");
			expect(policy("rm -r .test-agent")).toBe("prompt");
			expect(policy("rm -fR -- .test-agent")).toBe("prompt");
			expect(policy("rm --recursive .test-agent")).toBe("prompt");
			expect(policy("mv .test-agent elsewhere")).toBe("prompt");

			expect(policy(`cat ${root}/existing.ts`)).toBe("allow");
			expect(policy(`cp ${root}/existing.ts output.ts`)).toBe("allow");
			expect(policy("wc -l .test-agent/extensions/a.ts")).toBe("allow");
			expect(policy("rg needle .test-agent/extensions")).toBe("allow");
			expect(policy("readlink .test-agent/extensions/a.ts")).toBe("allow");
			expect(policy(`printf '%s' '> ${root}/not-a-redirect'`)).toBe("allow");
			expect(policy(`cp fixture.ts ${root}-backup/new.ts`)).toBe("allow");
			expect(policy("rm -- .test-agent")).toBe("allow");
			expect(policy("rm -- -r .test-agent")).toBe("allow");
			expect(policy("rm -r .test-agent-backup")).toBe("allow");
			expect(policy("mv fixture.txt .test-agent")).toBe("allow");
			expect(policy("cp -R .test-agent elsewhere")).toBe("allow");
			expect(policy("ls .test-agent")).toBe("allow");
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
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

	it("allows full commit-OID pushes to explicit feature refs/heads/* with lease, while prompting protected, short-SHA, non-commit, and tag pushes", () => {
		withGitRepo((cwd, git) => {
			const oid = git(["rev-parse", "HEAD"]);
			const treeOid = git(["rev-parse", "HEAD^{tree}"]);
			const bash = createBashTool(
				{
					"bash.patterns": [
						{ match: "git push *", approval: "prompt" },
						{ match: "git push --force-with-lease=*:* origin *", approval: "prompt" },
					],
				},
				{ cwd },
			);
			const policy = (command: string) => resolveApproval(bash, { command }, "yolo").policy;

			expect(
				policy(`git push --force-with-lease=refs/heads/agents/topic:${oid} origin ${oid}:refs/heads/agents/topic`),
			).toBe("allow");
			expect(
				policy(
					`git -C ${cwd} push --force-with-lease=refs/heads/agents/topic:${oid} origin ${oid}:refs/heads/agents/topic`,
				),
			).toBe("allow");
			expect(policy(`git push origin ${oid}:refs/heads/feature/topic`)).toBe("allow");
			expect(policy(`git push --force-with-lease=refs/heads/main:${oid} origin ${oid}:refs/heads/main`)).toBe(
				"prompt",
			);
			expect(policy(`git push --force-with-lease=refs/heads/prod:${oid} origin ${oid}:refs/heads/prod`)).toBe(
				"prompt",
			);
			expect(
				policy(`git push --force-with-lease=refs/heads/main:${oid} origin ${oid}:refs/heads/feature/topic`),
			).toBe("prompt");
			expect(policy(`git push origin ${oid.slice(0, 12)}:refs/heads/feature/topic`)).toBe("prompt");
			expect(policy(`git push origin ${"a".repeat(40)}:refs/heads/feature/topic`)).toBe("prompt");
			expect(policy(`git push origin ${treeOid}:refs/heads/feature/topic`)).toBe("prompt");
			expect(policy(`git push origin ${oid}:feature/topic`)).toBe("prompt");
			expect(policy(`git push origin ${oid}:refs/tags/v1`)).toBe("prompt");
			expect(policy(`git push --force origin ${oid}:refs/heads/feature/topic`)).toBe("prompt");
			// Ambiguous ref collision: a branch literally named <oid> with warnAmbiguousRefs=false still prompts.
			git(["config", "core.warnAmbiguousRefs", "false"]);
			git(["branch", oid, "HEAD"]);
			expect(policy(`git push origin ${oid}:refs/heads/feature/topic`)).toBe("prompt");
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

	it("allows per-unit proven feature-push exemption in literal chains without weakening sibling prompts, critical patterns, denies, non-yolo, or pre-state guards", () => {
		withGitRepo((cwd, git) => {
			const bash = createBashTool(
				{
					"bash.allowCompoundCommands": true,
					"bash.patterns": [
						{ match: "cat ~/.ssh/*", approval: "deny" },
						{ match: "echo ok", approval: "allow" },
						{ match: "git push", approval: "prompt" },
						{ match: "git push *", approval: "prompt" },
						{ match: "git -* push", approval: "prompt" },
						{ match: "git -* push *", approval: "prompt" },
						{ match: "git config *", approval: "prompt" },
						{ match: "git worktree remove *", approval: "prompt" },
						{ match: "git -C * push * feature/sensitive", approval: "prompt" },
						{ match: "rm -rf *", approval: "prompt" },
					],
				},
				{ cwd },
			);
			const yolo = (command: string) => resolveApproval(bash, { command }, "yolo").policy;
			const ask = (command: string) => resolveApproval(bash, { command }, "write").policy;

			// Broad `git -* push *` rule works standalone and when push runs before safe follow-ups.
			expect(yolo(`git -C ${cwd} push -u origin feature/topic`)).toBe("allow");
			expect(yolo(`git -C ${cwd} push -u origin feature/topic && echo ok`)).toBe("allow");
			expect(yolo(`git -C ${cwd} push -u origin feature/topic && echo unmatched`)).toBe("allow");
			expect(yolo(`git -C ${cwd} push -u origin feature/topic\necho ok`)).toBe("allow");
			expect(yolo(`git -C ${cwd} push -u origin feature/topic && git -C ${cwd} rev-parse HEAD`)).toBe("allow");
			expect(yolo(`git -C ${cwd} push -u origin feature/topic && git -C ${cwd} config --get user.name`)).toBe(
				"allow",
			);
			expect(yolo(`cd ${cwd} && git push -u origin feature/topic && echo ok`)).toBe("allow");

			// Secondary specific prompt rule must never be shadowed by an earlier broad `git -* push *` rule.
			git(["branch", "feature/sensitive"]);
			expect(yolo(`git -C ${cwd} push origin feature/sensitive`)).toBe("prompt");
			expect(yolo(`git -C ${cwd} push origin feature/sensitive && echo ok`)).toBe("prompt");

			// Non-yolo (`write`) auto-allows only when all non-exempted && clauses match an explicit allow rule.
			expect(ask(`git -C ${cwd} push -u origin feature/topic && echo ok`)).toBe("allow");
			expect(ask(`git -C ${cwd} push -u origin feature/topic && echo unmatched`)).toBe("prompt");
			expect(ask(`git -C ${cwd} push -u origin feature/topic\necho ok`)).toBe("prompt");

			// Sibling prompts, semantic mutations, critical patterns, denies, variables, and pipes never bypass.
			expect(yolo(`git -C ${cwd} push -u origin feature/topic\nsudo rm -rf /`)).toBe("prompt");
			expect(yolo(`git -C ${cwd} push -u origin feature/topic && rm -rf /tmp/scratch`)).toBe("prompt");
			expect(yolo(`git -C ${cwd} push -u origin feature/topic && ghx run work -- pr merge 42`)).toBe("prompt");
			expect(yolo(`git -C ${cwd} push -u origin feature/topic && sudo rm -rf /`)).toBe("prompt");
			expect(yolo(`git -C ${cwd} push -u origin main && echo ok`)).toBe("prompt");
			expect(yolo(`git -C ${cwd} push -u origin feature/topic && cat ~/.ssh/id_rsa`)).toBe("deny");
			expect(yolo('git -C "$WT" push -u origin feature/topic && echo ok')).toBe("prompt");
			expect(yolo(`git -C ${cwd} push -u origin feature/topic | cat`)).toBe("prompt");
			expect(yolo(`git -C ${cwd} push -u origin feature/topic || echo fallback`)).toBe("prompt");

			// Pre-push TOCTOU guard: ANY prior non-`cd` command blocks push exemption (hooks, filters, fsmonitor, etc.).
			expect(yolo(`git -C ${cwd} add README.md && git -C ${cwd} push -u origin feature/topic`)).toBe("prompt");
			expect(yolo(`git -C ${cwd} commit --allow-empty -m "x" && git -C ${cwd} push -u origin feature/topic`)).toBe(
				"prompt",
			);
			expect(yolo(`git -C ${cwd} status && git -C ${cwd} push -u origin feature/topic`)).toBe("prompt");
			expect(yolo(`git -C ${cwd} checkout main && git -C ${cwd} push -u origin HEAD`)).toBe("prompt");
			expect(yolo(`ln -s ${cwd} /tmp/omp-chain-sym && git -C ${cwd} push -u origin feature/topic`)).toBe("prompt");
			expect(yolo(`echo hi && git -C ${cwd} push -u origin feature/topic`)).toBe("prompt");
			expect(yolo(`git -C ${cwd} push -u origin feature/topic && git -C ${cwd} push -u origin feature/topic`)).toBe(
				"prompt",
			);

			// Pre-worktree TOCTOU guard: safe when worktree remove is first; prompts after any prior non-`cd` command.
			const wtDir = path.join("/tmp", `omp-v1941-chain-wt-${Date.now()}`);
			const wtDir2 = path.join("/tmp", `omp-v1941-chain-wt2-${Date.now()}`);
			try {
				git(["worktree", "add", "-b", "scratch-chain-wt", wtDir]);
				git(["worktree", "add", "-b", "scratch-chain-wt2", wtDir2]);
				expect(yolo(`git worktree remove ${wtDir} && git worktree prune`)).toBe("allow");
				expect(yolo(`git -C ${wtDir} status && git worktree remove ${wtDir}`)).toBe("prompt");
				expect(yolo(`git -C ${wtDir} commit --allow-empty -m "unmerged" && git worktree remove ${wtDir}`)).toBe(
					"prompt",
				);
				expect(yolo(`git worktree remove ${wtDir} && git worktree remove ${wtDir2}`)).toBe("prompt");
			} finally {
				fs.rmSync(wtDir, { recursive: true, force: true });
				fs.rmSync(wtDir2, { recursive: true, force: true });
			}

			// Ambiguous `cd` (CDPATH, `cd -`, `;`/`\n` after `cd`, trailing non-ASCII whitespace) fails closed.
			const parentDir = path.dirname(cwd);
			const repoName = path.basename(cwd);
			const parentBash = createBashTool(
				{
					"bash.allowCompoundCommands": true,
					"bash.patterns": [{ match: "git push *", approval: "prompt" }],
				},
				{ cwd: parentDir },
			);
			expect(
				resolveApproval(parentBash, { command: `cd ${repoName} && git push -u origin feature/topic` }, "yolo")
					.policy,
			).toBe("prompt");
			expect(
				resolveApproval(parentBash, { command: `cd ./${repoName}; git push -u origin feature/topic` }, "yolo")
					.policy,
			).toBe("prompt");
			expect(
				resolveApproval(parentBash, { command: `cd ./${repoName}\ngit push -u origin feature/topic` }, "yolo")
					.policy,
			).toBe("prompt");
			expect(
				resolveApproval(parentBash, { command: `cd ${cwd}\u00a0 && git push -u origin feature/topic` }, "yolo")
					.policy,
			).toBe("prompt");
			expect(
				resolveApproval(parentBash, { command: "cd - && git push -u origin feature/topic" }, "yolo").policy,
			).toBe("prompt");
			expect(
				resolveApproval(parentBash, { command: `cd ./${repoName} && git push -u origin feature/topic` }, "yolo")
					.policy,
			).toBe("allow");

			// Operator `allowCompoundCommands: false` disables per-unit literal-chain exemption.
			const noCompound = createBashTool(
				{
					"bash.allowCompoundCommands": false,
					"bash.patterns": [{ match: "git -* push *", approval: "prompt" }],
				},
				{ cwd },
			);
			expect(
				resolveApproval(noCompound, { command: `git -C ${cwd} push -u origin feature/topic && echo ok` }, "yolo")
					.policy,
			).toBe("prompt");
		});
	});
});
