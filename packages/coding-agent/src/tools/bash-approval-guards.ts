import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { analyzeBashApproval, type ApprovalSimpleCommand, type BashApprovalAnalysis } from "@oh-my-pi/pi-natives";
import { type GithubApiReadProof, githubMutationApproval } from "./bash-approval-github-guard";
import type { BashCliPolicies } from "../exec/settings";
import { evaluateBashCliPolicies } from "./bash-cli-policy";
import { resolveTrustedApprovalExecutable } from "./bash-executable-trust";
import { GIT_PUSH_CONFIG_PATTERN, isGitPushBranchConfigSafe, parseGitPushConfig } from "./bash-git-push-config";
import { isReadOnlyGitApprovalArgv } from "./bash-git-readonly";
import { isShellEnvironmentAssignment, lexShellCommand, rawWordIsDynamic, type ShellToken } from "./shell-tokenize";

interface ApprovalDirectory {
	directory: string | undefined;
	sawSymlink: boolean;
	uncertain: boolean;
	leadingCd?: string;
}

interface GitApprovalCommand {
	argv: string[];
	configArgv: string[];
	executable: string;
	searchPath: string | undefined;
	home: string | undefined;
	directory: string | undefined;
	leadingCd?: string;
	configOverride: boolean;
	repositoryOverride: boolean;
	pathUncertain: boolean;
	unknown: boolean;
}

export interface SemanticBashGuardInput {
	command: string;
	analysis: BashApprovalAnalysis | null;
	dialect?: "bash" | "zsh";
	allowedEnvVars: readonly string[];
	cwd?: string;
	searchPath?: string;
	home?: string;
	extensionRoot: string;
	baseKind: "deny" | "prompt" | "allow" | "unmatched";
	basePromptMatch?: string;
	baseAllowMatch?: string;
	githubApiReads?: ReadonlyMap<string, GithubApiReadProof>;
	matchesPattern: (text: string, pattern: string) => boolean;
	/** Remove only broad push prompts accounted for by these proven shell units. */
	reviewFeaturePushPrompts?: (provenPushes: readonly string[], setupCd: string | undefined) => SemanticBashGuardResult;
	cliPolicies?: BashCliPolicies;
	/** Reports the resolution assumptions an automatically allowed call must use. */
	resolution?: {
		onGuardedProgram(): void;
		onExecutable(spelling: string, executable: string): string | undefined;
		onStandardPath(): void;
		onLiteralAssignment?(name: string, value: string, operand: { fromEnd: number; raw: string; value: string }): void;
	};
}

export type SemanticBashGuardResult =
	| { kind: "none" }
	| { kind: "deny"; reason: string }
	| { kind: "prompt"; reason: string }
	| { kind: "allow" };

/**
 * Inspect raw prefixes before normalization can erase a symlink followed by `..`.
 * Keep uncertainty sticky across relative cd/-C. An absolute Git -C, unlike
 * shell cd, starts a new repository lookup independent of the shell cwd.
 */
function advanceApprovalDirectory(state: ApprovalDirectory, target: string): ApprovalDirectory {
	let sawSymlink = state.sawSymlink;
	let uncertain = state.uncertain;
	if (!state.directory && !path.isAbsolute(target)) return { ...state, directory: undefined };
	const raw = path.isAbsolute(target) ? target : `${state.directory}/${target}`;
	const components = raw.split(path.sep);
	let prefix = "";
	try {
		for (const component of components) {
			if (!component) continue;
			prefix += `${path.sep}${component}`;
			if (fs.lstatSync(prefix).isSymbolicLink()) sawSymlink = true;
		}
		if (!fs.statSync(raw).isDirectory()) uncertain = true;
	} catch (error) {
		if (components.includes("..") || (error as NodeJS.ErrnoException).code !== "ENOENT") uncertain = true;
	}
	if (sawSymlink && components.includes("..")) uncertain = true;
	return { ...state, directory: path.resolve(raw), sawSymlink, uncertain };
}

function detectUnknownArgvIndices(simple: ApprovalSimpleCommand): number[] {
	if (simple.strictlyLiteral) return [];
	const unknown = new Set<number>(simple.globWordIndices);
	const words = lexShellCommand(simple.withoutAssignsText).filter(token => token.kind === "word");
	if (words.length !== simple.argv.length) {
		return simple.argv.map((_, idx) => idx);
	}
	for (let i = 0; i < words.length; i++) {
		if (rawWordIsDynamic(words[i]!.raw)) unknown.add(i);
	}
	return [...unknown].sort((a, b) => a - b);
}

function detectUnknownFromText(text: string, argvLength: number): number[] {
	const tokens = lexShellCommand(text);
	const words: { raw: string; value: string }[] = [];
	let skipNextWord = false;
	for (const token of tokens) {
		if (token.kind === "separator") {
			if (/[<>]/u.test(token.raw)) skipNextWord = true;
			continue;
		}
		if (skipNextWord) {
			skipNextWord = false;
			continue;
		}
		if (words.length === 0 && isShellEnvironmentAssignment(token.value)) continue;
		words.push({ raw: token.raw, value: token.value });
	}
	if (words.length !== argvLength) {
		const anyDynamic = words.some(w => rawWordIsDynamic(w.raw));
		return anyDynamic ? Array.from({ length: argvLength }, (_, idx) => idx) : [];
	}
	const unknown: number[] = [];
	for (let i = 0; i < words.length; i++) {
		if (rawWordIsDynamic(words[i]!.raw)) unknown.push(i);
	}
	return unknown;
}

function normalizeGitApprovalArgv(
	argv: readonly string[],
	unknown: readonly number[],
	cwd: ApprovalDirectory,
	searchPath: string | undefined,
	executable: string,
	home: string | undefined,
): GitApprovalCommand | undefined {
	let start = 0;
	while (isShellEnvironmentAssignment(argv[start] ?? "")) start++;
	if (path.basename(argv[start] ?? "") !== "git") return undefined;
	let location = cwd;
	let configOverride = false;
	let repositoryOverride = false;
	const configArgv: string[] = [];
	const result = (args: string[]): GitApprovalCommand => {
		location = advanceApprovalDirectory(location, ".");
		let directory: string | undefined;
		if (!location.uncertain && location.directory) {
			try {
				directory = fs.realpathSync(location.directory);
			} catch {
				directory = undefined;
			}
		}
		return {
			argv: ["git", ...args],
			configArgv: ["git", ...configArgv, ...args],
			executable,
			searchPath,
			home,
			directory,
			leadingCd: location.leadingCd,
			configOverride,
			repositoryOverride,
			pathUncertain: location.uncertain,
			unknown: unknown.length > 0,
		};
	};
	let i = start + 1;
	for (; i < argv.length; i++) {
		const arg = argv[i]!;
		if (
			/^(?:-[hv]|--help|--version|--exec-path|--html-path|--man-path|--info-path)$/u.test(arg) ||
			arg.startsWith("--list-cmds=")
		) {
			if (i + 1 < argv.length) return undefined;
			return result(argv.slice(i));
		}
		if (arg === "-C") {
			const value = argv[++i];
			if (value === undefined) return undefined;
			location = unknown.includes(i)
				? { ...location, directory: undefined, uncertain: true }
				: advanceApprovalDirectory(
						path.isAbsolute(value) ? { directory: undefined, sawSymlink: false, uncertain: false } : location,
						value,
					);
		} else if (arg === "-c" || arg === "--config-env" || arg.startsWith("--config-env=")) {
			if (arg === "-c" || arg === "--config-env") {
				const value = argv[++i];
				if (value === undefined) return undefined;
				if (!(arg === "-c" && value === "core.fsmonitor=false" && !unknown.includes(i))) {
					configOverride = true;
				}
				configArgv.push(arg, value);
			} else {
				configOverride = true;
				configArgv.push("--config-env", arg.slice(13));
			}
		} else if (/^--(?:git-dir|work-tree|namespace|super-prefix|attr-source|shallow-file)$/u.test(arg)) {
			if (argv[++i] === undefined) return undefined;
			repositoryOverride = true;
		} else if (/^--(?:git-dir|work-tree|namespace|super-prefix|attr-source)=/u.test(arg)) {
			repositoryOverride = true;
		} else if (arg.startsWith("--exec-path=")) {
			configOverride = true;
			repositoryOverride = true;
			configArgv.push(arg);
		} else if (arg === "--bare") {
			repositoryOverride = true;
		} else if (
			/^(?:-[pP]|--no-pager|--paginate|--no-optional-locks|--no-advice|--no-lazy-fetch|--literal-pathspecs|--no-literal-pathspecs|--glob-pathspecs|--noglob-pathspecs|--icase-pathspecs|--no-replace-objects)$/u.test(
				arg,
			)
		) {
			continue;
		} else if (arg.startsWith("-")) return undefined;
		else break;
	}
	if (unknown.includes(i)) return undefined;
	return result(argv.slice(i));
}

function approvalGitOutput(git: GitApprovalCommand, args: string[], rejectWarnings = false): string | undefined {
	if (!git.directory) return undefined;
	try {
		const result = Bun.spawnSync({
			cmd: [git.executable, "-C", git.directory, ...args],
			stdin: "ignore",
			stdout: "pipe",
			stderr: rejectWarnings ? "pipe" : "ignore",
			timeout: 1000,
			env: {
				...Bun.env,
				PATH: git.searchPath,
				HOME: git.home ?? Bun.env.HOME,
				GIT_OPTIONAL_LOCKS: "0",
				GIT_NO_LAZY_FETCH: "1",
				GIT_TERMINAL_PROMPT: "0",
			},
		});
		return result.exitCode === 0 && (!rejectWarnings || !result.stderr?.length)
			? result.stdout.toString().trim()
			: undefined;
	} catch {
		return undefined;
	}
}

function approvalGitRefAbsent(git: GitApprovalCommand, ref: string): boolean {
	if (!git.directory) return false;
	try {
		const result = Bun.spawnSync({
			cmd: [git.executable, "-C", git.directory, "show-ref", "--verify", "--quiet", ref],
			stdin: "ignore",
			stdout: "ignore",
			stderr: "pipe",
			timeout: 1000,
			env: {
				...Bun.env,
				PATH: git.searchPath,
				HOME: git.home ?? Bun.env.HOME,
				GIT_OPTIONAL_LOCKS: "0",
				GIT_NO_LAZY_FETCH: "1",
				GIT_TERMINAL_PROMPT: "0",
			},
		});
		return result.exitCode === 1 && result.stderr.length === 0;
	} catch {
		return false;
	}
}

function isProtectedPushRef(ref: string): boolean {
	const branch = ref.replace(/^refs\/heads\//u, "");
	return /^(?:main|master|trunk|staging|kstage|prod|production)$/u.test(branch) || branch.startsWith("release/");
}

function gitMutationApproval(argv: readonly string[], unknown: boolean): string | undefined {
	const subcommand = argv[1];
	let options = true;
	if (subcommand === "push") {
		for (let i = 2; i < argv.length; i++) {
			const arg = argv[i]!;
			if (options && arg === "--") {
				options = false;
			} else if (options && arg.startsWith("--")) {
				if (arg === "--force") return "git push (unconditional force)";
				if (/^--(?:push-option|receive-pack|exec|repo)$/u.test(arg)) i++;
			} else if (options && arg.startsWith("-")) {
				const clustered = arg.indexOf("o", 1);
				const switches = clustered < 0 ? arg : arg.slice(0, clustered);
				if (switches.includes("f")) return "git push (unconditional force)";
				if (clustered === arg.length - 1) i++;
			} else if (arg.startsWith("+")) {
				return "git push (forced refspec)";
			}
		}
	} else if (subcommand === "branch") {
		let deleting = false;
		let remote = false;
		const names: string[] = [];
		for (let i = 2; i < argv.length; i++) {
			const arg = argv[i]!;
			if (options && arg === "--") {
				options = false;
			} else if (options && arg.startsWith("--")) {
				if (arg === "--delete") deleting = true;
				if (arg === "--remotes") remote = true;
				if (/^--(?:format|sort|points-at)$/u.test(arg)) i++;
			} else if (options && arg.startsWith("-")) {
				if (/[dD]/u.test(arg)) deleting = true;
				if (arg.includes("r")) remote = true;
			} else {
				names.push(arg);
			}
		}
		if (deleting) {
			if (
				names.some(name => isProtectedPushRef(remote ? name.replace(/^(?:refs\/remotes\/)?[^/]+\//u, "") : name))
			) {
				return "git branch (protected deletion)";
			}
			if (unknown) {
				return "git branch (unresolved repository or arguments)";
			}
		}
	}
	return undefined;
}

function isFeaturePushRef(ref: string): boolean {
	return (
		ref.length > 0 &&
		ref !== "HEAD" &&
		!isProtectedPushRef(ref) &&
		!ref.startsWith("refs/tags/") &&
		!ref.startsWith("refs/remotes/") &&
		(!ref.startsWith("refs/") || ref.startsWith("refs/heads/")) &&
		!/[\s:$`*?[\]~^\\]|@\{|\.{2}/u.test(ref) &&
		!ref.startsWith("+") &&
		!ref.startsWith("-")
	);
}

type FeaturePushAssessment = "safe" | "plain-policy" | "prompt";

function assessFeaturePush(git: GitApprovalCommand): FeaturePushAssessment {
	if (git.argv.some(arg => /^(?:--tags|--follow-tags|--mirror|--all)$/u.test(arg))) return "prompt";
	if (git.configOverride || git.repositoryOverride || git.unknown || !git.directory) return "prompt";
	const currentRef = approvalGitOutput(
		git,
		["rev-parse", "--verify", "--symbolic-full-name", "--end-of-options", "HEAD"],
		true,
	);
	if (currentRef === undefined || (currentRef !== "HEAD" && !currentRef.startsWith("refs/heads/"))) return "prompt";
	const currentBranch = currentRef === "HEAD" ? undefined : currentRef.slice(11);
	const configOutput = approvalGitOutput(git, ["config", "--null", "--get-regexp", GIT_PUSH_CONFIG_PATTERN], true);
	const config = configOutput === undefined ? undefined : parseGitPushConfig(configOutput);
	if (!config) return "prompt";
	const positional: string[] = [];
	let options = true;
	let forced = false;
	let lease: string | undefined;
	// A bare `--force-with-lease` leases against origin's tracking ref, which proves nothing about the
	// destination. For one explicit refspec that proves a feature destination on origin, return to the
	// ordinary pattern policy (unlike `--force`/`-f`, which still always prompts via gitMutationApproval);
	// every other bare-lease shape prompts.
	let bareLease = false;
	let atomic = false;
	let deleting = false;
	let semantic = true;
	let unsupported = false;
	for (const arg of git.argv.slice(2)) {
		if (options && arg === "--") {
			options = false;
			continue;
		}
		if (options && arg.startsWith("-")) {
			if (/^(?:--force-if-includes|--no-verify|--push-option(?:=|$)|-[^-]*o)/u.test(arg)) return "prompt";
			if (/^--force-with-lease(?:=|$)/u.test(arg)) {
				forced = true;
				if (lease !== undefined) return "prompt";
				bareLease = arg === "--force-with-lease";
				lease = bareLease ? "" : arg.slice("--force-with-lease=".length);
			} else if (/^(?:--force|-[uqvf]*f[uqvf]*)$/u.test(arg)) {
				forced = true;
				semantic = false;
			} else if (/^(?:--delete|-d)$/u.test(arg)) {
				deleting = true;
			} else if (arg === "--atomic") {
				atomic = true;
			} else if (!/^(?:-[uqv]+|--set-upstream|--quiet|--verbose|--porcelain|--dry-run)$/u.test(arg)) {
				unsupported = true;
				semantic = false;
			}
		} else positional.push(arg);
	}
	if (unsupported) return forced || positional.some(arg => arg.startsWith("+")) ? "prompt" : "plain-policy";
	const remote = positional.shift();
	if (remote !== undefined && remote !== "origin") return "prompt";
	if (!isGitPushBranchConfigSafe(config, remote === undefined ? currentBranch : undefined)) return "prompt";
	const pushDefault = config.get("push.default") ?? "simple";
	const upstream = pushDefault === "upstream" || pushDefault === "tracking";
	if (deleting) {
		if (remote !== "origin" || positional.length === 0 || forced) return "prompt";
		for (const ref of positional) {
			if (isProtectedPushRef(ref) || !isFeaturePushRef(ref)) return "prompt";
		}
		return semantic ? "safe" : "plain-policy";
	}
	const sourceBranch = (source: string): string | undefined => {
		if (source === "HEAD") return currentBranch;
		const full = approvalGitOutput(
			git,
			[
				"-c",
				"core.warnAmbiguousRefs=true",
				"rev-parse",
				"--verify",
				"--symbolic-full-name",
				"--end-of-options",
				source,
			],
			true,
		);
		if (!full?.startsWith("refs/heads/")) return undefined;
		const branch = full.slice("refs/heads/".length);
		return source === full || source === branch ? branch : undefined;
	};
	const provesRefspec = (source: string, destination: string, branch: string | undefined): boolean => {
		if (!isFeaturePushRef(destination)) return false;
		const target = destination.replace(/^refs\/heads\//u, "");
		const name = source === "HEAD" ? "HEAD" : source.replace(/^refs\/heads\//u, "");
		if (source === "HEAD" || (/^[0-9a-f]{40,64}$/iu.test(source) && destination.startsWith("refs/heads/"))) {
			const object = approvalGitOutput(
				git,
				["-c", "core.warnAmbiguousRefs=true", "rev-parse", "--verify", "--end-of-options", `${source}^{commit}`],
				true,
			);
			if (object === undefined || (branch === undefined && object !== source.toLowerCase())) return false;
		} else if (branch === undefined) return false;
		if (!approvalGitRefAbsent(git, `refs/tags/${name}`)) return false;
		if (target !== name && !approvalGitRefAbsent(git, `refs/tags/${target}`)) return false;
		if (lease !== undefined && !approvalGitRefAbsent(git, `refs/tags/refs/heads/${target}`)) return false;
		return approvalGitOutput(git, ["check-ref-format", `refs/heads/${target}`]) !== undefined;
	};
	if (positional.length === 0) {
		if (!currentBranch) return "prompt";
		const branchRemote = config.get(`branch.${currentBranch}.remote`);
		const effectiveRemote =
			remote ??
			config.get(`branch.${currentBranch}.pushremote`) ??
			config.get("remote.pushdefault") ??
			branchRemote ??
			"origin";
		if (effectiveRemote !== "origin") return "prompt";
		const merge = config.get(`branch.${currentBranch}.merge`);
		let destination = currentBranch;
		if (upstream) {
			if (branchRemote !== "origin" || !merge?.startsWith("refs/heads/")) return "prompt";
			destination = merge;
		} else if (
			pushDefault === "simple" &&
			(branchRemote ?? "origin") === "origin" &&
			merge !== undefined &&
			merge !== `refs/heads/${currentBranch}`
		) {
			return "prompt";
		}
		if (forced) return "prompt";
		return semantic && provesRefspec(currentBranch, destination, currentBranch) ? "safe" : "plain-policy";
	}
	const pin = lease === undefined ? undefined : /^(refs\/heads\/([^:]+)):([0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/u.exec(lease);
	const leasedTarget = pin?.[1];
	const leaseBranch = pin?.[2];
	const expectation = pin?.[3];
	if (
		lease !== undefined &&
		(remote !== "origin" ||
			(!bareLease && (!leaseBranch || leaseBranch.startsWith("refs/") || !isFeaturePushRef(leaseBranch))))
	) {
		return "prompt";
	}
	const provesOriginLease = (target: string): boolean => {
		// Read the fetch mapping, not branch.*.pushRemote or @{push}: the
		// command explicitly selected origin.
		const tracking = `refs/remotes/origin/${target.slice("refs/heads/".length)}`;
		const fetch = approvalGitOutput(git, ["config", "--null", "--get-all", "remote.origin.fetch"], true);
		const mapping = fetch?.replace(/^\+/u, "");
		if (mapping !== "refs/heads/*:refs/remotes/origin/*\0" && mapping !== `${target}:${tracking}\0`) return false;
		const tracked = approvalGitOutput(git, ["show-ref", "--verify", "--hash", tracking], true);
		if (!expectation || tracked !== expectation.toLowerCase()) return false;
		const expected = approvalGitOutput(
			git,
			["-c", "core.warnAmbiguousRefs=true", "rev-parse", "--verify", "--end-of-options", `${expectation}^{commit}`],
			true,
		);
		return expected === tracked;
	};
	const atomicCommitPush =
		atomic &&
		positional.length > 1 &&
		positional.every(refspec => /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64}):refs\/heads\//u.test(refspec));
	if (atomicCommitPush) {
		if (!semantic || bareLease) return "prompt";
		const targets = new Set<string>();
		// Git uses the same refname lookup patterns for the lease and each
		// remote destination. A qualified lease must bind only its intended
		// member, including when Git finds a remote alias for another member.
		const refLookupNames = (name: string) =>
			[name, `refs/${name}`, `refs/tags/${name}`, `refs/heads/${name}`, `refs/remotes/${name}`, `refs/remotes/${name}/HEAD`];
		const leaseNames = leasedTarget === undefined ? undefined : new Set(refLookupNames(leasedTarget));
		for (const refspec of positional) {
			const [source, target, extra] = refspec.split(":");
			if (
				source === undefined ||
				target === undefined ||
				extra !== undefined ||
				targets.has(target) ||
				!provesRefspec(source, target, undefined)
			) {
				return "prompt";
			}
			if (leaseNames && target !== leasedTarget && refLookupNames(target).some(name => leaseNames.has(name))) {
				return "prompt";
			}
			targets.add(target);
		}
		if (leasedTarget !== undefined && (!targets.has(leasedTarget) || !provesOriginLease(leasedTarget))) {
			return "prompt";
		}
		return "safe";
	}
	if (positional.length !== 1 || !semantic) return "prompt";
	const [source, explicitTarget, extra] = positional[0]!.split(":");
	if (!source || extra !== undefined || source.startsWith("+")) return "prompt";
	if (source === "HEAD" && (explicitTarget !== undefined || lease !== undefined)) return "prompt";
	const branch = sourceBranch(source);
	if (branch === undefined) return "prompt";
	const target = `refs/heads/${branch}`;
	if (explicitTarget !== undefined) {
		// An explicit full destination bypasses push.default; a short RHS
		// can resolve to a tag or another remote ref before Git infers heads.
		if (explicitTarget !== target) return "prompt";
	} else if (
		upstream &&
		(config.get(`branch.${branch}.remote`) !== "origin" || config.get(`branch.${branch}.merge`) !== target)
	) {
		return "prompt";
	}
	if (!provesRefspec(source, target, branch)) return "prompt";
	if (leasedTarget === undefined) return bareLease ? "plain-policy" : "safe";
	return leasedTarget === target && provesOriginLease(target) ? "safe" : "prompt";
}

function isGitConfigRead(args: readonly string[]): boolean {
	let read = false;
	let show = false;
	const operands: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (/^(?:--get(?:-all|-regexp|-urlmatch)?|--list|-l)$/u.test(arg)) read = true;
		else if (/^--show-(?:origin|scope|names)$/u.test(arg)) show = true;
		else if (/^(?:--global|--local|--system|--worktree|--includes|--no-includes|--null|-z|--name-only)$/u.test(arg)) {
			continue;
		} else if (arg === "--file" || arg === "-f" || arg === "--blob" || arg === "--type") i++;
		else if (/^--(?:file|blob|type)=/u.test(arg)) continue;
		else if (arg.startsWith("-")) return false;
		else operands.push(arg);
	}
	if (operands[0] === "get" || operands[0] === "list") return true;
	return read ? operands.length <= 2 : operands.length === 1 || (show && operands.length === 0);
}

const REVIEW_SCRATCH_PATH = /^(?:\/private)?\/tmp\/(?:agent-review(?:\/|$)|review|pr[0-9])/u;
const PR_REVIEW_REF = /^refs\/remotes\/pr\/[0-9]+$/u;

/** Prove the operand itself is a direct, non-symlink child of a reserved scratch directory. */
function reviewWorktreeTarget(directory: string, operand: string): string | undefined {
	if (!operand || operand.startsWith("-") || operand.split("/").includes("..")) return undefined;
	const target = path.resolve(directory, operand);
	const parent = path.dirname(target);
	const name = path.basename(target);
	try {
		const temp = fs.realpathSync("/tmp");
		const review = path.join(temp, "agent-review");
		const inReviewRoot = parent === "/tmp/agent-review" || parent === review;
		if (inReviewRoot) {
			if (!fs.lstatSync(review).isDirectory()) return undefined;
		} else if (
			(parent !== "/tmp" && parent !== temp) ||
			(!name.startsWith("review") && !/^pr[0-9]+$/u.test(name))
		) {
			return undefined;
		}
		if (!fs.lstatSync(target).isDirectory()) return undefined;
		const resolved = fs.realpathSync(target);
		return resolved === path.join(inReviewRoot ? review : temp, name) ? resolved : undefined;
	} catch {
		return undefined;
	}
}

function isRemovableWorktree(git: GitApprovalCommand, target: string): boolean {
	// NUL termination keeps whitespace in a directory or lock reason from changing record boundaries.
	const records = approvalGitOutput(git, ["worktree", "list", "--porcelain", "-z"], true)?.split("\0\0");
	const mainEntry = records?.[0]?.split("\0", 1)[0];
	if (!records || !mainEntry?.startsWith("worktree ")) return false;
	let mainDirectory: string;
	try {
		mainDirectory = fs.realpathSync(mainEntry.slice("worktree ".length));
	} catch {
		return false;
	}
	if (mainDirectory === target || mainDirectory.startsWith(`${target}${path.sep}`)) return false;
	// Git lists the main worktree first, including for a bare repo. Anchor --single-worktree
	// there so --all cannot count the target's detached HEAD or its per-worktree refs.
	const main = { ...git, directory: mainDirectory };
	for (let i = 1; i < records.length; i++) {
		const [entry, ...attrs] = records[i]!.split("\0");
		if (!entry?.startsWith("worktree ") || attrs.some(attr => attr === "locked" || attr.startsWith("locked "))) continue;
		try {
			if (fs.realpathSync(entry.slice("worktree ".length)) !== target) continue;
			const head = attrs.find(attr => attr.startsWith("HEAD "))?.slice("HEAD ".length);
			const branch = attrs.find(attr => attr.startsWith("branch "))?.slice("branch ".length);
			return head !== undefined && isWorktreeHeadReachable(main, head, branch);
		} catch {
			// Ignore stale registrations; the target itself must exist.
		}
	}
	return false;
}

const IN_PROGRESS_WORKTREE_PATHS = [
	"MERGE_HEAD",
	"CHERRY_PICK_HEAD",
	"REVERT_HEAD",
	"BISECT_START",
	"BISECT_LOG",
	"rebase-apply",
	"rebase-merge",
	"sequencer",
] as const;

function isCleanReviewWorktree(git: GitApprovalCommand, target: string): boolean {
	const worktree = { ...git, directory: target };
	const status = approvalGitOutput(
		worktree,
		["status", "--porcelain", "--ignored=matching", "--untracked-files=all", "--ignore-submodules=none"],
		true,
	);
	if (status !== "") return false;
	const states = approvalGitOutput(
		worktree,
		["rev-parse", "--path-format=absolute", ...IN_PROGRESS_WORKTREE_PATHS.flatMap(state => ["--git-path", state])],
		true,
	)?.split("\n");
	if (states?.length !== IN_PROGRESS_WORKTREE_PATHS.length) return false;
	try {
		return states.every(
			state => path.isAbsolute(state) && fs.lstatSync(state, { throwIfNoEntry: false }) === undefined,
		);
	} catch {
		return false;
	}
}

type ReviewCleanup = "remove" | "prune" | "ref";

function reviewCleanupKind(git: GitApprovalCommand, argv: readonly string[]): ReviewCleanup | undefined {
	if (argv[0] !== "git" || argv[1] !== "-C") return undefined;
	if (git.argv[1] === "update-ref" && git.argv.includes("-d", 2)) return "ref";
	if (git.argv[1] !== "worktree") return undefined;
	if (git.argv[2] === "prune") return "prune";
	if (
		git.argv[2] === "remove" &&
		git.argv.slice(3).some(operand =>
			REVIEW_SCRATCH_PATH.test(operand) ||
			(git.directory !== undefined && REVIEW_SCRATCH_PATH.test(path.resolve(git.directory, operand))),
		)
	) return "remove";
	return undefined;
}

function canAllowReviewCleanup(kind: ReviewCleanup, git: GitApprovalCommand, argv: readonly string[]): boolean {
	// The raw argv may have extra global flags that the normalized argv has already stripped.
	if (!argv[2] || argv.length !== git.argv.length + 2 || !git.directory || git.unknown || git.pathUncertain) {
		return false;
	}
	const args = git.argv;
	if (kind === "ref") {
		return args.length === 5 && args[2] === "--no-deref" && args[3] === "-d" && PR_REVIEW_REF.test(args[4]!);
	}
	if (kind === "prune") {
		const flags = args.slice(3);
		return (
			flags.length <= 2 &&
			new Set(flags).size === flags.length &&
			flags.every(flag => flag === "-v" || flag === "--dry-run")
		);
	}
	const forced = args.length === 5 && args[3] === "--force";
	const operand = forced ? args[4] : args.length === 4 ? args[3] : undefined;
	const target = operand && reviewWorktreeTarget(git.directory, operand);
	return !!target && isRemovableWorktree(git, target) && (!forced || isCleanReviewWorktree(git, target));
}

function isGenericReviewCleanupPrompt(kind: ReviewCleanup, match: string): boolean {
	if (kind === "remove") {
		return match === "git -C * worktree remove *" ||
			isBroadGitPromptRule(match, "worktree-force-remove") ||
			match === "git -C * worktree remove --force*";
	}
	if (kind === "ref") {
		return match === "git -C * update-ref *" || match === "git -C * update-ref --no-deref -d *";
	}
	return match === "git -C * worktree prune" || match === "git -C * worktree prune*";
}

function isSafeWorktreeRemoval(git: GitApprovalCommand): boolean {
	if (git.configOverride || git.repositoryOverride || git.unknown || !git.directory || git.argv[2] !== "remove") {
		return false;
	}
	const targets = git.argv.slice(3).filter(arg => arg !== "--force" && arg !== "-f" && arg !== "--");
	if (targets.length !== 1 || targets[0]!.startsWith("-")) return false;
	let target: string;
	try {
		target = fs.realpathSync(path.resolve(git.directory, targets[0]!));
	} catch {
		return false;
	}
	if (!/^(?:\/private)?\/tmp\/[^/]+/u.test(target) && !target.includes("/.worktrees/")) return false;
	return isRemovableWorktree(git, target);
}

function isWorktreeHeadReachable(git: GitApprovalCommand, head: string, branch?: string): boolean {
	if (!/^[0-9a-f]{40,64}$/u.test(head)) return false;
	const args = ["rev-list", "--max-count=1", head, "--not", "--single-worktree"];
	if (branch) args.push(`--exclude=${branch}`);
	args.push("--all");
	return approvalGitOutput(git, args) === "";
}

interface CommandUnit {
	text: string;
	argv: readonly string[];
	rawWords?: readonly string[];
	assignNames: readonly string[];
	unknown: readonly number[];
	strictlyLiteral: boolean;
	/** Native argv is literal and its redirects only route stdout/stderr. */
	literalOutputRedirects?: boolean;
	/** Original first pipeline stage, before removing its output routing. */
	pushPolicyText?: string;
	directory: ApprovalDirectory;
	gitExecutionUncertain?: boolean;
	unprovenPipelineInput?: boolean;
}

/**
 * Removes heredoc payload lines from `command`, keeping every command line and its quoting intact.
 * A heredoc opens on `<<` (not `<<<`), with an optional `-` allowing leading tabs
 * on the closing line. The delimiter may be attached to the operator or separated by whitespace.
 * Returns undefined when a delimiter is missing or never closes.
 */
export function stripHeredocBodies(command: string): string | undefined {
	const kept: string[] = [];
	const open: { delimiter: string; stripTabs: boolean }[] = [];
	for (const line of command.split("\n")) {
		const current = open[0];
		if (current) {
			if ((current.stripTabs ? line.replace(/^\t+/u, "") : line) === current.delimiter) open.shift();
			continue;
		}
		kept.push(line);
		const tokens = lexShellCommand(line, true);
		for (let i = 0; i < tokens.length; i++) {
			const token = tokens[i]!;
			if (token.kind === "word" && token.raw.startsWith("#")) break;
			if (token.kind !== "separator" || !/(?<!<)<<(?!<)/u.test(token.raw)) continue;
			const word = tokens[++i];
			if (word?.kind !== "word") return undefined;
			const stripTabs = token.raw.endsWith("<<") && word.raw.startsWith("-");
			const next = stripTabs && word.raw === "-" ? tokens[i + 2] : undefined;
			if (next?.kind === "word") i += 2;
			const delimiter = next?.kind === "word" ? next.value : stripTabs ? word.value.slice(1) : word.value;
			open.push({ delimiter, stripTabs });
		}
	}
	return open.length === 0 ? kept.join("\n") : undefined;
}

const SIMPLE_VAR_REF = /^"\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))(\/[A-Za-z0-9_./-]*)?"$/u;

interface LiteralAssignment {
	value: string;
	wordIndex: number;
	visibleFrom: number;
}

type LiteralUse = (name: string, value: string, start: number, raw: string, expanded: string) => void;

function literalVariableArgument(
	raw: string,
	bindings: ReadonlyMap<string, LiteralAssignment>,
	record: LiteralUse | undefined,
	start: number,
): string | undefined {
	const match = SIMPLE_VAR_REF.exec(raw);
	if (!match || start < 0) return undefined;
	const name = match[1] ?? match[2]!;
	const binding = bindings.get(name);
	if (!binding || binding.visibleFrom > start) return undefined;
	const expanded = match[3] ? binding.value + match[3] : binding.value;
	record?.(name, binding.value, start, raw, expanded);
	return expanded;
}
const GREP_SWITCHES = /^[EFGPabchiHILlnoqsvwxyzZ]+$/u;
const GREP_LONG_SWITCHES = /^--(?:extended-regexp|fixed-strings|basic-regexp|perl-regexp|ignore-case|invert-match|word-regexp|line-regexp|count|quiet|silent|only-matching|line-number|no-filename|with-filename|text|color(?:=.*)?|colour(?:=.*)?)$/u;

function isStdinGrep(argv: readonly string[]): boolean {
	let hasPattern = false;
	let options = true;
	for (let i = 1; i < argv.length; i++) {
		const arg = argv[i]!;
		if (options && arg === "--") {
			options = false;
		} else if (options && arg.startsWith("--regexp=")) {
			hasPattern = true;
		} else if (options && (arg === "--regexp" || /^-[EFGPabchiHILlnoqsvwxyzZ]*e/u.test(arg))) {
			if ((arg === "--regexp" || arg.indexOf("e") === arg.length - 1) && ++i === argv.length) return false;
			hasPattern = true;
		} else if (options && /^-[EFGPabchiHILlnoqsvwxyzZ]*[ABCm]\d*$/u.test(arg)) {
			if (!/\d$/u.test(arg) && !/^\d+$/u.test(argv[++i] ?? "")) return false;
		} else if (options && arg.startsWith("-") && arg !== "-") {
			if (
				!(arg.startsWith("--") ? GREP_LONG_SWITCHES.test(arg) : GREP_SWITCHES.test(arg.slice(1))) &&
				!/^--(?:after-context|before-context|context|max-count)=\d+$/u.test(arg)
			) {
				return false;
			}
		} else {
			// Options after a positional pattern could change it into a file operand.
			return !hasPattern && i === argv.length - 1;
		}
	}
	return hasPattern;
}

function hasFilterOption(argv: readonly string[], short: RegExp, long: readonly string[]): boolean {
	for (let i = 1; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg.startsWith("--") && arg !== "--") {
			const equals = arg.indexOf("=");
			const name = arg.slice(2, equals === -1 ? undefined : equals);
			if (long.some(option => option.startsWith(name))) return true;
		} else if (arg.startsWith("-") && short.test(arg.slice(1))) {
			return true;
		}
	}
	return false;
}

function isPureOutputFilter(argv: readonly string[]): boolean {
	switch (argv[0]) {
		case "head":
		case "tail":
			return !hasFilterOption(argv, /^[a-z0-9]*f/iu, ["follow"]);
		case "grep":
		case "egrep":
		case "fgrep":
			return isStdinGrep(argv);
		case "sort":
			return !hasFilterOption(argv, /o/u, ["output", "compress-program"]);
		case "uniq": {
			let options = true;
			for (let i = 1; i < argv.length; i++) {
				const arg = argv[i]!;
				if (options && arg === "--") {
					options = false;
				} else if (options && /^(?:-[fsw]|--skip-fields|--skip-chars|--check-chars)$/u.test(arg)) {
					if (!/^\d+$/u.test(argv[++i] ?? "")) return false;
				} else if (!options || !arg.startsWith("-") || arg === "-") {
					return i === argv.length - 1;
				}
			}
			return true;
		}
		case "cat":
			return argv.length === 1;
		case "wc":
		case "cut":
		case "tr":
			return true;
		default:
			return false;
	}
}

function isLiteralFdDuplication(tokens: readonly ShellToken[], start: number): boolean {
	const fd = tokens[start];
	const operator = tokens[start + 1];
	const target = tokens[start + 2];
	return (
		fd?.kind === "word" &&
		/^\d*[<>]$/u.test(fd.raw) &&
		operator?.kind === "separator" &&
		/^&[ \t]*$/u.test(operator.raw) &&
		target?.kind === "word" &&
		/^\d+$/u.test(target.raw)
	);
}

function isPipelineSeparator(separator: string): boolean {
	// Match | and |&, not either half of ||.
	return /(?<!\|)\|(?!\|)/u.test(separator);
}

/**
 * Use the lexer only to split plain pipes and elide literal fd duplications.
 * Require native simple-command analysis for every resulting stage.
 */
function parseOutputFilterPipeline(
	text: string,
	directory: string | undefined,
	{ dialect, searchPath }: Pick<SemanticBashGuardInput, "dialect" | "searchPath">,
): { stages: ApprovalSimpleCommand[]; firstSource: string } | undefined {
	if (!text.includes("|")) return undefined;
	const tokens = lexShellCommand(text);
	const stages: ApprovalSimpleCommand[] = [];
	let firstSource = "";
	let stageText = "";
	const finishStage = () => {
		const parsed = analyzeBashApproval(stageText, dialect);
		const simple = parsed.single;
		if (!simple?.argv.length || parsed.hasComment || parsed.hasControlChars) return false;
		if (stages.length === 0) {
			if (!simple.expansionFree || simple.globWordIndices.length > 0) {
				// Only simple variable references can be resolved like an && clause.
				for (const token of lexShellCommand(stageText)) {
					if (token.kind === "word" && rawWordIsDynamic(token.raw) && !SIMPLE_VAR_REF.test(token.raw)) return false;
				}
			}
		} else if (
			!simple.strictlyLiteral ||
			simple.assignNames.length > 0 ||
			!isPureOutputFilter(simple.argv) ||
			!resolveTrustedApprovalExecutable(simple.argv[0]!, searchPath, directory)
		) {
			return false;
		}
		stages.push(simple);
		stageText = "";
		return true;
	};
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (token.kind === "separator") {
			if (token.raw.trim() === "|") {
				if (stages.length === 0) firstSource = text.slice(0, token.start).trim();
				if (!finishStage()) return undefined;
				continue;
			}
			if (token.raw.trim() !== "") return undefined;
		} else if (isLiteralFdDuplication(tokens, i)) {
			stageText += " ";
			i += 2;
			continue;
		}
		stageText += token.raw;
	}
	return stages.length > 0 && finishStage() ? { stages, firstSource } : undefined;
}

function simpleCommandUnit(
	simple: ApprovalSimpleCommand,
	text: string,
	directory: ApprovalDirectory,
	literalVars: ReadonlyMap<string, LiteralAssignment>,
	record?: LiteralUse,
	sourceStart = -1,
): CommandUnit {
	let unknown = detectUnknownArgvIndices(simple);
	let argv = simple.argv;
	const simpleOffset = sourceStart < 0 || literalVars.size === 0 ? -1 : text.indexOf(simple.text);
	if (unknown.length > 0 && literalVars.size > 0) {
		const rawWords = lexShellCommand(simple.text).filter(t => t.kind === "word");
		const resolvedArgv = [...argv];
		const remainingUnknown: number[] = [];
		for (const idx of unknown) {
			const word = rawWords[idx + simple.assignNames.length];
			const value = idx > 0 && argv[idx - 1] !== "--git-dir" && word && simpleOffset >= 0
				? literalVariableArgument(word.raw, literalVars, record, sourceStart + simpleOffset + word.start)
				: undefined;
			if (value !== undefined) {
				resolvedArgv[idx] = value;
			} else {
				remainingUnknown.push(idx);
			}
		}
		argv = resolvedArgv;
		unknown = remainingUnknown;
	}
	return {
		text,
		argv,
		rawWords: unknown.length ? approvalRawArgv(simple) : undefined,
		assignNames: simple.assignNames,
		unknown,
		strictlyLiteral: unknown.length === 0,
		directory,
	};
}

function approvalRawArgv(simple: ApprovalSimpleCommand): readonly string[] {
	return simple.assignNames.length === 0 ? simple.rawWords : simple.rawWords.slice(simple.assignNames.length);
}

function appendOutputFilterUnits(
	units: CommandUnit[],
	pipeline: readonly ApprovalSimpleCommand[],
	directory: ApprovalDirectory,
): void {
	for (let i = 1; i < pipeline.length; i++) {
		const stage = pipeline[i]!;
		units.push({
			text: stage.text,
			argv: stage.argv,
			assignNames: stage.assignNames,
			unknown: [],
			strictlyLiteral: false,
			directory,
		});
	}
}

const GIT_EXECUTION_ENV = /^(?:(?:GIT_|MARUT_|LD_|DYLD_)|(?:PATH|path|FPATH|fpath|HOME|XDG_CONFIG_HOME|IFS|CDPATH|cdpath|ENV|BASH_ENV|BASHOPTS|SHELLOPTS|aliases|builtins|commands|functions|options|module_path)$)/u;

const VARIABLE_WRITERS = /^(?:export|declare|typeset|local|readonly|unset|read|readarray|mapfile|getopts)$/u;
const OPAQUE_SHELL_COMMANDS = /^(?:\.|eval|source|shopt|setopt|unsetopt|alias|unalias|unfunction|functions|enable|disable|hash|unhash|trap|let|fc|history|autoload|emulate|zmodload|vared|zparseopts|zregexparse|zpty|ztcp|zsocket|sysread|print|builtin|command|exec|noglob|nocorrect|time|function|coproc|if|then|elif|else|fi|while|until|for|do|done|select|case|esac|repeat|always|in|!|\[\[)$/u;

function harmlessSetOptions(argv: readonly string[], start: number): boolean {
	if (start === argv.length) return false;
	for (let i = start; i < argv.length; i++) {
		if (/^-[eu]+$/u.test(argv[i]!)) continue;
		if (/^-[eu]*o$/u.test(argv[i]!) && argv[++i] === "pipefail") continue;
		return false;
	}
	return true;
}

type ParentShellEffect = "none" | "directory" | "variables" | "unknown";

function parentShellEffect(argv: readonly string[], start = 0): ParentShellEffect {
	const name = argv[start];
	if (name === undefined) return "none";
	if (name === "cd" || name === "pushd" || name === "popd" || name === "chdir") return "directory";
	if (VARIABLE_WRITERS.test(name)) return "variables";
	if (name === "set") return harmlessSetOptions(argv, start + 1) ? "none" : "unknown";
	if (name === "printf") {
		const format = argv[start + 1];
		if (format?.startsWith("-v")) return "variables";
		if (format?.startsWith("-") && format !== "--") return "unknown";
		return "none";
	}
	// A static external executable runs in a child; it cannot alter the
	// parent shell. Shell wrappers and control words need their own proof.
	if (OPAQUE_SHELL_COMMANDS.test(name)) return "unknown";
	return /^(?:\[|:|[A-Za-z0-9_./][A-Za-z0-9_./+@%,-]*)$/u.test(name) ? "none" : "unknown";
}

function hasUnprovenShellExpansion(raw: string, following?: ShellToken): boolean {
	if (!rawWordIsDynamic(raw)) return false;
	const residual = raw.replace(READ_REFERENCE, "");
	const isCommandSub =
		following?.kind === "separator" && /^\((?!\()/u.test(following.raw) && residual.endsWith("$");
	return /[`$]/u.test(isCommandSub ? residual.slice(0, -1) : residual);
}

function commandShellEffect(unit: Pick<CommandUnit, "argv" | "assignNames" | "strictlyLiteral" | "text" | "unknown">): ParentShellEffect {
	if (unit.unknown.includes(0) || unit.assignNames.some(name => GIT_EXECUTION_ENV.test(name))) return "unknown";
	const effect = parentShellEffect(unit.argv);
	if ((effect === "none" || effect === "directory") && (!unit.strictlyLiteral || unit.assignNames.length > 0)) {
		if (!unit.strictlyLiteral && (unit.argv[0] === "printf" || unit.argv[0] === "set")) return "unknown";
		const tokens = lexShellCommand(unit.text);
		for (let i = 0; i < tokens.length; i++) {
			const token = tokens[i]!;
			if (token.kind === "word" && hasUnprovenShellExpansion(token.raw, tokens[i + 1])) return "unknown";
		}
	}
	return effect;
}

function redirectedUnknownArgvIndices(simple: ApprovalSimpleCommand): number[] {
	// The native word indices already exclude redirects; lexing the full
	// source text would count redirect targets as argv and lose alignment.
	const unknown = new Set(simple.unknownWordIndices);
	for (const index of simple.globWordIndices) unknown.add(index);
	return [...unknown].sort((a, b) => a - b);
}

// Keep operand uncertainty on the redirected command. A dynamic executable,
// expansion with shell effects, or stateful builtin still taints later units.
function redirectedCommandPreservesShell(simple: ApprovalSimpleCommand | null | undefined, unknown?: readonly number[]): boolean {
	if (!simple || simple.assignNames.length > 0 || simple.argv[0] === "set" || simple.argv[0] === "printf") return false;
	return commandShellEffect({
		argv: simple.argv,
		assignNames: simple.assignNames,
		strictlyLiteral: simple.strictlyLiteral,
		text: simple.text,
		unknown: unknown ?? redirectedUnknownArgvIndices(simple),
	}) === "none";
}

function standaloneRedirectPreservesShell(text: string, dialect: SemanticBashGuardInput["dialect"]): boolean {
	const parsed = analyzeBashApproval(`${text} && :`, dialect);
	const clauses = parsed.andChain;
	return (
		clauses?.length === 2 &&
		!parsed.hasComment &&
		!parsed.restrictionIncomplete &&
		redirectedCommandPreservesShell(clauses[0]!.redirectedSimple)
	);
}

function unknownShellDirectory(dir: ApprovalDirectory): ApprovalDirectory {
	return { directory: undefined, sawSymlink: dir.sawSymlink, uncertain: true };
}

function directoryAfterCd(unit: CommandUnit, dir: ApprovalDirectory, leadingLiteral = false): ApprovalDirectory {
	const target = unit.argv[1];
	if (
		unit.argv[0] !== "cd" ||
		!unit.strictlyLiteral ||
		unit.assignNames.length > 0 ||
		unit.argv.length !== 2 ||
		!target ||
		/^(?:-|[+-]\d+$)/u.test(target)
	) {
		return unknownShellDirectory(dir);
	}
	const next = advanceApprovalDirectory(dir, target);
	next.leadingCd = leadingLiteral && !next.uncertain ? unit.text : undefined;
	return next;
}

function isSequentialSeparator(separator: string): boolean {
	const operator = separator.trim();
	return operator === ";" || (operator === "" && separator.includes("\n"));
}

function isAndSeparator(separator: string): boolean {
	return separator.replaceAll("\\\n", "").trim() === "&&";
}

// The shell can update these without an assignment in the command text.
const SHELL_MANAGED_BINDING =
	/^(?:(?:BASH|ZSH)_|(?:_|BASHOPTS|BASHPID|COMP_CWORD|COMP_KEY|COMP_LINE|COMP_POINT|COMP_TYPE|COMP_WORDS|COPROC|DIRSTACK|EPOCHREALTIME|EPOCHSECONDS|EUID|FUNCNAME|GROUPS|HISTCMD|LINENO|OLDPWD|OPTARG|OPTIND|PIPESTATUS|PPID|PWD|RANDOM|REPLY|SECONDS|SRANDOM|UID|argv|commands|fpath|funcfiletrace|funcsourcetrace|funcstack|functions|path|pipestatus|status)$)/u;

// The adjacent-segment proof remains available when we cannot classify the
// effects of the entire shell list.
function leadingLiteralAssignments(
	tokens: readonly ShellToken[],
	start = 0,
	end = tokens.length,
): ReadonlyMap<string, LiteralAssignment> | undefined {
	const bindings = new Map<string, LiteralAssignment>();
	const last = tokens[end - 1];
	const visibleFrom = last ? last.start + last.raw.length : 0;
	for (let i = start; i < end; i++) {
		const token = tokens[i]!;
		if (token.kind === "separator" && /^[ \t]*$/u.test(token.raw)) continue;
		if (token.kind !== "word" || rawWordIsDynamic(token.raw)) return undefined;
		const name = /^[A-Za-z_][A-Za-z0-9_]*(?==)/u.exec(token.raw)?.[0];
		if (
			!name ||
			bindings.has(name) ||
			GIT_EXECUTION_ENV.test(name) ||
			SHELL_MANAGED_BINDING.test(name) ||
			/(?:=|:)~/u.test(token.raw)
		) {
			return undefined;
		}
		bindings.set(name, { value: token.value.slice(name.length + 1), wordIndex: i, visibleFrom });
	}
	return bindings;
}

const NO_LITERAL_ASSIGNMENTS: ReadonlyMap<string, LiteralAssignment> = new Map();

const ASSIGNMENT_NAME = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\+?=/u;
const READ_REFERENCE = /\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\}|[0-9?@#*!$-])/gu;
const SHELL_STATE_ARG = /[`$*?[\]{}]/u;
// Stay within printf directives and escapes that cannot turn data arguments
// into assignment destinations (`%n`). The native argv preserves the entire
// format, including spaces that the restriction view has dequoted.
const NON_WRITING_PRINTF_FORMAT = /^(?:[^%\\]|\\[\\abefnrtv]|%%|%[diouxXfFeEgGaAcsbq])*$/u;

/**
 * Prove literal assignments from top-level statements. Retain the definition
 * position, and discard it when there is another write or opaque shell effect.
 */
function persistentLiteralAssignments(
	command: string,
	analysis: BashApprovalAnalysis | null,
	tokens: readonly ShellToken[],
	dialect: SemanticBashGuardInput["dialect"],
): ReadonlyMap<string, LiteralAssignment> | undefined {
	if (!analysis?.valid || analysis.restrictionIncomplete || analysis.hasComment || command.includes("<<")) return undefined;
	const bindings = new Map<string, LiteralAssignment>();
	let from = 0;
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (token.kind !== "separator" || /^[ \t]*$/u.test(token.raw)) continue;
		const before = tokens[from - 1]?.raw ?? "";
		const sequential = (from === 0 || isSequentialSeparator(before)) && isSequentialSeparator(token.raw);
		const firstAnd = from === 0 && analysis.andChain && isAndSeparator(token.raw);
		if (sequential || firstAnd) {
			const group = leadingLiteralAssignments(tokens, from, i);
			if (group?.size && (from === 0 || analyzeBashApproval(
				`${tokens.slice(0, from).map(t => t.raw).join("")}:`,
				dialect,
			).valid)) {
				for (const [name, binding] of group) bindings.set(name, binding);
			}
		}
		from = i + 1;
	}
	if (bindings.size === 0) return undefined;

	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (token.kind === "separator") {
			if (/\(\s*[()]/u.test(token.raw)) return undefined; // arithmetic or a function definition
			continue;
		}
		const { raw, value } = token;
		if (/^(?:function|coproc|\[\[|[{}])$/u.test(value) || /^\{[A-Za-z_][A-Za-z0-9_]*\}[<>]/u.test(raw)) return undefined;
		if (value === "for" || value === "select") {
			const target = tokens[i + 2];
			if (target?.kind !== "word" || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(target.raw)) return undefined;
			bindings.delete(target.value);
		}
		const assigned = ASSIGNMENT_NAME.exec(value)?.[1];
		if (assigned) {
			if (GIT_EXECUTION_ENV.test(assigned)) return undefined;
			if (bindings.get(assigned)?.wordIndex !== i) bindings.delete(assigned);
		}
		if (hasUnprovenShellExpansion(raw, tokens[i + 1])) return undefined;
	}
	for (const { argv, unknownWordIndices, globWordIndices } of analysis.invocations) {
		if (argv[0] !== "printf" || argv[1] === "-v") continue;
		const index = argv[1] === "--" ? 2 : 1;
		if (argv[index] !== undefined &&
			(unknownWordIndices.includes(index) || globWordIndices.includes(index) ||
				!NON_WRITING_PRINTF_FORMAT.test(argv[index]!))) return undefined;
	}
	for (const segment of analysis.restrictionSegments) {
		const words = lexShellCommand(segment).filter(t => t.kind === "word");
		let start = 0;
		while (start < words.length && isShellEnvironmentAssignment(words[start]!.value)) start++;
		const argv = words.map(word => word.value);
		const callee = argv[start];
		const effect = parentShellEffect(argv, start);
		if (effect === "unknown") return undefined;
		if ((effect === "variables" || callee === "set") && SHELL_STATE_ARG.test(segment)) {
			return undefined;
		}
		if (effect !== "variables") continue;
		const operands = words.slice(start + 1);
		if (callee === "printf") {
			if (operands[0]?.value !== "-v") return undefined;
		} else if (operands.some(word => word.value.startsWith("-") && word.value !== "--")) {
			// Options can introduce implicit destinations, attached variable
			// names, or (for mapfile) arbitrary shell callbacks.
			return undefined;
		}
		if (callee === "read") bindings.delete("REPLY");
		if (callee === "mapfile" || callee === "readarray") bindings.delete("MAPFILE");
		if (callee === "getopts") {
			bindings.delete("OPTARG");
			bindings.delete("OPTIND");
		}
		for (const word of operands) {
			for (const name of word.value.match(/[A-Za-z_][A-Za-z0-9_]*/gu) ?? []) {
				if (GIT_EXECUTION_ENV.test(name)) return undefined;
				bindings.delete(name);
			}
		}
	}
	return bindings;
}

export function extractCommandUnits(
	command: string,
	analysis: BashApprovalAnalysis | null,
	initialDir: ApprovalDirectory,
	options: Pick<SemanticBashGuardInput, "dialect" | "searchPath" | "resolution"> & { splitRedirects?: boolean } = {},
): { units: CommandUnit[]; sawNonLiteralChain: boolean; literalAssignmentList?: boolean } {
	const units: CommandUnit[] = [];
	const onLiteral = options.resolution?.onLiteralAssignment;
	const recordSite: LiteralUse | undefined = onLiteral && ((name, value, start, raw, expanded) =>
		onLiteral(name, value, { fromEnd: Buffer.byteLength(command.slice(start)), raw, value: expanded }));
	if (analysis?.valid && analysis.single && !analysis.hasComment) {
		const simple = analysis.single;
		units.push({
			text: simple.text,
			argv: simple.argv,
			rawWords: approvalRawArgv(simple),
			assignNames: simple.assignNames,
			unknown: detectUnknownArgvIndices(simple),
			strictlyLiteral: simple.strictlyLiteral && !analysis.hasControlChars,
			directory: initialDir,
		});
		return { units, sawNonLiteralChain: false };
	}
	const outputRedirected = analysis?.outputRedirectedSingle;
	if (
		outputRedirected &&
		path.basename(outputRedirected.argv[0] ?? "") === "git" &&
		outputRedirected.argv.includes("push") &&
		analysis?.valid &&
		!options.splitRedirects &&
		!analysis.hasComment &&
		!analysis.hasControlChars &&
		!analysis.restrictionIncomplete
	) {
		units.push({
			text: outputRedirected.text,
			argv: outputRedirected.argv,
			assignNames: outputRedirected.assignNames,
			unknown: redirectedUnknownArgvIndices(outputRedirected),
			strictlyLiteral: false,
			literalOutputRedirects: outputRedirected.strictlyLiteral,
			directory: initialDir,
		});
		return { units, sawNonLiteralChain: true };
	}
	// Native analysis exposes && clauses, but not an andChain for a standalone pipeline.
	const standalone =
		analysis?.valid && !analysis.andChain && !analysis.hasComment && !analysis.hasControlChars &&
		!analysis.restrictionIncomplete
			? parseOutputFilterPipeline(command, initialDir.directory, options)
			: undefined;
	const clauses =
		analysis?.andChain ??
		(standalone
			? [
					{
						text: command,
						simple: null,
						redirectedSimple: undefined,
						outputOnlyRedirects: false,
						stageCommands: [],
					},
				]
			: undefined);
	if (analysis?.valid && clauses && !analysis.hasComment) {
		let dir = initialDir;
		let sawNonLiteralChain = false;
		let leadingBindings: ReadonlyMap<string, LiteralAssignment> | undefined;
		const persistentBindings =
			!options.splitRedirects && analysis.andChain
				? persistentLiteralAssignments(command, analysis, lexShellCommand(command), options.dialect)
				: undefined;
		let gitExecutionUncertain = false;
		let nextClauseStart = 0;
		for (let i = 0; i < clauses.length; i++) {
			const clause = clauses[i]!;
			const sourceStart = command.indexOf(clause.text, nextClauseStart);
			if (sourceStart >= 0) nextClauseStart = sourceStart + clause.text.length;
			const pipeline = clause.simple
				? undefined
				: (standalone ?? parseOutputFilterPipeline(clause.text, dir.directory, options));
			const simple = clause.simple ?? pipeline?.stages[0];
			if (simple) {
				if (simple.argv.length === 0) {
					const bindings = leadingLiteralAssignments(lexShellCommand(clause.text));
					if (i === 0) leadingBindings = bindings;
					gitExecutionUncertain ||= !bindings;
					continue;
				}
				const literalVars = persistentBindings ?? ((i === 1 && leadingBindings) || NO_LITERAL_ASSIGNMENTS);
				const unitText = pipeline ? simple.text : clause.text;
				const offset = clause.text.indexOf(unitText);
				const unit = simpleCommandUnit(
					simple, unitText, dir, literalVars, recordSite,
					sourceStart >= 0 && offset >= 0 ? sourceStart + offset : -1,
				);
				unit.gitExecutionUncertain = gitExecutionUncertain;
				if (pipeline) unit.pushPolicyText = pipeline.firstSource;
				const effect = commandShellEffect(unit);
				gitExecutionUncertain ||= effect === "unknown" || effect === "variables";
				units.push(unit);
				if (unit.argv[0] === "cd" && !unit.strictlyLiteral) sawNonLiteralChain = true;
				if (pipeline) {
					appendOutputFilterUnits(units, pipeline.stages, dir);
				} else if (effect === "directory") {
					dir = directoryAfterCd(unit, dir, i === 0 && simple.strictlyLiteral);
				} else if (effect === "unknown") {
					dir = unknownShellDirectory(dir);
				}
			} else {
				sawNonLiteralChain = true;
				const redirected = clause.redirectedSimple;
				if (redirected) {
					const unknown = redirectedUnknownArgvIndices(redirected);
					units.push({
						text: redirected.text,
						argv: redirected.argv,
						rawWords: unknown.length ? approvalRawArgv(redirected) : undefined,
						assignNames: redirected.assignNames,
						unknown,
						strictlyLiteral: false,
						literalOutputRedirects:
							clause.outputOnlyRedirects &&
							!analysis.restrictionIncomplete &&
							redirected.strictlyLiteral &&
							(dir === initialDir || dir.leadingCd !== undefined),
						directory: dir,
						gitExecutionUncertain,
					});
					if (!redirectedCommandPreservesShell(redirected, unknown)) {
						gitExecutionUncertain = true;
						dir = unknownShellDirectory(dir);
					}
					continue;
				}
				const stages = clause.stageCommands;
				const opaquePipeline =
					stages.length <= 1 &&
					lexShellCommand(clause.text).some(token => token.kind === "separator" && isPipelineSeparator(token.raw));
				for (const [stage, stageArgv] of (opaquePipeline && stages.length === 0 ? [[]] : stages).entries()) {
					const assignNames: string[] = [];
					let start = 0;
					while (start < stageArgv.length && isShellEnvironmentAssignment(stageArgv[start]!)) {
						const eq = stageArgv[start]!.indexOf("=");
						if (eq > 0) assignNames.push(stageArgv[start]!.slice(0, eq).replace(/\+$/, ""));
						start++;
					}
					const cmdArgv = stageArgv.slice(start);
					if (cmdArgv.length === 0 && !opaquePipeline) continue;
					units.push({
						text: clause.text,
						argv: cmdArgv,
						assignNames,
						unknown: detectUnknownFromText(clause.text, cmdArgv.length),
						strictlyLiteral: false,
						directory: dir,
						gitExecutionUncertain,
						unprovenPipelineInput: opaquePipeline || stage > 0,
					});
				}
				gitExecutionUncertain = true;
				dir = unknownShellDirectory(dir);
			}
		}
		return { units, sawNonLiteralChain };
	}

	// Non-simple shell forms (redirects, pipelines, semicolons, subshells, comments, or syntax errors):
	// split the original raw command text so single/double quotes stay intact for `rawWordIsDynamic`
	// (Rust's `restrictionSegments` strips quotes, which would make quoted `{path,sha}` look dynamic).
	// Heredoc payload lines are data, never commands: drop them from the raw text (quotes intact).
	// Re-lexing Rust's quote-stripped `restrictionSegments` instead turns a quoted apostrophe
	// (`"Neon's"`) into an unbalanced quote that swallows the following commands.
	const sourceText = command.includes("<<") ? (stripHeredocBodies(command) ?? command) : command;
	const tokens = lexShellCommand(sourceText, options.splitRedirects);
	const persistentBindings = options.splitRedirects
		? undefined
		: persistentLiteralAssignments(command, analysis, tokens, options.dialect);
	const rawSegments: {
		text: string;
		words: Extract<ShellToken, { kind: "word" }>[];
		index: number;
		start: number;
		before: string;
		after: string;
		unprovenPipelineInput: boolean;
		pipeline?: { start: number; end: number; after: number };
	}[] = [];
	let curText = "";
	let curWords: Extract<ShellToken, { kind: "word" }>[] = [];
	let skipNextWord = false;
	let comment = false;
	let segmentIndex = 0;
	let segmentStart = 0;
	let prevSeparator = "";
	let unprovenPipelineInput = false;
	let leadingBindings: ReadonlyMap<string, LiteralAssignment> | undefined;
	const flushSegment = (separator = "") => {
		const text = curText.trim();
		if (curWords.length > 0) {
			if (segmentIndex === 0 && analysis?.valid && !analysis.hasComment && sourceText === command) {
				if (isSequentialSeparator(separator) || isAndSeparator(separator)) {
					leadingBindings = leadingLiteralAssignments(lexShellCommand(text));
				}
			}
			rawSegments.push({
				text,
				words: curWords,
				index: segmentIndex,
				start: segmentStart,
				before: prevSeparator,
				after: separator,
				unprovenPipelineInput,
			});
		}
		segmentIndex++;
		curText = "";
		curWords = [];
		skipNextWord = false;
	};
	// Remember which legacy segments may be stages of a single pipeline for
	// the semantic proof. The critical floor's redirect-splitting view is unchanged.
	let groupStart = 0;
	let firstSegment = 0;
	let sawPipe = false;
	const endGroup = (end: number, boundary: boolean) => {
		const first = rawSegments[firstSegment];
		if (sawPipe && boundary && groupStart >= 0 && first) {
			first.pipeline = { start: groupStart, end, after: rawSegments.length };
		}
		groupStart = boundary ? end + 1 : -1;
		firstSegment = rawSegments.length;
		sawPipe = false;
	};
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (token.kind === "separator") {
			if (comment && !token.raw.includes("\n")) continue;
			comment = false;
			if (!options.splitRedirects && isLiteralFdDuplication(tokens, i - 1)) {
				curText += token.raw;
				continue;
			}
			const boundary = options.splitRedirects
				? /[;\n]|(?<![<>])[|&]/u.test(token.raw)
				: /[;\n|&]/u.test(token.raw) && !/[<>]/u.test(token.raw);
			if (boundary) {
				const hadWords = curWords.length > 0;
				flushSegment(token.raw);
				segmentStart = i + 1;
				prevSeparator = token.raw;
				if (options.splitRedirects && /[;\n]\s*[<>]/u.test(token.raw)) skipNextWord = true;
				if (!options.splitRedirects) {
					const separator = token.raw.trim();
					unprovenPipelineInput =
						isPipelineSeparator(token.raw) || (!hadWords && unprovenPipelineInput && separator === "");
					if (separator === "|") {
						sawPipe = true;
					} else {
						endGroup(i, separator === "" || separator === ";" || separator === "&&" || separator === "||");
					}
				}
				continue;
			}
			curText += token.raw;
			if (/[<>]/u.test(token.raw)) skipNextWord = true;
			continue;
		}
		if (comment || token.raw.startsWith("#")) {
			comment = true;
			continue;
		}
		curText += token.raw;
		if (skipNextWord) {
			skipNextWord = false;
			continue;
		}
		curWords.push(token);
	}
	flushSegment();
	if (sawPipe) endGroup(tokens.length, true);
	let dir = initialDir;
	let gitExecutionUncertain = false;
	let nextSegment = 0;
	let conditionalDirectory = false;
	let errexit = false;
	// Only a complete list of top-level simple statements can use a literal
	// assignment to reach the read-only Git exception from the raw view.
	let literalAssignmentList = !!persistentBindings?.size;
	let usedLiteral = false;
	for (let i = 0; i < rawSegments.length; i++) {
		const seg = rawSegments[i]!;
		const afterAnd = isAndSeparator(seg.before);
		if (conditionalDirectory && !afterAnd) {
			dir = unknownShellDirectory(dir);
			conditionalDirectory = false;
		}
		gitExecutionUncertain ||= seg.index !== nextSegment;
		nextSegment = seg.index + 1;
		const literalVars = persistentBindings ?? ((seg.index === 1 && leadingBindings) || NO_LITERAL_ASSIGNMENTS);
		if (seg.pipeline && analysis?.valid) {
			literalAssignmentList = false;
			const { start, end, after } = seg.pipeline;
			const text = tokens.slice(start, end).map(t => t.raw).join("");
			const pipeline = parseOutputFilterPipeline(text, dir.directory, options);
			// A raw separator can also belong to a loop, group, or substitution.
			// Only a complete shell prefix can prove the candidate is top-level.
			if (pipeline) {
				const prefix = tokens.slice(0, start).map(t => t.raw).join("");
				if (start === 0 || analyzeBashApproval(`${prefix}:`, options.dialect).valid) {
					const stage = pipeline.stages[0]!;
					const offset = text.indexOf(stage.text);
					const unit = simpleCommandUnit(
						stage, stage.text, dir, literalVars, recordSite,
						offset < 0 ? -1 : tokens[start]!.start + offset,
					);
					unit.gitExecutionUncertain = gitExecutionUncertain;
					unit.pushPolicyText = pipeline.firstSource;
					units.push(unit);
					appendOutputFilterUnits(units, pipeline.stages, dir);
					const effect = commandShellEffect(unit);
					gitExecutionUncertain ||= effect === "unknown" || effect === "variables";
					nextSegment = rawSegments[after - 1]!.index + 1;
					i = after - 1;
					continue;
				}
			}
		}
		const assignNames: string[] = [];
		let start = 0;
		while (start < seg.words.length) {
			const name = ASSIGNMENT_NAME.exec(seg.words[start]!.value)?.[1];
			if (!name) break;
			assignNames.push(name);
			start++;
		}
		const cmdWords = seg.words.slice(start);
		if (cmdWords.length === 0 && !seg.unprovenPipelineInput) {
			const assignments = leadingLiteralAssignments(lexShellCommand(seg.text));
			gitExecutionUncertain ||= !assignments?.size;
			literalAssignmentList &&= strictlySequentialSegment(seg) &&
				!!assignments?.size && [...assignments.keys()].every(name => persistentBindings!.has(name));
			continue;
		}
		const unknown: number[] = [];
		const argv: string[] = [];
		for (let i = 0; i < cmdWords.length; i++) {
			const w = cmdWords[i]!;
			if (rawWordIsDynamic(w.raw)) {
				const value = i > 0 && literalVars.size > 0 && argv[i - 1] !== "--git-dir"
					? literalVariableArgument(w.raw, literalVars, recordSite, w.start)
					: undefined;
				if (value !== undefined) {
					usedLiteral = true;
					argv.push(value);
					continue;
				}
				unknown.push(i);
			}
			argv.push(w.value);
		}
		const unit: CommandUnit = {
			text: seg.text,
			argv,
			rawWords: unknown.length ? cmdWords.map(word => word.raw) : undefined,
			assignNames,
			unknown,
			strictlyLiteral: unknown.length === 0,
			directory: dir,
			gitExecutionUncertain,
			unprovenPipelineInput: seg.unprovenPipelineInput,
		};
		units.push(unit);
		// The legacy view can split compound commands and omit redirect operands.
		// Do not model a guessed argv as a statement's parent-shell effects.
		if (!options.splitRedirects) {
			const parsed = analyzeBashApproval(seg.text, options.dialect);
			literalAssignmentList &&= !!parsed.single && !parsed.hasComment && strictlySequentialSegment(seg);
			const effect = parsed.single && !parsed.hasComment
				? commandShellEffect(unit)
				: parsed.valid &&
						!parsed.hasComment &&
						/[<>]/u.test(seg.text) &&
						standaloneRedirectPreservesShell(seg.text, options.dialect)
					? "none"
					: "unknown";
			gitExecutionUncertain ||= effect === "unknown" || effect === "variables";
			const mayEnableErrexit = !errexit && argv[0] === "set" && effect === "none" && unit.strictlyLiteral;
			if (effect === "directory" || mayEnableErrexit) {
				const beforeAnd = isAndSeparator(seg.after);
				const standalone =
					!afterAnd &&
					isSequentialSeparator(seg.after) &&
					(seg.start === 0 || isSequentialSeparator(seg.before));
				const topLevel =
					seg.start === 0 ||
					((afterAnd || isSequentialSeparator(seg.before)) &&
						analyzeBashApproval(`${tokens.slice(0, seg.start).map(t => t.raw).join("")}:`, options.dialect).valid);
				if (effect === "directory") {
					// The left side of && can fail even under errexit. Only
					// successors on that && path are guaranteed to see this cwd.
					conditionalDirectory ||= beforeAnd;
					dir = topLevel && (beforeAnd || (standalone && errexit))
						? directoryAfterCd(unit, dir)
						: unknownShellDirectory(dir);
				} else if (topLevel && standalone) {
					errexit = argv.some((arg, idx) => idx > 0 && /^-[eu]*e[eu]*o?$/u.test(arg));
				}
			} else if (effect === "unknown") {
				dir = unknownShellDirectory(dir);
			}
		}
	}
	return { units, sawNonLiteralChain: true, literalAssignmentList: literalAssignmentList && usedLiteral };
}

function strictlySequentialSegment(segment: { start: number; before: string; after: string }): boolean {
	return (segment.start === 0 || isSequentialSeparator(segment.before)) &&
		(segment.after === "" || isSequentialSeparator(segment.after));
}

/** Project a literal rm with a standalone -f, optionally followed by --. */
export function stripLiteralRmForce(
	simple: ApprovalSimpleCommand,
	rawWords: readonly string[],
	endOfOptions: number,
): (ApprovalSimpleCommand & { rawWords: string[] }) | undefined {
	const { argv, assignNames } = simple;
	if (!simple.strictlyLiteral || argv[0] !== "rm" || argv[1] !== "-f" || endOfOptions >= argv.length) {
		return undefined;
	}
	const terminated = argv[endOfOptions - 1] === "--";
	if (endOfOptions !== (terminated ? 3 : 2)) return undefined;
	// BSD stops at the first operand; GNU may still interpret later options.
	if (!terminated) {
		for (let i = endOfOptions; i < argv.length; i++) {
			const word = argv[i]!;
			if (word.startsWith("-") && word !== "-") return undefined;
		}
	}

	const start = assignNames.length;
	const strippedArgv = argv.slice();
	strippedArgv.splice(1, 1);
	const strippedWords = rawWords.slice();
	strippedWords.splice(start + 1, 1);
	return {
		...simple,
		argv: strippedArgv,
		rawWords: strippedWords,
		text: strippedWords.join(" "),
		withoutAssignsText: strippedWords.slice(start).join(" "),
	};
}

const RM_HOME_FORCE_PROMPT = `rm -*f* ${path.join(os.homedir(), "*")}`;

/** Only the blanket force/home prompts, not a prompt naming a protected subdirectory. */
export function isBroadRmForcePrompt(match: string): boolean {
	return match === RM_HOME_FORCE_PROMPT || /^rm -\*f\* (?:\*~(?:\/\*)?|\*\$(?:HOME|\{HOME\})\*)$/u.test(match);
}

export function isBroadGitPushPrompt(match: string): boolean {
	return /^(?:git (?:-\* )?push(?: \*)?|git push --force-with-lease(?:=\*:\*)? origin \*)$/u.test(match);
}

function isBroadGitPromptRule(
	match: string,
	safeKind: "config" | "worktree" | "worktree-discard" | "worktree-force-remove",
): boolean {
	if (safeKind === "config") return /^git config(?: \*)?$/u.test(match);
	if (safeKind === "worktree-discard") {
		return /^git (?:-C \* )?(?:reset\*?--hard\*?|restore(?: \*)?|checkout --(?: \*)?)$/u.test(match);
	}
	if (safeKind === "worktree-force-remove") {
		return /^git (?:-C \* )?worktree remove \*(?:-f|--force)\*$/u.test(match);
	}
	return /^git worktree remove(?: .*)?$/u.test(match);
}

/** The Inbox floor needs every executable unit, not only the first Cedar permit. */
export function hasGithubPrMutation(input: SemanticBashGuardInput): boolean {
	const { command, analysis, cwd } = input;
	const directory: ApprovalDirectory = { directory: cwd, sawSymlink: false, uncertain: false };
	const isPrWrite = ({ argv, unknown }: CommandUnit) => githubMutationApproval(argv, unknown, true) !== undefined;
	if (extractCommandUnits(command, analysis, directory, input).units.some(isPrWrite)) return true;
	// The native AST also exposes commands in substitutions and other nested shell forms.
	return Boolean(
		analysis?.valid &&
			!analysis.single?.strictlyLiteral &&
			analysis.restrictionSegments.some(segment =>
				extractCommandUnits(segment, null, directory, input).units.some(isPrWrite),
			),
	);
}

/**
 * Evaluates semantic approval guards (protected Git/GitHub mutations, extension-tree writes,
 * and proven-safe Git feature-push/config-read/scratch-worktree exceptions) on top of the
 * native Rust AST analysis from `analyzeBashApproval()`.
 *
 * Never overrides a `deny` verdict.
 */
export function evaluateSemanticBashGuards(input: SemanticBashGuardInput): SemanticBashGuardResult {
	if (input.baseKind === "deny") return { kind: "none" };
	const { command, analysis, allowedEnvVars, cwd, searchPath, resolution } = input;
	if (!command.trim()) return { kind: "none" };

	const effectiveCwd = cwd ?? process.cwd();
	const enforceOnUnmatched = cwd !== undefined || input.baseKind === "allow";
	const initialDir: ApprovalDirectory = { directory: effectiveCwd, sawSymlink: false, uncertain: false };
	const { units, sawNonLiteralChain, literalAssignmentList } = extractCommandUnits(command, analysis, initialDir, input);
	const cliVerdict = evaluateBashCliPolicies(units, input.cliPolicies);
	if (cliVerdict.kind === "deny" || cliVerdict.kind === "prompt") {
		return cliVerdict;
	}
	if (cliVerdict.kind === "allow") resolution?.onGuardedProgram();


	const safeKinds = new Set<"config" | "push" | "worktree" | "readonly">();
	const readOnlyGitSpellings: string[] = [];
	let nonCdUnits = 0;
	let allUnitsSafe = true;
	const provenPushes: string[] = [];
	let setupCd: string | undefined;
	let allGitPushesSafe = true;
	let gitDiscardCount = 0;
	let allGitDiscardsInWorktree = true;
	let gitConfigCount = 0;
	let allGitConfigsReadOnly = true;
	let gitWorktreeRemoveCount = 0;
	let allGitWorktreeRemovesNonForce = true;
	for (const unit of units) {
		const { argv, assignNames, unknown, directory, strictlyLiteral } = unit;
		if (argv.length === 0) continue;
		for (let i = 0; resolution && argv[i] === "command"; i += argv[i + 1] === "--" ? 2 : 1) {
			if (argv[i + 1] === "-p") {
				resolution.onStandardPath();
				break;
			}
		}

		const ghReason = input.githubApiReads?.has(unit.text)
			? undefined
			: githubMutationApproval(argv, unknown, false, resolution?.onGuardedProgram, unit.rawWords);
		const isExplicitPrMergeAllow =
			input.baseKind === "allow" &&
			/\bpr merge\b/u.test(input.baseAllowMatch ?? "") &&
			units.length === 1 &&
			unknown.length === 0 &&
			argv.includes("pr") &&
			argv.includes("merge");
		if (ghReason && !isExplicitPrMergeAllow) return { kind: "prompt", reason: ghReason };

		if (argv[0] === "cd") {
			resolution?.onGuardedProgram();
			continue;
		}
		nonCdUnits++;

		const trustedExecutable = resolveTrustedApprovalExecutable(argv[0]!, searchPath, directory.directory, input.home);
		const trustedProgram = trustedExecutable ? path.basename(trustedExecutable) : "";

		if (trustedProgram !== "git") {
			if (trustedExecutable && (input.baseKind === "allow" || cliVerdict.kind === "allow")) {
				resolution?.onExecutable(argv[0]!, trustedExecutable);
			}
			allUnitsSafe = false;
			continue;
		}
		const executable = resolution && trustedExecutable
			? resolution.onExecutable(argv[0]!, trustedExecutable)
			: trustedExecutable;
		if (!executable) return { kind: "prompt", reason: "git executable could not be bound to this command" };

		const git = normalizeGitApprovalArgv(argv, unknown, directory, searchPath, executable, input.home);
		if (!git) {
			if (enforceOnUnmatched) return { kind: "prompt", reason: "git (unresolved global options)" };
			allUnitsSafe = false;
			continue;
		}

		const gitMutation = gitMutationApproval(git.argv, git.unknown);
		if (gitMutation && (enforceOnUnmatched || git.argv[1] === "branch")) {
			return { kind: "prompt", reason: gitMutation };
		}

		const sub = git.argv[1] ?? "";
		const isSafeWorktreeSubcmd =
			sub === "worktree" && (git.argv[2] === "list" || git.argv[2] === "prune" || git.argv[2] === "add");
		const isReadOnlyConfig =
			sub === "config" && !git.configOverride && !git.unknown && isGitConfigRead(git.argv.slice(2));
		if (
			(git.unknown && /^(?:config|push|worktree)$/u.test(sub) && !isSafeWorktreeSubcmd) ||
			(git.pathUncertain && /^(?:config|push|worktree)$/u.test(sub) && !isSafeWorktreeSubcmd && !isReadOnlyConfig) ||
			(sub === "push" && (git.repositoryOverride || git.configOverride))
		) {
			if (enforceOnUnmatched || (sub === "push" && git.pathUncertain)) {
				return { kind: "prompt", reason: "git (uncertain arguments or repository selection)" };
			}
			allUnitsSafe = false;
			continue;
		}

		const hasProtectedEnv = assignNames.some(name => GIT_EXECUTION_ENV.test(name));
		const cleanEnv = !hasProtectedEnv && assignNames.every(name => allowedEnvVars.includes(name));
		const semanticEligible = strictlyLiteral && !sawNonLiteralChain && cleanEnv;

		const cleanup = reviewCleanupKind(git, argv);
		if (cleanup) {
			const eligible =
				analysis?.single &&
				!analysis.hasComment &&
				semanticEligible &&
				assignNames.length === 0 &&
				canAllowReviewCleanup(cleanup, git, argv);
			if (
				eligible &&
				(input.baseKind !== "prompt" ||
					(input.basePromptMatch && isGenericReviewCleanupPrompt(cleanup, input.basePromptMatch)))
			) {
				return { kind: "allow" };
			}
			if (!eligible && cleanup !== "prune") {
				return { kind: "prompt", reason: `git review cleanup (${cleanup} not proven safe)` };
			}
			// Preserve stronger prompts; do not let the legacy worktree exception reclassify this candidate.
			allUnitsSafe = false;
			continue;
		}

		if (sub === "push") {
			if (unit.gitExecutionUncertain || hasProtectedEnv) {
				return { kind: "prompt", reason: "git push (uncertain shell executable or environment)" };
			}
			const pushAssessment = assessFeaturePush(git);
			if (pushAssessment === "prompt") {
				allGitPushesSafe = false;
				if (
					enforceOnUnmatched ||
					git.argv.some(a => /^(?:--tags|--follow-tags|--mirror|--all|--force-with-lease(?:=.*)?)$/u.test(a))
				) {
					return { kind: "prompt", reason: "git push (unproven branch or tag selection)" };
				}
				allUnitsSafe = false;
				continue;
			}
			if ((strictlyLiteral || unit.literalOutputRedirects) && cleanEnv && pushAssessment === "safe") {
				safeKinds.add("push");
				provenPushes.push(unit.pushPolicyText ?? unit.text);
				setupCd ??= git.leadingCd;
				continue;
			}
			allGitPushesSafe = false;
			const positional = git.argv.slice(2).filter(arg => !arg.startsWith("-"));
			if (
				enforceOnUnmatched &&
				(positional.length === 0 ||
					(positional[0] === "origin" &&
						(positional.length === 1 || (positional.length === 2 && positional[1] === "HEAD"))))
			) {
				return { kind: "prompt", reason: "git push (unresolved destination)" };
			}
			allUnitsSafe = false;
			continue;
		}

		if (sub === "config") {
			gitConfigCount++;
			if (!git.configOverride && !git.unknown && isGitConfigRead(git.argv.slice(2))) {
				safeKinds.add("config");
				continue;
			}
			allGitConfigsReadOnly = false;
		}
		if (sub === "worktree" && git.argv[2] === "remove") {
			gitWorktreeRemoveCount++;
			const argsBeforeDashDash = git.argv.slice(3);
			const ddIdx = argsBeforeDashDash.indexOf("--");
			const flagScan = ddIdx >= 0 ? argsBeforeDashDash.slice(0, ddIdx) : argsBeforeDashDash;
			if (flagScan.some(a => a === "-f" || a === "--force" || /^-[a-zA-Z]*f[a-zA-Z]*$/u.test(a))) {
				allGitWorktreeRemovesNonForce = false;
			}
			if (semanticEligible && isSafeWorktreeRemoval(git)) {
				safeKinds.add("worktree");
				continue;
			}
		}
		if (sub === "reset" || sub === "restore" || sub === "checkout") {
			gitDiscardCount++;
			if (
				!git.directory ||
				git.pathUncertain ||
				git.configOverride ||
				git.repositoryOverride ||
				!/(?:^|\/)\.worktrees\//u.test(git.directory)
			) {
				allGitDiscardsInWorktree = false;
			}
		}
		if (
			(semanticEligible || (literalAssignmentList && strictlyLiteral && cleanEnv && !unit.gitExecutionUncertain)) &&
			!git.configOverride &&
			!git.repositoryOverride &&
			!git.unknown &&
			isReadOnlyGitApprovalArgv(git.argv)
		) {
			safeKinds.add("readonly");
			readOnlyGitSpellings.push(git.argv.join(" "));
			continue;
		}

		allUnitsSafe = false;
	}

	if (cliVerdict.kind === "allow" && input.baseKind === "prompt" && /^marut\b/u.test(input.basePromptMatch ?? "")) {
		return { kind: "allow" };
	}
	if (input.baseKind === "prompt" && input.basePromptMatch && nonCdUnits > 0) {
		const promptMatch = input.basePromptMatch;
		if (provenPushes.length > 0 && allGitPushesSafe && isBroadGitPushPrompt(promptMatch)) {
			return input.reviewFeaturePushPrompts?.(provenPushes, setupCd) ?? { kind: "none" };
		}
		if (gitDiscardCount > 0 && allGitDiscardsInWorktree && isBroadGitPromptRule(promptMatch, "worktree-discard")) {
			return { kind: "allow" };
		}
		if (gitConfigCount > 0 && allGitConfigsReadOnly && isBroadGitPromptRule(promptMatch, "config")) {
			return { kind: "allow" };
		}
		if (
			gitWorktreeRemoveCount > 0 &&
			allGitWorktreeRemovesNonForce &&
			isBroadGitPromptRule(promptMatch, "worktree-force-remove")
		) {
			return { kind: "allow" };
		}
		if (allUnitsSafe && safeKinds.size === 1) {
			const [only] = safeKinds;
			if (only === "config" || only === "worktree") {
				if (isBroadGitPromptRule(promptMatch, only)) return { kind: "allow" };
			}
			if (only === "readonly" && readOnlyGitSpellings.every(s => !input.matchesPattern(s, promptMatch))) {
				return { kind: "allow" };
			}
		}
	}
	return { kind: "none" };
}
