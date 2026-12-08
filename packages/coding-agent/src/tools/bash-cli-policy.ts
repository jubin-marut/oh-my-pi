import * as path from "node:path";
import type { BashCliPolicies, BashCliPolicy, BashCliSubcommandPolicy } from "../exec/settings";

export interface ArgvCommandUnit {
	argv: readonly string[];
	unknown: readonly number[];
}

export type CliPolicyVerdict =
	| { kind: "none" }
	| { kind: "allow" }
	| { kind: "prompt"; reason: string }
	| { kind: "deny"; reason: string };

const WRAPPERS: Record<string, true> = { command: true, nohup: true };

function unwrapArgv(argv: readonly string[], unknown: ReadonlySet<number>): { start: number; cli: string } | undefined {
	let i = 0;
	while (i < argv.length) {
		if (unknown.has(i)) return undefined;
		const base = path.basename(argv[i]!);
		if (WRAPPERS[base]) {
			i++;
			if (base === "command" && argv[i] === "-p" && !unknown.has(i)) i++;
			if (argv[i] === "--" && !unknown.has(i)) i++;
			continue;
		}
		return { start: i, cli: base };
	}
	return undefined;
}

function matchesFlag(token: string, flag: string): boolean {
	if (token === flag) return true;
	if (flag.startsWith("--") && token.startsWith(`${flag}=`)) return true;
	if (flag.length === 2 && flag.startsWith("-") && !flag.startsWith("--") && token.startsWith(flag)) return true;
	return false;
}

/** Strict read grammar shared with the legacy Git-config prompt exception. */
export function matchesKeyRead(
	argv: readonly string[],
	start: number,
	read: NonNullable<BashCliSubcommandPolicy["allowKeyRead"]>,
	allowFlags: readonly string[],
): boolean {
	let first: string | undefined;
	let second: string | undefined;
	let count = 0;
	let sawReadFlag = false;
	for (let i = start; i < argv.length; i++) {
		const token = argv[i]!;
		if (token === "--") return false;
		if (token.startsWith("-")) {
			if (
				read.scopeFlags.some(flag => (flag.endsWith("=*") ? token.startsWith(flag.slice(0, -1)) : token === flag))
			) {
				continue;
			}
			if (sawReadFlag || !allowFlags.includes(token)) return false;
			sawReadFlag = true;
		} else {
			if (count === 0) first = token;
			else if (count === 1) second = token;
			count++;
		}
	}

	if (sawReadFlag) return true;
	const verbArity = first === undefined ? undefined : read.verbs?.[first];
	if (verbArity === 0) return count === 1;
	const key = verbArity === 1 ? (count === 2 ? second : undefined) : (count === 1 ? first : undefined);
	return key !== undefined && !key.includes("=") && new RegExp(read.keyPattern, "u").test(key);
}

function matchesKeyWrite(
	argv: readonly string[],
	start: number,
	write: NonNullable<BashCliSubcommandPolicy["allowKeyWrite"]>,
): boolean {
	if (write.verb === "set" && argv[start] === "set") start++;
	if (argv[start] === "--local" && write.scopeFlags.includes("--local")) start++;
	if (argv.length !== start + 2) return false;
	const key = argv[start]!;
	if ((key !== "user.name" && key !== "user.email") || !write.keys.includes(key)) return false;
	const value = argv[start + 1]!;
	return value === "-" || !value.startsWith("-");
}

export const BROAD_GIT_CONFIG_PROMPTS: readonly string[] = [
	"git config",
	"git config *",
	"git -C * config",
	"git -C * config *",
];

/** The generic patterns this policy may supersede; narrower Git rules remain binding. */
export function isBroadGitConfigPrompt(pattern: string): boolean {
	return BROAD_GIT_CONFIG_PROMPTS.includes(pattern);
}

type AuthorizeKeyWrite<Unit> = (unit: Unit, cli: string, subcommand: string) => boolean;

function evaluateUnit<Unit extends ArgvCommandUnit>(
	unit: Unit,
	policies: BashCliPolicies,
	authorizeKeyWrite?: AuthorizeKeyWrite<Unit>,
): CliPolicyVerdict {
	const unknown = new Set(unit.unknown);
	const unwrapped = unwrapArgv(unit.argv, unknown);
	if (!unwrapped) return { kind: "none" };

	const policy: BashCliPolicy | undefined = policies[unwrapped.cli];
	if (!policy || !policy.subcommands) return { kind: "none" };

	const { argv } = unit;
	const promptGlobalFlags = policy.promptGlobalFlags ?? [];
	const globalValueFlags = policy.globalValueFlags ?? [];
	const globalBoolFlags = policy.globalBoolFlags ?? [];

	let i = unwrapped.start + 1;
	let sawUncertainGlobalFlag = false;
	const globalValues: string[] = [];
	let sawDynamicGlobalValue = false;
	while (i < argv.length) {
		const token = argv[i]!;
		if (token === "--") {
			i++;
			break;
		}
		if (!token.startsWith("-") || token === "-") break;

		if (unknown.has(i)) {
			// Attached value flags like -C"$dir" are safe for ungoverned subcommands;
			// only prompt if the resolved subcommand is governed by policy.subcommands.
			sawUncertainGlobalFlag = true;
			const matchedValue = globalValueFlags.find(vf => matchesFlag(token, vf));
			if (matchedValue) {
				const attached = token.includes("=") || (matchedValue.length === 2 && token.length > 2);
				i += attached ? 1 : 2;
				continue;
			}
			i++;
			continue;
		}
		for (const pf of promptGlobalFlags) {
			if (matchesFlag(token, pf)) {
				return { kind: "prompt", reason: `${unwrapped.cli} (${pf} requires approval)` };
			}
		}
		const matchedValue = globalValueFlags.find(vf => matchesFlag(token, vf));
		if (matchedValue) {
			// `--flag=value` or attached short flag `-C/path` consumes 1 token; separate value consumes 2.
			const eqIdx = token.indexOf("=");
			if (eqIdx >= 0) {
				globalValues.push(token.slice(eqIdx + 1));
				i += 1;
			} else if (matchedValue.length === 2 && token.length > 2) {
				globalValues.push(token.slice(2));
				i += 1;
			} else {
				if (i + 1 < argv.length) {
					if (unknown.has(i + 1)) sawDynamicGlobalValue = true;
					else globalValues.push(argv[i + 1]!);
				}
				i += 2;
			}
			continue;
		}
		if (globalBoolFlags.some(bf => token === bf)) {
			i++;
			continue;
		}

		// Unknown global flag before subcommand: stop flag scan so we don't misclassify.
		break;
	}

	if (i >= argv.length) return { kind: "none" };
	if (unknown.has(i)) {
		return { kind: "prompt", reason: `${unwrapped.cli} (uncertain subcommand)` };
	}

	const subcommand = argv[i]!;
	const subPolicy: BashCliSubcommandPolicy | undefined = policy.subcommands[subcommand];
	if (!subPolicy) return { kind: "none" };
	if (policy.promptGlobalFlagValuePattern && !sawDynamicGlobalValue && globalValues.length > 0) {
		const re = new RegExp(policy.promptGlobalFlagValuePattern, "iu");
		if (globalValues.every(v => !re.test(v))) {
			return { kind: "allow" };
		}
	}
	if (sawUncertainGlobalFlag) {
		return { kind: "prompt", reason: `${unwrapped.cli} (uncertain global flag)` };
	}

	const restStart = i + 1;
	const allowVerbs = subPolicy.allow ?? [];
	const allowFlags = subPolicy.allowFlags ?? [];
	const promptFlags = subPolicy.promptFlags ?? [];

	// Check explicit promptFlags anywhere in the subcommand's arguments first (e.g. --allow-write).
	for (let j = restStart; j < argv.length; j++) {
		const tok = argv[j]!;
		if (tok === "--") break;
		if (promptFlags.some(pf => matchesFlag(tok, pf))) {
			return { kind: "prompt", reason: `${unwrapped.cli} ${subcommand} (${tok} requires approval)` };
		}
	}

	if (
		subPolicy.allowKeyRead &&
		unknown.size === 0 &&
		matchesKeyRead(argv, restStart, subPolicy.allowKeyRead, allowFlags)
	) {
		return { kind: "allow" };
	}
	if (subPolicy.allowKeyWrite && unknown.size === 0 && matchesKeyWrite(argv, restStart, subPolicy.allowKeyWrite)) {
		return authorizeKeyWrite?.(unit, unwrapped.cli, subcommand)
			? { kind: "allow" }
			: { kind: "prompt", reason: `${unwrapped.cli} ${subcommand} (unproven key write scope)` };
	}

	// Check allowVerbs against the first positional (non-flag) argument after the subcommand.
	if (!subPolicy.allowKeyRead && allowVerbs.length > 0) {
		let verbIdx = -1;
		for (let j = restStart; j < argv.length; j++) {
			const tok = argv[j]!;
			if (tok === "--") {
				verbIdx = j + 1 < argv.length ? j + 1 : -1;
				break;
			}
			if (!tok.startsWith("-")) {
				verbIdx = j;
				break;
			}
		}
		if (verbIdx !== -1) {
			if (unknown.has(verbIdx)) {
				return { kind: "prompt", reason: `${unwrapped.cli} ${subcommand} (uncertain arguments)` };
			}
			if (allowVerbs.includes(argv[verbIdx]!)) {
				return { kind: "allow" };
			}
		}
	}

	// Check allowFlags (e.g. git config --get / --list) when at least one allowFlag is present.
	if (!subPolicy.allowKeyRead && allowFlags.length > 0) {
		let sawAllowFlag = false;
		let sawUnknownFlag = false;
		for (let j = restStart; j < argv.length; j++) {
			const tok = argv[j]!;
			if (tok === "--") break;
			if (!tok.startsWith("-")) continue;
			if (unknown.has(j)) {
				sawUnknownFlag = true;
				break;
			}
			if (allowFlags.some(af => matchesFlag(tok, af))) {
				sawAllowFlag = true;
			}
		}
		if (sawAllowFlag && !sawUnknownFlag) {
			return { kind: "allow" };
		}
	}

	const fallback = subPolicy.default ?? "prompt";
	if (fallback === "deny") return { kind: "deny", reason: `${unwrapped.cli} ${subcommand} is denied by cliPolicies` };
	if (fallback === "allow") return { kind: "allow" };
	return { kind: "prompt", reason: `${unwrapped.cli} ${subcommand} requires approval` };
}

/**
 * Evaluates declarative argv-level CLI policies (`bash.cliPolicies`) across all parsed
 * command units in a shell command.
 *
 * Precedence across units: `deny` > `prompt` > `allow` (only when every unit matched `allow`) > `none`.
 */
export function evaluateBashCliPolicies<Unit extends ArgvCommandUnit>(
	units: readonly Unit[],
	policies: BashCliPolicies | undefined,
	authorizeKeyWrite?: AuthorizeKeyWrite<Unit>,
): CliPolicyVerdict {
	if (!policies || Object.keys(policies).length === 0 || units.length === 0) {
		return { kind: "none" };
	}

	let promptVerdict: { kind: "prompt"; reason: string } | undefined;
	let matchedAny = false;

	for (const unit of units) {
		if (unit.argv.length === 0) continue;
		const verdict = evaluateUnit(unit, policies, authorizeKeyWrite);
		if (verdict.kind === "deny") return verdict;
		if (verdict.kind === "prompt") {
			promptVerdict ??= verdict;
			matchedAny = true;
		} else if (verdict.kind === "allow") {
			matchedAny = true;
		}
	}

	if (promptVerdict) return promptVerdict;
	if (matchedAny) return { kind: "allow" };
	return { kind: "none" };
}
