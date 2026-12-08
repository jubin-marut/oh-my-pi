import crypto from "node:crypto";
import * as fs from "node:fs/promises";
import { createConnection } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { FuzzyClassificationInput, FuzzyClassificationResult } from "./bash-approval-fuzzy-classifier";
import {
	evaluateSemanticBashGuards,
	extractCommandUnits,
	type SemanticBashGuardInput,
	type SemanticBashGuardResult,
} from "./bash-approval-guards";

export interface AuthzenSubject {
	type: "durable_role" | "omp_session";
	id: string;
	properties?: Record<string, unknown>;
}

export interface AuthzenResource {
	type: "bash_command";
	id: string;
	properties?: Record<string, unknown>;
}

export interface AuthzenAction {
	name: "bash.execute";
	properties: {
		command: string;
		cwd?: string;
		argv?: readonly string[];
		baseKind: SemanticBashGuardInput["baseKind"] | "unproven_pipeline";
		basePromptMatch?: string;
		baseAllowMatch?: string;
	};
}

export interface AuthzenRequest {
	subject: AuthzenSubject;
	resource: AuthzenResource;
	action: AuthzenAction;
	context: Record<string, unknown>;
}

export type AuthzenDisposition = "allow" | "prompt" | "deny" | "unknown";

export interface AuthzenResponse {
	decision: boolean;
	context: {
		disposition: AuthzenDisposition;
		reason_codes: string[];
		obligations: string[];
		catalog_digest: string;
		input_digest: string;
		reason?: string;
	};
}

export type BashApprovalPdpEvaluator = (
	request: AuthzenRequest,
	runtime: SemanticBashGuardInput,
) => AuthzenResponse | Promise<AuthzenResponse>;

const LOCAL_CATALOG_DIGEST = "sha256:local-semantic-guards-v1";

function canonicalDigest(value: unknown): string {
	const json = JSON.stringify(value);
	return `sha256:${crypto.createHash("sha256").update(json).digest("hex")}`;
}

export function buildBashAuthzenRequest(input: SemanticBashGuardInput): AuthzenRequest {
	const role = process.env.OMP_ROLE?.trim();
	return {
		subject: role
			? { type: "durable_role", id: role, properties: { host: "omp" } }
			: { type: "omp_session", id: "default", properties: { host: "omp" } },
		resource: {
			type: "bash_command",
			id: "workspace",
		},
		action: {
			name: "bash.execute",
			properties: {
				command: input.command,
				cwd: input.cwd,
				argv: input.analysis?.valid && input.analysis.single ? input.analysis.single.argv : undefined,
				baseKind: input.baseKind,
				basePromptMatch: input.basePromptMatch,
				baseAllowMatch: input.baseAllowMatch,
			},
		},
		context: {
			allowedEnvVars: input.allowedEnvVars,
		},
	};
}

/**
 * Default local PDP evaluator wrapping OMP's pure-TS semantic guards (`bash-approval-guards.ts`
 * + `bash-cli-policy.ts`) behind the AuthZEN 1.0 request/response contract.
 * Replaced by the shared Slice B `durable-pdp` client once typed `action.properties` lands.
 */
export function localSemanticBashPdpEvaluator(
	request: AuthzenRequest,
	runtime: SemanticBashGuardInput,
): AuthzenResponse {
	const inputDigest = canonicalDigest(request);
	const result = evaluateSemanticBashGuards(runtime);
	if (result.kind === "deny") {
		return {
			decision: false,
			context: {
				disposition: "deny",
				reason_codes: ["semantic_guard_deny"],
				obligations: [],
				catalog_digest: LOCAL_CATALOG_DIGEST,
				input_digest: inputDigest,
				reason: result.reason,
			},
		};
	}
	if (result.kind === "prompt") {
		return {
			decision: false,
			context: {
				disposition: "prompt",
				reason_codes: ["semantic_guard_prompt"],
				obligations: ["require_user_approval"],
				catalog_digest: LOCAL_CATALOG_DIGEST,
				input_digest: inputDigest,
				reason: result.reason,
			},
		};
	}
	if (result.kind === "allow") {
		return {
			decision: true,
			context: {
				disposition: "allow",
				reason_codes: ["semantic_guard_allow"],
				obligations: [],
				catalog_digest: LOCAL_CATALOG_DIGEST,
				input_digest: inputDigest,
			},
		};
	}
	return {
		decision: false,
		context: {
			disposition: "unknown",
			reason_codes: ["no_semantic_override"],
			obligations: [],
			catalog_digest: LOCAL_CATALOG_DIGEST,
			input_digest: inputDigest,
		},
	};
}

async function isCanaryEnabled(cwd?: string): Promise<boolean> {
	if (process.env.OMP_USE_LOCAL_PDP === "1") return false;
	if (process.env.OMP_USE_DURABLE_PDP === "1") return true;
	const canaryPath = path.join(os.homedir(), ".config/durable/pdp-canary-roles.json");
	try {
		const roles = (await Bun.file(canaryPath).json()) as unknown;
		if (!Array.isArray(roles)) return false;
		if (roles.includes("*")) return true;
		const role = process.env.OMP_ROLE?.trim() || (cwd ? path.basename(cwd) : "");
		return Boolean(role && roles.includes(role));
	} catch {
		return false;
	}
}

export async function resolveDefaultBashPdpEvaluator(cwd?: string): Promise<BashApprovalPdpEvaluator> {
	if (await isCanaryEnabled(cwd)) {
		const home = os.homedir();
		return createDurablePdpEvaluator({
			binPath: process.env.OMP_DURABLE_PDP_BIN ?? path.join(home, "Git/jubin-marut/agent-runtime/bin/durable-pdp"),
			cedarDir: process.env.OMP_DURABLE_PDP_CEDAR_DIR ??
				path.join(home, "Git/jubin-marut/agent-work-config/policies/cedar/bash"),
		});
	}
	return localSemanticBashPdpEvaluator;
}

export type FuzzyBashClassifier = (input: FuzzyClassificationInput) => FuzzyClassificationResult;

export async function evaluateBashApprovalViaPdp(
	input: SemanticBashGuardInput,
	evaluator?: BashApprovalPdpEvaluator,
	fuzzyClassifier?: FuzzyBashClassifier,
): Promise<SemanticBashGuardResult> {
	const request = buildBashAuthzenRequest(input);
	const evaluate = evaluator ?? await resolveDefaultBashPdpEvaluator(input.cwd);
	const response = await evaluate(request, input);
	const { disposition, reason_codes, reason } = response.context;

	if (disposition === "deny") {
		return { kind: "deny", reason: reason ?? "Denied by PDP policy" };
	}
	if (disposition === "prompt") {
		if (
			fuzzyClassifier &&
			(reason_codes.includes("no_matching_allow") ||
				(typeof reason === "string" && reason.includes("No matching Cedar allow policy")))
		) {
			const role = process.env.OMP_ROLE?.trim() || (input.cwd ? path.basename(input.cwd) : "omp");
			const fuzzy = fuzzyClassifier({ command: input.command, cwd: input.cwd, role, cedarReason: reason });
			if (fuzzy.verdict === "allow") {
				return { kind: "allow" };
			}
			return { kind: "prompt", reason: `${reason ?? "Approval required"} (MAI-Pro: ${fuzzy.reason})` };
		}
		return { kind: "prompt", reason: reason ?? "Approval required by PDP policy" };
	}
	if (response.decision && disposition === "allow") {
		return { kind: "allow" };
	}
	if (disposition === "unknown" && reason_codes.includes("no_semantic_override")) {
		return { kind: "none" };
	}
	// Fail-closed on unexpected UNKNOWN / non-allow responses from an external PDP.
	return { kind: "prompt", reason: reason ?? "PDP returned unknown disposition" };
}

export interface DurablePdpClientOptions {
	binPath: string;
	cedarDir: string;
	cedarConfig?: string;
	timeoutMs?: number;
	socketPath?: string;
}

const SERVER_TIMEOUT_MS = 75;
const START_RETRY_MS = 5_000;
const SOCKET_PROTOCOL = 1;
const RESPONSE_LIMIT = 65_536;
const SHA256 = /^sha256:[0-9a-f]{64}$/u;
const serverStartAttempts = new Map<string, number>();

function pdpFailure(payload: string, code: string, reason: string): AuthzenResponse {
	return {
		decision: false,
		context: {
			disposition: "unknown",
			reason_codes: [code],
			obligations: [],
			catalog_digest: "sha256:unavailable",
			input_digest: `sha256:${crypto.createHash("sha256").update(payload).digest("hex")}`,
			reason,
		},
	};
	return (request, runtime) => {
		const { units } = extractCommandUnits(
			runtime.command,
			runtime.analysis,
			{ directory: runtime.cwd, sawSymlink: false, uncertain: false },
			runtime,
		);
		// A base allow on the original command is not evidence about an unproven
		// pipeline input. Mark every request so an earlier generic prompt cannot
		// mask Cedar's explicit pipeline prompt and reach the fuzzy fallback.
		const baseKind =
			request.action.properties.baseKind !== "deny" && units.some(unit => unit.unprovenPipelineInput)
				? "unproven_pipeline"
				: request.action.properties.baseKind;
		if (units.length <= 1) {
			if (baseKind === request.action.properties.baseKind) return evaluateRequest(request);
			return evaluateRequest({
				...request,
				action: { ...request.action, properties: { ...request.action.properties, baseKind } },
			});
		}
		let strictest: AuthzenResponse | undefined;
		const rank = (response: AuthzenResponse): number =>
			response.context.disposition === "deny" ? 2 :
			response.decision && response.context.disposition === "allow" ? 0 : 1;
		for (const unit of units) {
			const response = await evaluateRequest({
				...request,
				action: {
					...request.action,
					properties: {
						...request.action.properties,
						baseKind,
						command: unit.text,
						cwd: unit.directory.directory,
						argv: unit.unknown.length === 0 ? unit.argv : undefined,
					},
				},
			}, signal);
			if (!response) return undefined;
			if (
				strictest &&
				(response.context.pdp_generation !== strictest.context.pdp_generation ||
					response.context.pdp_revision !== strictest.context.pdp_revision)
			) {
				// Do not combine authorization from different policy snapshots.
				return response.context.disposition === "deny" ? response : undefined;
			}
			if (!strictest || rank(response) > rank(strictest)) strictest = response;
			if (rank(response) === 2) break;
		}
		return strictest;
	};
	return async (request, runtime) => {
		const deadline = performance.now() + timeout;
		const controller = new AbortController();
		const expired = Promise.withResolvers<undefined>();
		const timer = setTimeout(() => {
			controller.abort();
			expired.resolve(undefined);
		}, timeout);
		try {
			const response = await Promise.race([evaluateUnits(request, runtime, controller.signal), expired.promise]);
			if (response && performance.now() < deadline) return response;
			return pdpFailure(JSON.stringify(request), "pdp_unavailable", "Cedar PDP unavailable or timed out; approval required");
		} finally {
			clearTimeout(timer);
		}
	};
}
