import * as fs from "node:fs";
import * as path from "node:path";
import type { ApprovalSimpleCommand, BashApprovalAnalysis } from "@oh-my-pi/pi-natives";
import { extensionWriteApproval } from "./bash-approval-extension-guard";
import { githubMutationApproval } from "./bash-approval-github-guard";
import { isCdTargetUnambiguous } from "./bash-approval-policy";
import { resolveTrustedApprovalExecutable } from "./bash-executable-trust";
import { GIT_PUSH_CONFIG_PATTERN, isGitPushBranchConfigSafe, parseGitPushConfig } from "./bash-git-push-config";
import { isReadOnlyGitApprovalArgv } from "./bash-git-readonly";
import { isShellEnvironmentAssignment, lexShellCommand, tokenizeShellSegments } from "./shell-tokenize";

interface ApprovalDirectory {
	directory: string | undefined;
	sawSymlink: boolean;
	uncertain: boolean;
}

interface GitApprovalCommand {
	argv: string[];
	configArgv: string[];
	executable: string;
	searchPath: string | undefined;
	directory: string | undefined;
	configOverride: boolean;
	repositoryOverride: boolean;
	pathUncertain: boolean;
	unknown: boolean;
}

export interface LiteralChainSegment {
	text: string;
	simple: ApprovalSimpleCommand;
	restrictionSegments: readonly string[];
	/** All matching `prompt` rule patterns (across authority and session policy) for this statement. */
	promptMatches: readonly string[];
}

export interface SemanticBashGuardInput {
	command: string;
	analysis: BashApprovalAnalysis | null;
	allowedEnvVars: readonly string[];
	cwd?: string;
	searchPath?: string;
	extensionRoot: string;
	baseKind: "deny" | "prompt" | "allow" | "unmatched";
	basePromptMatch?: string;
	/** All matching `prompt` rule patterns (across authority and session policy) for standalone/homogeneous checks. */
	basePromptMatches?: readonly string[];
	/**
	 * Verified strictly-literal sequence of simple commands (`&&`, `;`, or `\n`) with no whole-chain
	 * prompt rule, used for per-unit semantic prompt exemption without weakening sibling checks.
	 */
	literalChain?: readonly LiteralChainSegment[];
	matchesPattern: (text: string, pattern: string) => boolean;
}

export type SemanticBashGuardResult =
	| { kind: "none" }
	| { kind: "prompt"; reason: string }
	| { kind: "allow" }
	| { kind: "clear-prompt" };

/**
 * Inspect raw prefixes before normalization can erase a symlink followed by `..`.
 * Keep uncertainty sticky across cd/-C: Bash logical cd and Git physical -C need
 * not agree, so neither a later parent nor an absolute target can repair proof.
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
	return { directory: path.resolve(raw), sawSymlink, uncertain };
}

function rawWordIsDynamic(raw: string): boolean {
	let inSingle = false;
	let inDouble = false;
	let escaped = false;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (escaped) {
			escaped = false;
			continue;
		}
		if (!inSingle && ch === "\\") {
			escaped = true;
			continue;
		}
		if (!inDouble && ch === "'") {
			inSingle = !inSingle;
			continue;
		}
		if (!inSingle && ch === '"') {
			inDouble = !inDouble;
			continue;
		}
		if (!inSingle && (ch === "$" || ch === "`")) return true;
		if (!inSingle && !inDouble) {
			if (i === 0 && ch === "~") return true;
			if (ch === "*" || ch === "?" || ch === "[" || ch === "{") return true;
		}
	}
	return inSingle || inDouble || escaped;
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
	trustedExecutable?: string,
): GitApprovalCommand | undefined {
	let start = 0;
	while (isShellEnvironmentAssignment(argv[start] ?? "")) start++;
	if (path.basename(argv[start] ?? "") !== "git") return undefined;
	const executable = trustedExecutable ?? resolveTrustedApprovalExecutable(argv[start]!, searchPath, cwd.directory);
	if (!executable) return undefined;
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
			directory,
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
				: advanceApprovalDirectory(location, value);
		} else if (arg === "-c" || arg === "--config-env" || arg.startsWith("--config-env=")) {
			configOverride = true;
			if (arg === "-c" || arg === "--config-env") {
				const value = argv[++i];
				if (value === undefined) return undefined;
				configArgv.push(arg, value);
			} else configArgv.push("--config-env", arg.slice(13));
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
		if (
			deleting &&
			(unknown ||
				names.some(name => isProtectedPushRef(remote ? name.replace(/^(?:refs\/remotes\/)?[^/]+\//u, "") : name)))
		) {
			return "git branch (protected deletion)";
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
	if (!config || !isGitPushBranchConfigSafe(config, currentBranch)) return "prompt";
	const positional: string[] = [];
	let options = true;
	let forced = false;
	let semantic = true;
	let unsupported = false;
	for (const arg of git.argv.slice(2)) {
		if (options && arg === "--") {
			options = false;
			continue;
		}
		if (options && arg.startsWith("-")) {
			if (/^--force-with-lease(?:=|$)/u.test(arg)) {
				forced = true;
				const lease = arg.split("=", 2)[1]?.split(":", 1)[0];
				if (lease && !isFeaturePushRef(lease)) semantic = false;
			} else if (/^(?:--force|--force-if-includes|-[uqvf]*f[uqvf]*)$/u.test(arg)) {
				forced = true;
				semantic = false;
			} else if (!/^(?:-[uqv]+|--set-upstream|--quiet|--verbose|--porcelain|--dry-run|--atomic)$/u.test(arg)) {
				unsupported = true;
				semantic = false;
			}
		} else positional.push(arg);
	}
	if (unsupported) return forced || positional.some(arg => arg.startsWith("+")) ? "prompt" : "plain-policy";
	const remote = positional.shift();
	if (remote !== undefined && remote !== "origin") return "prompt";
	const sourceBranch = (source: string): string | undefined => {
		if (source === "HEAD") return currentBranch;
		const name = source.replace(/^refs\/heads\//u, "");
		if (!name || (source.startsWith("refs/") && !source.startsWith("refs/heads/"))) return undefined;
		if (name === currentBranch) return name;
		return approvalGitOutput(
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
		) === `refs/heads/${name}`
			? name
			: undefined;
	};
	const safeSourceBranch = (branch: string | undefined): boolean => {
		const pushRemote = branch === undefined ? undefined : config.get(`branch.${branch}.pushremote`);
		return pushRemote === undefined || pushRemote === "origin";
	};
	const hasOriginUpstream = (branch: string | undefined, destination: string): boolean =>
		branch !== undefined &&
		config.get(`branch.${branch}.remote`) === "origin" &&
		config.get(`branch.${branch}.merge`) === `refs/heads/${destination.replace(/^refs\/heads\//u, "")}`;
	const provesRefspec = (source: string, destination: string, branch: string | undefined): boolean => {
		if (!isFeaturePushRef(destination)) return false;
		const target = destination.replace(/^refs\/heads\//u, "");
		const name = source === "HEAD" ? "HEAD" : source.replace(/^refs\/heads\//u, "");
		if (source === "HEAD") {
			if (
				approvalGitOutput(git, ["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"], true) === undefined
			) {
				return false;
			}
		} else if (branch === undefined) {
			if (
				!destination.startsWith("refs/heads/") ||
				!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(source) ||
				!approvalGitRefAbsent(git, `refs/heads/${source}`) ||
				approvalGitOutput(
					git,
					["-c", "core.warnAmbiguousRefs=true", "rev-parse", "--verify", "--end-of-options", `${source}^{commit}`],
					true,
				) !== source
			) {
				return false;
			}
		}
		if (!approvalGitRefAbsent(git, `refs/tags/${name}`)) return false;
		if (target !== name && !approvalGitRefAbsent(git, `refs/tags/${target}`)) return false;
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
		const pushDefault = config.get("push.default") ?? "simple";
		const merge = config.get(`branch.${currentBranch}.merge`);
		let destination = currentBranch;
		if (pushDefault === "upstream") {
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
		if (forced && !hasOriginUpstream(currentBranch, destination)) return "prompt";
		return semantic && provesRefspec(currentBranch, destination, currentBranch) ? "safe" : "plain-policy";
	}
	let feature = false;
	for (const refspec of positional) {
		if (refspec.startsWith(":")) return "plain-policy";
		const forceRef = refspec.startsWith("+");
		if (forceRef) semantic = false;
		const parts = (forceRef ? refspec.slice(1) : refspec).split(":");
		if (parts.length > 2) return "prompt";
		if (parts.some(part => part.startsWith("refs/tags/"))) return "prompt";
		const source = parts[0]!;
		const branch = sourceBranch(source);
		if (!safeSourceBranch(branch)) return "prompt";
		const implicit = parts.length === 1;
		const destination = parts[1] ?? (source === "HEAD" ? currentBranch : source);
		if (!destination || destination === "HEAD") return "prompt";
		if (
			(forced || forceRef) &&
			!destination.startsWith("refs/heads/") &&
			(!implicit || !hasOriginUpstream(branch, destination))
		) {
			return "prompt";
		}
		if (!isFeaturePushRef(destination)) {
			semantic = false;
			continue;
		}
		feature = true;
		if (semantic && !provesRefspec(source, destination, branch)) return "prompt";
	}
	return feature && semantic ? "safe" : "plain-policy";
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
	const list = approvalGitOutput(git, ["worktree", "list", "--porcelain"]);
	const entry = list?.split("\n\n").find(block => {
		const registered = /^worktree (.+)$/mu.exec(block)?.[1];
		if (!registered) return false;
		try {
			return fs.realpathSync(registered) === target;
		} catch {
			return false;
		}
	});
	const head = entry && /^HEAD ([0-9a-f]+)$/mu.exec(entry)?.[1];
	const branch = entry && /^branch (.+)$/mu.exec(entry)?.[1];
	if (!head) return false;
	const args = ["rev-list", "--max-count=1", head, "--not", "--single-worktree"];
	if (branch) args.push(`--exclude=${branch}`);
	args.push("--all");
	return approvalGitOutput(git, args) === "";
}

interface CommandUnit {
	text: string;
	argv: readonly string[];
	assignNames: readonly string[];
	unknown: readonly number[];
	strictlyLiteral: boolean;
	directory: ApprovalDirectory;
}

function extractCommandUnits(
	command: string,
	analysis: BashApprovalAnalysis | null,
	initialDir: ApprovalDirectory,
	literalChain?: readonly LiteralChainSegment[],
): { units: CommandUnit[]; sawNonLiteralChain: boolean } {
	const units: CommandUnit[] = [];
	if (literalChain && literalChain.length >= 2) {
		let dir = initialDir;
		let sawNonLiteralChain = false;
		for (const stmt of literalChain) {
			const simple = stmt.simple;
			units.push({
				text: stmt.text,
				argv: simple.argv,
				assignNames: simple.assignNames,
				unknown: detectUnknownArgvIndices(simple),
				strictlyLiteral: simple.strictlyLiteral,
				directory: dir,
			});
			if (simple.argv[0] === "cd") {
				if (
					simple.strictlyLiteral &&
					simple.argv.length === 2 &&
					simple.assignNames.length === 0 &&
					isCdTargetUnambiguous(simple.argv[1]!)
				) {
					dir = advanceApprovalDirectory(dir, simple.argv[1]!);
				} else {
					dir = { directory: undefined, sawSymlink: dir.sawSymlink, uncertain: true };
					sawNonLiteralChain = true;
				}
			}
		}
		return { units, sawNonLiteralChain };
	}
	if (analysis?.valid && analysis.single && !analysis.hasComment && !analysis.hasControlChars) {
		const simple = analysis.single;
		units.push({
			text: simple.text,
			argv: simple.argv,
			assignNames: simple.assignNames,
			unknown: detectUnknownArgvIndices(simple),
			strictlyLiteral: simple.strictlyLiteral,
			directory: initialDir,
		});
		return { units, sawNonLiteralChain: false };
	}
	if (analysis?.valid && analysis.andChain && !analysis.hasComment && !analysis.hasControlChars) {
		let dir = initialDir;
		let sawNonLiteralChain = false;
		for (const clause of analysis.andChain) {
			if (clause.simple) {
				const simple = clause.simple;
				const unknown = detectUnknownArgvIndices(simple);
				units.push({
					text: clause.text,
					argv: simple.argv,
					assignNames: simple.assignNames,
					unknown,
					strictlyLiteral: simple.strictlyLiteral,
					directory: dir,
				});
				if (simple.argv[0] === "cd") {
					if (
						simple.strictlyLiteral &&
						simple.argv.length === 2 &&
						simple.assignNames.length === 0 &&
						isCdTargetUnambiguous(simple.argv[1]!)
					) {
						dir = advanceApprovalDirectory(dir, simple.argv[1]!);
					} else {
						dir = { directory: undefined, sawSymlink: dir.sawSymlink, uncertain: true };
						sawNonLiteralChain = true;
					}
				}
			} else {
				sawNonLiteralChain = true;
				for (const stageArgv of clause.stageCommands) {
					const assignNames: string[] = [];
					let start = 0;
					while (start < stageArgv.length && isShellEnvironmentAssignment(stageArgv[start]!)) {
						const eq = stageArgv[start]!.indexOf("=");
						if (eq > 0) assignNames.push(stageArgv[start]!.slice(0, eq).replace(/\+$/, ""));
						start++;
					}
					const cmdArgv = stageArgv.slice(start);
					if (cmdArgv.length === 0) continue;
					units.push({
						text: clause.text,
						argv: cmdArgv,
						assignNames,
						unknown: detectUnknownFromText(clause.text, cmdArgv.length),
						strictlyLiteral: false,
						directory: dir,
					});
				}
				if (clause.syntacticallyStateful) {
					dir = { directory: undefined, sawSymlink: dir.sawSymlink, uncertain: true };
				}
			}
		}
		return { units, sawNonLiteralChain };
	}

	// Non-simple shell forms (redirects, pipelines, semicolons, subshells, comments, or syntax errors):
	// scan every extracted restriction segment conservatively so mutations cannot hide inside them.
	const rawSegments =
		analysis?.valid && analysis.restrictionSegments.length > 0
			? analysis.restrictionSegments
			: tokenizeShellSegments(command).map(words => words.join(" "));
	for (const segText of rawSegments) {
		for (const words of tokenizeShellSegments(segText)) {
			if (words.length === 0) continue;
			const assignNames: string[] = [];
			let start = 0;
			while (start < words.length && isShellEnvironmentAssignment(words[start]!)) {
				const eq = words[start]!.indexOf("=");
				if (eq > 0) assignNames.push(words[start]!.slice(0, eq).replace(/\+$/, ""));
				start++;
			}
			const cmdArgv = words.slice(start);
			if (cmdArgv.length === 0) continue;
			units.push({
				text: segText,
				argv: cmdArgv,
				assignNames,
				unknown: detectUnknownFromText(segText, cmdArgv.length),
				strictlyLiteral: false,
				directory: initialDir,
			});
		}
	}
	return { units, sawNonLiteralChain: true };
}

function isBroadGitPromptRule(match: string, safeKind: "config" | "push" | "worktree"): boolean {
	if (safeKind === "config") return /^git config(?: \*)?$/u.test(match);
	if (safeKind === "push") {
		return /^(?:git (?:-\* )?push(?: \*)?|git push --force-with-lease(?:=\*:\*)? origin \*)$/u.test(match);
	}
	return /^git worktree remove(?: .*)?$/u.test(match);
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
	const { command, analysis, allowedEnvVars, cwd, searchPath, extensionRoot, literalChain } = input;
	if (!command.trim()) return { kind: "none" };

	const effectiveCwd = cwd ?? process.cwd();
	const enforceOnUnmatched = cwd !== undefined || input.baseKind === "allow";
	const initialDir: ApprovalDirectory = { directory: effectiveCwd, sawSymlink: false, uncertain: false };
	const { units, sawNonLiteralChain } = extractCommandUnits(command, analysis, initialDir, literalChain);

	// Always run extension redirect detection on the full raw command for non-simple forms
	// (where Rust `analyzeBashApproval` leaves `single` undefined due to redirections).
	if (!analysis?.valid || !analysis.single) {
		const rawFirst = units[0];
		const rawExtReason = extensionWriteApproval(
			command,
			rawFirst?.argv ?? [],
			effectiveCwd,
			extensionRoot,
			rawFirst?.unknown ?? [],
		);
		if (rawExtReason && enforceOnUnmatched) return { kind: "prompt", reason: rawExtReason };
	}

	const safeKinds = new Set<"config" | "push" | "worktree" | "readonly">();
	const readOnlyGitSpellings: string[] = [];
	let nonCdUnits = 0;
	let allUnitsSafe = true;
	const checkPerUnitChain = Boolean(literalChain && literalChain.length === units.length && !sawNonLiteralChain);
	// Any non-`cd` command may execute arbitrary hooks, filters, fsmonitor helpers, or mutations that
	// invalidate approval-time repository proofs; only unambiguous leading `cd` (over `&&`) preserves it.
	let preStateClean = true;
	let sawAnyExemptedChainPrompt = false;
	let allChainPromptsExempted = checkPerUnitChain;

	const recordUnitChainPrompt = (
		unitIndex: number,
		unitSafeKind: "config" | "push" | "worktree" | "readonly" | undefined,
		readOnlySpelling: string | undefined,
		canExemptStateDependent: boolean,
	) => {
		if (!checkPerUnitChain) return;
		const unitPrompts = literalChain![unitIndex]!.promptMatches;
		if (unitPrompts.length === 0) return;
		let exempted = false;
		if (unitSafeKind === "push" && canExemptStateDependent) {
			exempted = unitPrompts.every(match => isBroadGitPromptRule(match, "push"));
		} else if (unitSafeKind === "worktree" && canExemptStateDependent) {
			exempted = unitPrompts.every(match => isBroadGitPromptRule(match, "worktree"));
		} else if (unitSafeKind === "config") {
			exempted = unitPrompts.every(match => isBroadGitPromptRule(match, "config"));
		} else if (unitSafeKind === "readonly" && readOnlySpelling !== undefined) {
			exempted = unitPrompts.every(match => !input.matchesPattern(readOnlySpelling, match));
		}
		if (exempted) sawAnyExemptedChainPrompt = true;
		else allChainPromptsExempted = false;
	};

	for (let unitIndex = 0; unitIndex < units.length; unitIndex++) {
		const unit = units[unitIndex]!;
		const { argv, assignNames, unknown, directory, strictlyLiteral } = unit;
		const canExemptStateDependent = preStateClean;
		if (argv.length === 0) {
			recordUnitChainPrompt(unitIndex, undefined, undefined, canExemptStateDependent);
			continue;
		}

		const extReason = extensionWriteApproval(unit.text, argv, directory.directory, extensionRoot, unknown);
		if (extReason && enforceOnUnmatched) return { kind: "prompt", reason: extReason };

		const ghReason = githubMutationApproval(argv, unknown);
		if (ghReason) return { kind: "prompt", reason: ghReason };

		if (argv[0] === "cd") {
			if (directory.uncertain) preStateClean = false;
			recordUnitChainPrompt(unitIndex, undefined, undefined, canExemptStateDependent);
			continue;
		}
		nonCdUnits++;
		// Every non-`cd` command invalidates approval-time repository state proofs for subsequent commands.
		preStateClean = false;

		const trustedExecutable = resolveTrustedApprovalExecutable(argv[0]!, searchPath, directory.directory);
		const trustedProgram = trustedExecutable ? path.basename(trustedExecutable) : "";

		if (trustedProgram !== "git") {
			allUnitsSafe = false;
			recordUnitChainPrompt(unitIndex, undefined, undefined, canExemptStateDependent);
			continue;
		}

		const git = normalizeGitApprovalArgv(argv, unknown, directory, searchPath, trustedExecutable);
		if (!git) {
			if (enforceOnUnmatched) return { kind: "prompt", reason: "git (unresolved global options)" };
			allUnitsSafe = false;
			recordUnitChainPrompt(unitIndex, undefined, undefined, canExemptStateDependent);
			continue;
		}

		const gitMutation = gitMutationApproval(git.argv, git.unknown);
		if (gitMutation && (enforceOnUnmatched || git.argv[1] === "branch")) {
			return { kind: "prompt", reason: gitMutation };
		}

		const sub = git.argv[1] ?? "";
		if (
			(git.unknown && /^(?:config|push|worktree)$/u.test(sub)) ||
			(git.pathUncertain && /^(?:config|push|worktree)$/u.test(sub)) ||
			(sub === "push" && (git.repositoryOverride || git.configOverride))
		) {
			if (enforceOnUnmatched) return { kind: "prompt", reason: "git (uncertain arguments or repository selection)" };
			allUnitsSafe = false;
			recordUnitChainPrompt(unitIndex, undefined, undefined, canExemptStateDependent);
			continue;
		}

		const hasProtectedEnv = assignNames.some(name => /^(?:GIT_|MARUT_)/u.test(name));
		const cleanEnv = !hasProtectedEnv && assignNames.every(name => allowedEnvVars.includes(name));
		const semanticEligible = strictlyLiteral && !sawNonLiteralChain && cleanEnv;

		if (sub === "push") {
			const pushAssessment = assessFeaturePush(git);
			if (pushAssessment === "prompt" || hasProtectedEnv) {
				if (
					enforceOnUnmatched ||
					hasProtectedEnv ||
					git.argv.some(a => /^(?:--tags|--follow-tags|--mirror|--all)$/u.test(a))
				) {
					return { kind: "prompt", reason: "git push (unproven branch or tag selection)" };
				}
				allUnitsSafe = false;
				recordUnitChainPrompt(unitIndex, undefined, undefined, canExemptStateDependent);
				continue;
			}
			if (semanticEligible && pushAssessment === "safe") {
				if (canExemptStateDependent) safeKinds.add("push");
				else allUnitsSafe = false;
				recordUnitChainPrompt(unitIndex, "push", undefined, canExemptStateDependent);
				continue;
			}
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
			recordUnitChainPrompt(unitIndex, undefined, undefined, canExemptStateDependent);
			continue;
		}

		if (
			semanticEligible &&
			sub === "config" &&
			!git.configOverride &&
			!git.unknown &&
			isGitConfigRead(git.argv.slice(2))
		) {
			safeKinds.add("config");
			recordUnitChainPrompt(unitIndex, "config", undefined, canExemptStateDependent);
			continue;
		}
		if (semanticEligible && sub === "worktree" && git.argv[2] === "remove" && isSafeWorktreeRemoval(git)) {
			if (canExemptStateDependent) safeKinds.add("worktree");
			else allUnitsSafe = false;
			recordUnitChainPrompt(unitIndex, "worktree", undefined, canExemptStateDependent);
			continue;
		}
		if (
			semanticEligible &&
			!git.configOverride &&
			!git.repositoryOverride &&
			!git.unknown &&
			isReadOnlyGitApprovalArgv(git.argv)
		) {
			safeKinds.add("readonly");
			const spelling = git.argv.join(" ");
			readOnlyGitSpellings.push(spelling);
			recordUnitChainPrompt(unitIndex, "readonly", spelling, canExemptStateDependent);
			continue;
		}

		allUnitsSafe = false;
		recordUnitChainPrompt(unitIndex, undefined, undefined, canExemptStateDependent);
	}

	const basePromptMatches =
		input.basePromptMatches && input.basePromptMatches.length > 0
			? input.basePromptMatches
			: input.basePromptMatch
				? [input.basePromptMatch]
				: [];

	if (
		input.baseKind === "prompt" &&
		basePromptMatches.length > 0 &&
		allUnitsSafe &&
		nonCdUnits > 0 &&
		(!checkPerUnitChain || allChainPromptsExempted)
	) {
		if (safeKinds.size === 1) {
			const [only] = safeKinds;
			if (only === "config" || only === "push" || only === "worktree") {
				if (basePromptMatches.every(match => isBroadGitPromptRule(match, only))) return { kind: "allow" };
			}
			if (
				only === "readonly" &&
				basePromptMatches.every(match => readOnlyGitSpellings.every(s => !input.matchesPattern(s, match)))
			) {
				return { kind: "allow" };
			}
		}
	}

	if (
		input.baseKind === "prompt" &&
		checkPerUnitChain &&
		nonCdUnits > 0 &&
		sawAnyExemptedChainPrompt &&
		allChainPromptsExempted
	) {
		return { kind: "clear-prompt" };
	}

	return { kind: "none" };
}
