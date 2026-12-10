import crypto from "node:crypto";
import * as fs from "node:fs/promises";
import { createConnection } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isEnoent, isFsError, logger } from "@oh-my-pi/pi-utils";
import { getLaunchEnvValue } from "@oh-my-pi/pi-utils/env";
import type { FuzzyClassificationInput, FuzzyClassificationResult } from "./bash-approval-fuzzy-classifier";
import { isExactPinnedGithubMerge, MUTATION_REASON } from "./bash-approval-github-guard";
import {
	evaluateSemanticBashGuards,
	extractCommandUnits,
	hasGithubPrMutation,
	type SemanticBashGuardInput,
	type SemanticBashGuardResult,
} from "./bash-approval-guards";
import { resolveTrustedApprovalExecutable } from "./bash-executable-trust";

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
	const role = getLaunchEnvValue("OMP_ROLE")?.trim();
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
		const role = getLaunchEnvValue("OMP_ROLE")?.trim() || (cwd ? path.basename(cwd) : "");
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
	const started = performance.now();
	const request = buildBashAuthzenRequest(input);
	const evaluate = evaluator ?? await resolveDefaultBashPdpEvaluator(input.cwd);
	const response = await evaluate(request, input);
	const { disposition, reason_codes, reason } = response.context;
	const pdpSelected = evaluate !== localSemanticBashPdpEvaluator;
	const requestId = "request_id" in response.context && typeof response.context.request_id === "string"
		? response.context.request_id
		: crypto.randomUUID();
	let fuzzyVerdict: FuzzyClassificationResult["verdict"] | undefined;
	const finish = (result: SemanticBashGuardResult): SemanticBashGuardResult => {
		logger.info("Bash approval decision", {
			requestIdHash: canonicalDigest(requestId),
			pdpSelected,
			cedarDisposition: pdpSelected ? disposition : undefined,
			// Cedar supplies policy IDs or fixed codes. Suppress free-form data at the logging boundary.
			reasonCodes: reason_codes.map(code => (/^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,95}$/u.test(code) ? code : "[redacted]")),
			fuzzyConsulted: fuzzyVerdict !== undefined,
			fuzzyVerdict,
			finalKind: result.kind,
			elapsedMs: performance.now() - started,
		});
		return result;
	};

	if (disposition === "deny") {
		return finish({ kind: "deny", reason: reason ?? "Denied by PDP policy" });
	}
	// Only the exact, trusted Inbox merge may supersede the PR mutation floor.
	// Keep other PDP prompts (including an unavailable PDP) and narrower operator rules.
	if (request.subject.type === "durable_role" && request.subject.id === "inbox" && hasGithubPrMutation(input)) {
		const genericPrompt =
			disposition === "prompt" &&
			reason_codes.length === 1 &&
			(reason_codes[0] === "prompt-gh-mutation" ||
				(reason_codes[0] === "semantic_guard_prompt" && reason === MUTATION_REASON));
		const localPatternAllow =
			disposition === "unknown" && reason_codes.includes("no_semantic_override") && input.baseKind === "allow";
		if (
			input.baseKind !== "deny" &&
			(input.baseKind !== "prompt" ||
				input.basePromptMatch === "gh pr merge*" ||
				input.basePromptMatch === "gh pr merge *") &&
			(genericPrompt || localPatternAllow || (response.decision && disposition === "allow")) &&
			isExactPinnedGithubMerge(input.analysis) &&
			resolveTrustedApprovalExecutable("gh", input.searchPath, input.cwd)
		) {
			return finish({ kind: "allow" });
		}
		return finish({ kind: "prompt", reason: "Inbox pull request mutations require approval" });
	}
	if (disposition === "prompt") {
		if (
			fuzzyClassifier &&
			(reason_codes.includes("no_matching_allow") ||
				(typeof reason === "string" && reason.includes("No matching Cedar allow policy")))
		) {
			const role =
				request.subject.type === "durable_role" ? request.subject.id : input.cwd ? path.basename(input.cwd) : "omp";
			const fuzzy = fuzzyClassifier({ command: input.command, cwd: input.cwd, role, cedarReason: reason });
			fuzzyVerdict = fuzzy.verdict;
			if (fuzzy.verdict === "allow") {
				return finish({ kind: "allow" });
			}
			return finish({ kind: "prompt", reason: `${reason ?? "Approval required"} (MAI-Pro: ${fuzzy.reason})` });
		}
		return finish({ kind: "prompt", reason: reason ?? "Approval required by PDP policy" });
	}
	if (response.decision && disposition === "allow") {
		return finish({ kind: "allow" });
	}
	if (disposition === "unknown" && reason_codes.includes("no_semantic_override")) {
		return finish({ kind: "none" });
	}
	// Fail-closed on unexpected UNKNOWN / non-allow responses from an external PDP.
	return finish({ kind: "prompt", reason: reason ?? "PDP returned unknown disposition" });
}

export interface DurablePdpClientOptions {
	binPath: string;
	cedarDir: string;
	cedarConfig?: string;
	timeoutMs?: number;
	socketPath?: string;
}

const SERVER_TIMEOUT_MS = 75;
const SERVER_STARTUP_TIMEOUT_MS = 1_500;
const SOCKET_READY_POLL_MS = 15;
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
}

interface SocketResponse extends AuthzenResponse {
	context: AuthzenResponse["context"] & {
		request_id: string;
		pdp_socket_protocol: number;
		pdp_generation: string;
		pdp_revision: number;
	};
}

function parsePdpResponse(line: Buffer, requestId: string): SocketResponse | undefined {
	try {
		const response = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line)) as SocketResponse;
		const context = response?.context;
		if (
			context?.request_id === requestId &&
			context.pdp_socket_protocol === SOCKET_PROTOCOL &&
			typeof context.pdp_generation === "string" && /^[0-9a-f]{32}$/u.test(context.pdp_generation) &&
			Number.isSafeInteger(context.pdp_revision) && context.pdp_revision >= 1 &&
			(context.disposition === "allow" ||
				context.disposition === "prompt" ||
				context.disposition === "deny") &&
			response.decision === (context.disposition === "allow") &&
			Array.isArray(context.reason_codes) &&
			context.reason_codes.every(code => typeof code === "string" && code !== "no_semantic_override") &&
			Array.isArray(context.obligations) &&
			context.obligations.every(obligation => typeof obligation === "string") &&
			typeof context.catalog_digest === "string" && SHA256.test(context.catalog_digest) &&
			typeof context.input_digest === "string" && SHA256.test(context.input_digest) &&
			(context.reason === undefined || typeof context.reason === "string")
		) {
			return response;
		}
	} catch {
		// Malformed responses cannot authorize a command.
	}
	return undefined;
}

function startPdpServer(socketPath: string, binPath: string, cedarArgs: string[]): boolean {
	const now = performance.now();
	if (now - (serverStartAttempts.get(socketPath) ?? -Infinity) < START_RETRY_MS) return true;
	try {
		Bun.spawn([binPath, "serve", "--socket", socketPath, ...cedarArgs], {
			detached: true,
			stdio: ["ignore", "ignore", "ignore"],
		}).unref();
		serverStartAttempts.set(socketPath, now);
		return true;
	} catch {
		return false;
	}
}

function queryPdpSocket(
	socketPath: string,
	payload: string,
	signal: AbortSignal,
	onConnected: () => boolean,
): Promise<Buffer | "not-listening" | undefined> {
	const { promise, resolve } = Promise.withResolvers<Buffer | "not-listening" | undefined>();
	const socket = createConnection(socketPath);
	const chunks: Buffer[] = [];
	let connected = false;
	let bytes = 0;
	const finish = (line?: Buffer | "not-listening") => {
		signal.removeEventListener("abort", abort);
		socket.destroy();
		resolve(line);
	};
	const abort = () => finish();
	signal.addEventListener("abort", abort, { once: true });
	socket.once("connect", () => {
		connected = true;
		if (onConnected()) socket.write(payload);
		else finish();
	});
	socket.once("close", abort);
	socket.once("error", (error: NodeJS.ErrnoException) => {
		// Retry only the connection handshake, never a command that may have gone to the PDP.
		finish(!connected && (error.code === "ECONNREFUSED" || error.code === "ENOENT") ? "not-listening" : undefined);
	});
	socket.on("data", (chunk: Buffer) => {
		bytes += chunk.length;
		if (bytes > RESPONSE_LIMIT) return finish();
		const newline = chunk.indexOf(0x0a);
		if (newline < 0) {
			chunks.push(chunk);
			return;
		}
		if (newline !== chunk.length - 1) return finish();
		const tail = chunk.subarray(0, newline);
		if (chunks.length === 0) return finish(tail);
		chunks.push(tail);
		finish(Buffer.concat(chunks, bytes - 1));
	});
	return promise;
}

/** A cold start can use extra time; every command still has one shared query budget. */
export function createDurablePdpEvaluator(options: DurablePdpClientOptions): BashApprovalPdpEvaluator {
	const binPath = options.binPath;
	const cedarDir = path.resolve(options.cedarDir);
	const configuredPath = options.cedarConfig || process.env.DURABLE_PDP_CEDAR_CONFIG?.trim();
	const cedarConfig = path.resolve(configuredPath || path.join(os.homedir(), ".config/durable/cedar-runtime.json"));
	const cedarArgs = ["--cedar-dir", cedarDir, "--cedar-config", cedarConfig];
	const key = canonicalDigest([SOCKET_PROTOCOL, path.resolve(binPath), cedarDir, cedarConfig]);
	const socketPath = options.socketPath ?? path.join(os.homedir(), ".local/state/durable/pdp", `${key.slice(7, 23)}.sock`);
	const socketDir = path.dirname(socketPath);
	const timeout = options.timeoutMs ?? SERVER_TIMEOUT_MS;
	const startupTimeout = options.timeoutMs ?? SERVER_STARTUP_TIMEOUT_MS;

	const evaluateUnits = async (
		request: AuthzenRequest,
		runtime: SemanticBashGuardInput,
		evaluateRequest: (request: AuthzenRequest) => Promise<SocketResponse | undefined>,
	) => {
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
		let strictest: SocketResponse | undefined;
		const rank = (response: SocketResponse): number =>
			response.context.disposition === "deny" ? 2 : response.decision ? 0 : 1;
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
			});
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
		const started = performance.now();
		let deadline = started + timeout;
		let timer: Timer | undefined;
		const controller = new AbortController();
		const { signal } = controller;
		const expired = Promise.withResolvers<undefined>();
		const scheduleDeadline = (next: number) => {
			clearTimeout(timer);
			deadline = next;
			timer = setTimeout(() => {
				controller.abort();
				expired.resolve(undefined);
			}, Math.ceil(deadline - performance.now()));
		};
		const active = () => !signal.aborted && performance.now() < deadline;
		let coldStart = false;
		let queried = false;
		const onConnected = () => {
			if (!active()) return false;
			if (coldStart && !queried) scheduleDeadline(Math.min(deadline, performance.now() + timeout));
			queried = true;
			return true;
		};
		const evaluate = async (): Promise<AuthzenResponse | undefined> => {
			let parent = await fs.lstat(socketDir).catch(error => {
				if (!isEnoent(error)) throw error;
				return undefined;
			});
			if (!active()) return undefined;
			if (!parent) {
				// Recursive mkdir applies the mode at creation and never changes an existing directory.
				await fs.mkdir(socketDir, { recursive: true, mode: 0o700 });
				parent = await fs.lstat(socketDir);
			}
			if (!active()) return undefined;
			const mode = parent.mode & 0o7777;
			if (!parent.isDirectory() || parent.uid !== uid || mode !== 0o700) {
				const detail = !parent.isDirectory() ? " (not a directory)" : parent.uid !== uid ? " (wrong owner)" : "";
				const reason = `PDP socket dir not private: ${mode.toString(8).padStart(4, "0")}${detail}`;
				logger.warn(reason);
				return pdpFailure(JSON.stringify(request), "pdp_socket_dir_not_private", reason);
			}
			return evaluateUnits(request, runtime, async unit => {
				const requestId = crypto.randomUUID();
				const payload = JSON.stringify({ ...unit, context: { ...unit.context, request_id: requestId } }) + "\n";
				while (active()) {
					const socket = await fs.lstat(socketPath).catch(error => {
						if (!isEnoent(error)) throw error;
						return undefined;
					});
					if (!active()) return undefined;
					if (socket) {
						if (!socket.isSocket() || socket.uid !== uid || (socket.mode & 0o777) !== 0o600) return undefined;
						// The server warms Cedar before listening; connecting is its readiness handshake.
						const line = await queryPdpSocket(socketPath, payload, signal, onConnected);
						if (line !== "not-listening") {
							const response = line && active() ? parsePdpResponse(line, requestId) : undefined;
							if (response) serverStartAttempts.delete(socketPath);
							return response;
						}
					}
					if (queried || !active()) return undefined;
					if (!coldStart) {
						if (!startPdpServer(socketPath, binPath, cedarArgs)) return undefined;
						coldStart = true;
						scheduleDeadline(started + startupTimeout);
					}
					await sleep(SOCKET_READY_POLL_MS, undefined, { signal });
				}
				return undefined;
			});
		};
		const uid = process.getuid?.();
		const unavailable = () =>
			pdpFailure(JSON.stringify(request), "pdp_unavailable", "Cedar PDP unavailable or timed out; approval required");
		if (uid === undefined || (process.platform !== "darwin" && process.platform !== "linux")) return unavailable();
		scheduleDeadline(deadline);
		try {
			const response = await Promise.race([evaluate(), expired.promise]);
			return response && active() ? response : unavailable();
		} catch (error) {
			if (signal.aborted || isFsError(error)) return unavailable();
			throw error;
		} finally {
			clearTimeout(timer);
		}
	};
}
