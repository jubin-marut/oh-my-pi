import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { BashApprovalAnalysis } from "@oh-my-pi/pi-natives";
import { resolveTrustedApprovalExecutable } from "./bash-executable-trust";

const MUTATION_REASON = "GitHub mutation requires approval";
const AMBIGUOUS_REASON = "Ambiguous GitHub mutation options require approval";
const NO_DYNAMIC_ARGS: ReadonlySet<number> = new Set();
const READ_METHODS: Record<string, true> = { GET: true, HEAD: true, OPTIONS: true };
const API_VALUE_OPTIONS: Record<string, true> = {
	cache: true,
	field: true,
	"raw-field": true,
	header: true,
	hostname: true,
	input: true,
	jq: true,
	method: true,
	preview: true,
	template: true,
	repo: true,
};
const API_BOOLEAN_OPTIONS: Record<string, true> = {
	"allow-escape-sequences": true,
	include: true,
	paginate: true,
	silent: true,
	slurp: true,
	verbose: true,
};
const API_SHORT_OPTIONS: Record<string, string> = {
	F: "field",
	f: "raw-field",
	H: "header",
	q: "jq",
	X: "method",
	p: "preview",
	t: "template",
	R: "repo",
};

/** Defensive only: undefined means no additional restriction, never permission. */
export function githubMutationApproval(
	argv: readonly string[],
	unknown: readonly number[],
	prWritesOnly = false,
): string | undefined {
	const dynamic = unknown.length ? new Set(unknown) : NO_DYNAMIC_ARGS;
	let start = 0;
	if (prWritesOnly && dynamic.has(start) && argv[start + 1] === "pr") {
		return inspectGh(argv, dynamic, start + 1, true);
	}
	// Only unwrap grammars whose literal payload boundary is known. Unmodeled
	// wrappers remain subject to the caller's existing wrapper policy.
	while (start < argv.length && !dynamic.has(start)) {
		const executable = path.basename(argv[start]!);
		if (executable === "gh") return inspectGh(argv, dynamic, start + 1, prWritesOnly);
		if (executable === "ghx") {
			if (
				argv[start + 1] !== "run" ||
				dynamic.has(start + 1) ||
				(!dynamic.has(start + 2) && (!argv[start + 2] || argv[start + 2]!.startsWith("-"))) ||
				argv[start + 3] !== "--" ||
				dynamic.has(start + 3)
			)
				return undefined;
			// ghx prepends gh; the word after -- is a gh subcommand.
			return inspectGh(argv, dynamic, start + 4, prWritesOnly);
		}
		let next = start + 1;
		if (executable === "command") {
			if (argv[next] === "-p" && !dynamic.has(next)) next++;
		} else if (executable === "exec") {
			while (!dynamic.has(next) && /^-[cl]+$/u.test(argv[next] ?? "")) next++;
			if (argv[next] === "-a" && !dynamic.has(next)) {
				if (argv[next + 1] === undefined || dynamic.has(next + 1)) return undefined;
				next += 2;
			}
		} else if (executable === "env") {
			while (next < argv.length && !dynamic.has(next)) {
				const arg = argv[next]!;
				if (arg === "-i" || arg === "--ignore-environment" || /^[A-Za-z_][A-Za-z0-9_]*=/u.test(arg)) next++;
				else break;
			}
		} else if (executable !== "nohup") {
			return undefined;
		}
		if (argv[next] === "--" && !dynamic.has(next)) next++;
		if (prWritesOnly && dynamic.has(next) && argv[next + 1] === "pr") {
			return inspectGh(argv, dynamic, next + 1, true);
		}
		if (!argv[next] || argv[next]!.startsWith("-") || dynamic.has(next)) return undefined;
		start = next;
	}
	return undefined;
}

function inspectGh(
	argv: readonly string[],
	dynamic: ReadonlySet<number>,
	start: number,
	prWritesOnly: boolean,
): string | undefined {
	let index = start;
	// gh's persistent repository flag may precede the subcommand. Do not scan
	// arbitrary words for "api" or "merge": flag values and read siblings are data.
	while (index < argv.length && !dynamic.has(index)) {
		const arg = argv[index]!;
		if (arg === "--") {
			index++;
			break;
		}
		if (arg === "-R" || arg === "--repo") {
			if (argv[index + 1] === undefined) return undefined;
			index += 2;
		} else if (arg.startsWith("--repo=") || (arg.startsWith("-R") && arg.length > 2)) index++;
		else break;
	}
	if (dynamic.has(index)) return prWritesOnly ? AMBIGUOUS_REASON : undefined;
	if (!prWritesOnly && argv[index] === "api") return inspectApi(argv, dynamic, index + 1);
	if (argv[index] !== "pr") return undefined;
	index++;
	while (index < argv.length && !dynamic.has(index)) {
		const arg = argv[index]!;
		if (arg === "--") {
			index++;
			break;
		}
		if (arg === "-R" || arg === "--repo") {
			if (argv[index + 1] === undefined) return AMBIGUOUS_REASON;
			index += 2;
		} else if (arg.startsWith("--repo=") || (arg.startsWith("-R") && arg.length > 2)) index++;
		else break;
	}
	if (dynamic.has(index)) return AMBIGUOUS_REASON;
	if (argv[index]?.startsWith("-") && argv[index] !== "--help" && argv[index] !== "-h") return AMBIGUOUS_REASON;
	if (prWritesOnly) {
		const subcommand = argv[index];
		if (
			subcommand === undefined ||
			subcommand === "--help" || subcommand === "-h" ||
			subcommand === "checks" || subcommand === "diff" || subcommand === "list" ||
			subcommand === "status" || subcommand === "view"
		) return undefined;
		// A lone help switch is safe. In a longer command it might be consumed by e.g. --body.
		if (argv.length === index + 2 && !dynamic.has(index + 1) &&
			(argv[index + 1] === "--help" || argv[index + 1] === "-h")) return undefined;
		return MUTATION_REASON;
	}
	if (argv[index] !== "merge") return undefined;
	for (let j = index + 1; j < argv.length; j++) {
		if (dynamic.has(j)) continue;
		if (argv[j] === "--") break;
		if (argv[j] === "--help" || argv[j] === "-h") return undefined;
	}
	return MUTATION_REASON;
}

const GITHUB_SHA = /^[a-f0-9]{40}$/iu;
const WORK_REPO = /^jubin-marut\/[\w.-]+$/u;
const PROD_BASE = /^(?:prod(?:uction)?|release)(?:\/|$)/iu;
const PROTECTED_PATH = /(?:^|\/)(?:deploy(?:ment)?s?|terraform|[^/]*prod[^/]*|policies|nix|\.github\/(?:workflows|actions))(?:\/|$)/iu;
const POLICY_FILE = /(?:^|\/)(?:omp\/bash-approval-[^/]*|bin\/perms[^/]*)(?:\/|$)/iu;
const CREDENTIAL_PATH = /(?:^|\/)(?:(?:secrets|credentials)[^/]*|\.config\/.*credential[^/]*|[^/]*token[^/]*)(?:\/|$)|\.(?:pem|key|tf|tfvars)$/iu;
const MAX_PR_FILES = 100;

interface PullRef {
	sha: string;
	ref: string;
	repo: string;
}

interface InboxMerge {
	executable: "gh" | "ghx";
	repo: string;
	number: string;
	head: string;
}

interface InboxMergeTarget {
	base: string;
	rulesetId: number;
}

function isProtectedMergePath(name: string): boolean {
	return PROTECTED_PATH.test(name) || POLICY_FILE.test(name) || CREDENTIAL_PATH.test(name);
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function pullRef(value: unknown): PullRef | undefined {
	const ref = record(value);
	const repo = record(ref?.repo)?.full_name;
	if (typeof ref?.sha !== "string" || !GITHUB_SHA.test(ref.sha) || typeof ref.ref !== "string" || !ref.ref) {
		return undefined;
	}
	if (typeof repo !== "string") return undefined;
	return { sha: ref.sha.toLowerCase(), ref: ref.ref, repo: repo.toLowerCase() };
}

function changedPaths(files: unknown, expected: number): Set<string> | undefined {
	if (!Array.isArray(files) || files.length !== expected) return undefined;
	const paths = new Set<string>();
	for (const file of files) {
		const item = record(file);
		const name = item?.filename;
		const oldName = item?.previous_filename;
		if (typeof name !== "string" || !name || typeof item?.status !== "string" || isProtectedMergePath(name)) {
			return undefined;
		}
		if (oldName !== undefined || item?.status === "renamed") {
			if (typeof oldName !== "string" || !oldName || isProtectedMergePath(oldName)) return undefined;
		}
		paths.add(JSON.stringify([name, oldName]));
	}
	return paths.size === expected ? paths : undefined;
}

function lookupLauncher(executable: string, searchPath: string | undefined, cwd: string | undefined): string | undefined {
	const candidate = Bun.which(executable, { PATH: searchPath, cwd });
	if (!candidate) return undefined;
	const resolved = fs.realpathSync(candidate);
	// The work account launcher is installed beside the durable PDP, outside PATH's system anchors.
	if (executable === "ghx" && resolved === path.join(os.homedir(), ".local/share/agent-runtime/work/bin/ghx")) {
		return resolved;
	}
	// The work CLI is also installed as ~/.local/bin/gh -> the Nix profile.
	if (candidate === path.join(os.homedir(), ".local/bin/gh")) {
		return resolveTrustedApprovalExecutable(resolved);
	}
	return resolveTrustedApprovalExecutable(candidate) && resolveTrustedApprovalExecutable(resolved);
}

/** Parse a single pinned merge, optionally surrounded by literal no-ops in a pure && chain. */
export function parseInboxMerge(role: string | undefined, analysis: BashApprovalAnalysis | null): InboxMerge | undefined {
	if (
		role !== "inbox" ||
		!analysis?.valid ||
		analysis.hasComment ||
		analysis.hasControlChars ||
		analysis.restrictionIncomplete
	) return undefined;

	let simple = analysis.single;
	if (analysis.andChain) {
		for (const clause of analysis.andChain) {
			const unit = clause.simple;
			if (!unit?.strictlyLiteral || unit.assignNames.length !== 0) return undefined;
			// Other units must leave shell resolution and GitHub state untouched.
			if (unit.argv.length === 1 && (unit.argv[0] === "true" || unit.argv[0] === ":")) continue;
			if (simple) return undefined;
			simple = unit;
		}
	}
	if (!simple?.strictlyLiteral || simple.assignNames.length !== 0) return undefined;

	const argv = simple.argv;
	const work = argv[0] === "ghx" && argv[1] === "run" && argv[2] === "work" && argv[3] === "--";
	if (!work && argv[0] !== "gh") return undefined;
	const offset = work ? 4 : 1;
	if (
		argv.length !== offset + 8 ||
		argv[offset] !== "pr" ||
		argv[offset + 1] !== "merge" ||
		!/^[1-9][0-9]*$/u.test(argv[offset + 2]!) ||
		(argv[offset + 3] !== "--repo" && argv[offset + 3] !== "-R") ||
		argv[offset + 5] !== "--merge" ||
		argv[offset + 6] !== "--match-head-commit" ||
		!GITHUB_SHA.test(argv[offset + 7]!)
	) return undefined;

	const repo = argv[offset + 4]!;
	if (!WORK_REPO.test(repo) || !/\w/u.test(repo.slice("jubin-marut/".length))) return undefined;
	return {
		executable: work ? "ghx" : "gh",
		repo: repo.toLowerCase(),
		number: argv[offset + 2]!,
		head: argv[offset + 7]!.toLowerCase(),
	};
}

function configuredTargets(repo: string): InboxMergeTarget[] {
	// Host-side configuration only. Empty or invalid configuration grants nothing.
	const configured: unknown = JSON.parse(process.env.OMP_GITHUB_INBOX_MERGE_TARGETS || "[]");
	if (!Array.isArray(configured)) return [];
	const targets: InboxMergeTarget[] = [];
	const seen = new Set<string>();
	for (const entry of configured) {
		const target = record(entry);
		if (
			typeof target?.repo !== "string" ||
			!WORK_REPO.test(target.repo) ||
			typeof target.base !== "string" ||
			!/^[\w./-]+$/u.test(target.base) ||
			typeof target.rulesetId !== "number" ||
			!Number.isSafeInteger(target.rulesetId) ||
			target.rulesetId < 1
		) return [];
		const key = `${target.repo.toLowerCase()}:${target.base}`;
		if (seen.has(key)) return [];
		seen.add(key);
		if (target.repo.toLowerCase() === repo) targets.push({ base: target.base, rulesetId: target.rulesetId });
	}
	return targets;
}

function blocksOtherMergeBases(value: unknown, repo: string, target: InboxMergeTarget): boolean {
	const ruleset = record(value);
	const conditions = record(ruleset?.conditions);
	const ref = record(conditions?.ref_name);
	if (
		ruleset?.id !== target.rulesetId ||
		ruleset.target !== "branch" ||
		ruleset.enforcement !== "active" ||
		ruleset.source_type !== "Repository" ||
		typeof ruleset.source !== "string" ||
		ruleset.source.toLowerCase() !== repo ||
		!Array.isArray(ruleset.bypass_actors) ||
		ruleset.bypass_actors.length !== 0 ||
		(ruleset.current_user_can_bypass !== undefined && ruleset.current_user_can_bypass !== "never") ||
		!conditions || Object.keys(conditions).length !== 1 ||
		!ref || Object.keys(ref).length !== 2 ||
		!Array.isArray(ref.include) || ref.include.length !== 1 || ref.include[0] !== "~ALL" ||
		!Array.isArray(ref.exclude) || ref.exclude.length !== 1 || ref.exclude[0] !== `refs/heads/${target.base}` ||
		!Array.isArray(ruleset.rules)
	) return false;
	// A PR can only merge into an existing ref. GitHub must block updates to every
	// other branch, including branches created after preflight; a ref listing cannot prove that.
	const updates = ruleset.rules.filter(rule => record(rule)?.type === "update");
	if (updates.length !== 1) return false;
	const parameters = record(record(updates[0])?.parameters);
	return parameters?.update_allows_fetch_and_merge === false;
}

export function isVerifiedInboxMerge(
	merge: InboxMerge,
	options: { cwd?: string; searchPath?: string; githubHost?: string },
): boolean {
	if (options.githubHost && options.githubHost !== "github.com") return false;
	const { repo, executable: launcher } = merge;
	const name = repo.slice("jubin-marut/".length);
	if (name.includes("prod")) return false;
	// Comma-separated repository names (bare or owner/name), case-insensitive.
	const additionalProdRepos = process.env.OMP_GITHUB_PROD_REPOS;
	if (additionalProdRepos?.split(",").some(entry => {
		const normalized = entry.trim().toLowerCase();
		return normalized === name || normalized === `jubin-marut/${name}`;
	})) return false;

	try {
		const targets = configuredTargets(repo);
		if (targets.length === 0) return false;
		const executable = lookupLauncher(launcher, options.searchPath, options.cwd);
		const work = launcher === "ghx";
		if (!executable || (work && !lookupLauncher("gh", options.searchPath, options.cwd))) return false;
		const prefix = work ? [executable, "run", "work", "--"] : [executable];
		const deadline = performance.now() + 3000;
		const env = { ...process.env, PATH: options.searchPath ?? process.env.PATH, GH_PROMPT_DISABLED: "1" };
		const get = (endpoint: string, jq: string): unknown => {
			const timeout = Math.floor(deadline - performance.now());
			if (timeout < 1) return undefined;
			const result = Bun.spawnSync([...prefix, "api", "--hostname", "github.com", "--method", "GET", endpoint, "--jq", jq], {
				cwd: options.cwd,
				env,
				stdin: "ignore",
				stderr: "ignore",
				stdout: "pipe",
				timeout,
				maxBuffer: 256 * 1024,
			});
			return result.exitCode === 0 ? JSON.parse(result.stdout.toString()) : undefined;
		};
		const endpoint = `repos/${repo}/pulls/${merge.number}`;
		const facts = "{head: {sha: .head.sha, ref: .head.ref, repo: {full_name: .head.repo.full_name}}, base: {sha: .base.sha, ref: .base.ref, repo: {full_name: .base.repo.full_name}}, changed_files}";
		const pull = record(get(endpoint, facts));
		const head = pullRef(pull?.head);
		const base = pullRef(pull?.base);
		const count = pull?.changed_files;
		if (
			head?.sha !== merge.head ||
			!base || PROD_BASE.test(base.ref) ||
			head.repo !== repo || base.repo !== head.repo ||
			typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > MAX_PR_FILES
		) return false;
		const target = targets.find(entry => entry.base === base.ref);
		if (!target) return false;
		const ruleset = get(`repos/${repo}/rulesets/${target.rulesetId}?includes_parents=false`,
			"{id, target, enforcement, source_type, source, bypass_actors, conditions, rules} + " +
			"(if has(\"current_user_can_bypass\") then {current_user_can_bypass} else {} end)");
		if (!blocksOtherMergeBases(ruleset, repo, target)) return false;

		const fileFields = "{filename, status} + (if has(\"previous_filename\") then {previous_filename} else {} end)";
		const paths = changedPaths(get(`${endpoint}/files?per_page=${MAX_PR_FILES}`, `map(${fileFields})`), count);
		if (!paths) return false;
		// The PR files endpoint cannot pin a head. Corroborate it with the immutable
		// SHA comparison, and re-read the PR to catch a move/retarget during inspection.
		const pinned = changedPaths(
			get(`repos/${repo}/compare/${base.sha}...${head.sha}?per_page=1`, `.files | map(${fileFields})`),
			count,
		);
		if (!pinned) return false;
		for (const file of pinned) {
			if (!paths.has(file)) return false;
		}
		const current = record(get(endpoint, facts));
		const currentHead = pullRef(current?.head);
		const currentBase = pullRef(current?.base);
		return (
			currentHead?.sha === head.sha &&
			currentHead.repo === head.repo &&
			currentBase?.sha === base.sha &&
			currentBase.ref === base.ref &&
			currentBase.repo === base.repo &&
			current?.changed_files === count
		);
	} catch {
		// Unavailable, timed-out or malformed GitHub evidence cannot authorize a merge.
		return false;
	}
}

/** Returns true only when `doc` is a syntactically read-only GraphQL query document (no top-level mutation/subscription). */
function isReadOnlyGraphqlDocument(doc: string): boolean {
	let depth = 0;
	let sawQueryOrShorthand = false;
	let i = 0;
	while (i < doc.length) {
		const ch = doc[i]!;
		if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === ",") {
			i++;
			continue;
		}
		if (ch === "#") {
			const nl = doc.indexOf("\n", i);
			i = nl === -1 ? doc.length : nl + 1;
			continue;
		}
		if (ch === '"') {
			if (doc.startsWith('"""', i)) {
				i += 3;
				while (i < doc.length) {
					if (doc[i] === "\\" && doc.startsWith('\\"""', i)) {
						i += 4;
						continue;
					}
					if (doc.startsWith('"""', i)) {
						i += 3;
						break;
					}
					i++;
				}
			} else {
				i++;
				while (i < doc.length) {
					if (doc[i] === "\\") {
						i += 2;
						continue;
					}
					if (doc[i] === '"') {
						i++;
						break;
					}
					i++;
				}
			}
			continue;
		}
		if (ch === "{") {
			if (depth === 0) sawQueryOrShorthand = true;
			depth++;
			i++;
			continue;
		}
		if (ch === "}") {
			if (depth === 0) return false;
			depth--;
			i++;
			continue;
		}
		if (depth === 0 && /[A-Za-z_]/u.test(ch)) {
			let end = i + 1;
			while (end < doc.length && /[A-Za-z0-9_]/u.test(doc[end]!)) end++;
			const word = doc.slice(i, end);
			if (word === "mutation" || word === "subscription") return false;
			if (word === "query") sawQueryOrShorthand = true;
			i = end;
			continue;
		}
		i++;
	}
	return depth === 0 && sawQueryOrShorthand;
}

function inspectApi(argv: readonly string[], dynamic: ReadonlySet<number>, start: number): string | undefined {
	let method: string | undefined;
	let implicitBody = false;
	let hasInput = false;
	let ambiguous = false;
	let terminated = false;
	const positionals: string[] = [];
	const queryValues: string[] = [];
	let dynamicQuery = false;
	const recordField = (name: string, value: string, valueIndex: number) => {
		implicitBody = true;
		if (!value.startsWith("query=")) return;
		const body = value.slice(6);
		if (dynamic.has(valueIndex) || (name === "field" && body.startsWith("@"))) {
			dynamicQuery = true;
			return;
		}
		queryValues.push(body);
	};
	for (let index = start; index < argv.length; index++) {
		const arg = argv[index]!;
		if (terminated) {
			if (dynamic.has(index)) ambiguous = true;
			positionals.push(arg);
			continue;
		}
		if (dynamic.has(index)) {
			// A positional URL with a query string (e.g. repos/.../trees/main?recursive=1) has `?`
			// flagged as a glob metacharacter, but cannot expand to a leading `-` option flag.
			if (!/^[-*?[]/u.test(arg) && !arg.includes("$") && !arg.includes("`")) {
				positionals.push(arg);
				continue;
			}
			ambiguous = true;
			continue;
		}
		if (arg === "--") {
			terminated = true;
			continue;
		}
		if (arg === "--help" || arg === "-h") return undefined;
		if (!arg.startsWith("-") || arg === "-") {
			positionals.push(arg);
			continue;
		}
		if (arg.startsWith("--")) {
			const equals = arg.indexOf("=");
			const name = arg.slice(2, equals === -1 ? undefined : equals);
			if (Object.hasOwn(API_BOOLEAN_OPTIONS, name)) {
				if (equals !== -1 && !/^(?:true|false)$/u.test(arg.slice(equals + 1))) ambiguous = true;
				continue;
			}
			if (!Object.hasOwn(API_VALUE_OPTIONS, name)) {
				ambiguous = true;
				continue;
			}
			const valueIndex = equals === -1 ? ++index : index;
			const value = equals === -1 ? argv[valueIndex] : arg.slice(equals + 1);
			if (value === undefined) {
				ambiguous = true;
				continue;
			}
			if (name === "method") {
				if (dynamic.has(valueIndex) || !value) ambiguous = true;
				else method = value;
			}
			if (name === "input") {
				implicitBody = true;
				hasInput = true;
			} else if (name === "field" || name === "raw-field") {
				recordField(name, value, valueIndex);
			}
			continue;
		}
		// pflag short options cluster until an option consumes the remaining
		// suffix (or the following argv word). In -f-XDELETE, -XDELETE is data.
		for (let offset = 1; offset < arg.length; offset++) {
			const short = arg[offset]!;
			if (short === "h") return undefined;
			if (short === "i") {
				if (arg[offset + 1] === "=") {
					if (!/^(?:true|false)$/u.test(arg.slice(offset + 2))) ambiguous = true;
					break;
				}
				continue;
			}
			const name = Object.hasOwn(API_SHORT_OPTIONS, short) ? API_SHORT_OPTIONS[short] : undefined;
			if (!name) {
				ambiguous = true;
				break;
			}
			const attached = arg.slice(offset + 1).replace(/^=/u, "");
			const valueIndex = offset + 1 < arg.length ? index : ++index;
			const value = offset + 1 < arg.length ? attached : argv[valueIndex];
			if (value === undefined) ambiguous = true;
			else if (name === "method") {
				if (dynamic.has(valueIndex) || !value) ambiguous = true;
				else method = value;
			} else if (name === "field" || name === "raw-field") {
				recordField(name, value, valueIndex);
			}
			break;
		}
	}
	if (ambiguous) return AMBIGUOUS_REASON;
	const isReadOnlyGraphql =
		positionals.length === 1 &&
		/^\/?graphql$/u.test(positionals[0]!) &&
		!hasInput &&
		!dynamicQuery &&
		queryValues.length === 1 &&
		(method === undefined || method === "POST" || Object.hasOwn(READ_METHODS, method)) &&
		isReadOnlyGraphqlDocument(queryValues[0]!);
	if (isReadOnlyGraphql) return undefined;
	if (method !== undefined) return Object.hasOwn(READ_METHODS, method) ? undefined : MUTATION_REASON;
	return implicitBody ? MUTATION_REASON : undefined;
}
