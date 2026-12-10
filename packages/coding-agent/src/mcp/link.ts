/**
 * A session's connection to one MCP server: a tunnel to the unit the MCP host
 * runs for it.
 *
 * The link is the only transport a session has. It speaks MCP 2026-07-28 as
 * newline-delimited JSON-RPC, owns request deadlines and cancellation, and
 * keeps itself attached: when the tunnel drops it takes a new one and tells
 * its owner, so nothing above it deals with processes, sockets or handshakes.
 */
import { type } from "@oh-my-pi/omptype";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type { McpLeaseIdentity, McpLeaseSnapshot } from "../daemon/protocol";
import {
	createMCPJsonRpcError,
	MCPTransportError,
	type MCPTransportKind,
	mcpToolNotSentTimeoutMessage,
	mcpToolTimeoutMessage,
} from "./errors";
import { mcpHostAccess } from "./host/access";
import {
	decodeHostError,
	encodeJsonLine,
	JsonLineDecoder,
	matchesMcpLease,
	MCP_DURABLE_STATUS_METHOD,
	MCP_OWN_TOOL_LEASE_CHANGED,
	MCP_RESTART_METHOD,
	MCP_ROOTS_METHOD,
	MCP_STATUS_METHOD,
	type McpAttachment,
	type McpEra,
	type McpHostAccess,
	type McpServerSpec,
	type McpUpstreamStatus,
	mcpIdentity,
	mcpRoutingIdentity,
	OmpMeta,
} from "./host/contract";
import { routeProgressNotification, withProgressToken } from "./progress";
import { MCP_SUBSCRIPTION_ACKNOWLEDGED, MCPErrorCode, subscriptionIdOf, withRequestMeta } from "./protocol";
import { isMCPTimeoutEnabled, type MCPRequestDeadline, resolveMCPRequestDeadline } from "./timeout";
import {
	type JsonRpcError,
	MCPNotificationMethods,
	type McpOwnToolRefusal,
	type MCPRequestOptions,
	type MCPRoot,
	type MCPToolCallResult,
	type MCPTransport,
} from "./types";

const LISTEN_METHOD = "subscriptions/listen";
const CANCELLED_METHOD = "notifications/cancelled";

const UpstreamStatus = type({
	era: "'modern' | 'legacy'",
	state: "'idle' | 'starting' | 'running' | 'failed'",
	"pid?": "number",
	"generation?": "string",
	"replacement?": "true",
	links: "number",
	"exit?": { "code?": "number", "signal?": "number", stderr: "string" },
});

const DurableStatus = type({
	adapter_state: "'rpc_inflight' | 'disconnected' | 'held' | 'unheld'",
	connection_state: "'rpc_inflight' | 'connected' | 'disconnected'",
	role_hold: "'unknown' | 'held' | 'unheld'",
	listener_state: "'active' | 'dropped' | 'inactive'",
	rpc_inflight: "object | null",
	observed_at: "number | string",
	link_generation: "number",
	[OmpMeta.childPid]: "number",
});

type DurableLinkStatus =
	| { kind: "reported"; generation: number | undefined; label: string | undefined }
	| { kind: "quarantined"; generation: number };

/** Construction parameters of a {@link HostLink}. */
export interface HostLinkOptions {
	/** Configured server name, for the host's board label and log lines. */
	name: string;
	spec: McpServerSpec;
	/** Id of the owning MCP manager: the owner of a handshake-era unit. */
	instance: string;
	/** Roots sent to the host on every attach and on {@link HostLink.setRoots}. */
	roots: () => MCPRoot[];
	/** Linger of an unleased modern unit, in milliseconds. */
	idleMs: number;
	/** The server's configured request timeout in milliseconds; absent selects the default deadlines. */
	timeout?: number;
	/** Where the units live; the process-wide host by default. */
	access?: McpHostAccess;
}

/** What a new attachment means for the link's owner. */
export interface HostLinkReattach {
	/**
	 * The link now reaches another server identity (other credentials, another
	 * working directory): nothing subscribed to or memoized from the previous
	 * one applies. False when the same unit was attached again.
	 */
	identityChanged: boolean;
}

/** Native attachment identity, invalidated when its child dies or is replaced. */
export interface McpUpstreamIdentity {
	readonly pid?: number;
	readonly generation?: string;
	/** A tool catalog from an earlier child or attachment cannot authorize a call here. */
	readonly replacement?: true;
}

export class McpUpstreamChangedError extends Error {
	constructor() {
		super("MCP upstream changed; wait for its current catalog and retry");
	}
}

interface PendingRequest {
	method: string;
	upstream?: McpUpstreamIdentity;
	resolve(value: unknown): void;
	reject(error: Error): void;
	onProgress?: MCPRequestOptions["onProgress"];
	onStateChanged?: () => void;
	/** The host acknowledged this `subscriptions/listen`: it is a stream now and has no deadline. */
	acknowledged?: () => void;
}

export type McpOwnToolResult =
	| { ok: true; result: MCPToolCallResult; leaseAfter: McpLeaseSnapshot }
	| { ok: false; refused: McpOwnToolRefusal };

class OwnToolRefused extends Error {
	constructor(readonly reason: McpOwnToolRefusal) {
		super(reason);
	}
}

interface OwnToolDispatch {
	attached: Attached;
	expect: McpLeaseIdentity;
	/** Authorize the decoded arguments from the exact request line being sent. */
	authorize(args: unknown): Promise<McpOwnToolRefusal | undefined>;
	/** Recheck synchronously after authorization, immediately before sending. */
	check(): McpOwnToolRefusal | undefined;
}

interface GuardedSend {
	authorize?(): Promise<boolean>;
	beforeSend(): boolean;
	sendFailed(error: unknown): void;
}

/** One attachment and the lines waiting for its tunnel to drain. */
interface Attached {
	host: McpAttachment;
	era: McpEra;
	/** Unwritten lines in order; `id` names the request a line carries, so it can still be withdrawn. */
	backlog: { line: string; id?: number; guard?: GuardedSend }[];
	draining: boolean;
}

function isRequestId(value: unknown): value is string | number {
	return typeof value === "string" || typeof value === "number";
}

function isUnauthorized(error: unknown): boolean {
	return (
		error instanceof MCPTransportError &&
		error.failure === "http_status" &&
		(error.code === 401 || error.code === 403)
	);
}

function abortReason(signal: AbortSignal): Error {
	return signal.reason instanceof Error ? signal.reason : new Error("Aborted");
}

/** {@link MCPTransport} over a tunnel to the MCP host unit of one server. */
export class HostLink implements MCPTransport {
	readonly #name: string;
	readonly #instance: string;
	readonly #roots: () => MCPRoot[];
	readonly #idleMs: number;
	readonly #timeout: number | undefined;
	readonly #injectedAccess: McpHostAccess | undefined;
	readonly #pending = new Map<string | number, PendingRequest>();
	#spec: McpServerSpec;
	#access: McpHostAccess | undefined;
	#offReconnect: (() => void) | undefined;
	#attached: Attached | undefined;
	#upstream: { pid?: number; generation?: string; replacement?: true } = {};
	/**
	 * Bumped whenever the attachment is superseded: lost, retargeted, closed.
	 * Whatever was started for an earlier value — an attach, a credential
	 * refresh — finds itself stale after its next await and lets go of what it
	 * acquired instead of applying it.
	 */
	#generation = 0;
	/** Settles (never rejects) when the newest attachment being taken is decided; requests wait on it. */
	#retaking: Promise<void> | undefined;
	/** The credential refresh under way and the generation whose credentials were refused. */
	#authRefresh: { generation: number; outcome: Promise<number | undefined> } | undefined;
	/** The era re-probe under way and the generation whose modern attachment was rejected. */
	#eraRecovery: { generation: number; outcome: Promise<void> } | undefined;
	/**
	 * Generation attached by a credential refresh whose owner is still
	 * reloading the server. A refusal of those credentials ends the recovery
	 * instead of minting again.
	 */
	#recovering: number | undefined;
	#status: McpUpstreamStatus | undefined;
	#durableStatus: DurableLinkStatus | undefined;
	#lastId = 0;
	#everAttached = false;
	#closed = false;

	/** The link lost its attachment and could not take a new one. */
	onClose?: () => void;
	onError?: (error: Error) => void;
	/** Every host notification except status, progress and the end of one of this link's requests. */
	onNotification?: (method: string, params: unknown) => void;
	/** The upstream's state as the host reports it: after each attach and on every change. */
	onStatus?: (status: McpUpstreamStatus) => void;
	/**
	 * A new attachment replaced a lost or retargeted one: every
	 * `subscriptions/listen` of the old one is over. After a credential
	 * refresh the link treats requests as part of that recovery until the
	 * returned promise settles: a 401/403 among them is final.
	 */
	onReattach?: (change: HostLinkReattach) => void | Promise<void>;
	/**
	 * Called on a 401/403 from a remote server, at the era probe of an attach
	 * or on a request; headers back retarget the link and retry once.
	 */
	onAuthError?: () => Promise<Record<string, string> | null>;

	constructor(options: HostLinkOptions) {
		this.#name = options.name;
		this.#spec = options.spec;
		this.#instance = options.instance;
		this.#roots = options.roots;
		this.#idleMs = options.idleMs;
		this.#timeout = options.timeout;
		this.#injectedAccess = options.access;
	}

	get connected(): boolean {
		return this.#attached !== undefined;
	}

	/** Whether the link lost its attachment and is taking a new one right now. */
	get reattaching(): boolean {
		return this.#retaking !== undefined;
	}

	/** Live transport state; an attached transport does not attest to an application lease. */
	get connectionState(): string {
		if (!this.#attached) return this.#retaking ? "detached, reconnecting" : "detached";
		if (
			this.#durableStatus?.kind === "quarantined" ||
			(this.#durableStatus?.kind === "reported" && this.#durableStatus.label === undefined)
		) {
			for (const pending of this.#pending.values()) {
				if (pending.method === "tools/call") return "RPC in flight, durable status unverified";
			}
			return "durable status unverified";
		}
		if (this.#status?.state !== "running") return this.#status?.state ?? "attached";
		return this.#durableStatus?.label || "running";
	}

	/** The server this link currently reaches. */
	get spec(): McpServerSpec {
		return this.#spec;
	}

	/** The latest upstream status the host reported, if any. */
	get status(): McpUpstreamStatus | undefined {
		return this.#status;
	}

	get upstreamIdentity(): McpUpstreamIdentity {
		return this.#upstream;
	}

	async ownLease() {
		const attached = this.#attached;
		const lease = await attached?.host.ownLease?.();
		return this.#attached === attached ? lease : undefined;
	}

	/** One call on this attachment only: no wait for recovery, no refresh, no retry. */
	async callOwnTool(
		toolName: string,
		args: Record<string, unknown>,
		expect: McpLeaseIdentity,
		check: OwnToolDispatch["check"],
		authorize: OwnToolDispatch["authorize"],
		signal?: AbortSignal,
	): Promise<McpOwnToolResult> {
		const refused = check();
		if (refused) return { ok: false, refused };
		const attached = this.#attached;
		if (!attached) return { ok: false, refused: "detached" };
		if (this.#spec.transport !== "stdio") return { ok: false, refused: "not-ready" };

		const startedAt = Date.now();
		const method = "tools/call";
		const params = { name: toolName, arguments: args };
		const deadline = resolveMCPRequestDeadline(this.#timeout, method, params);
		const timeoutError = (limitMs: number) => this.#timeoutError(limitMs, toolName);
		const lease = await this.#awaitShared(() => attached.host.ownLease?.(true), signal, deadline.timeoutMs, startedAt, timeoutError);
		const preflight = check();
		if (preflight) return { ok: false, refused: preflight };
		if (this.#attached !== attached) return { ok: false, refused: "lease-changed" };
		if (!lease) return { ok: false, refused: "not-ready" };
		if (!matchesMcpLease(lease, expect)) return { ok: false, refused: "lease-changed" };

		const remaining = deadline.maxTotalMs - (Date.now() - startedAt);
		if (remaining <= 0) throw timeoutError(deadline.maxTotalMs);
		let reply: { result: MCPToolCallResult } | { error: unknown };
		try {
			const result = await this.#exchange<MCPToolCallResult>(method, params, { signal }, {
				timeoutMs: Math.min(deadline.timeoutMs, remaining),
				maxTotalMs: remaining,
			}, undefined, {
				attached,
				expect,
				check,
				authorize,
			});
			reply = { result };
		} catch (error) {
			if (error instanceof OwnToolRefused) return { ok: false, refused: error.reason };
			if (error instanceof MCPTransportError && error.rpc?.code === MCP_OWN_TOOL_LEASE_CHANGED) {
				return { ok: false, refused: "lease-changed" };
			}
			reply = { error };
		}

		if (signal?.aborted) return { ok: false, refused: "cancelled" };
		const leaseAfter = this.#attached === attached
			? await this.#awaitShared(() => attached.host.ownLease?.(true), signal, deadline.maxTotalMs, startedAt, timeoutError)
			: undefined;
		if (signal?.aborted) return { ok: false, refused: "cancelled" };
		if (this.#attached !== attached || !leaseAfter || !matchesMcpLease(leaseAfter, expect)) {
			return { ok: false, refused: "lease-changed" };
		}
		if ("error" in reply) throw reply.error;
		return { ok: true, result: reply.result, leaseAfter };
	}

	/**
	 * Resolve the server's era and attach to its unit.
	 *
	 * @throws whatever the host reports: an `MCPTransportError` when the server cannot be probed, the abort reason of `signal`.
	 */
	async connect(signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		if (this.#attached) return;
		await this.#attach(this.#generation, signal, true);
	}

	/**
	 * Send one request and resolve with its result. Waiting for the link to
	 * re-attach or for refreshed credentials counts against the request's own
	 * deadline and ends with its signal, as does re-probing a rejected era.
	 *
	 * @throws MCPTransportError on a server error, a host-reported failure, a deadline, a lost tunnel or params that cannot be serialized; the abort reason when `options.signal` aborts.
	 */
	async request<T = unknown>(
		method: string,
		params?: Record<string, unknown>,
		options?: MCPRequestOptions,
	): Promise<T> {
		const deadline = resolveMCPRequestDeadline(this.#timeout, method, params);
		const startedAt = Date.now();
		const toolName = method === "tools/call" && typeof params?.name === "string" ? params.name : undefined;
		const timeoutError = (limitMs: number) => this.#timeoutError(limitMs, toolName);
		const ran = { generation: this.#generation };
		try {
			return await this.#exchange<T>(method, params, options, deadline, ran);
		} catch (error) {
			if (!isUnauthorized(error)) throw error;
			const refreshed = await this.#awaitShared(
				() => this.#refreshAuth(ran.generation),
				options?.signal,
				deadline.timeoutMs,
				startedAt,
				timeoutError,
			);
			if (refreshed === undefined) throw error;
			if (this.#generation !== refreshed) throw new McpUpstreamChangedError();
			const beforeAuthRetry = options?.beforeAuthRetry;
			if (beforeAuthRetry) {
				const validation = new AbortController();
				try {
					await this.#awaitShared(
						() => beforeAuthRetry(validation.signal),
						options?.signal,
						deadline.maxTotalMs,
						startedAt,
						timeoutError,
					);
				} finally {
					validation.abort();
				}
				if (this.#generation !== refreshed) throw new McpUpstreamChangedError();
			}
			const remaining = isMCPTimeoutEnabled(deadline.maxTotalMs)
				? startedAt + deadline.maxTotalMs - Date.now()
				: 0;
			if (isMCPTimeoutEnabled(deadline.maxTotalMs) && remaining <= 0) throw timeoutError(deadline.maxTotalMs);
			return await this.#exchange<T>(method, params, options, {
				timeoutMs: Math.min(deadline.timeoutMs, remaining),
				maxTotalMs: remaining,
			}, ran);
		}
	}

	async notify(method: string, params?: Record<string, unknown>): Promise<void> {
		const attached = this.#attached;
		if (!attached) throw this.#notConnected();
		this.#writeLine(attached, encodeJsonLine({ jsonrpc: "2.0", method, params: params ?? {} }));
	}

	/**
	 * Stop the upstream now and clear its crash history; the next request starts a fresh one.
	 *
	 * @throws MCPTransportError when the link is not attached.
	 */
	async restart(): Promise<void> {
		await this.notify(MCP_RESTART_METHOD);
	}

	/** Send the current roots to the host; a detached link sends them when it attaches. */
	setRoots(): void {
		const attached = this.#attached;
		if (attached) this.#sendRoots(attached);
	}

	/**
	 * Whether the process-wide host is now elsewhere than where this link is
	 * attached (`mcp.shared` was toggled, or the daemon came or went). Such a
	 * link moves with {@link retarget}; a restart would reach the old host.
	 */
	async hostMoved(): Promise<boolean> {
		if (this.#injectedAccess || !this.#access) return false;
		return (await mcpHostAccess()).shared !== this.#access.shared;
	}

	/**
	 * Point the link at `spec`: drop the current attachment, failing its
	 * in-flight requests, and attach to the unit of the new one. A retarget
	 * that starts before this one finished supersedes it.
	 *
	 * @throws when the new unit cannot be attached (the link is then detached and `onClose` has fired), or when a newer retarget or `close()` superseded this one.
	 */
	async retarget(spec: McpServerSpec, signal?: AbortSignal): Promise<void> {
		await this.#retarget(spec, signal, false);
	}

	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		this.#generation++;
		this.#retaking = undefined;
		this.#offReconnect?.();
		this.#offReconnect = undefined;
		const attached = this.#attached;
		this.#attached = undefined;
		attached?.host.tunnel.close();
		attached?.host.release();
		this.#failPending(this.#closedError("Transport closed"));
	}

	get #kind(): MCPTransportKind {
		return this.#spec.transport === "stdio" ? "stdio" : "http";
	}

	#notConnected(): MCPTransportError {
		return new MCPTransportError({
			transport: this.#kind,
			stage: "connect",
			failure: "closed",
			message: "Transport not connected",
			retryable: true,
		});
	}

	/** Failure of a request that was handed to the host and may have run. */
	#closedError(message: string): MCPTransportError {
		return new MCPTransportError({
			transport: this.#kind,
			stage: "receive",
			failure: "closed",
			message,
			retryable: false,
		});
	}

	#timeoutError(limitMs: number, toolName?: string, sent = true): MCPTransportError {
		return new MCPTransportError({
			transport: this.#kind,
			stage: toolName !== undefined && !sent ? "connect" : "receive",
			failure: "timeout",
			message: toolName === undefined
				? `Request timeout after ${limitMs}ms`
				: (sent ? mcpToolTimeoutMessage : mcpToolNotSentTimeoutMessage)(`${this.#name}/${toolName}`, limitMs, this.connectionState),
			retryable: false,
		});
	}

	#failPending(error: MCPTransportError): void {
		for (const [, pending] of this.#pending) pending.reject(error);
	}

	/** @throws when `generation` was superseded: the caller's work is for an attachment nobody wants any more. */
	#assertCurrent(generation: number): void {
		if (this.#generation === generation) return;
		throw this.#closedError(this.#closed ? "Transport closed" : "MCP server connection was replaced");
	}

	async #retarget(
		spec: McpServerSpec,
		signal: AbortSignal | undefined,
		recovery: boolean,
		era?: McpEra,
	): Promise<void> {
		if (this.#closed) throw this.#closedError("Transport closed");
		const replaced = this.#spec;
		const generation = ++this.#generation;
		this.#spec = spec;
		const previous = this.#attached;
		this.#attached = undefined;
		this.#failPending(this.#closedError("MCP server connection was replaced"));
		previous?.host.tunnel.close();
		previous?.host.release();
		await this.#retake(generation, undefined, signal, replaced, recovery, era);
	}

	/**
	 * Attach for `generation`. `mayRefresh` lets a 401/403 from the era probe
	 * refresh the credentials once; an attach that already carries refreshed
	 * credentials must not.
	 */
	async #attach(
		generation: number,
		signal: AbortSignal | undefined,
		mayRefresh: boolean,
		resolvedEra?: McpEra,
	): Promise<void> {
		const access = this.#injectedAccess ?? (await mcpHostAccess());
		// Checked before the listener is registered: a link closed meanwhile would never remove it.
		this.#assertCurrent(generation);
		if (access !== this.#access) {
			this.#offReconnect?.();
			this.#access = access;
			this.#offReconnect = access.onReconnect(() => this.#hostReplaced());
		}
		const era = resolvedEra ?? (await this.#resolveEra(access, generation, signal, mayRefresh));
		this.#assertCurrent(generation);
		const spec = this.#spec;
		const host = await access.attach(
			{ spec, era, name: this.#name, instance: this.#instance, idleMs: this.#idleMs },
			signal,
		);
		if (this.#generation !== generation) {
			host.tunnel.close();
			host.release();
			this.#assertCurrent(generation);
		}
		const attached: Attached = { host, era, backlog: [], draining: false };
		const decoder = new JsonLineDecoder();
		this.#attached = attached;
		this.#status = undefined;
		this.#durableStatus = undefined;
		this.#upstream = this.#upstream.pid !== undefined || this.#upstream.replacement ? { replacement: true } : {};
		this.#everAttached = true;
		host.tunnel.start(
			chunk => {
				for (const line of decoder.push(chunk)) this.#receive(attached, line);
			},
			reason => this.#lost(attached, reason),
		);
		this.#sendRoots(attached);
	}

	async #resolveEra(
		access: McpHostAccess,
		generation: number,
		signal: AbortSignal | undefined,
		mayRefresh: boolean,
	): Promise<McpEra> {
		const spec = this.#spec;
		try {
			return (await access.resolve(spec, signal)).era;
		} catch (error) {
			if (!mayRefresh || !isUnauthorized(error)) throw error;
			const refreshed = await this.#refreshedSpec(generation, spec);
			if (!refreshed) throw error;
			this.#spec = refreshed;
			return (await access.resolve(refreshed, signal)).era;
		}
	}

	/**
	 * `spec` with freshly resolved credentials, for the server that refused the
	 * old ones. Undefined when there is nothing to refresh, or when the link
	 * was pointed elsewhere while the owner resolved them: credentials obtained
	 * for one server are never applied to another.
	 */
	async #refreshedSpec(generation: number, spec: McpServerSpec): Promise<McpServerSpec | undefined> {
		const refresh = this.onAuthError;
		if (!refresh || spec.transport === "stdio") return undefined;
		const route = mcpRoutingIdentity(spec);
		const headers = await refresh();
		if (!headers || this.#generation !== generation || this.#spec !== spec) return undefined;
		const refreshed = { ...spec, headers };
		if (route !== mcpRoutingIdentity(refreshed)) throw new McpUpstreamChangedError();
		return refreshed;
	}

	/**
	 * Take a new attachment for `generation` while requests wait for the
	 * outcome, then let go of `previous`: releasing it only afterwards keeps a
	 * unit that is still alive from stopping in between. `replaced` is the spec
	 * the link reached before, which tells the owner whether the identity
	 * changed. An attempt superseded meanwhile ends quietly; its successor reports.
	 */
	#retake(
		generation: number,
		previous: Attached | undefined,
		signal: AbortSignal | undefined,
		replaced: McpServerSpec,
		recovery: boolean,
		era?: McpEra,
	): Promise<void> {
		const attempt = (async () => {
			try {
				await this.#attach(generation, signal, !recovery, era);
			} catch (error) {
				if (this.#generation === generation) {
					this.#retaking = undefined;
					logger.debug("MCP host link could not re-attach", { path: `mcp:${this.#name}`, error });
					this.onError?.(error instanceof Error ? error : new Error(String(error)));
					this.onClose?.();
				}
				throw error;
			} finally {
				previous?.host.tunnel.close();
				previous?.host.release();
			}
			if (this.#generation !== generation) return;
			this.#retaking = undefined;
			// Compared after the attach: its era probe may have refreshed the credentials too.
			const identityChanged =
				mcpIdentity(this.#spec) !== mcpIdentity(replaced) ||
				Boolean(this.#spec.stateful) !== Boolean(replaced.stateful);
			let reloaded: Promise<void> = Promise.resolve();
			try {
				reloaded = Promise.resolve(this.onReattach?.({ identityChanged }));
			} catch (error) {
				logger.debug("MCP re-attach handler failed", { path: `mcp:${this.#name}`, error });
			}
			if (!recovery) return;
			this.#recovering = generation;
			const recovered = (): void => {
				if (this.#recovering === generation) this.#recovering = undefined;
			};
			reloaded.then(recovered, recovered);
		})();
		this.#retaking = attempt.then(undefined, () => {});
		return attempt;
	}

	#lost(attached: Attached, reason: string | null): void {
		if (this.#attached !== attached) return;
		const generation = ++this.#generation;
		this.#attached = undefined;
		this.#failPending(this.#closedError(reason ? `MCP host connection lost: ${reason}` : "MCP host connection lost"));
		void this.#retake(generation, attached, undefined, this.#spec, false).catch(() => {});
	}

	#hostReplaced(): void {
		if (this.#closed || !this.#everAttached) return;
		const attached = this.#attached;
		if (attached) {
			this.#lost(attached, "host restarted");
		} else if (!this.#retaking) {
			void this.#retake(++this.#generation, undefined, undefined, this.#spec, false).catch(() => {});
		}
	}

	#sendRoots(attached: Attached): void {
		this.#writeLine(
			attached,
			encodeJsonLine({ jsonrpc: "2.0", method: MCP_ROOTS_METHOD, params: { roots: this.#roots() } }),
		);
	}

	/**
	 * Hand `line` to the tunnel in order, never writing past its high-water
	 * mark. A line that has to wait keeps `id`, the request it carries, so the
	 * request can be withdrawn before the host ever sees it.
	 */
	#writeLine(attached: Attached, line: string, id?: number, guard?: GuardedSend): void {
		if (guard?.authorize || attached.draining) {
			attached.backlog.push({ line, id, guard });
			if (!attached.draining) void this.#drain(attached, false);
			return;
		}
		if (guard && !guard.beforeSend()) return;
		if (!attached.host.tunnel.send(line)) void this.#drain(attached);
	}

	async #drain(attached: Attached, waitForDrain = true): Promise<void> {
		attached.draining = true;
		try {
			for (;;) {
				if (waitForDrain) await attached.host.tunnel.drained();
				if (this.#attached !== attached) return;
				let full = false;
				while (!full) {
					const next = attached.backlog.shift();
					if (next === undefined) break;
					if (next.id !== undefined && !this.#pending.has(next.id)) continue;
					if (next.guard?.authorize) {
						if (!(await next.guard.authorize())) continue;
						if (this.#attached !== attached) return;
						if (next.id !== undefined && !this.#pending.has(next.id)) continue;
					}
					if (next.guard && !next.guard.beforeSend()) continue;
					try {
						full = !attached.host.tunnel.send(next.line);
					} catch (error) {
						next.guard?.sendFailed(error);
						throw error;
					}
				}
				if (!full) return;
				waitForDrain = true;
			}
		} catch (error) {
			logger.debug("MCP host tunnel write failed", { path: `mcp:${this.#name}`, error });
		} finally {
			attached.draining = false;
		}
	}

	#receive(attached: Attached, line: string): void {
		// A retired tunnel can still deliver buffered frames. Only the current attachment
		// can resolve its owner's requests or publish child/catalog notifications.
		if (this.#attached !== attached) return;
		try {
			const message: unknown = JSON.parse(line);
			if (!isRecord(message)) return;
			const id = message.id;
			if (typeof message.method === "string") {
				if (isRequestId(id)) {
					// 2026-07-28 has no server-to-client requests; asks arrive as `input_required` results.
					this.#writeLine(
						attached,
						encodeJsonLine({
							jsonrpc: "2.0",
							id,
							error: { code: MCPErrorCode.MethodNotFound, message: "Method not found" },
						}),
					);
					return;
				}
				this.#notified(message.method, message.params);
				return;
			}
			if (!isRequestId(id)) return;
			const pending = this.#pending.get(id);
			if (!pending) return;
			if (message.error === undefined) pending.resolve(message.result);
			else pending.reject(this.#responseError(message.error));
		} catch (error) {
			logger.debug("MCP host message dropped", { path: `mcp:${this.#name}`, error });
		}
	}

	#responseError(error: unknown): MCPTransportError {
		if (!isRecord(error) || typeof error.code !== "number" || typeof error.message !== "string") {
			return new MCPTransportError({
				transport: this.#kind,
				stage: "decode",
				failure: "malformed_response",
				message: "MCP host sent a malformed error response",
				retryable: false,
			});
		}
		const rpc: JsonRpcError = { code: error.code, message: error.message, data: error.data };
		const wireError = error.httpAuth === undefined && error.traceId === undefined
			? rpc
			: { ...rpc, httpAuth: error.httpAuth, traceId: error.traceId };
		return decodeHostError(wireError, this.#kind) ?? createMCPJsonRpcError(this.#kind, rpc);
	}

	#notified(method: string, params: unknown): void {
		if (method === MCP_DURABLE_STATUS_METHOD && this.#spec.transport === "stdio" && this.#spec.stateful) {
			const pid = this.#upstream.pid;
			if (!isRecord(params) || pid === undefined || params[OmpMeta.childPid] !== pid) return;
			const previous = this.#durableStatus;
			if (previous?.kind === "quarantined") return;
			const watermark = previous?.generation;
			const status = DurableStatus(params);
			if (
				status instanceof type.errors ||
				!Number.isSafeInteger(status.link_generation) ||
				status.link_generation < 0 ||
				!Number.isFinite(typeof status.observed_at === "number" ? status.observed_at : Date.parse(status.observed_at))
			) {
				// Invalid frames clear the observation, not the trusted watermark.
				// They cannot quarantine an attachment or establish a generation.
				this.#durableStatus = {
					kind: "reported",
					generation: watermark,
					label: undefined,
				};
			} else if (watermark !== undefined && status.link_generation < watermark) {
				// After a valid regression, even higher generations can be delayed
				// frames. Only a host-confirmed replacement clears quarantine.
				this.#durableStatus = { kind: "quarantined", generation: watermark };
			} else {
				// The adapter serializes observations on one attachment. A valid
				// report can resolve temporary uncertainty at the same generation.
				const disconnected = status.connection_state === "disconnected" || status.adapter_state === "disconnected";
				const parts: string[] = [];
				if (status.adapter_state === "rpc_inflight" && status.rpc_inflight !== null) parts.push("RPC in flight");
				if (disconnected) parts.push("adapter disconnected");
				if (status.role_hold === "unheld") parts.push("role lease unheld");
				else if (status.role_hold === "unknown") parts.push("lease unverified");
				if (status.listener_state === "dropped") parts.push("listener dropped");
				this.#durableStatus = {
					kind: "reported",
					generation: status.link_generation,
					label: parts.join(", "),
				};
			}
			for (const request of this.#pending.values()) request.onStateChanged?.();
			return;
		}
		if (method === MCP_STATUS_METHOD) {
			const status = UpstreamStatus(params);
			if (status instanceof type.errors) return;
			this.#status = status;
			if ((status.state === "failed" || status.state === "idle") && this.#upstream.pid !== undefined) {
				// Preserve the host's error for requests on the old child, but don't
				// fence new requests to its pid or accept late successes from it.
				this.#upstream = { replacement: true };
				this.#durableStatus = undefined;
			}
			if (status.state === "running" && status.pid !== undefined) {
				const { pid, generation } = status;
				if (
					this.#upstream.pid !== undefined &&
					(this.#upstream.pid !== pid || this.#upstream.generation !== generation)
				) {
					this.#durableStatus = undefined;
					this.#upstream = { pid, generation, replacement: true };
					for (const request of this.#pending.values()) {
						if (request.upstream) request.reject(new McpUpstreamChangedError());
					}
				} else {
					this.#upstream.pid = pid;
					this.#upstream.generation = generation;
				}
			}
			if (status.replacement) this.#upstream.replacement = true;
			this.onStatus?.(status);
			for (const request of this.#pending.values()) request.onStateChanged?.();
			return;
		}
		if (method === MCPNotificationMethods.PROGRESS) {
			routeProgressNotification(method, params, token => this.#pending.get(token)?.onProgress);
			return;
		}
		if (method === CANCELLED_METHOD) {
			// The host's only cancellation: it tore down one of this link's listen streams.
			const requestId = isRecord(params) ? params.requestId : undefined;
			if (isRequestId(requestId)) {
				this.#pending.get(requestId)?.reject(this.#closedError("MCP host ended the subscription"));
			}
			return;
		}
		if (method === MCP_SUBSCRIPTION_ACKNOWLEDGED) {
			const listen = subscriptionIdOf(params);
			if (listen !== undefined) this.#pending.get(listen)?.acknowledged?.();
		}
		this.onNotification?.(method, params);
	}

	/**
	 * Refresh the credentials the attachment of `generation` was refused with
	 * and retarget to them: one recovery for every request refused on the same
	 * credentials. Returns the generation that received the refreshed credentials.
	 */
	#refreshAuth(generation: number): Promise<number | undefined> {
		// These credentials were minted by a recovery that is still under way; minting again would not end.
		if (generation !== this.#generation || generation === this.#recovering) return Promise.resolve(undefined);
		const running = this.#authRefresh;
		if (running?.generation === generation) return running.outcome;
		const spec = this.#spec;
		const outcome = (async () => {
			const refreshed = await this.#refreshedSpec(generation, spec);
			if (!refreshed) return undefined;
			await this.#retarget(refreshed, undefined, true);
			return generation + 1;
		})().finally(() => {
			if (this.#authRefresh?.outcome === outcome) this.#authRefresh = undefined;
		});
		this.#authRefresh = { generation, outcome };
		return outcome;
	}

	/**
	 * Re-probe the server whose modern attachment of `generation` rejected this
	 * revision, and move the link to its handshake-era unit when the probe
	 * confirms one: one recovery for every request rejected on the same
	 * attachment. It belongs to the link, not to a caller, so a request that
	 * gives up meanwhile cannot leave the link detached. Never rejects.
	 */
	#recoverEra(generation: number): Promise<void> {
		const access = this.#access;
		if (!access || generation !== this.#generation) return Promise.resolve();
		const running = this.#eraRecovery;
		if (running?.generation === generation) return running.outcome;
		const spec = this.#spec;
		const outcome = (async () => {
			try {
				const { era } = await access.resolve(spec);
				if (era !== "legacy" || generation !== this.#generation) return;
				await this.#retarget(spec, undefined, false, era);
			} catch (error) {
				// Whoever was rejected still reports the server's own answer.
				logger.debug("MCP era recovery failed", { path: `mcp:${this.#name}`, error });
			}
		})().finally(() => {
			if (this.#eraRecovery?.outcome === outcome) this.#eraRecovery = undefined;
		});
		this.#eraRecovery = { generation, outcome };
		return outcome;
	}

	/**
	 * Start or join work only while this caller has time left. Giving up after
	 * it starts leaves the work running for any other callers.
	 */
	async #awaitShared<T>(
		startOrJoin: () => Promise<T> | T,
		signal: AbortSignal | undefined,
		timeoutMs: number,
		startedAt: number,
		timeoutError = (limitMs: number) => this.#timeoutError(limitMs),
	): Promise<T> {
		if (signal?.aborted) throw abortReason(signal);
		const { promise: gaveUp, reject } = Promise.withResolvers<never>();
		const onAbort = (): void => {
			if (signal) reject(abortReason(signal));
		};
		let timer: NodeJS.Timeout | undefined;
		if (isMCPTimeoutEnabled(timeoutMs)) {
			const remaining = startedAt + timeoutMs - Date.now();
			if (remaining <= 0) throw timeoutError(timeoutMs);
			timer = setTimeout(() => reject(timeoutError(timeoutMs)), remaining);
		}
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			return await Promise.race([startOrJoin(), gaveUp]);
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		}
	}

	async #exchange<T>(
		method: string,
		params: Record<string, unknown> | undefined,
		options: MCPRequestOptions | undefined,
		deadline: MCPRequestDeadline,
		ran?: { generation: number },
		owned?: OwnToolDispatch,
	): Promise<T> {
		const signal = options?.signal;
		const startedAt = Date.now();
		const startedMonotonic = performance.now();
		const toolName = method === "tools/call" && typeof params?.name === "string" ? params.name : undefined;
		// A tool call on a detached link fails now, even if the link is recovering for later calls.
		if (toolName === undefined) {
			while (!owned && this.#retaking) await this.#awaitShared(() => this.#retaking, signal, deadline.timeoutMs, startedAt);
		}
		const attached = owned?.attached ?? this.#attached;
		if (!attached) {
			if (toolName === undefined) throw this.#notConnected();
			throw new MCPTransportError({
				transport: this.#kind,
				stage: "connect",
				failure: "closed",
				message: `MCP ${this.#name}/${toolName} was not sent (connection: ${this.connectionState})`,
				retryable: false,
			});
		}
		if (signal?.aborted) throw abortReason(signal);
		const upstream = method === LISTEN_METHOD ? undefined : this.#upstream;

		const id = ++this.#lastId;
		const generation = this.#generation;
		if (ran) ran.generation = generation;
		const progressSink = options?.onProgress;
		let line: string;
		let serializedParams: { arguments?: unknown } | undefined;
		try {
			const wireParams = withRequestMeta(
				progressSink ? withProgressToken(params, id) : params,
				options?.capabilities,
			);
			if (owned && isRecord(wireParams._meta)) {
				wireParams._meta[OmpMeta.ownToolLease] = owned.expect;
				wireParams._meta[OmpMeta.childPid] = owned.expect.childPid;
			} else if (method === "tools/call" && upstream?.pid !== undefined && isRecord(wireParams._meta)) {
				wireParams._meta[OmpMeta.childPid] = upstream.pid;
				if (upstream.generation !== undefined) wireParams._meta[OmpMeta.childGeneration] = upstream.generation;
			}
			line = encodeJsonLine({
				jsonrpc: "2.0",
				id,
				method,
				params: wireParams,
			});
			if (owned) {
				const wire: unknown = JSON.parse(line);
				if (!isRecord(wire) || !isRecord(wire.params)) throw new Error("Missing guarded MCP request parameters");
				serializedParams = wire.params;
			}
		} catch (error) {
			// Nothing was sent and sending it again cannot go better.
			throw new MCPTransportError({
				transport: this.#kind,
				stage: "send",
				failure: "unknown",
				message: `MCP request could not be serialized: ${error instanceof Error ? error.message : String(error)}`,
				retryable: false,
				cause: error,
			});
		}

		const { promise, resolve, reject } = Promise.withResolvers<T>();
		let timer: NodeJS.Timeout | undefined;
		let expiresAt = Number.POSITIVE_INFINITY;
		let settled = false;
		let sent = false;

		const settle = (error?: Error, value?: unknown): boolean => {
			if (settled) return false;
			settled = true;
			clearTimeout(timer);
			timer = undefined;
			signal?.removeEventListener("abort", onAbort);
			this.#pending.delete(id);
			if (error) reject(error);
			else resolve(value as T);
			return true;
		};

		const sendCancellation = (reason: string): void => {
			if (this.#attached !== attached) return;
			// Still waiting for the tunnel: withdraw it, so the host never runs what its caller gave up on.
			const queued = attached.backlog.findIndex(entry => entry.id === id);
			if (queued !== -1) {
				attached.backlog.splice(queued, 1);
				return;
			}
			if (!sent) return;
			this.#writeLine(
				attached,
				encodeJsonLine({ jsonrpc: "2.0", method: CANCELLED_METHOD, params: { requestId: id, reason } }),
			);
		};

		const onAbort = (): void => {
			if (signal && settle(abortReason(signal))) sendCancellation("Request cancelled by the client");
		};

		const sendFailed = (error: unknown): void => {
			settle(
				new MCPTransportError({
					transport: this.#kind,
					stage: "send",
					failure: "closed",
					message: `MCP host tunnel rejected the request: ${error instanceof Error ? error.message : String(error)}`,
					retryable: true,
					cause: error,
				}),
			);
		};

		const limit = Math.min(deadline.timeoutMs, deadline.maxTotalMs);
		const sendBy = isMCPTimeoutEnabled(deadline.timeoutMs) ? startedMonotonic + limit : Infinity;
		const guard: GuardedSend = {
			authorize: owned && (async () => {
				// Release the drain if this request is cancelled or reaches its deadline during approval.
				const refused = await Promise.race([
					owned.authorize(serializedParams?.arguments),
					promise.then(() => "cancelled" as const, () => "cancelled" as const),
				]);
				if (!refused) return true;
				settle(new OwnToolRefused(refused));
				return false;
			}),
			beforeSend: () => {
				if (settled) return false;
				if (upstream && upstream !== this.#upstream) {
					settle(new McpUpstreamChangedError());
					return false;
				}
				try {
					if (options?.beforeSend?.() === false || performance.now() >= sendBy) {
						settle(this.#timeoutError(limit, toolName, false));
						return false;
					}
				} catch (error) {
					settle(error instanceof Error ? error : new Error(String(error)));
					return false;
				}
				if (owned) {
					const refused = owned.check() ?? (this.#attached !== attached ? "lease-changed" : undefined);
					if (refused) {
						settle(new OwnToolRefused(refused));
						return false;
					}
				}
				sent = true;
				options?.onRequestSent?.();
				return true;
			},
			sendFailed,
		};

		// Progress restarts the deadline, never past the request's hard cap.
		const armTimer = (): void => {
			const now = Date.now();
			const delay = Math.min(deadline.timeoutMs, startedAt + deadline.maxTotalMs - now);
			expiresAt = now + delay;
			const limit = delay < deadline.timeoutMs ? deadline.maxTotalMs : deadline.timeoutMs;
			clearTimeout(timer);
			const expire = () => {
				if (settle(this.#timeoutError(limit, toolName, sent))) sendCancellation(`Request timed out after ${limit}ms`);
			};
			if (delay <= 0) expire();
			else timer = setTimeout(expire, delay);
			if (!settled) options?.onRequestTiming?.(id, expiresAt);
		};

		this.#pending.set(id, {
			method,
			upstream,
			onStateChanged: options?.onRequestTiming && (() => options.onRequestTiming?.(id, expiresAt)),
			onProgress: progressSink
				? progress => {
						if (upstream && upstream !== this.#upstream) return;
						if (timer) armTimer();
						if (!settled) progressSink(progress);
					}
				: undefined,
			// Until acknowledged a listen is a request like any other; afterwards it is a stream one side ends.
			acknowledged:
				method === LISTEN_METHOD
					? () => {
							clearTimeout(timer);
							timer = undefined;
						}
					: undefined,
			resolve: value => {
				if (upstream && upstream !== this.#upstream) {
					settle(new McpUpstreamChangedError());
				} else if (settle(undefined, value)) {
					options?.onRequestReply?.();
				}
			},
			reject: error => {
				settle(error);
			},
		});
		if (isMCPTimeoutEnabled(deadline.timeoutMs)) armTimer();
		if (settled) return promise;
		signal?.addEventListener("abort", onAbort, { once: true });

		try {
			options?.onRequestId?.(id);
			if (this.#attached !== attached || (upstream && upstream !== this.#upstream)) {
				settle(new McpUpstreamChangedError());
				return promise;
			}
			this.#writeLine(attached, line, id, guard);
		} catch (error) {
			sendFailed(error);
		}

		try {
			return await promise;
		} catch (error) {
			if (
				owned ||
				attached.era !== "modern" ||
				!(error instanceof MCPTransportError) ||
				error.rpc?.code !== MCPErrorCode.UnsupportedProtocolVersion
			) {
				throw error;
			}
			// The request is not replayed: its caller waits only so that its next one finds the link moved.
			const recovery = this.#recoverEra(generation);
			const remaining = expiresAt - Date.now();
			if (remaining > 0) {
				try {
					await this.#awaitShared(() => recovery, signal, Number.isFinite(remaining) ? remaining : 0, Date.now());
				} catch {
					// Out of time: the server's own answer below is still what this request came to.
				}
			}
			if (signal?.aborted) throw abortReason(signal);
			throw error;
		}
	}
}
