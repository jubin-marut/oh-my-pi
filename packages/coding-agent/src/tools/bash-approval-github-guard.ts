import * as path from "node:path";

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
export function githubMutationApproval(argv: readonly string[], unknown: readonly number[]): string | undefined {
	const dynamic = unknown.length ? new Set(unknown) : NO_DYNAMIC_ARGS;
	let start = 0;
	// Only unwrap grammars whose literal payload boundary is known. Unmodeled
	// wrappers remain subject to the caller's existing wrapper policy.
	while (start < argv.length && !dynamic.has(start)) {
		const executable = path.basename(argv[start]!);
		if (executable === "gh") return inspectGh(argv, dynamic, start + 1);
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
			return inspectGh(argv, dynamic, start + 4);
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
		if (!argv[next] || argv[next]!.startsWith("-") || dynamic.has(next)) return undefined;
		start = next;
	}
	return undefined;
}

function inspectGh(argv: readonly string[], dynamic: ReadonlySet<number>, start: number): string | undefined {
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
	return argv[index] === "merge" ? MUTATION_REASON : undefined;
}

function inspectApi(argv: readonly string[], dynamic: ReadonlySet<number>, start: number): string | undefined {
	let method: string | undefined;
	let implicitBody = false;
	let ambiguous = false;
	let terminated = false;
	for (let index = start; index < argv.length; index++) {
		const arg = argv[index]!;
		if (terminated) continue;
		if (dynamic.has(index)) {
			ambiguous = true;
			continue;
		}
		if (arg === "--") {
			terminated = true;
			continue;
		}
		if (arg === "--help" || arg === "-h") return undefined;
		if (!arg.startsWith("-") || arg === "-") continue;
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
			if (name === "field" || name === "raw-field" || name === "input") implicitBody = true;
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
			}
			if (name === "field" || name === "raw-field") implicitBody = true;
			break;
		}
	}
	if (ambiguous) return AMBIGUOUS_REASON;
	if (method !== undefined) return Object.hasOwn(READ_METHODS, method) ? undefined : MUTATION_REASON;
	return implicitBody ? MUTATION_REASON : undefined;
}
