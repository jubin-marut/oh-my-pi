/**
 * Where a session finds its MCP host: the daemon's `mcp` module when sharing
 * is on and a daemon with that module answers, else the host inside this
 * process.
 */
import { logger } from "@oh-my-pi/pi-utils";
import { canonicalProjectDir, daemonClient, DaemonModuleProtocolMismatchError } from "../../daemon/client";
import { type DaemonClient, GLOBAL_SCOPE, projectScope } from "../../daemon/protocol";
import { createMCPJsonRpcError } from "../errors";
import {
	decodeHostError,
	MCP_MODULE_KIND,
	MCP_MODULE_VERSION,
	MCP_RESOLVE_METHOD,
	type McpAttachment,
	type McpAttachRequest,
	type McpHostAccess,
	type McpResolveReply,
	type McpResolveResult,
	type McpServerSpec,
	type McpUnitParams,
	mcpUnitKey,
	mcpUnitPolicy,
} from "./contract";
import { localMcpHost } from "./local";

// The newest hold decides; with none sharing is off, so embedders and tests
// that build an MCP manager directly never touch the daemon.
interface SharedMcpHold {
	enabled: boolean;
}
const sharedMcpHolds: SharedMcpHold[] = [];

/** Hold daemon-shared MCP at `enabled` until released; `set` follows later setting changes. */
export function holdSharedMcp(enabled: boolean): { set(enabled: boolean): void; release(): void } {
	const hold: SharedMcpHold = { enabled };
	sharedMcpHolds.push(hold);
	return {
		set(next) {
			hold.enabled = next;
		},
		release() {
			const index = sharedMcpHolds.indexOf(hold);
			if (index !== -1) sharedMcpHolds.splice(index, 1);
		},
	};
}

const MCP_PROTOCOL = { kind: MCP_MODULE_KIND, version: MCP_MODULE_VERSION };

/** Units in the daemon's `mcp` module, shared with every omp process of this user. */
class DaemonMcpAccess implements McpHostAccess {
	#local: McpHostAccess | undefined;
	readonly #daemon: DaemonClient;

	get shared(): boolean {
		return this.#local === undefined;
	}

	constructor(daemon: DaemonClient) {
		this.#daemon = daemon;
	}

	/** @throws MCPTransportError the probe failed with, rebuilt from the module's reply. */
	async resolve(spec: McpServerSpec, signal?: AbortSignal): Promise<McpResolveResult> {
		if (this.#local) return this.#local.resolve(spec, signal);
		try {
			const { result } = await this.#daemon.request(
				{ op: "call", module: MCP_MODULE_KIND, method: MCP_RESOLVE_METHOD, params: spec },
				signal,
				MCP_PROTOCOL,
			);
			const reply = result as McpResolveReply;
			if ("error" in reply) throw decodeHostError(reply.error) ?? createMCPJsonRpcError("unknown", reply.error);
			return reply;
		} catch (error) {
			if (!(error instanceof DaemonModuleProtocolMismatchError)) throw error;
			this.#local = localMcpHost();
			return this.#local.resolve(spec, signal);
		}
	}

	async attach(request: McpAttachRequest, signal?: AbortSignal): Promise<McpAttachment> {
		if (this.#local) return this.#local.attach(request, signal);
		try {
			return await this.#attach(request, signal);
		} catch (error) {
			if (!(error instanceof DaemonModuleProtocolMismatchError)) throw error;
			// Only the host control path was attempted. No upstream tool was sent.
			this.#local = localMcpHost();
			return this.#local.attach(request, signal);
		}
	}

	async #attach(request: McpAttachRequest, signal: AbortSignal | undefined): Promise<McpAttachment> {
		const { spec, era, name } = request;
		const scope = spec.transport === "stdio" ? projectScope(await canonicalProjectDir(spec.cwd)) : GLOBAL_SCOPE;
		const params: McpUnitParams = { spec, era, name, idleMs: request.idleMs };
		signal?.throwIfAborted();
		// `open` is quick and not abortable: an abandoned answer would leave a lease this process can never drop.
		const opened = await this.#daemon.request(
			{
				op: "open",
				kind: MCP_MODULE_KIND,
				scope,
				key: mcpUnitKey(spec, era, request.instance),
				params,
				policy: mcpUnitPolicy(spec, era, request.idleMs),
				label: `mcp ${name}`,
			},
			undefined,
			MCP_PROTOCOL,
		);
		let lease = opened.lease;
		const release = (): void => {
			if (lease) void this.#daemon.request({ op: "release", lease }, undefined, MCP_PROTOCOL).catch(() => {});
			lease = undefined;
		};
		try {
			signal?.throwIfAborted();
			const tunnel = await this.#daemon.attach(opened.unit.id, lease, signal, MCP_PROTOCOL);
			return {
				tunnel,
				release,
				ownLease: async guarded => {
					const leaseId = lease;
					if (!leaseId || spec.transport !== "stdio") return;
					try {
						const current = await this.#daemon.request({ op: "mcp-own-lease", lease: leaseId }, undefined, MCP_PROTOCOL);
						if (guarded && !current.guardedCalls) return;
						return lease === leaseId && current.lease?.tunnelBound === true ? current.lease : undefined;
					} catch {
						// Older daemons have no owner inspection; a count cannot replace it.
						return;
					}
				},
			};
		} catch (error) {
			release();
			throw error;
		}
	}

	onReconnect(sink: () => void): () => void {
		return this.#daemon.onReconnect(() => {
			if (!this.#local) sink();
		});
	}
}

/**
 * The host this process's MCP links attach to right now. Never fails: any
 * problem reaching a daemon that serves MCP means the in-process host.
 */
export async function mcpHostAccess(): Promise<McpHostAccess> {
	if (sharedMcpHolds.at(-1)?.enabled) {
		try {
			const daemon = await daemonClient();
			const advertised = daemon.welcome.caps?.[MCP_MODULE_KIND];
			if (advertised === MCP_MODULE_VERSION) return new DaemonMcpAccess(daemon);
			logger.debug("Daemon MCP protocol does not match; hosting MCP servers in-process", {
				advertised,
				expected: MCP_MODULE_VERSION,
			});
		} catch (error) {
			logger.debug("Daemon unavailable; hosting MCP servers in-process", { error: String(error) });
		}
	}
	return localMcpHost();
}
