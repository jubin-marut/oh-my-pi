import * as path from "node:path";
import type { ApprovalSimpleCommand } from "@oh-my-pi/pi-natives";
import { GraphQLError } from "graphql/error/GraphQLError.js";
import { parse } from "graphql/language/parser.js";

export const MUTATION_REASON = "GitHub mutation requires approval";
// Only built-in groups with a known command-head depth are eligible. An
// extension, alias, or unknown group keeps the original text-based prompt.
const GITHUB_VERB_GROUPS = new Set([
	"alias",
	"cache",
	"codespace",
	"cs",
	"ext",
	"extension",
	"extensions",
	"gist",
	"gpg-key",
	"issue",
	"label",
	"pr",
	"project",
	"release",
	"run",
	"search",
	"secret",
	"ssh-key",
	"variable",
]);
const GITHUB_REPO_LEAVES = new Set([
	"archive",
	"clone",
	"create",
	"delete",
	"edit",
	"fork",
	"gitignore",
	"license",
	"list",
	"read-dir",
	"read-file",
	"rename",
	"set-default",
	"sync",
	"unarchive",
	"view",
]);

/** Project a literal GitHub invocation onto its executable, group and verb, not its operands. */
export function githubLiteralCommandHead(
	invocation: ApprovalSimpleCommand,
): { program: "gh" | "ghx"; head: string } | undefined {
	const { argv } = invocation;
	if (!invocation.strictlyLiteral || !invocation.expansionFree || invocation.assignNames.length !== 0)
		return undefined;
	const program = argv[0];
	let start = 1;
	if (program === "ghx") {
		if (argv[1] !== "run" || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/u.test(argv[2] ?? "") || argv[3] !== "--")
			return undefined;
		start = 4;
	} else if (program !== "gh") return undefined;
	const prefix = argv.slice(0, start);
	const next = () => {
		while (start < argv.length) {
			const arg = argv[start++]!;
			if (arg === "-R" || arg === "--repo") {
				const value = argv[start++];
				if (!value || value.startsWith("-")) return undefined;
			} else if (!(arg.startsWith("--repo=") && arg.length > 7) && !(arg.startsWith("-R") && arg.length > 2)) {
				return /^[a-z][a-z0-9-]*$/u.test(arg) ? arg : undefined;
			}
		}
		return undefined;
	};
	const group = next();
	if (!group) return undefined;
	const verb = next();
	if (!verb) return undefined;
	if (group === "repo") {
		if (verb === "deploy-key" || verb === "autolink") {
			const leaf = next();
			return leaf ? { program, head: [...prefix, group, verb, leaf].join(" ") } : undefined;
		}
		if (!GITHUB_REPO_LEAVES.has(verb)) return undefined;
	} else if (!GITHUB_VERB_GROUPS.has(group)) return undefined;
	if ((group === "ext" || group === "extension" || group === "extensions") && verb === "exec") return undefined;
	return { program, head: [...prefix, group, verb].join(" ") };
}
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

export type GithubApiReadProof = "rest-get" | "graphql-query";
type ApiAssessment = GithubApiReadProof | typeof MUTATION_REASON | typeof AMBIGUOUS_REASON | undefined;

export function githubApiReadProof(invocation: ApprovalSimpleCommand): GithubApiReadProof | undefined {
	const { argv, assignNames, globWordIndices, rawWords, strictlyLiteral, unknownWordIndices } = invocation;
	if (assignNames.length > 0 || argv[0] !== "gh" || argv[1] !== "api") return undefined;
	const dynamic = unknownWordIndices.length || globWordIndices.length
		? new Set([...unknownWordIndices, ...globWordIndices])
		: NO_DYNAMIC_ARGS;
	if (dynamic.has(0) || dynamic.has(1)) return undefined;
	const result = inspectApi(argv, dynamic, 2, rawWords);
	if (result === "rest-get" || (result === "graphql-query" && strictlyLiteral)) return result;
	return undefined;
}

/** Defensive only: undefined means no additional restriction, never permission. */
export function githubMutationApproval(
	argv: readonly string[],
	unknown: readonly number[],
	prWritesOnly = false,
	onGithubProgram?: () => void,
	rawWords?: readonly string[],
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
			return inspectGh(argv, dynamic, start + 1, prWritesOnly, rawWords);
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
			return inspectGh(argv, dynamic, start + 4, prWritesOnly, rawWords);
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
	rawWords?: readonly string[],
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
	if (argv[index] === "api") {
		const result = inspectApi(argv, dynamic, index + 1, rawWords);
		return result === MUTATION_REASON || result === AMBIGUOUS_REASON ? result : undefined;
	}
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

/** Parse executable definitions, not keywords in names, comments, or strings. */
function isReadOnlyGraphqlDocument(doc: string): boolean {
	try {
		const { definitions } = parse(doc, { noLocation: true, maxTokens: 4096 });
		return (
			definitions[0]?.kind === "OperationDefinition" &&
			definitions.every(def => def.kind === "FragmentDefinition" ||
				(def.kind === "OperationDefinition" && def.operation === "query"))
		);
	} catch (error) {
		if (error instanceof GraphQLError || error instanceof RangeError) return false;
		throw error;
	}
}

// Only ordinary named parameter substitutions keep this a single quoted word.
// In particular, $@ and array expansions can create more than one argument.
const SINGLE_QUOTED_EXPANSION = /^"(?:[^"\\$`]|\\["\\$`]|\\\n|\$(?:[A-Za-z_][A-Za-z_0-9]*|\{[A-Za-z_][A-Za-z_0-9]*\}))*"$/u;

function isDynamicApiEndpoint(raw: string): boolean {
	// A literal non-option prefix keeps any pathname matches positional too.
	return (/^"[/A-Za-z0-9_]/u.test(raw) && SINGLE_QUOTED_EXPANSION.test(raw)) ||
		(/^[A-Za-z0-9_/][^$`\\]*$/u.test(raw) && !/\{[^}]*?(?:,|\.\.)[^}]*\}/u.test(raw));
}

const GRAPHQL_OUTPUT_OPTIONS: Record<string, true> = {
	"allow-escape-sequences": true,
	include: true,
	jq: true,
	paginate: true,
	silent: true,
	slurp: true,
	template: true,
};
const TYPED_FIELD_PLACEHOLDER = /\{(?:owner|repo|branch)\}|:(?:owner|repo|branch)\b/u;

function inspectApi(
	argv: readonly string[],
	dynamic: ReadonlySet<number>,
	start: number,
	rawWords?: readonly string[],
): ApiAssessment {
	let method: string | undefined;
	let hasBodyOption = false;
	let graphqlOptionsOnly = dynamic.size === 0;
	let queryDocuments: string[] | undefined;
	let ambiguous = false;
	let terminated = false;
	let help = false;
	let endpoint: string | undefined;
	let multiplePositionals = false;
	const recordEndpoint = (arg: string) => {
		if (endpoint !== undefined) multiplePositionals = true;
		else endpoint = arg;
	};
	const recordOption = (name: string, value: string | undefined, valueIndex: number) => {
		if (value === undefined || (dynamic.has(valueIndex) && !SINGLE_QUOTED_EXPANSION.test(rawWords?.[valueIndex] ?? ""))) {
			ambiguous = true;
			return;
		}
		if (name === "method") {
			if (dynamic.has(valueIndex) || !value) ambiguous = true;
			else method = value;
		} else if (name === "input") {
			hasBodyOption = true;
			graphqlOptionsOnly = false;
		} else if (name === "field" || name === "raw-field") {
			hasBodyOption = true;
			if (!graphqlOptionsOnly || !value.startsWith("query=")) {
				graphqlOptionsOnly = false;
				return;
			}
			const body = value.slice(6);
			if (name === "field" && (body.startsWith("@") || TYPED_FIELD_PLACEHOLDER.test(body))) {
				graphqlOptionsOnly = false;
			} else {
				(queryDocuments ??= []).push(body);
			}
		} else if (!Object.hasOwn(GRAPHQL_OUTPUT_OPTIONS, name)) {
			graphqlOptionsOnly = false;
		}
	};
	for (let index = start; index < argv.length; index++) {
		const arg = argv[index]!;
		if (terminated) {
			recordEndpoint(arg);
			continue;
		}
		if (dynamic.has(index)) {
			if (!isDynamicApiEndpoint(rawWords?.[index] ?? "")) ambiguous = true;
			else recordEndpoint(arg);
			continue;
		}
		if (arg === "--") {
			terminated = true;
			continue;
		}
		if (!arg.startsWith("-") || arg === "-") {
			recordEndpoint(arg);
			continue;
		}
		if (arg.startsWith("--")) {
			const equals = arg.indexOf("=");
			const name = arg.slice(2, equals === -1 ? undefined : equals);
			if (name === "help" || Object.hasOwn(API_BOOLEAN_OPTIONS, name)) {
				const value = equals === -1 ? "true" : arg.slice(equals + 1);
				if (!/^(?:true|false)$/u.test(value)) ambiguous = true;
				else if (name === "help") help = value === "true";
				if (!Object.hasOwn(GRAPHQL_OUTPUT_OPTIONS, name)) graphqlOptionsOnly = false;
				continue;
			}
			if (!Object.hasOwn(API_VALUE_OPTIONS, name)) {
				ambiguous = true;
				continue;
			}
			const valueIndex = equals === -1 ? ++index : index;
			recordOption(name, equals === -1 ? argv[valueIndex] : arg.slice(equals + 1), valueIndex);
			continue;
		}
		// pflag short options cluster until an option consumes the remaining
		// suffix (or the following argv word). In -f-XDELETE, -XDELETE is data.
		for (let offset = 1; offset < arg.length; offset++) {
			const short = arg[offset]!;
			if (short === "h" || short === "i") {
				const attached = arg[offset + 1] === "=";
				const value = attached ? arg.slice(offset + 2) : "true";
				if (!/^(?:true|false)$/u.test(value)) ambiguous = true;
				else if (short === "h") {
					help = value === "true";
					graphqlOptionsOnly = false;
				}
				if (attached) break;
				continue;
			}
			const name = Object.hasOwn(API_SHORT_OPTIONS, short) ? API_SHORT_OPTIONS[short] : undefined;
			if (!name) {
				ambiguous = true;
				break;
			}
			const attached = offset + 1 < arg.length;
			const valueIndex = attached ? index : ++index;
			recordOption(name, attached ? arg.slice(offset + 1).replace(/^=/u, "") : argv[valueIndex], valueIndex);
			break;
		}
	}
	if (ambiguous) return AMBIGUOUS_REASON;
	if (help) return undefined;
	if (endpoint === "graphql" && !multiplePositionals) {
		if (method === undefined && graphqlOptionsOnly && queryDocuments?.every(isReadOnlyGraphqlDocument)) return "graphql-query";
		return method !== undefined || hasBodyOption ? MUTATION_REASON : undefined;
	}
	if (method !== undefined && !Object.hasOwn(READ_METHODS, method)) return MUTATION_REASON;
	if (hasBodyOption) return method === undefined ? MUTATION_REASON : undefined;
	return endpoint !== undefined && !multiplePositionals && (method === undefined || method === "GET")
		? "rest-get"
		: undefined;
}
