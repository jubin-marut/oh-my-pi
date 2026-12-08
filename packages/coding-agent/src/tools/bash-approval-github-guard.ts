import * as path from "node:path";
import type { BashApprovalAnalysis } from "@oh-my-pi/pi-natives";

export const MUTATION_REASON = "GitHub mutation requires approval";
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

/** Match the whole script's native AST, never an extracted command segment. */
export function isExactPinnedGithubMerge(analysis: BashApprovalAnalysis | null): boolean {
	const simple = analysis?.single;
	if (
		!analysis?.valid ||
		analysis.hasControlChars ||
		analysis.hasComment ||
		!simple?.strictlyLiteral ||
		simple.assignNames.length ||
		simple.globWordIndices.length ||
		simple.argv.length !== 9
	) {
		return false;
	}

	const [gh, pr, merge, number, repoFlag, repository, method, pinFlag, sha] = simple.argv;
	return (
		gh === "gh" &&
		pr === "pr" &&
		merge === "merge" &&
		/^[1-9][0-9]*$/u.test(number!) &&
		repoFlag === "--repo" &&
		/^jubin-marut\/[A-Za-z0-9._-]+$/u.test(repository!) &&
		repository !== "jubin-marut/." &&
		repository !== "jubin-marut/.." &&
		method === "--merge" &&
		pinFlag === "--match-head-commit" &&
		/^[0-9a-f]{40}$/u.test(sha!)
	);
}

/** Defensive only: undefined means no additional restriction, never permission. */
export function githubMutationApproval(
	argv: readonly string[],
	unknown: readonly number[],
	prWritesOnly = false,
	onGithubProgram?: () => void,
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
		if (executable === "gh") {
			onGithubProgram?.();
			return inspectGh(argv, dynamic, start + 1, prWritesOnly);
		}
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
			onGithubProgram?.();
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
	if (prWritesOnly) return inspectInboxGhPr(argv, dynamic, start);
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
	if (dynamic.has(index)) return undefined;
	if (argv[index] === "api") return inspectApi(argv, dynamic, index + 1);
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
	if (argv[index] !== "merge") return undefined;
	for (let j = index + 1; j < argv.length; j++) {
		if (dynamic.has(j)) continue;
		if (argv[j] === "--") break;
		if (argv[j] === "--help" || argv[j] === "-h") return undefined;
	}
	return MUTATION_REASON;
}

// Always consume the value of known string flags, even when it looks like help.
const PR_VALUE_FLAGS: Record<string, true> = {
	"--base": true,
	"--body": true,
	"--body-file": true,
	"--comment": true,
	"--head": true,
	"--match-head-commit": true,
	"--subject": true,
	"--title": true,
	"-b": true,
	"-F": true,
	"-H": true,
	"-t": true,
};
const PR_BOOLEAN_FLAGS: Record<string, true> = {
	"--admin": true,
	"--allow-escape-sequences": true,
	"--approve": true,
	"--auto": true,
	"--comments": true,
	"--conflict-status": true,
	"--delete-branch": true,
	"--disable-auto": true,
	"--draft": true,
	"--fail-fast": true,
	"--merge": true,
	"--name-only": true,
	"--patch": true,
	"--rebase": true,
	"--request-changes": true,
	"--required": true,
	"--squash": true,
	"--undo": true,
	"--watch": true,
	"--web": true,
	"--yes": true,
	"-w": true,
};

function inspectInboxGhPr(argv: readonly string[], dynamic: ReadonlySet<number>, start: number): string | undefined {
	let inPr = false;
	let hasSubcommand = false;
	let options = true;
	let help = false;
	let ambiguous = false;
	for (let i = start; i < argv.length; i++) {
		const word = argv[i]!;
		if (dynamic.has(i)) {
			// An expansion can supply a command word, an option, or an option value.
			if (!hasSubcommand) return AMBIGUOUS_REASON;
			ambiguous = true;
			continue;
		}
		if (options && word === "--") {
			options = false;
			continue;
		}
		if (options && word.startsWith("-") && word !== "-") {
			const equals = word.indexOf("=");
			const flag = equals === -1 ? word : word.slice(0, equals);
			if (flag === "--repo" || word === "-R" || (hasSubcommand && PR_VALUE_FLAGS[flag])) {
				if (flag === word && ++i === argv.length) return inPr ? AMBIGUOUS_REASON : undefined;
				continue;
			}
			if (word.startsWith("-R") || flag === "--version" || (inPr && PR_BOOLEAN_FLAGS[flag])) {
				continue;
			}
			if (flag === "--help" || flag === "-h") {
				if (word === flag || word === `${flag}=true`) help = true;
				else if (word === `${flag}=false`) help = false;
				else ambiguous = true;
				continue;
			}
			// Unknown flags may take a value, so later words cannot prove help or a read.
			if (!inPr) return argv.includes("pr", i + 1) ? AMBIGUOUS_REASON : undefined;
			ambiguous = true;
			continue;
		}
		if (!inPr) {
			if (word !== "pr") return undefined;
			inPr = true;
		} else if (!hasSubcommand) {
			if (word === "") return AMBIGUOUS_REASON;
			hasSubcommand = true;
			if (!ambiguous && (word === "checks" || word === "diff" || word === "list" || word === "status" || word === "view")) {
				return undefined;
			}
		}
	}
	if (!inPr || (help && !ambiguous)) return undefined;
	return ambiguous || !hasSubcommand ? AMBIGUOUS_REASON : MUTATION_REASON;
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
