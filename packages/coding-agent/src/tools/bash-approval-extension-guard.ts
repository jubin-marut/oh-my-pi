import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { lexShellCommand } from "./shell-tokenize";

const WRITE_REASON = "Writing the managed extension directory requires approval.";
const UNKNOWN_REASON = "An extension write destination cannot be proven from this shell form; approval is required.";
const ALL_OPERANDS: Record<string, true> = {
	rm: true,
	rmdir: true,
	mkdir: true,
	touch: true,
	tee: true,
	unlink: true,
	truncate: true,
	chmod: true,
	chown: true,
	chgrp: true,
};
const LAST_OPERAND: Record<string, true> = { cp: true, mv: true, install: true, ln: true, rsync: true };
const VALUE_OPTIONS: Record<string, readonly string[]> = {
	touch: ["-d", "--date", "-t", "-r", "--reference"],
	truncate: ["-s", "--size", "-r", "--reference"],
	install: ["-m", "--mode", "-o", "--owner", "-g", "--group", "-S", "--suffix"],
	cp: ["-S", "--suffix"],
	mv: ["-S", "--suffix"],
	ln: ["-S", "--suffix"],
	mkdir: ["-m", "--mode"],
	rsync: ["-e", "--rsh", "--exclude", "--include", "--filter", "--exclude-from", "--include-from"],
	chmod: ["--reference"],
	chown: ["--reference"],
	chgrp: ["--reference"],
};

type Word = { value: string; raw: string; uncertain: boolean };
type Redirect = { operator: string; target?: Word };

/** Preserve quote boundaries: quoted payloads are never shell operators or expansion evidence. */
function shellWords(text: string): { redirects: Redirect[]; malformed: boolean; expansion: boolean } {
	const redirects: Redirect[] = [];
	let pending: Redirect | undefined;
	let start = -1;
	let quote = "";
	let uncertain = false;
	let malformed = false;
	let expansion = false;
	const finish = (end: number) => {
		if (start < 0) return;
		expansion ||= uncertain;
		const raw = text.slice(start, end);
		if (pending) {
			const token = lexShellCommand(raw)[0];
			pending.target = { raw, value: token?.kind === "word" ? token.value : "", uncertain };
			pending = undefined;
		}
		start = -1;
		uncertain = false;
	};
	for (let i = 0; i < text.length; i++) {
		const ch = text[i]!;
		if (quote === "'") {
			if (ch === "'") quote = "";
			continue;
		}
		if (ch === "\\") {
			if (start < 0) start = i;
			i++;
			continue;
		}
		if (ch === '"') {
			if (start < 0) start = i;
			quote = quote === '"' ? "" : '"';
			continue;
		}
		if (ch === "$" || ch === "`") uncertain = true;
		if (quote) continue;
		if (ch === "'") {
			if (start < 0) start = i;
			quote = "'";
			continue;
		}
		if (ch === "#" && start < 0) {
			const end = text.indexOf("\n", i);
			i = end < 0 ? text.length : end - 1;
			continue;
		}
		if (ch === "*" || ch === "?" || ch === "[" || ch === "{" || ch === "}") uncertain = true;
		if (ch === ">" || ch === "<" || (ch === "&" && text[i + 1] === ">")) {
			// A preceding numeric word is an fd, not a path operand.
			finish(i);
			if (pending) malformed = true;
			const match = /^(?:&>>?|>&|<&|>\||>>?|<>|<<-?)/u.exec(text.slice(i));
			const operator = match?.[0] ?? ch;
			pending = { operator };
			redirects.push(pending);
			i += operator.length - 1;
			continue;
		}
		if (/\s|[;&|()]/u.test(ch)) {
			finish(i);
			// Substitution bodies cannot establish a literal redirect target.
			if (pending && ch === "(") malformed = true;
			continue;
		}
		if (start < 0) start = i;
	}
	finish(text.length);
	return { redirects, malformed: malformed || !!quote || !!pending, expansion };
}

/** Resolve symlink aliases without collapsing symlink/.. before filesystem lookup. */
function canonicalPath(value: string): string | undefined {
	let current = path.parse(value).root;
	if (!current) return undefined;
	const parts = value.slice(current.length).split(path.sep);
	let missing = false;
	for (const part of parts) {
		if (!part || part === ".") continue;
		if (part === "..") {
			current = path.dirname(current);
			// Recheck the next component even if the previous child was absent.
			missing = false;
			continue;
		}
		current = path.join(current, part);
		if (missing) continue;
		try {
			current = fs.realpathSync(current);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
			try {
				fs.lstatSync(current);
				return undefined;
			} catch (statError) {
				if ((statError as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
			}
			missing = true;
		}
	}
	return current;
}

function inside(candidate: string, root: string): boolean {
	const relative = path.relative(root, candidate);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function affectsManagedPath(candidate: string, root: string, coversTree: boolean): boolean {
	return inside(candidate, root) || (coversTree && inside(root, candidate));
}

/** Restrictive evidence only: undefined never authorizes a command. No shell code is executed. */
export function extensionWriteApproval(
	text: string,
	argv: readonly string[],
	cwd: string | undefined,
	extensionRoot: string,
	unknown: readonly number[],
): string | undefined {
	let commandIndex = 0;
	while (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(argv[commandIndex] ?? "")) commandIndex++;
	if (argv[commandIndex] === "command") {
		commandIndex++;
		if (argv[commandIndex] === "-p") commandIndex++;
		if (argv[commandIndex] === "--") commandIndex++;
	}
	const command = path.basename(argv[commandIndex] ?? "");
	const knownMutator =
		Object.hasOwn(ALL_OPERANDS, command) ||
		Object.hasOwn(LAST_OPERAND, command) ||
		command === "sed" ||
		command === "perl" ||
		command === "dd";
	if (!knownMutator && !text.includes(">")) return undefined;
	let root: string | undefined;
	const destination = (
		value: string,
		uncertain = false,
		expandTilde = true,
		coversTree = false,
	): string | undefined => {
		if (uncertain || !value) return UNKNOWN_REASON;
		let expanded = value;
		if (expandTilde && (expanded === "~" || expanded.startsWith("~/")))
			expanded = `${os.homedir()}/${expanded.slice(2)}`;
		else if (expandTilde && expanded.startsWith("~")) return UNKNOWN_REASON;
		if (!path.isAbsolute(expanded) && !cwd) return UNKNOWN_REASON;
		const absolute = path.isAbsolute(expanded) ? expanded : `${cwd}/${expanded}`;
		if (affectsManagedPath(absolute, extensionRoot, coversTree)) return WRITE_REASON;
		root ??= canonicalPath(extensionRoot);
		if (!root) return UNKNOWN_REASON;
		const canonical = canonicalPath(absolute);
		if (!canonical) return UNKNOWN_REASON;
		return affectsManagedPath(canonical, root, coversTree) ? WRITE_REASON : undefined;
	};
	const parsed = shellWords(text);
	for (const redirect of parsed.redirects) {
		// Input, heredocs, and fd duplication do not name write destinations.
		if (!redirect.operator.includes(">")) continue;
		const target = redirect.target;
		if (!target) return UNKNOWN_REASON;
		if (redirect.operator === ">&" && /^(?:\d+-?|-)$/.test(target.value) && !target.uncertain) continue;
		const reason = destination(target.value, target.uncertain || parsed.malformed, target.raw.startsWith("~"));
		if (reason) return reason;
	}

	if (!knownMutator) return undefined;
	if (
		(command === "sed" || command === "perl") &&
		!argv.slice(commandIndex + 1).some(arg => /^(?:--in-place(?:=|$)|-[npsEr]*i)/u.test(arg))
	)
		return undefined;
	if (unknown.length || parsed.expansion || parsed.malformed) return UNKNOWN_REASON;

	if (command === "dd") {
		for (let i = commandIndex + 1; i < argv.length; i++) {
			if (argv[i]!.startsWith("of=")) {
				const reason = destination(argv[i]!.slice(3));
				if (reason) return reason;
			}
		}
		return undefined;
	}

	const operands: string[] = [];
	let targetDirectory: string | undefined;
	let options = true;
	let inPlace = false;
	let hasScript = false;
	let unknownOption = false;
	let recursiveRemoval = false;
	for (let i = commandIndex + 1; i < argv.length; i++) {
		const arg = argv[i]!;
		if (options && arg === "--") {
			options = false;
			continue;
		}
		if (options && arg.startsWith("-") && arg !== "-") {
			if (command === "rm" && /^(?:--recursive|-[^-]*[rR][^-]*)$/u.test(arg)) recursiveRemoval = true;
			if (
				(command === "sed" || command === "perl") &&
				(arg === "--in-place" || arg.startsWith("--in-place=") || /^-[npsEr]*i/u.test(arg))
			) {
				inPlace = true;
				continue;
			}
			if (
				(command === "sed" || command === "perl") &&
				(arg === "-e" || arg === "--expression" || arg === "-f" || arg === "--file")
			) {
				i++;
				hasScript = true;
				continue;
			}
			if ((command === "sed" || command === "perl") && /^(?:-[ef].+|--(?:expression|file)=)/u.test(arg)) {
				hasScript = true;
				continue;
			}
			if (LAST_OPERAND[command] && command !== "rsync" && (arg === "-t" || arg === "--target-directory")) {
				targetDirectory = argv[++i];
				if (targetDirectory === undefined) return UNKNOWN_REASON;
				continue;
			}
			if (LAST_OPERAND[command] && command !== "rsync" && arg.startsWith("--target-directory=")) {
				targetDirectory = arg.slice(19);
				continue;
			}
			if (LAST_OPERAND[command] && command !== "rsync" && /^-[^-]*t/u.test(arg)) {
				const offset = arg.indexOf("t");
				targetDirectory = arg.slice(offset + 1) || argv[++i];
				if (targetDirectory === undefined) return UNKNOWN_REASON;
				continue;
			}
			// Options that consume a following value must not turn that value into a destination.
			const valueOptions = VALUE_OPTIONS[command];
			if (valueOptions?.includes(arg)) {
				i++;
				continue;
			}
			if (!arg.startsWith("--") && valueOptions) {
				let consumed = false;
				for (let flag = 1; flag < arg.length; flag++) {
					if (!valueOptions.includes(`-${arg[flag]}`)) continue;
					if (flag === arg.length - 1) i++;
					consumed = true;
					break;
				}
				if (consumed) continue;
			}
			if (command === "chmod" && /^-[rwxXstugo,+-]+$/u.test(arg)) {
				operands.push(arg);
				continue;
			}
			if (arg.includes("=") || /^-[^-]+/u.test(arg)) continue;
			// Unknown long options can consume operands; do not guess their arity.
			if (
				!/^(?:--(?:recursive|force|verbose|parents|preserve-root|no-preserve-root|dereference|no-dereference|symbolic|physical|logical|interactive|no-clobber|remove-destination|strip|directory|append|ignore-interrupts|no-create|no-dereference|help|version))$/u.test(
					arg,
				)
			)
				unknownOption = true;
			continue;
		}
		if ((command === "sed" || command === "perl") && !hasScript) {
			hasScript = true;
			continue;
		}
		operands.push(arg);
	}
	if ((command === "sed" || command === "perl") && !inPlace) return undefined;
	if (unknownOption) return UNKNOWN_REASON;
	if (command === "mv") {
		// Moving removes the source tree; merely naming an enclosing directory
		// as the destination does not relocate that directory.
		const sourceCount = targetDirectory === undefined ? operands.length - 1 : operands.length;
		for (let i = 0; i < sourceCount; i++) {
			const reason = destination(operands[i]!, false, true, true);
			if (reason) return reason;
		}
	}
	if (targetDirectory !== undefined) return destination(targetDirectory);
	if (LAST_OPERAND[command]) {
		// A one-operand ln uses the current directory as its destination.
		if (command === "ln" && operands.length === 1) return destination(".");
		if (command === "install" && (argv.includes("-d") || argv.includes("--directory"))) {
			for (const operand of operands) {
				const reason = destination(operand);
				if (reason) return reason;
			}
			return undefined;
		}
		return operands.length >= 2 ? destination(operands[operands.length - 1]!) : undefined;
	}
	if (
		(command === "chmod" || command === "chown" || command === "chgrp") &&
		!argv.some(arg => arg === "--reference" || arg.startsWith("--reference="))
	)
		operands.shift();
	for (const operand of operands) {
		const reason = destination(operand, false, true, recursiveRemoval);
		if (reason) return reason;
	}
	return undefined;
}
