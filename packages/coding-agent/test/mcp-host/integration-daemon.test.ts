/**
 * End to end through the daemon `mcp` module: `MCPManager` → `HostLink` →
 * a real daemon in a private runtime dir → real fixture server processes. The
 * servers are units on the daemon board, one modern server serves sessions of
 * separate OS processes, and nothing outlives the sessions that used it.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { IpcConnection, IpcServer } from "@oh-my-pi/pi-natives";
import { isRecord } from "@oh-my-pi/pi-utils";
import { daemonBuildId } from "@oh-my-pi/pi-coding-agent/daemon/build";
import { daemonClient, probeDaemon } from "@oh-my-pi/pi-coding-agent/daemon/client";
import { daemonEndpoint, daemonTokenPath } from "@oh-my-pi/pi-coding-agent/daemon/paths";
import {
	DAEMON_PROTOCOL_VERSION,
	type DaemonOp,
	GLOBAL_SCOPE,
	type UnitSnapshot,
} from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { holdSharedMcp, mcpHostAccess } from "@oh-my-pi/pi-coding-agent/mcp/host/access";
import {
	encodeJsonLine,
	JsonLineDecoder,
	MCP_HOST_ERROR_CODE,
	MCP_MODULE_KIND,
	type McpHostAccess,
} from "@oh-my-pi/pi-coding-agent/mcp/host/contract";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { HostLink } from "@oh-my-pi/pi-coding-agent/mcp/link";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { analyzeAuthError } from "@oh-my-pi/pi-coding-agent/mcp/oauth-discovery";
import { MCPErrorCode, MCP_LEGACY_PROTOCOL_VERSION, MCP_PROTOCOL_VERSION } from "@oh-my-pi/pi-coding-agent/mcp/protocol";
import type { MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import type { JsonRpcError, MCPServerConfig, MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { IsolatedDaemon, isAlive, waitFor } from "../fixtures/daemon-harness";
import { rejectionOf } from "../helpers/rejection";
import { TOOL_NAME as LEGACY_TOOL, TOOL_RESULT as LEGACY_RESULT } from "../fixtures/instructions-mcp";

const MODERN_FIXTURE = path.join(import.meta.dir, "..", "fixtures", "modern-mcp.ts");
const LEGACY_FIXTURE = path.join(import.meta.dir, "..", "fixtures", "instructions-mcp.ts");
const SRC = path.join(import.meta.dir, "..", "..", "src");
const MODERN = "modern";
const LEGACY = "legacy";
const DAEMON_TEST_TIMEOUT_MS = 60_000;
const WAIT_MS = 15_000;
/** Linger of the unleased modern unit: long enough to observe it running, short enough to wait out. */
const IDLE_MS = 1_500;

const noop = () => {};
const noCtx = {} as Parameters<MCPTool["execute"]>[3];

const CONFIGS: Record<string, MCPStdioServerConfig> = {
	[MODERN]: { type: "stdio", command: process.execPath, args: [MODERN_FIXTURE], extensionCallable: ["whoami"] },
	[LEGACY]: { type: "stdio", command: process.execPath, args: [LEGACY_FIXTURE] },
};

const V1_DAEMON_SCRIPT = `
import { mcpModule } from ${JSON.stringify(path.join(SRC, "daemon", "modules", "mcp.ts"))};
import { startDaemonFromEnvironment } from ${JSON.stringify(path.join(SRC, "daemon", "server.ts"))};
mcpModule.version = 1;
mcpModule.call = mcpModule.open = () => { throw new Error("MCP client must not attach across module versions"); };
await startDaemonFromEnvironment();
`;

// Shipped 0661ae28 host/contract.ts validator and decoder. The v1 link
// surfaces non-envelope errors as ordinary upstream JSON-RPC errors.
const V1HostError = type({
	transport: "'http' | 'stdio' | 'unknown'",
	stage: "'connect' | 'send' | 'receive' | 'decode' | 'protocol'",
	failure:
		"'connect' | 'timeout' | 'eof' | 'reset' | 'malformed_response' | 'json_rpc' | 'http_status' | 'closed' | 'unknown'",
	retryable: "boolean",
	"code?": "string | number",
	"data?": "string",
	"traceId?": "string",
	"exit?": { "code?": "number", "signal?": "number", stderr: "string" },
});

function decodeV1HostError(error: JsonRpcError) {
	if (error.code !== 1001) return undefined;
	const data = V1HostError(error.data);
	if (data instanceof type.errors) return undefined;
	return {
		transport: data.transport,
		stage: data.stage,
		failure: data.failure,
		message: error.message,
		retryable: data.retryable,
		code: data.code,
		data: data.data,
		traceId: data.traceId,
	};
}

// For the two response types in this fixture, produce the v1 local host
// wire: HTTP refusal with the real challenge suffix, or the upstream RPC root.
async function v1LocalRequest(url: string, method: string, token?: string, scenario?: number) {
	const response = await fetch(url, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...(token ? { Authorization: token } : {}) },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { arguments: { scenario } } }),
	});
	const text = await response.text();
	if (response.ok) return { result: JSON.parse(text).result };
	const status = response.status;
	if (status !== 401 && status !== 403) return { wire: JSON.parse(text).error as JsonRpcError };
	const challenge = response.headers.get("WWW-Authenticate");
	return {
		wire: {
			code: 1001,
			message: `HTTP ${status}: ${text}${challenge ? ` [WWW-Authenticate: ${challenge}]` : ""}`,
			data: {
				transport: "http", stage: "receive", failure: "http_status", retryable: false,
				code: status, traceId: response.headers.get("x-request-id"),
			},
		} satisfies JsonRpcError,
	};
}

/**
 * A session in an OS process of its own: attaches to the modern server through
 * the daemon, prints the pid `whoami` reported, and stays attached until its
 * stdin closes.
 */
const PEER_SCRIPT = `
import { daemonClient } from ${JSON.stringify(path.join(SRC, "daemon", "client.ts"))};
import { holdSharedMcp } from ${JSON.stringify(path.join(SRC, "mcp", "host", "access.ts"))};
import { MCPManager } from ${JSON.stringify(path.join(SRC, "mcp", "manager.ts"))};

const [cwd, idleMs, configs, foreignLeaseId] = JSON.parse(process.argv[2]);
const shared = holdSharedMcp(true);
const manager = new MCPManager(cwd, undefined, idleMs);
await manager.connectServers(configs, {});
const tool = manager.getTools().find(tool => tool.mcpToolName === "whoami");
if (!tool) throw new Error("whoami is not registered");
const result = await tool.execute("peer-call", {}, () => {}, {});
const { pid } = JSON.parse(result.content[0].text);
const own = await manager.ownLease(${JSON.stringify(MODERN)});
const control = await daemonClient();
const foreign = await control.request({ op: "mcp-own-lease", lease: foreignLeaseId });
console.log(JSON.stringify({ pid, own, foreign }));
for await (const _ of Bun.stdin.stream()) {
	control.close(); // The raw MCP tunnel is independent and stays open until stdin ends.
}
await manager.disconnectAll();
shared.release();
process.exit(0);
`;

/** V1 clients read only code/message/data on a response error and ignore wire additions. */
function observeWireErrors(
	host: McpHostAccess,
	oldFormat: boolean,
	observed: Record<string, unknown>[],
): McpHostAccess {
	return {
		shared: host.shared,
		resolve: (spec, signal) => host.resolve(spec, signal),
		onReconnect: sink => host.onReconnect(sink),
		async attach(request, signal) {
			const attachment = await host.attach(request, signal);
			const tunnel = attachment.tunnel;
			const decoder = new JsonLineDecoder();
			const encoder = new TextEncoder();
			return {
				...attachment,
				tunnel: {
					send: data => tunnel.send(data),
					drained: () => tunnel.drained(),
					close: () => tunnel.close(),
					start(onData, onClose) {
						tunnel.start(chunk => {
							for (const line of decoder.push(chunk)) {
								const message = JSON.parse(line);
								if (isRecord(message.error)) {
									observed.push(message.error);
									if (oldFormat) {
										const { code, message: text, data } = message.error;
										if (code === MCP_HOST_ERROR_CODE && isRecord(data)) {
											const { httpAuth: _ignored, ...v1Data } = data;
											message.error = { code, message: text, data: v1Data };
										} else {
											message.error = { code, message: text, data };
										}
									}
								}
								onData(encoder.encode(encodeJsonLine(message)));
							}
						}, onClose);
					},
				},
			};
		},
	};
}

describe.skipIf(process.platform === "win32")("MCP through the daemon", () => {
	let harness: IsolatedDaemon;
	let shared: { release(): void };
	let manager: MCPManager;
	let callSeq = 0;
	const children: Bun.Subprocess[] = [];

	beforeEach(async () => {
		harness = await IsolatedDaemon.create();
		shared = holdSharedMcp(true);
		manager = new MCPManager(harness.dir, undefined, IDLE_MS);
	});

	afterEach(async () => {
		for (const child of children.splice(0)) child.kill("SIGKILL");
		await manager.disconnectAll();
		shared.release();
		await disposeLocalMcpHost();
		await harness.dispose();
	});

	async function connect(): Promise<void> {
		harness.track((await daemonClient()).welcome.daemon.pid);
		await manager.connectServers(CONFIGS, {});
		expect((await manager.waitForStartup(0)).connected.sort()).toEqual([LEGACY, MODERN]);
	}

	async function call(server: string, toolName: string): Promise<string> {
		const tool = manager.getTools().find(tool => tool.mcpServerName === server && tool.mcpToolName === toolName);
		if (!tool) throw new Error(`${server} has no tool ${toolName}`);
		const result = await tool.execute(`call-${++callSeq}`, {}, noop, noCtx);
		const first = result.content[0];
		if (first?.type !== "text") throw new Error(`${toolName} returned no text`);
		expect(result.details?.isError).toBeFalsy();
		return first.text;
	}

	async function whoami(): Promise<number> {
		const { pid } = JSON.parse(await call(MODERN, "whoami")) as { pid: number };
		harness.track(pid);
		return pid;
	}

	/** Runs the handshake-era tool; returns the pid of the process the daemon started for this session. */
	async function legacyPid(): Promise<number> {
		expect(await call(LEGACY, LEGACY_TOOL)).toBe(LEGACY_RESULT);
		const pid = await waitFor(
			() => {
				const runtime = manager.getServerRuntime(LEGACY);
				return runtime?.state === "running" ? runtime.pid : undefined;
			},
			"handshake-era server running",
			WAIT_MS,
		);
		harness.track(pid);
		return pid;
	}

	async function mcpUnits(): Promise<UnitSnapshot[]> {
		const client = await daemonClient();
		const { units } = await client.request({ op: "list", kind: MCP_MODULE_KIND });
		for (const unit of units) harness.track(...unit.pids);
		return units;
	}

	it("preserves upstream JSON-RPC roots and recovery while v2 clients receive HTTP challenge metadata", async () => {
		const authServer = "https://issuer.example.test";
		const scoped = 'Bearer error="insufficient_scope", scope="fixture.write"';
		const unscoped = 'Bearer error="invalid_token"';
		const statuses = [
			{ id: "unauthorized", status: 401, challenge: unscoped },
			{ id: "scoped", status: 403, challenge: scoped },
			{ id: "unscoped", status: 403, challenge: unscoped },
			{ id: "limited", status: 429, challenge: scoped },
			{ id: "failed", status: 500, challenge: scoped },
		];
		const versionError = {
			code: MCPErrorCode.UnsupportedProtocolVersion,
			message: "Use the legacy protocol",
			data: { supported: [MCP_LEGACY_PROTOCOL_VERSION] },
		};
		const rpcError = { code: -32042, message: "Upstream error", data: { request_id: "fixture-request" } };
		const calls: string[] = [];
		let legacyOnly = false;
		const remote = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (request.method === "DELETE") return new Response(null, { status: 204 });
				if (request.method !== "POST") return new Response(null, { status: 405 });
				const body = await request.json() as { id?: number; method: string; params?: { arguments?: { scenario?: string } } };
				const respond = (payload: object, init?: ResponseInit) =>
					Response.json({ jsonrpc: "2.0", id: body.id, ...payload }, init);
				switch (body.method) {
					case "server/discover":
						return legacyOnly
							? respond({ error: versionError }, { status: 400 })
							: respond({ result: { resultType: "complete", supportedVersions: [MCP_PROTOCOL_VERSION], capabilities: { tools: {} } } });
					case "tools/list":
						return respond({ result: { tools: [{ name: "fixture" }] } });
					case "initialize":
						return respond({ result: { protocolVersion: MCP_LEGACY_PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } } });
					case "notifications/initialized":
						return new Response(null, { status: 202 });
					case "tools/call": {
						const scenario = body.params?.arguments?.scenario;
						calls.push(scenario ?? "missing");
						if (scenario === "legacy" && request.headers.get("Mcp-Protocol-Version") === MCP_LEGACY_PROTOCOL_VERSION) {
							return respond({ result: { content: [{ type: "text", text: "recovered" }] } });
						}
						if (scenario === "recover") {
							legacyOnly = true;
							return respond({ error: versionError }, { status: 400, headers: { "WWW-Authenticate": unscoped } });
						}
						const entry = statuses.find(status => status.id === scenario);
						if (!entry) throw new Error("Unknown fixture scenario");
						return respond({ error: rpcError }, {
							status: entry.status,
							headers: { "WWW-Authenticate": entry.challenge, "Mcp-Auth-Server": authServer, "X-Request-Id": "fixture-wire" },
						});
					}
					default:
						throw new Error(`Unexpected fixture method ${body.method}`);
				}
			},
		});
		const links: HostLink[] = [];
		try {
			harness.track((await daemonClient()).welcome.daemon.pid);
			const host = await mcpHostAccess();
			expect(host.shared).toBe(true);
			const toolCall = (link: HostLink, scenario: string) =>
				link.request("tools/call", { name: "fixture", arguments: { scenario } });
			for (const oldFormat of [false, true]) {
				const observed: Record<string, unknown>[] = [];
				const link = new HostLink({
					name: "wire-compatibility",
					instance: oldFormat ? "v1" : "current",
					spec: { transport: "http", url: `http://127.0.0.1:${remote.port}/mcp`, headers: {}, timeoutMs: 5_000 },
					roots: () => [],
					idleMs: 0,
					access: observeWireErrors(host, oldFormat, observed),
				});
				links.push(link);
				await link.connect();
				for (const { id, status, challenge } of statuses) {
					const failure = await rejectionOf(toolCall(link, id));
					const refused = status === 401 || status === 403;
					// V1 has always reserved the envelope for explicit HTTP auth
					// refusals, even when their body happens to be JSON-RPC.
					// Decode the captured v2 frame verbatim for comparison only:
					// negotiated transport never hands this frame to a v1 client.
					expect(observed.at(-1)?.code).toBe(refused ? MCP_HOST_ERROR_CODE : rpcError.code);
					const exact = observed.at(-1) as unknown as JsonRpcError;
					const shipped = decodeV1HostError(exact);
					if (!refused) expect(shipped).toBeUndefined();
					else expect(shipped).toMatchObject({ failure: "http_status", code: status, traceId: "fixture-wire" });
					expect(failure).toMatchObject(refused
						? { failure: "http_status", code: status }
						: { failure: "json_rpc", rpc: rpcError });
					if (!oldFormat) {
						expect(failure).toMatchObject({
							traceId: "fixture-wire",
							httpAuth: { wwwAuthenticate: challenge, mcpAuthServer: authServer },
						});
					}
				}
				if (oldFormat) {
					await expect(toolCall(link, "recover")).rejects.toMatchObject({ rpc: versionError });
					expect(observed.at(-1)?.code).toBe(versionError.code);
					expect(await toolCall(link, "legacy")).toMatchObject({ content: [{ text: "recovered" }] });
				}
				await link.close();
			}
			expect(calls).toEqual([...statuses, ...statuses].map(status => status.id).concat("recover", "legacy"));
		} finally {
			for (const link of links) await link.close();
			await remote.stop(true);
		}
	}, DAEMON_TEST_TIMEOUT_MS);

	it("blocks a stale v1 connection from opening, probing, or attaching to a v2 daemon after reconnect", async () => {
		const daemon = await daemonClient();
		harness.track(daemon.welcome.daemon.pid);
		const params = {
			spec: { transport: "http", url: "http://127.0.0.1:1/mcp", headers: {}, timeoutMs: 5 },
			era: "modern",
			name: "stale-client",
			idleMs: 0,
		};
		const open = { kind: MCP_MODULE_KIND, scope: GLOBAL_SCOPE, key: "stale-client", params };
		const { unit, lease } = await daemon.open(open);
		const conn = await IpcConnection.connect(daemonEndpoint(), { framing: "lines", timeoutMs: 1_000 });
		let pending = Promise.withResolvers<unknown>();
		conn.start(
			line => pending.resolve(JSON.parse(line)),
			() => pending.reject(new Error("test daemon closed the v1 connection")),
		);
		try {
			const token = (await Bun.file(daemonTokenPath()).text()).trim();
			conn.send(JSON.stringify({
				v: DAEMON_PROTOCOL_VERSION, token, client: { pid: process.pid, build: "v1", exe: [] },
			}));
			expect(await pending.promise).toMatchObject({ caps: { mcp: 2 } });
			const requests: DaemonOp[] = [
				{ op: "call", module: MCP_MODULE_KIND, method: "resolve", params: params.spec },
				{ op: "open", ...open },
				{ op: "attach", unit: unit.id, channel: lease },
			];
			for (const request of requests) {
				pending = Promise.withResolvers<unknown>();
				conn.send(JSON.stringify({ id: request.op, ...request }));
				expect(await pending.promise).toEqual({
					id: request.op, ok: false, error: "MCP module protocol 2 required",
				});
			}
			expect(await mcpUnits()).toMatchObject([{ id: unit.id, leases: 1 }]);
		} finally {
			conn.destroy();
			if (lease) await daemon.release(lease);
		}
	}, 3_000);

	it.each([
		{ takeover: "call retry", caps: 1, compatible: ["call"] },
		{ takeover: "call retry", caps: null, compatible: ["call"] },
		{ takeover: "open retry", caps: 42, compatible: ["call", "open"] },
		{ takeover: "tunnel handshake", caps: 1, compatible: ["call", "open"] },
		{ takeover: "tunnel handshake", caps: null, compatible: ["call", "open"] },
		{ takeover: "initial welcome", caps: null, compatible: [] },
	])("rejects incompatible MCP cap $caps during $takeover and uses the local host", async ({ takeover, caps, compatible }) => {
		let advertisedVersion: number | null = takeover === "initial welcome" ? caps : 2;
		const connections = new Set<IpcConnection>();
		const incompatibleRequests: string[] = [];
		const compatibleRequests: string[] = [];
		const broker = await IpcServer.listen(daemonEndpoint(), { framing: "lines" }, conn => {
			connections.add(conn);
			let version: number | null | undefined;
			conn.start(
				line => {
					if (version === undefined) {
						version = advertisedVersion;
						conn.send(JSON.stringify({
							v: DAEMON_PROTOCOL_VERSION,
							daemon: { pid: process.pid, build: daemonBuildId(), startedAt: version ?? 0 },
							...(version === null ? {} : { caps: { mcp: version } }),
						}));
						return;
					}
					const { id, op } = JSON.parse(line) as { id: string; op: string };
					if (op !== "call" && op !== "open" && op !== "attach") {
						conn.send(JSON.stringify({ id, ok: true, result: {} }));
						return;
					}
					if (version !== 2) {
						incompatibleRequests.push(op);
						conn.send(JSON.stringify({ id, ok: false, error: "unexpected MCP frame on incompatible daemon" }));
						return;
					}
					compatibleRequests.push(op);
					if (takeover === `${op} retry`) {
						advertisedVersion = caps;
						conn.send(JSON.stringify({ id, ok: false, error: "Daemon is restarting" }));
						conn.end();
					} else if (op === "call") {
						conn.send(JSON.stringify({ id, ok: true, result: { result: { era: "modern" } } }));
					} else if (op === "open") {
						// The successor now owns the raw tunnel endpoint; the original
						// control socket's earlier welcome is still v2.
						advertisedVersion = caps;
						conn.send(JSON.stringify({ id, ok: true, result: { unit: { id: "old-unit" }, lease: "old-lease" } }));
					}
				},
				() => connections.delete(conn),
			);
		});
		const token = "Bearer fixture-takeover";
		const toolCredentials: Array<string | null> = [];
		const remote = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (request.method !== "POST") return new Response(null, { status: 405 });
				const { id, method } = (await request.json()) as { id?: number; method: string };
				if (id === undefined) return new Response(null, { status: 202 });
				if (method === "server/discover") {
					return Response.json({
						jsonrpc: "2.0",
						id,
						result: { resultType: "complete", supportedVersions: [MCP_PROTOCOL_VERSION], capabilities: { tools: {} } },
					});
				}
				if (method === "tools/call") toolCredentials.push(request.headers.get("Authorization"));
				return Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "local" }] } });
			},
		});
		let link: HostLink | undefined;
		try {
			const access = await mcpHostAccess();
			expect(access.shared).toBe(takeover !== "initial welcome");
			link = new HostLink({
				name: "takeover",
				instance: "takeover",
				access,
				roots: () => [],
				idleMs: 0,
				spec: {
					transport: "http",
					url: `http://127.0.0.1:${remote.port}/mcp`,
					headers: { Authorization: token },
					timeoutMs: 1_000,
				},
			});
			await link.connect();
			expect(await link.request("tools/call", { name: "fixture", arguments: {} })).toEqual({
				content: [{ type: "text", text: "local" }],
			});
			expect(toolCredentials).toEqual([token]);
			expect(incompatibleRequests).toEqual([]);
			expect<readonly string[]>(compatibleRequests).toEqual(compatible);
		} finally {
			await link?.close();
			await broker.close();
			for (const conn of connections) conn.destroy();
			await remote.stop(true);
		}
	}, 5_000);

	it.each(["v1 client and v2 daemon", "v2 client and v1 daemon"])(
		"keeps OAuth discovery and step-up local for a %s",
		async pairing => {
			const v1Client = pairing.startsWith("v1");
			if (!v1Client) {
				children.push(Bun.spawn([process.execPath, "-e", V1_DAEMON_SCRIPT], { env: process.env }));
				const probe = await waitFor(() => probeDaemon(), "the v1 daemon", 3_000);
				probe.close();
			}
			const daemon = await daemonClient();
			const identity = daemon.welcome.daemon;
			harness.track(identity.pid);
			expect(daemon.welcome.caps.mcp).toBe(v1Client ? 2 : 1);
			if (v1Client) {
				// Exact v1 mcpHostAccess gate, from the shipped 0661ae28.
				expect(daemon.welcome.caps.mcp === 1).toBe(false);
			} else {
				expect((await mcpHostAccess()).shared).toBe(false);
			}

			const scoped = 'Bearer error="insufficient_scope", scope="fixture.write"';
			const calls: Array<{ scenario: number; token: string | null }> = [];
			const paths: string[] = [];
			const remote = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(request) {
					const endpoint = new URL(request.url);
					if (request.method === "GET" && endpoint.pathname === "/nondefault-resource") {
						paths.push(endpoint.pathname);
						return Response.json({ resource: new URL("/mcp", request.url).href });
					}
					if (request.method !== "POST") return new Response(null, { status: 405 });
					const body = (await request.json()) as {
						id: number;
						method: string;
						params?: { arguments?: { scenario?: number } };
					};
					const reply = (payload: object, init?: ResponseInit) =>
						Response.json({ jsonrpc: "2.0", id: body.id, ...payload }, init);
					const token = request.headers.get("Authorization");
					if (body.method === "server/discover") {
						if (!token) {
							return new Response("Unauthorized", {
								status: 401,
								headers: {
									"WWW-Authenticate": `Bearer resource_metadata="${new URL("/nondefault-resource", request.url)}"`,
									"x-request-id": "fixture-discovery",
								},
							});
						}
						return reply({
							result: {
								resultType: "complete",
								supportedVersions: [MCP_PROTOCOL_VERSION],
								capabilities: { tools: {} },
							},
						});
					}
					if (body.method === "tools/list") {
						return reply({
							result: {
								tools: [{
									name: "fixture",
									inputSchema: { type: "object", properties: { scenario: { type: "number" } } },
								}],
							},
						});
					}
					if (body.method !== "tools/call") return new Response(null, { status: 202 });
					const scenario = body.params?.arguments?.scenario ?? 0;
					calls.push({ scenario, token });
					if (token === "Bearer read-write" && scenario === 403) {
						return reply({ result: { content: [{ type: "text", text: "saved" }] } });
					}
					const headers = { "WWW-Authenticate": scoped, "x-request-id": "fixture-call" };
					if (scenario === 403) return new Response("Forbidden", { status: 403, headers });
					return reply(
						{ error: { code: -32042, message: "Not run", data: { reason: "fixture" } } },
						{ status: scenario, headers },
					);
				},
			});
			const url = `http://127.0.0.1:${remote.port}/mcp`;
			const config: MCPServerConfig = { type: "http", url, headers: { Authorization: "Bearer read-only" } };
			const consent: string[] = [];
			const statusCases = [429, 500, 403];
			let metadataUrl: string | undefined;
			try {
				if (v1Client) {
					const { wire } = await v1LocalRequest(url, "server/discover");
					const discovery = decodeV1HostError(wire!);
					expect(discovery).toMatchObject({ code: 401, traceId: "fixture-discovery" });
					// Shipped oauth-discovery.ts reads this from the legacy wire message.
					metadataUrl = discovery?.message.match(/resource_metadata\s*=\s*"([^"]+)"/i)?.[1];
					for (const status of statusCases) {
						const refused = (await v1LocalRequest(url, "tools/call", "Bearer read-only", status)).wire!;
						const diagnostic = decodeV1HostError(refused);
						if (status !== 403) {
							expect(diagnostic).toBeUndefined();
							expect(refused).toEqual({ code: -32042, message: "Not run", data: { reason: "fixture" } });
							continue;
						}
						expect(diagnostic).toMatchObject({ code: 403, traceId: "fixture-call" });
						// Shipped tool-bridge.ts accepts the suffix on an HTTP refusal only.
						const challenge = diagnostic?.message.match(/\[WWW-Authenticate: (.*?)(?:; Mcp-Auth-Server: [^\]]*)?\]$/)?.[1];
						if (diagnostic?.failure === "http_status" && challenge?.includes('error="insufficient_scope"')) {
							consent.push(challenge);
							expect((await v1LocalRequest(url, "tools/call", "Bearer read-write", status)).result)
								.toEqual({ content: [{ type: "text", text: "saved" }] });
						}
					}
				} else {
					const link = new HostLink({
						name: "discovery",
						instance: "discovery",
						roots: () => [],
						idleMs: 0,
						spec: { transport: "http", url, headers: {}, timeoutMs: 1_000 },
					});
					try {
						const error = await rejectionOf(link.connect());
						if (!(error instanceof Error)) throw error;
						metadataUrl = analyzeAuthError(error, url).resourceMetadataUrl;
					} finally {
						await link.close();
					}
					manager.setAuthHandler(async (_name, challenge) => {
						consent.push(...challenge.wwwAuthenticate);
						return { ...config, headers: { Authorization: "Bearer read-write" } };
					});
					await manager.connectServers({ auth: config }, {});
					const tool = manager.getTools().find(candidate => candidate.mcpToolName === "fixture");
					if (!tool) throw new Error("fixture tool not registered");
					for (const status of statusCases) {
						const result = await tool.execute(`call-${status}`, { scenario: status }, noop, noCtx);
						if (status === 403) expect(result.content).toEqual([{ type: "text", text: "saved" }]);
						else expect(result.isError).toBe(true);
					}
				}
				expect(metadataUrl).toBe(`http://127.0.0.1:${remote.port}/nondefault-resource`);
				expect((await fetch(metadataUrl!)).ok).toBe(true);
				expect(paths).toEqual(["/nondefault-resource"]);
				expect(consent).toEqual([scoped]);
				expect(calls).toEqual([
					{ scenario: 429, token: "Bearer read-only" },
					{ scenario: 500, token: "Bearer read-only" },
					{ scenario: 403, token: "Bearer read-only" },
					{ scenario: 403, token: "Bearer read-write" },
				]);
				expect(await mcpUnits()).toEqual([]);
				expect((await daemonClient()).welcome.daemon).toEqual(identity);
			} finally {
				await manager.disconnectAll();
				await remote.stop(true);
			}
		},
		DAEMON_TEST_TIMEOUT_MS,
	);

	it(
		"lists a manager's servers as leased mcp units carrying the server pids",
		async () => {
			await connect();
			const modernPid = await whoami();
			const oldPid = await legacyPid();

			const units = await waitFor(
				async () => {
					const listed = await mcpUnits();
					return listed.some(unit => unit.pids.includes(oldPid)) ? listed : undefined;
				},
				"both server pids on the board",
				WAIT_MS,
			);
			expect(units).toHaveLength(2);
			const modernUnit = units.find(unit => unit.label === `mcp ${MODERN}`);
			const legacyUnit = units.find(unit => unit.label === `mcp ${LEGACY}`);
			expect(modernUnit).toMatchObject({ kind: MCP_MODULE_KIND, state: "ready", leases: 1, pids: [modernPid] });
			expect(legacyUnit).toMatchObject({ kind: MCP_MODULE_KIND, state: "ready", leases: 1, pids: [oldPid] });
			expect(manager.getServerRuntime(MODERN)).toMatchObject({ state: "running", pid: modernPid, links: 1 });
		},
		DAEMON_TEST_TIMEOUT_MS,
	);

	it(
		"real broker reveals each attached session's own lease but no other session's lease",
		async () => {
			await connect();
			const modernPid = await whoami();
			const initial = await manager.ownLease(MODERN);
			if (!initial) throw new Error("the owning manager cannot inspect its stdio lease");
			expect(initial).toMatchObject({ childPid: modernPid, exclusive: true });
			expect(await manager.ownLease("not-mounted")).toBeUndefined();
			const authorization = { isSessionCurrent: () => true, approval: () => "allow" as const };
			const ownedCall = await manager.callOwnTool(MODERN, "whoami", {}, initial, authorization);
			if (!ownedCall.ok) throw new Error(`guarded daemon call refused: ${ownedCall.refused}`);
			const content = ownedCall.result.content[0];
			if (content?.type !== "text") throw new Error("whoami returned no text");
			expect(JSON.parse(content.text)).toMatchObject({ pid: modernPid });
			expect(ownedCall.leaseAfter).toEqual(initial);
			const script = path.join(harness.dir, "peer-session.ts");
			await Bun.write(script, PEER_SCRIPT);

			const child = Bun.spawn(
				[
					process.execPath,
					script,
					JSON.stringify([harness.dir, IDLE_MS, { [MODERN]: CONFIGS[MODERN] }, initial.leaseId]),
				],
				// Explicit: the harness repointed the daemon dir after this process started.
				{ cwd: path.join(SRC, ".."), env: { ...process.env }, stdin: "pipe", stdout: "pipe", stderr: "inherit" },
			);
			children.push(child);
			const reader = child.stdout.getReader();
			const decoder = new TextDecoder();
			let printed = "";
			while (!printed.includes("\n")) {
				const { done, value } = await reader.read();
				if (done) break;
				printed += decoder.decode(value, { stream: true });
			}
			reader.releaseLock();
			const peer = JSON.parse(printed) as {
				pid: number;
				own: { leaseId: string; childPid: number; exclusive: boolean };
				foreign: { lease?: unknown };
			};
			harness.track(peer.pid);

			expect(peer.pid).toBe(modernPid);
			expect(peer.foreign.lease).toBeUndefined();
			expect(peer.own).toMatchObject({ childPid: modernPid, exclusive: false });
			expect(peer.own.leaseId).not.toBe(initial.leaseId);
			const shared = await manager.ownLease(MODERN);
			expect(shared).toMatchObject({ childPid: modernPid, leaseId: initial.leaseId, exclusive: false });
			expect(shared?.custodyRevision).toBeGreaterThan(initial.custodyRevision);
			expect(await manager.callOwnTool(MODERN, "whoami", {}, initial, authorization)).toEqual({
				ok: false,
				refused: "lease-changed",
			});
			// Both sessions are attached right now, and the server did not restart for the second.
			await waitFor(() => manager.getServerRuntime(MODERN)?.links === 2, "two links on the modern unit", WAIT_MS);
			expect(await whoami()).toBe(modernPid);
			child.stdin.write("close-control\n");
			await child.stdin.flush();
			const orphanedPeer = await waitFor(
				async () => {
					const lease = await manager.ownLease(MODERN);
					return lease && shared && lease.custodyRevision > shared.custodyRevision ? lease : undefined;
				},
				"the second pane drops its control connection",
				WAIT_MS,
			);
			expect(manager.getServerRuntime(MODERN)?.links).toBe(2);
			expect(orphanedPeer.exclusive).toBe(false);

			child.stdin.end();
			expect(await child.exited).toBe(0);
			const sole = await waitFor(
				async () => {
					const lease = await manager.ownLease(MODERN);
					return lease?.exclusive ? lease : undefined;
				},
				"first session exclusively leased",
				WAIT_MS,
			);
			expect(sole.leaseId).toBe(initial.leaseId);
			expect(sole.custodyRevision).toBeGreaterThan(initial.custodyRevision);
		},
		DAEMON_TEST_TIMEOUT_MS,
	);

	it(
		"reports the new child pid instead of stale lease data after an MCP restart",
		async () => {
			await connect();
			const oldPid = await legacyPid();
			expect(await manager.ownLease(LEGACY)).toMatchObject({ childPid: oldPid, exclusive: true });
			await manager.reconnectServer(LEGACY, { manual: true });
			const newPid = await legacyPid();
			expect(newPid).not.toBe(oldPid);
			expect(await manager.ownLease(LEGACY)).toMatchObject({ childPid: newPid, exclusive: true });
		},
		DAEMON_TEST_TIMEOUT_MS,
	);

	it(
		"after the manager disconnects the handshake-era process dies at once and the modern one after the idle window",
		async () => {
			await connect();
			const modernPid = await whoami();
			const oldPid = await legacyPid();
			expect(isAlive(modernPid)).toBe(true);
			expect(isAlive(oldPid)).toBe(true);

			await manager.disconnectAll();
			const disconnectedAt = Date.now();

			await waitFor(() => !isAlive(oldPid), "handshake-era server exit", IDLE_MS / 2);
			expect(isAlive(modernPid)).toBe(true);
			await waitFor(() => !isAlive(modernPid), "modern server exit after the idle window", WAIT_MS);
			expect(Date.now() - disconnectedAt).toBeGreaterThanOrEqual(IDLE_MS - 100);
		},
		DAEMON_TEST_TIMEOUT_MS,
	);
});
