import crypto from "node:crypto";
import {
	evaluateSemanticBashGuards,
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
		baseKind: SemanticBashGuardInput["baseKind"];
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
) => AuthzenResponse;

const LOCAL_CATALOG_DIGEST = "sha256:local-semantic-guards-v1";

function canonicalDigest(value: unknown): string {
	const json = JSON.stringify(value);
	return `sha256:${crypto.createHash("sha256").update(json).digest("hex")}`;
}

export function buildBashAuthzenRequest(input: SemanticBashGuardInput): AuthzenRequest {
	return {
		subject: {
			type: "omp_session",
			id: input.cwd ?? "unknown",
			properties: { host: "omp" },
		},
		resource: {
			type: "bash_command",
			id: input.cwd ?? "unknown",
		},
		action: {
			name: "bash.execute",
			properties: {
				command: input.command,
				cwd: input.cwd,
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

export function evaluateBashApprovalViaPdp(
	input: SemanticBashGuardInput,
	evaluator: BashApprovalPdpEvaluator = localSemanticBashPdpEvaluator,
): SemanticBashGuardResult {
	const request = buildBashAuthzenRequest(input);
	const response = evaluator(request, input);
	const { disposition, reason_codes, reason } = response.context;

	if (disposition === "deny") {
		return { kind: "deny", reason: reason ?? "Denied by PDP policy" };
	}
	if (disposition === "prompt") {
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
