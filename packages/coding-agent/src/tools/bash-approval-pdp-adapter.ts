import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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

function isCanaryEnabled(cwd?: string): boolean {
	if (process.env.OMP_USE_LOCAL_PDP === "1") return false;
	if (process.env.OMP_USE_DURABLE_PDP === "1") return true;
	const canaryPath = path.join(os.homedir(), ".config/durable/pdp-canary-roles.json");
	if (!fs.existsSync(canaryPath)) return false;
	try {
		const roles = JSON.parse(fs.readFileSync(canaryPath, "utf8")) as unknown;
		if (!Array.isArray(roles)) return false;
		if (roles.includes("*")) return true;
		const role = process.env.OMP_ROLE?.trim() || (cwd ? path.basename(cwd) : "");
		return Boolean(role && roles.includes(role));
	} catch {
		return false;
	}
}

export function resolveDefaultBashPdpEvaluator(cwd?: string): BashApprovalPdpEvaluator {
	if (isCanaryEnabled(cwd)) {
		const home = os.homedir();
		const binPath =
			process.env.OMP_DURABLE_PDP_BIN ?? path.join(home, "Git/jubin-marut/agent-runtime/bin/durable-pdp");
		const cedarDir =
			process.env.OMP_DURABLE_PDP_CEDAR_DIR ??
			path.join(home, "Git/jubin-marut/agent-work-config/policies/cedar/bash");
		const cedarConfig =
			process.env.DURABLE_PDP_CEDAR_CONFIG ?? path.join(home, ".config/durable/cedar-runtime.json");
		if (fs.existsSync(binPath) && fs.existsSync(cedarDir) && fs.existsSync(cedarConfig)) {
			return createDurablePdpEvaluator({ binPath, cedarDir, cedarConfig });
		}
	}
	return localSemanticBashPdpEvaluator;
}

export type FuzzyBashClassifier = (input: FuzzyClassificationInput) => FuzzyClassificationResult;

export function evaluateBashApprovalViaPdp(
	input: SemanticBashGuardInput,
	evaluator: BashApprovalPdpEvaluator = resolveDefaultBashPdpEvaluator(input.cwd),
	fuzzyClassifier?: FuzzyBashClassifier,
): SemanticBashGuardResult {
	const request = buildBashAuthzenRequest(input);
	const response = evaluator(request, input);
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
const serverStartAttempts = new Map<string, number>();
const DECISION_MEMO_MS = 2_000;
const DECISION_MEMO_LIMIT = 128;
const recentDecisions = new Map<string, { response: AuthzenResponse; expires: number }>();

function fileRevision(filename: string): string {
	const stat = fs.statSync(filename, { bigint: true });
	return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function cedarInputsRevision(binPath: string, cedarDir: string, cedarConfig: string): string | undefined {
	try {
		const configRevision = fileRevision(cedarConfig);
		const config = JSON.parse(fs.readFileSync(cedarConfig, "utf8")) as { runtime_dir?: unknown; node?: unknown };
		if (typeof config?.runtime_dir !== "string" || typeof config.node !== "string") return undefined;
		const revision = [
			fileRevision(binPath),
			fileRevision(cedarDir),
			configRevision,
			fileRevision(path.join(cedarDir, "schema.cedarschema.json")),
			fileRevision(config.node),
			fileRevision(path.join(config.runtime_dir, "cedar_wasm.js")),
			fileRevision(path.join(config.runtime_dir, "cedar_wasm_bg.wasm")),
		];
		// Directory stamps see added/removed files; individual stamps see in-place edits.
		for (const file of fs.readdirSync(cedarDir).sort()) {
			if (file.endsWith(".cedar") || file === "entities.json") {
				revision.push(file, fileRevision(path.join(cedarDir, file)));
			}
		}
		return JSON.stringify(revision);
	} catch {
		// A missing or unreadable input is never permission to reuse a decision.
		return undefined;
	}
}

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
}

function parsePdpResponse(stdout: Buffer): AuthzenResponse | undefined {
	try {
		const response = JSON.parse(stdout.toString()) as AuthzenResponse;
		const context = response?.context;
		if (
			context &&
			(context.disposition === "allow" ||
				context.disposition === "prompt" ||
				context.disposition === "deny" ||
				context.disposition === "unknown") &&
			response.decision === (context.disposition === "allow") &&
			Array.isArray(context.reason_codes) &&
			context.reason_codes.every(code => typeof code === "string" && code !== "no_semantic_override") &&
			Array.isArray(context.obligations) &&
			context.obligations.every(obligation => typeof obligation === "string") &&
			(context.reason === undefined || typeof context.reason === "string")
		) {
			return response;
		}
	} catch {
		// Malformed responses cannot authorize a command.
	}
	return undefined;
}

function startPdpServer(socketPath: string, binPath: string, cedarArgs: string[]): void {
	const now = performance.now();
	if (now - (serverStartAttempts.get(socketPath) ?? -Infinity) < START_RETRY_MS) return;
	serverStartAttempts.set(socketPath, now);
	try {
		Bun.spawn([binPath, "serve", "--socket", socketPath, ...cedarArgs], {
			detached: true,
			stdio: ["ignore", "ignore", "ignore"],
		}).unref();
	} catch {
		// An older or missing durable-pdp still uses the one-shot path.
	}
}

/** Prefer the cached Cedar process; any transport failure uses the one-shot PDP. */
export function createDurablePdpEvaluator(options: DurablePdpClientOptions): BashApprovalPdpEvaluator {
	const binPath = options.binPath;
	const cedarDir = path.resolve(options.cedarDir);
	const configuredPath = options.cedarConfig || process.env.DURABLE_PDP_CEDAR_CONFIG?.trim();
	const cedarConfig = path.resolve(configuredPath || path.join(os.homedir(), ".config/durable/cedar-runtime.json"));
	const cedarArgs = ["--cedar-dir", cedarDir, "--cedar-config", cedarConfig];
	// Different binaries or policy packs must not share authorization results.
	const key = canonicalDigest([path.resolve(binPath), cedarDir, cedarConfig]);
	const socketPath = options.socketPath ?? path.join(os.homedir(), ".local/state/durable/pdp", `${key.slice(7, 23)}.sock`);
	const memoScope = options.socketPath === undefined ? key : canonicalDigest([key, socketPath]);
	const socketDir = path.dirname(socketPath);
	const timeout = options.timeoutMs ?? 5_000;
	const ncArgs =
		process.platform === "darwin" ? ["/usr/bin/nc", "-U", socketPath] : ["/usr/bin/nc", "-N", "-U", socketPath];
	const evaluateOnServer = (stdin: Buffer): AuthzenResponse | undefined => {
		if (!process.getuid || (process.platform !== "darwin" && process.platform !== "linux")) return undefined;
		try {
			const uid = process.getuid();
			const parent = fs.lstatSync(socketDir, { throwIfNoEntry: false });
			if (parent && (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o077) !== 0)) return undefined;
			const socket = parent && fs.lstatSync(socketPath, { throwIfNoEntry: false });
			if (!socket) {
				startPdpServer(socketPath, binPath, cedarArgs);
				return undefined;
			}
			if (!socket.isSocket() || socket.uid !== uid || (socket.mode & 0o777) !== 0o600) return undefined;
			const result = Bun.spawnSync(ncArgs, {
				stdin,
				stdout: "pipe",
				stderr: "pipe",
				env: { LC_ALL: "C" },
				timeout: Math.min(timeout, SERVER_TIMEOUT_MS),
				maxBuffer: 65_536,
			});
			if (result.exitCode !== 0) {
				if (/Connection refused|No such file or directory/i.test(result.stderr.toString())) {
					startPdpServer(socketPath, binPath, cedarArgs);
				}
				return undefined;
			}
			serverStartAttempts.delete(socketPath);
			const response = parsePdpResponse(result.stdout);
			if (
				!response ||
				response.context.reason_codes.some(
					code =>
						code === "pdp:policy_or_engine_error" ||
						code === "pdp:cedar_evaluation_error" ||
						code === "pdp:malformed_json",
				)
			) {
				return undefined;
			}
			return response;
		} catch {
			return undefined;
		}
	};
	const evaluateUncached = (payload: string): AuthzenResponse => {
		const stdin = Buffer.from(`${payload}\n`);
		const fromServer = evaluateOnServer(stdin);
		if (fromServer) return fromServer;
		let result: Bun.SyncSubprocess<"pipe", "ignore">;
		try {
			result = Bun.spawnSync([binPath, "evaluate", ...cedarArgs], {
				stdin,
				stdout: "pipe",
				stderr: "ignore",
				timeout,
			});
		} catch (err) {
			return pdpFailure(
				payload,
				"pdp_spawn_error",
				`durable-pdp spawn failed: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
		if (result.exitCode !== 0) {
			return pdpFailure(payload, "pdp_exec_error", `durable-pdp exited with code ${result.exitCode}`);
		}
		const response = parsePdpResponse(result.stdout);
		return (
			response ?? pdpFailure(payload, "pdp_malformed_response", "durable-pdp returned malformed AuthZEN JSON")
		);
	};
	const evaluateRequest = (request: AuthzenRequest): AuthzenResponse => {
		const payload = JSON.stringify(request);
		const revision = cedarInputsRevision(binPath, cedarDir, cedarConfig);
		if (revision === undefined) return evaluateUncached(payload);

		// Session prechecks and execution can construct separate evaluators for
		// an identical segment. Coalesce that burst, not approvals or grants.
		const digest = crypto.createHash("sha256").update(memoScope).update(revision).update(payload).digest("hex");
		const cached = recentDecisions.get(digest);
		if (cached && cached.expires > performance.now()) return cached.response;
		if (cached) recentDecisions.delete(digest);
		const response = evaluateUncached(payload);
		if (response.context.disposition !== "unknown") {
			if (recentDecisions.size >= DECISION_MEMO_LIMIT) {
				recentDecisions.delete(recentDecisions.keys().next().value!);
			}
			recentDecisions.set(digest, { response, expires: performance.now() + DECISION_MEMO_MS });
		}
		return response;
	};
	return (request, runtime) => {
		const { units } = extractCommandUnits(runtime.command, runtime.analysis, {
			directory: runtime.cwd,
			sawSymlink: false,
			uncertain: false,
		});
		if (units.length <= 1) return evaluateRequest(request);
		let strictest: AuthzenResponse | undefined;
		const rank = (response: AuthzenResponse): number =>
			response.context.disposition === "deny" ? 2 :
			response.decision && response.context.disposition === "allow" ? 0 : 1;
		for (const unit of units) {
			const response = evaluateRequest({
				...request,
				action: {
					...request.action,
					properties: {
						...request.action.properties,
						command: unit.text,
						cwd: unit.directory.directory,
						argv: unit.unknown.length === 0 ? unit.argv : undefined,
					},
				},
			});
			if (!strictest || rank(response) > rank(strictest)) strictest = response;
			if (rank(response) === 2) break;
		}
		return strictest!;
	};
}
