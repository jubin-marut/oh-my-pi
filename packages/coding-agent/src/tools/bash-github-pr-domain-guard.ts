/**
 * Argument-aware admission for the Work repository's PR authoring workflow.
 * All other PR mutations retain the native prompt; no repository is inferred.
 */
export function githubPrMutationApproval(
	argv: readonly string[],
	dynamic: ReadonlySet<number>,
	start: number,
	workProfile = true,
): string | undefined {
	if (!workProfile || dynamic.size > 0) return "pr";
	let index = start;
	let inPr = false;
	const repositories: string[] = [];
	let ambiguous = false;
	const readRepository = (value: string | undefined, valueIndex: number) => {
		if (value === undefined || dynamic.has(valueIndex)) ambiguous = true;
		else repositories.push(value);
	};

	// Cobra's persistent repository flag belongs to both gh and gh pr. Consume
	// its separate, joined, and equals forms without searching arbitrary words.
	for (;;) {
		if (index >= argv.length) return inPr ? "pr" : undefined;
		if (dynamic.has(index)) return inPr ? "pr" : undefined;
		const arg = argv[index]!;
		if (arg === "--") return inPr ? "pr" : undefined;
		if (arg === "-R" || arg === "--repo") {
			if (index + 1 >= argv.length) return "pr";
			readRepository(argv[index + 1], index + 1);
			index += 2;
			continue;
		}
		if (arg.startsWith("--repo=")) {
			readRepository(arg.slice("--repo=".length), index);
			index++;
			continue;
		}
		if (arg.startsWith("-R") && arg.length > 2) {
			readRepository(arg.slice(2).replace(/^=/u, ""), index);
			index++;
			continue;
		}
		if (arg.startsWith("-")) return inPr ? "pr" : undefined;
		if (!inPr) {
			if (arg !== "pr") return undefined;
			inPr = true;
			index++;
			continue;
		}
		break;
	}

	const action = argv[index++];
	if (action === "checks" || action === "diff" || action === "list" || action === "status" || action === "view") {
		return undefined;
	}
	if (action !== "create" && action !== "edit") return "pr";

	const bases: string[] = [];
	const heads: string[] = [];
	const assignees: string[] = [];
	let title: string | undefined;
	let body: string | undefined;
	let fill = false;
	let draft = false;
	let positionalId: string | undefined;
	let options = true;
	const readValue = (name: string, value: string | undefined, valueIndex: number): boolean => {
		if (!value || dynamic.has(valueIndex)) return false;
		switch (name) {
			case "base":
				if (bases.length !== 0 || value !== "main") return false;
				bases.push(value);
				return true;
			case "title":
				if (title !== undefined) return false;
				title = value;
				return true;
			case "body":
				if (body !== undefined) return false;
				body = value;
				return true;
			case "head":
				if (action !== "create" || heads.length !== 0) return false;
				heads.push(value);
				return true;
			case "assignee":
				if (action !== "create" || value !== "@me" || assignees.length !== 0) return false;
				assignees.push(value);
				return true;
			default:
				return false;
		}
	};
	const readBoolean = (name: string, value: string): boolean => {
		if (action !== "create" || (value !== "true" && value !== "false")) return false;
		if (value === "false") return false;
		if (name === "draft" && !draft) {
			draft = true;
			return true;
		}
		if (name === "fill" && !fill) {
			fill = true;
			return true;
		}
		return false;
	};

	for (; index < argv.length; index++) {
		if (dynamic.has(index)) return "pr";
		const arg = argv[index]!;
		if (options && arg === "--") {
			options = false;
			continue;
		}
		if (!options || !arg.startsWith("-") || arg === "-") {
			if (action !== "edit" || positionalId !== undefined || !/^[1-9][0-9]*$/u.test(arg)) return "pr";
			positionalId = arg;
			continue;
		}
		if (arg.startsWith("--")) {
			const equals = arg.indexOf("=");
			const name = arg.slice(2, equals === -1 ? undefined : equals);
			if (name === "draft" || (action === "create" && name === "fill")) {
				if (!readBoolean(name, equals === -1 ? "true" : arg.slice(equals + 1))) return "pr";
				continue;
			}
			if (name === "repo") {
				readRepository(equals === -1 ? argv[++index] : arg.slice(equals + 1), index);
			} else if (!readValue(name, equals === -1 ? argv[++index] : arg.slice(equals + 1), index)) {
				return "pr";
			}
			continue;
		}

		// pflag short options cluster until an option consumes the suffix (or
		// the next argv). An attached suffix to -f/-d is not another flag.
		for (let offset = 1; offset < arg.length; offset++) {
			const short = arg[offset]!;
			if (action === "create" && (short === "d" || short === "f")) {
				const suffix = arg.slice(offset + 1);
				if (suffix.startsWith("=")) {
					if (!readBoolean(short === "d" ? "draft" : "fill", suffix.slice(1))) return "pr";
					break;
				}
				if (!readBoolean(short === "d" ? "draft" : "fill", "true")) return "pr";
				if (suffix && suffix[0] !== "d" && suffix[0] !== "f") return "pr";
				continue;
			}
			if (short === "R") {
				const attached = offset + 1 < arg.length;
				readRepository(attached ? arg.slice(offset + 1).replace(/^=/u, "") : argv[++index], index);
				break;
			}
			const name =
				action === "create" && short === "t"
					? "title"
					: action === "create" && short === "H"
						? "head"
						: action === "create" && short === "a"
							? "assignee"
							: short === "b"
								? "body"
								: short === "B"
									? "base"
									: undefined;
			if (!name) return "pr";
			const attached = offset + 1 < arg.length;
			if (!readValue(name, attached ? arg.slice(offset + 1).replace(/^=/u, "") : argv[++index], index)) return "pr";
			break;
		}
	}
	if (ambiguous || repositories.length !== 1 || !isWorkRepository(repositories[0]!)) return "pr";
	if (action === "create" && bases.length !== 1) return "pr";
	if (action === "create" && !fill && title === undefined && body === undefined) return "pr";
	if (action === "edit" && title === undefined && body === undefined && bases.length === 0) return "pr";
	return undefined;
}

function isWorkRepository(repository: string): boolean {
	const parts = repository.split("/");
	return parts.length === 2 && parts[0] === "jubin-marut" && parts[1]!.length > 0;
}
