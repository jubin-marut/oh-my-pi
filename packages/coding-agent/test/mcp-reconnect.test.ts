import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { buildServerSpec, callTool, connectToServer, listTools } from "@oh-my-pi/pi-coding-agent/mcp/client";
import {
	createMCPJsonRpcError,
	MCPTransportError,
	normalizeMCPTransportError,
} from "@oh-my-pi/pi-coding-agent/mcp/errors";
import { encodeHostError, MCP_HOST_ERROR_CODE, OmpMeta } from "@oh-my-pi/pi-coding-agent/mcp/host/contract";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { HostLink } from "@oh-my-pi/pi-coding-agent/mcp/link";
import { MCP_PROTOCOL_VERSION } from "@oh-my-pi/pi-coding-agent/mcp/protocol";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { MCPReconnect } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import {
	createLegacyMCPToolName,
	createMCPToolName,
	deduplicateMCPToolsByName,
	isRetriableConnectionError,
	MCPTool,
} from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import type { MCPImageContent } from "@oh-my-pi/pi-coding-agent/tools/details/mcp";
import type { MCPServerConnection, MCPToolCallResult, MCPToolDefinition, MCPTransport } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { logger, removeWithRetries } from "@oh-my-pi/pi-utils";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { createTestRegistry, disposeTestSessions } from "./helpers/t-agent-session-7";
import { FakeHost, metaOf, paramsOf, REMOTE_SPEC, settled, unauthorized } from "./mcp-host/link-fake-host";

/** Create a minimal mock transport where `request` is controlled by the caller. */
function mockTransport(requestFn: (...args: Parameters<MCPTransport["request"]>) => Promise<unknown>): MCPTransport {
	return {
		connected: true,
		request: requestFn as MCPTransport["request"],
		async notify() {},
		async close() {},
	};
}

const TOOL_DEF = { name: "do_stuff", inputSchema: { type: "object" as const } };

function toolCallResult(text: string, isError = false): MCPToolCallResult {
	return { content: [{ type: "text", text }], isError };
}

function makeConnection(transport: MCPTransport, name = "test-server"): MCPServerConnection {
	return {
		name,
		config: { type: "stdio" as const, command: "echo" },
		transport,
		serverInfo: { name: "test", version: "1.0" },
		capabilities: { tools: {} },
		tools: [TOOL_DEF],
	};
}

describe("deduplicateMCPToolsByName", () => {
	it("keeps the same collision winner after a reconnect reorders the tool list", () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		try {
			const dotted = { name: "mcp__foo_bar_lookup", mcpServerName: "foo.bar", mcpToolName: "lookup" };
			const underscored = { name: "mcp__foo_bar_lookup", mcpServerName: "foo_bar", mcpToolName: "lookup" };

			const before = deduplicateMCPToolsByName([dotted, underscored]);
			expect(before).toEqual([dotted]);

			// Simulate MCPManager#replaceServerTools on the current winner: its
			// tools are removed and re-appended, reordering it behind the loser.
			// The minted name must not silently switch owners.
			const after = deduplicateMCPToolsByName([underscored, dotted]);
			expect(after).toEqual([dotted]);
		} finally {
			warn.mockRestore();
		}
	});
});

describe("createMCPToolName", () => {
	it("caps overlong names at 64 chars so strict validators accept them (#9130)", () => {
		// chrome-devtools-mcp's performance_analyze_insight minted to 68 chars,
		// which Meta/OpenAI Responses reject with HTTP 400 "name must be at most
		// 64 characters".
		const name = createMCPToolName("chrome-devtools-mcp", "chrome_devtools_performance_analyze_insight");
		expect(name.length).toBeLessThanOrEqual(64);
		expect(name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
		// A readable prefix survives the cap.
		expect(name.startsWith("mcp__chrome_devtools_mcp_")).toBe(true);
	});

	it("keeps digit-bearing servers distinct while providing their old names as aliases", () => {
		expect(createMCPToolName("context7", "query-docs")).toBe("mcp__context7_query_docs");
		expect(createMCPToolName("foo1", "run")).not.toBe(createMCPToolName("foo2", "run"));
		expect(createLegacyMCPToolName("context7", "query-docs")).toBe("mcp__context_query_docs");
		expect(createLegacyMCPToolName("plain", "tool")).toBeUndefined();
	});

	it("exposes the legacy alias on a server's tool, where approval falls back to it", () => {
		const digitTool = { name: "query-docs", inputSchema: { type: "object" as const } };
		const live = new MCPTool(
			makeConnection(
				mockTransport(async () => ({})),
				"context7",
			),
			digitTool,
		);
		expect(live.legacyName).toBe("mcp__context_query_docs");
	});

	it("is deterministic and keeps distinct overlong names distinct", () => {
		const a = createMCPToolName("chrome-devtools-mcp", "chrome_devtools_performance_analyze_insight");
		const b = createMCPToolName("chrome-devtools-mcp", "chrome_devtools_performance_analyze_insight");
		const c = createMCPToolName("chrome-devtools-mcp", "chrome_devtools_performance_analyze_something_else_entirely");
		expect(a).toBe(b);
		expect(a).not.toBe(c);
		expect(c.length).toBeLessThanOrEqual(64);
	});
});

describe("isRetriableConnectionError", () => {
	const retriable = [
		"ECONNREFUSED",
		"ENETUNREACH",
		"EHOSTUNREACH",
	];

	for (const msg of retriable) {
		it(`matches: ${msg}`, () => {
			expect(isRetriableConnectionError(new Error(msg))).toBe(true);
		});
	}

	const nonRetriable = [
		"MCP error -32603: Server still initializing",
		"HTTP 401: Unauthorized",
		"HTTP 403: Forbidden",
		"HTTP 400: Bad Request",
		"ECONNRESET",
		"EPIPE",
		"fetch failed",
		"Transport not connected",
		"network error",
		"HTTP 404: Not Found",
		"HTTP 502: Bad Gateway",
		"HTTP 503: Service Unavailable",
		"Transport closed",
		"Request timeout after 30000ms",
		"SSE response timeout after 30000ms",
		"Tool not found: do_stuff",
	];

	for (const msg of nonRetriable) {
		it(`does not match: ${msg}`, () => {
			expect(isRetriableConnectionError(new Error(msg))).toBe(false);
		});
	}

	it("retries pre-dispatch DNS and socket-open failures identified by code or message", () => {
		const failures = [
			Object.assign(new TypeError("Unable to connect"), { code: "EAI_AGAIN" }),
			Object.assign(new TypeError("Unable to connect"), { code: "FailedToOpenSocket" }),
			new TypeError("getaddrinfo ENOTFOUND example.invalid"),
		];
		for (const failure of failures) {
			const error = normalizeMCPTransportError(failure, { transport: "http", stage: "send" });
			expect(error).toMatchObject({ failure: "connect", retryable: true });
			expect(isRetriableConnectionError(error)).toBe(true);
		}
	});

	it("uses typed transport metadata without retrying ambiguous timeouts", () => {
		expect(
			isRetriableConnectionError(
				new MCPTransportError({
					transport: "http",
					stage: "send",
					failure: "reset",
					message: "Connection reset",
					retryable: true,
				}),
			),
		).toBe(false);
		expect(
			isRetriableConnectionError(
				new MCPTransportError({
					transport: "http",
					stage: "receive",
					failure: "timeout",
					message: "Request timeout",
					retryable: false,
				}),
			),
		).toBe(false);
	});

	it("returns false for non-Error values", () => {
		expect(isRetriableConnectionError("ECONNREFUSED")).toBe(false);
		expect(isRetriableConnectionError(null)).toBe(false);
		expect(isRetriableConnectionError(undefined)).toBe(false);
		expect(isRetriableConnectionError({ message: "ECONNREFUSED" })).toBe(false);
	});
});

describe("MCPTool.execute retry on connection error", () => {
	const noop = () => {};
	const noCtx = {} as Parameters<MCPTool["execute"]>[3];

	it("preserves image blocks returned by MCP tools", async () => {
		const image: MCPImageContent = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" };
		const transport = mockTransport(async () => ({
			content: [{ type: "text", text: "Screenshot captured" }, image],
		}));
		const tool = new MCPTool(makeConnection(transport), TOOL_DEF);

		const result = await tool.execute("call-1", {}, noop, noCtx);

		expect(result.content).toEqual([{ type: "text", text: "Screenshot captured" }, image]);
		expect(result.isError).not.toBe(true);
	});

	it("returns an unknown result without retry even if a transport ignores cancellation", async () => {
		const request = vi.fn(() => Promise.withResolvers<unknown>().promise);
		const reconnect = vi.fn(async () => makeConnection(mockTransport(async () => toolCallResult("duplicated"))));
		const connection = makeConnection(mockTransport(request));
		connection.config.timeout = 20;
		const result = await new MCPTool(connection, TOOL_DEF, reconnect).execute("hang", {}, noop, noCtx);
		expect(result.isError).toBe(true);
		expect(result.content[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining("result unknown: MCP test-server/do_stuff did not answer within 0.02 s (connection: attached)"),
		});
		expect(request).toHaveBeenCalledTimes(1);
		expect(reconnect).not.toHaveBeenCalled();
	});

	it("returns a known success when its catalog observer outlives the tool deadline", async () => {
		vi.useFakeTimers();
		try {
			const connection = makeConnection(mockTransport(async () => toolCallResult("checkpoint applied")));
			connection.config.timeout = 25;
			const refreshStarted = Promise.withResolvers<void>();
			const refreshPending = Promise.withResolvers<void>();
			const tool = new MCPTool(connection, TOOL_DEF, undefined, () => () => {
				refreshStarted.resolve();
				return refreshPending.promise;
			});
			const result = tool.execute("applied", {}, noop, noCtx);
			await refreshStarted.promise;
			vi.advanceTimersByTime(2_000);

			expect(await result).toMatchObject({ content: [{ type: "text", text: "checkpoint applied" }] });
			expect((await result).isError).not.toBe(true);
			refreshPending.resolve();
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps the unknown outcome but redacts credentials and replay keys from MCP errors", async () => {
		const transport = mockTransport(async () => ({
			...toolCallResult(
				`error: checkpoint did not answer (Bearer example-standalone-bearer) | ${JSON.stringify({
					outcome: "unknown",
					idempotency_key: 'text key with "quotes"',
					nested: { retry_token: "nested-value", authorization: "Bearer example-authorization" },
				})}`,
				true,
			),
			structuredContent: { outcome: "unknown", idempotencyKey: "structured-value" },
			_meta: { retryKey: "metadata-value", credentials: { accessToken: "example-access-token" } },
		}));
		const result = await new MCPTool(makeConnection(transport, "durable"), TOOL_DEF).execute("timed-out", {}, noop, noCtx);
		expect(result.content[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining('"outcome":"unknown"'),
		});
		const transcript = JSON.stringify(result);
		for (const privateValue of [
			"text key with", "nested-value", "structured-value", "metadata-value",
			"example-standalone-bearer", "example-authorization", "example-access-token",
		]) {
			expect(transcript).not.toContain(privateValue);
		}
	});

	it("describes a detached call as not sent without suggesting it already ran", async () => {
		const request = vi.fn(async () => toolCallResult("unexpected dispatch"));
		const connection = makeConnection({ ...mockTransport(request), connected: false });
		const result = await new MCPTool(connection, TOOL_DEF).execute("detached", {}, noop, noCtx);
		const content = result.content[0];
		if (content?.type !== "text") throw new Error("Expected a detached-call diagnostic");
		expect(content.text).toContain("MCP test-server/do_stuff was not sent (connection: detached)");
		expect(content.text).not.toContain("may already have run");
		expect(request).not.toHaveBeenCalled();
	});

	it("does not send a detached call if reconnect finishes after the call deadline", async () => {
		vi.useFakeTimers();
		try {
			const request = vi.fn(async () => toolCallResult("unexpected dispatch"));
			const connection = makeConnection({ ...mockTransport(request), connected: false });
			connection.config.timeout = 25;
			const reconnectStarted = Promise.withResolvers<void>();
			const replacement = Promise.withResolvers<MCPServerConnection>();
			const tool = new MCPTool(connection, TOOL_DEF, () => {
				reconnectStarted.resolve();
				return replacement.promise;
			});
			const result = tool.execute("detached", {}, noop, noCtx);
			await reconnectStarted.promise;
			vi.advanceTimersByTime(25);

			const outcome = await result;
			expect(outcome.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("was not sent before") });
			expect(outcome.content[0]).not.toMatchObject({ text: expect.stringContaining("result unknown") });
			replacement.resolve(makeConnection(mockTransport(request)));
			await settled();
			expect(request).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		{ source: "the bracketed wire suffix", realHeader: true },
		{ source: "unframed HTTP body text", realHeader: false },
	])("checks legacy 403 step-up with $source", async ({ realHeader }) => {
		const host = new FakeHost();
		const challenge = 'Bearer error="insufficient_scope", scope="fixture.write", token_url="https://auth.example.test/token"';
		host.answer = (message, tunnel) => {
			if (message.method !== "tools/call") return;
			tunnel.push({
				id: message.id,
				error: {
					code: MCP_HOST_ERROR_CODE,
					message: realHeader
						? `HTTP 403: denied [WWW-Authenticate: ${challenge}]`
						: `HTTP 403: body text quotes WWW-Authenticate: ${challenge}`,
					data: { transport: "http", stage: "receive", failure: "http_status", code: 403, retryable: false },
				},
			});
		};
		const link = new HostLink({
			name: "fixture",
			spec: REMOTE_SPEC,
			instance: "old-daemon",
			roots: () => [],
			idleMs: 1_000,
			access: host,
		});
		try {
			await link.connect();
			const approvedRequest = vi.fn(async () => toolCallResult("applied"));
			const approved = makeConnection(mockTransport(approvedRequest));
			approved.config = { type: "http", url: REMOTE_SPEC.url };
			const reconnect: MCPReconnect = vi.fn(async options => {
				expect(options?.authChallenge).toEqual({ wwwAuthenticate: [challenge] });
				return approved;
			});
			const tool = new MCPTool(makeConnection(link), TOOL_DEF, reconnect);
			const result = await tool.execute("legacy-step-up", {}, noop, noCtx);
			if (realHeader) {
				expect(result.content).toEqual([{ type: "text", text: "applied" }]);
				expect(reconnect).toHaveBeenCalledTimes(1);
				expect(approvedRequest).toHaveBeenCalledTimes(1);
			} else {
				expect(result.isError).toBe(true);
				expect(reconnect).not.toHaveBeenCalled();
				expect(approvedRequest).not.toHaveBeenCalled();
			}
			expect(host.tunnel.sent.filter(message => message.method === "tools/call")).toHaveLength(1);
		} finally {
			await link.close();
		}
	});

	it("refuses a stale page even when the refreshed validation requested no-store", async () => {
		const host = new FakeHost();
		let effects = 0;
		const pages: Array<{ cursor: unknown; cache: unknown }> = [];
		host.answer = (message, tunnel) => {
			if (message.method === "tools/list") {
				const { cursor } = paramsOf(message);
				pages.push({ cursor, cache: metaOf(message)[OmpMeta.cache] });
				tunnel.push({
					id: message.id,
					result: cursor === undefined
						? { tools: [], nextCursor: "next" }
						: { tools: [TOOL_DEF], _meta: { [OmpMeta.stale]: true } },
				});
			} else if (message.method === "tools/call") {
				if (tunnel === host.tunnels[0]) tunnel.push({ id: message.id, error: encodeHostError(unauthorized()) });
				else {
					effects++;
					tunnel.push({ id: message.id, result: toolCallResult("unexpected") });
				}
			}
		};
		const link = new HostLink({ name: "fixture", spec: REMOTE_SPEC, instance: "fixture", roots: () => [], idleMs: 1_000, access: host });
		link.onAuthError = async () => ({ Authorization: "Bearer refreshed" });
		try {
			await link.connect();
			const connection = makeConnection(link);
			connection.config = { type: "http", url: REMOTE_SPEC.url };
			const result = await new MCPTool(connection, TOOL_DEF).execute("stale-refresh", {}, noop, noCtx);
			expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("a live one was required") });
			expect(pages).toEqual([{ cursor: undefined, cache: "no-store" }, { cursor: "next", cache: "no-store" }]);
			expect(effects).toBe(0);
		} finally {
			await link.close();
		}
	});

	it("reuses refreshed connection on later call", async () => {
		let oldCalls = 0;
		let newCalls = 0;
		let reconnects = 0;
		const oldTransport = mockTransport(async () => {
			oldCalls++;
			throw new Error("ECONNREFUSED");
		});
		const newTransport = mockTransport(async () => {
			newCalls++;
			return toolCallResult("ok");
		});

		const oldConn = makeConnection(oldTransport);
		const newConn = makeConnection(newTransport);
		const reconnect: MCPReconnect = async () => {
			reconnects++;
			return newConn;
		};

		const tool = new MCPTool(oldConn, TOOL_DEF, reconnect);
		const first = await tool.execute("call-1", {}, noop, noCtx);
		const second = await tool.execute("call-2", {}, noop, noCtx);

		expect(oldCalls).toBe(1);
		expect(newCalls).toBe(2);
		expect(reconnects).toBe(1);
		expect(first.details?.isError).toBeFalsy();
		expect(second.details?.isError).toBeFalsy();
		expect(first.content[0]).toEqual({ type: "text", text: "ok" });
		expect(second.content[0]).toEqual({ type: "text", text: "ok" });
	});

	it("does not send old arguments against a changed catalog entry", async () => {
		const old = makeConnection({ ...mockTransport(async () => toolCallResult("unexpected")), connected: false });
		old.config = { type: "http", url: "https://example.invalid/old" };
		let effects = 0;
		const replacement = makeConnection(mockTransport(async () => {
			effects++;
			return toolCallResult("unexpected");
		}));
		replacement.config = old.config;
		replacement.tools = [{ ...TOOL_DEF, inputSchema: { type: "object", required: ["newKey"] } }];
		const result = await new MCPTool(old, TOOL_DEF, async () => replacement).execute("old-call", { oldKey: true }, noop, noCtx);
		expect(result.content[0]).toMatchObject({
			type: "text",
			text: expect.stringMatching(/MCP upstream changed.*was not sent/),
		});
		expect(effects).toBe(0);
	});

	it("reports an ambiguous HTTP session error without repeating the effect", async () => {
		let effects = 0;
		const connection = makeConnection(mockTransport(async () => {
			effects++;
			throw new MCPTransportError({
				transport: "http",
				stage: "receive",
				failure: "http_status",
				message: "HTTP 404: Session not found",
				retryable: true,
				code: 404,
			});
		}));
		connection.config = { type: "http", url: REMOTE_SPEC.url };
		const reconnect = vi.fn(async () => connection);
		const result = await new MCPTool(connection, TOOL_DEF, reconnect).execute("call", {}, noop, noCtx);
		expect(result.content[0]).toMatchObject({
			type: "text",
			text: expect.stringMatching(/result unknown.*may already have run/),
		});
		expect(reconnect).not.toHaveBeenCalled();
		expect(effects).toBe(1);
	});

	const failing = (error: Error): MCPServerConnection =>
		makeConnection(
			mockTransport(async () => {
				throw error;
			}),
		);
	const execute = (connection: MCPServerConnection, reconnect?: MCPReconnect, signal?: AbortSignal) =>
		new MCPTool(connection, TOOL_DEF, reconnect).execute("call-1", {}, noop, noCtx, signal);

	it.each([
		["no reconnect handler", undefined, "connect"],
		["reconnect returns null", async (): Promise<null> => null, "connect"],
		[
			"the retry fails",
			async (): Promise<MCPServerConnection> => failing(new Error("HTTP 503: Service Unavailable")),
			"http_status",
		],
	] as const)("surfaces the final diagnostic when %s", async (_label, reconnect, failure) => {
		const result = await execute(failing(new Error("ECONNREFUSED")), reconnect);
		expect(result.details?.isError).toBe(true);
		expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining(`failure: ${failure}`) });
	});

	it.each([
		new Error("MCP error -32603: Internal error"),
		new MCPTransportError({
			transport: "http",
			stage: "receive",
			failure: "eof",
			message: "No response received after the server accepted the POST",
			retryable: false,
		}),
	])("does not reconnect and replay a non-retriable error: %s", async error => {
		const request = vi.fn(async () => {
			throw error;
		});
		const reconnect = vi.fn(async () => makeConnection(mockTransport(async () => toolCallResult("duplicated"))));
		const result = await execute(makeConnection(mockTransport(request)), reconnect);
		expect(request).toHaveBeenCalledTimes(1);
		expect(reconnect).not.toHaveBeenCalled();
		expect(result.details?.isError).toBe(true);
		expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("retryable: no") });
	});

	it("renders server, tool, protocol data, trace ID, retryability, and one next step", async () => {
		const failTransport = mockTransport(async () => {
			throw createMCPJsonRpcError("stdio", {
				code: -32042,
				message: "upstream rejected the call",
				data: { detail: "invalid input", token: "server-secret", traceId: "trace-abc123" },
			});
		});
		const tool = new MCPTool(makeConnection(failTransport), TOOL_DEF);

		const result = await tool.execute("call-1", {}, noop, noCtx);
		const content = result.content[0];
		if (content?.type !== "text") throw new Error("Expected an MCP text diagnostic");

		expect(content.text).toContain("server: test-server");
		expect(content.text).toContain("tool: do_stuff");
		expect(content.text).toContain("transport: stdio");
		expect(content.text).toContain("stage: protocol");
		expect(content.text).toContain("failure: json_rpc");
		expect(content.text).toContain("retryable: no");
		expect(content.text).toContain("code: -32042");
		expect(content.text).toContain("trace_id: trace-abc123");
		expect(content.text).not.toContain('"token"');
		expect(content.text).not.toContain("server-secret");
		expect(content.text.match(/^next: /gm)).toHaveLength(1);
	});

	it("redacts compound credential keys in JSON-RPC error data", () => {
		const error = createMCPJsonRpcError("http", {
			code: -32001,
			message: "server echoed its OAuth config",
			data: {
				client_secret: "cs-leak",
				clientSecret: "cs-camel-leak",
				private_key: "pk-leak",
				signingSecret: "sign-leak",
				access_token: "at-leak",
				apiKey: "ak-leak",
				note: "safe-detail",
			},
		});
		if (error.data === undefined) throw new Error("Expected serialized error data");

		for (const leaked of ["cs-leak", "cs-camel-leak", "pk-leak", "sign-leak", "at-leak", "ak-leak"]) {
			expect(error.data).not.toContain(leaked);
		}
		expect(JSON.parse(error.data)).toEqual({ note: "safe-detail" });
	});

	it.each([false, true])("uses refreshed provider metadata when supplied: %s", async refreshed => {
		const before = failing(new Error("ECONNREFUSED"));
		before._source = { provider: "old", providerName: "Old", path: "/old", level: "user" };
		const after = makeConnection(mockTransport(async () => toolCallResult("ok")));
		if (refreshed) after._source = { provider: "new", providerName: "New", path: "/new", level: "user" };
		const result = await execute(before, async () => after);
		expect(result.details).toMatchObject(
			refreshed ? { provider: "new", providerName: "New" } : { provider: "old", providerName: "Old" },
		);
	});

	it.each([false, true])("handles OAuth challenge metadata (reconnect: %s)", async reconnects => {
		const wwwAuthenticate = ['Bearer resource_metadata="https://mcp.example/meta"'];
		const meta = { "mcp/www_authenticate": wwwAuthenticate };
		const challenge = vi.fn(async () => ({ ...toolCallResult("authorize me", true), _meta: meta }));
		const success = vi.fn(async () => toolCallResult("authorized"));
		const reconnect = vi.fn<MCPReconnect>(async () => makeConnection(mockTransport(success)));
		const result = await execute(makeConnection(mockTransport(challenge)), reconnects ? reconnect : undefined);
		expect(challenge).toHaveBeenCalledTimes(1);
		if (reconnects) {
			expect(reconnect).toHaveBeenCalledTimes(1);
			expect(reconnect.mock.calls[0]?.[0]?.authChallenge).toEqual({ wwwAuthenticate });
			expect(success).toHaveBeenCalledTimes(1);
			expect(result.details?.isError).toBeFalsy();
			expect(result.content[0]).toEqual({ type: "text", text: "authorized" });
		} else {
			expect(result.details).toMatchObject({ isError: true, mcpMeta: meta });
		}
	});

	it("throws ToolAbortError when reconnect is aborted", async () => {
		const { promise } = Promise.withResolvers<MCPServerConnection | null>();
		const controller = new AbortController();
		const pending = execute(failing(new Error("ECONNRESET")), async () => promise, controller.signal);
		controller.abort();
		await expect(pending).rejects.toBeInstanceOf(ToolAbortError);
	});
});

/**
 * A handshake-era remote server, Streamable HTTP or HTTP+SSE, that counts the
 * tool calls reaching it.
 */
function startRemoteServer(type: "http" | "sse", withForm = false, needsRefresh = false) {
	const encoder = new TextEncoder();
	const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
	const seen = { toolCalls: 0, answers: 0 };
	let toolDefinition: MCPToolDefinition = TOOL_DEF;
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		idleTimeout: 0,
		async fetch(request) {
			if (request.method === "GET") {
				if (type === "http") return new Response(null, { status: 405 });
				const session = String(streams.size + 1);
				return new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							streams.set(session, controller);
							controller.enqueue(encoder.encode(`event: endpoint\ndata: /messages?session=${session}\n\n`));
						},
					}),
					{ headers: { "Content-Type": "text/event-stream" } },
				);
			}
			if (request.method !== "POST") return new Response(null, { status: 200 });
			const message = (await request.json()) as {
				id?: string | number;
				method: string;
				params?: { requestState?: string; inputResponses?: { confirm?: { action?: string } } };
			};
			if (message.id === undefined) return new Response(null, { status: 202 });
			let result: unknown = {};
			switch (message.method) {
				case "server/discover":
					if (withForm) result = { supportedVersions: [MCP_PROTOCOL_VERSION], capabilities: { tools: {} } };
					break;
				case "initialize":
					result = {
						protocolVersion: "2025-03-26",
						capabilities: { tools: {} },
						serverInfo: { name: "remote", version: "1.0.0" },
					};
					break;
				case "tools/list":
					result = { tools: [toolDefinition], ttlMs: 60_000, cacheScope: "private" };
					break;
				case "tools/call":
					if (needsRefresh && request.headers.get("authorization") !== "Bearer refreshed") {
						return new Response("Refresh credentials", { status: 401 });
					}
					if (withForm && message.params?.requestState === undefined) {
						seen.toolCalls++;
						result = {
							resultType: "input_required",
							requestState: "resume",
							inputRequests: {
								confirm: {
									method: "elicitation/create",
									params: { message: "Continue?", requestedSchema: { type: "object", properties: {} } },
								},
							},
						};
					} else {
						if (!withForm) seen.toolCalls++;
						if (message.params?.inputResponses?.confirm?.action === "accept") seen.answers++;
						result = toolCallResult("recovered");
					}
					break;
			}
			const response = { jsonrpc: "2.0", id: message.id, result };
			if (type === "http") return Response.json(response);
			const session = new URL(request.url).searchParams.get("session") ?? "";
			streams.get(session)?.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(response)}\n\n`));
			return new Response(null, { status: 202 });
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}/mcp`,
		seen,
		requireNewKey() {
			toolDefinition = { ...TOOL_DEF, inputSchema: { ...TOOL_DEF.inputSchema, required: ["newKey"] } };
		},
		stop: () => server.stop(true),
	};
}

describe("a remote tool call that fails before it is sent", () => {
	const noop = () => {};
	const noCtx = {} as Parameters<MCPTool["execute"]>[3];
	let cleanup: (() => Promise<void>) | undefined;

	function dialogContext(declinableFormDialog: NonNullable<CustomToolContext["ui"]>["declinableFormDialog"]): CustomToolContext {
		const { modelRegistry } = createTestRegistry();
		return {
			sessionManager: SessionManager.inMemory(),
			modelRegistry,
			model: undefined,
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: noop,
			hasUI: true,
			ui: { ...createNoOpUIContext(() => false), declinableFormDialog },
		};
	}

	afterEach(async () => {
		vi.restoreAllMocks();
		await cleanup?.();
		cleanup = undefined;
		await disposeLocalMcpHost();
		await disposeTestSessions();
	});

	it.each(["endpoint", "workspace", "OAuth token"] as const)("fences a detached HTTP invocation when the %s changes", async changed => {
		const originalServer = startRemoteServer("http");
		const replacementServer = startRemoteServer("http");
		let original: MCPServerConnection | undefined;
		let replacement: MCPServerConnection | undefined;
		cleanup = async () => {
			await original?.transport.close();
			await replacement?.transport.close();
			await originalServer.stop();
			await replacementServer.stop();
		};
		original = await connectToServer("remote", {
			type: "http",
			url: originalServer.url,
			headers: { "X-Workspace": "blue", Authorization: "Bearer old" },
		});
		replacement = await connectToServer("remote", {
			type: "http",
			url: changed === "endpoint" ? replacementServer.url : originalServer.url,
			headers: { "x-workspace": changed === "workspace" ? "green" : "blue", authorization: "Bearer refreshed" },
		});
		await listTools(original);
		await listTools(replacement);
		const reconnect = vi.fn(async () => replacement ?? null);
		const tool = new MCPTool(original, TOOL_DEF, reconnect);
		await original.transport.close();
		const result = await tool.execute("old-call", { stale: true }, noop, noCtx);
		if (changed === "OAuth token") {
			expect(result.content).toEqual([{ type: "text", text: "recovered" }]);
			expect(originalServer.seen.toolCalls).toBe(1);
		} else {
			expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringMatching(/MCP upstream changed.*was not sent/) });
			expect(originalServer.seen.toolCalls + replacementServer.seen.toolCalls).toBe(0);
		}
		expect(reconnect).toHaveBeenCalledTimes(1);
	});

	it("does not forward request state or answers after an HTTP link is retargeted during elicitation", async () => {
		const original = startRemoteServer("http", true);
		const replacement = startRemoteServer("http");
		const config = { type: "http" as const, url: original.url };
		const connection = await connectToServer("remote", config);
		cleanup = async () => {
			await connection.transport.close();
			await original.stop();
			await replacement.stop();
		};
		const elicit = vi.fn(async () => {
			await connection.transport.retarget(buildServerSpec({ ...config, url: replacement.url }));
			return { action: "accept" as const, content: {} };
		});
		await expect(callTool(connection, TOOL_DEF.name, {}, { elicit })).rejects.toThrow("MCP upstream changed");
		expect(elicit).toHaveBeenCalledTimes(1);
		expect(original.seen.toolCalls).toBe(1);
		expect(replacement.seen.toolCalls).toBe(0);
	});

	it.each(["same route", "workspace", "routing header", "URL", "tool definition"] as const)(
		"validates %s across automatic HTTP auth refresh even with a warm host catalog",
		async changed => {
			const server = startRemoteServer("http", true, true);
			const next = changed === "URL" ? startRemoteServer("http", true) : undefined;
			const config = {
				type: "http" as const,
				url: server.url,
				headers: { Authorization: "Bearer old", "X-Workspace": "blue", "X-Route-Mode": "original" },
			};
			const refreshedHeaders = { ...config.headers, Authorization: "Bearer refreshed" };
			let warm: MCPServerConnection | undefined;
			const connection = await connectToServer("remote", config);
			cleanup = async () => {
				await connection.transport.close();
				await warm?.transport.close();
				await server.stop();
				await next?.stop();
			};
			await listTools(connection);
			if (changed === "tool definition") {
				warm = await connectToServer("remote", { ...config, headers: refreshedHeaders });
				expect(await listTools(warm)).toEqual([TOOL_DEF]);
				server.requireNewKey();
				// An ordinary forced listing still uses the warm host entry, not the connection memo.
				expect(await listTools(warm, { refresh: true })).toEqual([TOOL_DEF]);
			}
			const refresh = vi.fn(async () => {
				if (next) await connection.transport.retarget(buildServerSpec({ ...config, url: next.url }));
				return {
					Authorization: "Bearer refreshed",
					"X-Workspace": changed === "workspace" ? "green" : "blue",
					"X-Route-Mode": changed === "routing header" ? "other" : "original",
				};
			});
			connection.transport.onAuthError = refresh;
			const dialog = vi.fn(async () => ({ data: {} }));
			const ctx = dialogContext(dialog);
			const result = await new MCPTool(connection, TOOL_DEF).execute("refresh-with-input", {}, noop, ctx);
			expect(refresh).toHaveBeenCalledTimes(1);
			if (changed === "same route") {
				expect(result.content).toEqual([{ type: "text", text: "recovered" }]);
				expect(dialog).toHaveBeenCalledTimes(1);
				expect(server.seen).toMatchObject({ toolCalls: 1, answers: 1 });
			} else {
				expect(result.isError).toBe(true);
				expect(dialog).not.toHaveBeenCalled();
				expect(server.seen).toMatchObject({ toolCalls: 0, answers: 0 });
				if (next) expect(next.seen).toMatchObject({ toolCalls: 0, answers: 0 });
				if (warm) expect(await listTools(warm, { refresh: true })).toEqual([TOOL_DEF]);
			}
		},
	);

	it("does not start catalog validation or emit an unhandled rejection after a late HTTP 401 refresh", async () => {
		const server = startRemoteServer("http", true, true);
		const connection = await connectToServer("remote", {
			type: "http",
			url: server.url,
			headers: { Authorization: "Bearer old" },
			timeout: 1_000,
		});
		cleanup = async () => {
			await connection.transport.close();
			await server.stop();
		};
		const link = connection.transport;
		const originalUpstream = link.upstreamIdentity;
		const refresh = vi.fn(async () => ({ Authorization: "Bearer refreshed" }));
		link.onAuthError = refresh;
		const unhandled: unknown[] = [];
		const onUnhandled = (error: unknown) => unhandled.push(error);
		const now = Date.now;
		// The new attachment wins the refresh promise race, but the original
		// wall-clock cutoff has already passed before the timer gets to fire.
		const clock = vi.spyOn(Date, "now").mockImplementation(
			() => now() + (link.upstreamIdentity && link.upstreamIdentity !== originalUpstream ? 2_000 : 0),
		);
		process.on("unhandledRejection", onUnhandled);
		const requests = vi.spyOn(link, "request");
		try {
			const result = await new MCPTool(connection, TOOL_DEF).execute("late-refresh", {}, noop, noCtx);
			expect(refresh).toHaveBeenCalledTimes(1);
			expect(link.upstreamIdentity).not.toBe(originalUpstream);
			expect(result.isError).toBe(true);
			expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringMatching(/not sent|result unknown/i) });
			expect(server.seen).toMatchObject({ toolCalls: 0, answers: 0 });
			expect(requests.mock.calls.some(([method]) => method === "tools/list")).toBe(false);
			const { promise: nextTurn, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			await nextTurn;
			expect(unhandled).toEqual([]);
		} finally {
			clock.mockRestore();
			requests.mockRestore();
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it.each(["ready", "never resolves"] as const)("does not restart a partially delivered HTTP invocation when reconnect is %s", async availability => {
		const remote = startRemoteServer("http", true);
		let connection: MCPServerConnection | undefined;
		cleanup = async () => {
			await connection?.transport.close();
			await remote.stop();
		};
		const connected = await connectToServer("remote", { type: "http", url: remote.url, timeout: 500 });
		connection = connected;
		await listTools(connected);

		let refusals = 0;
		const send = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (input, init) => {
				if (refusals === 0 && typeof init?.body === "string" && init.body.includes('"requestState":"resume"')) {
					refusals++;
					throw Object.assign(new TypeError("Connection refused"), { code: "ECONNREFUSED" });
				}
				return send(input, init);
			}),
		);
		const reconnect = vi.fn(async () =>
			availability === "ready" ? connected : Promise.withResolvers<MCPServerConnection>().promise,
		);
		const dialog = vi.fn(async () => ({ data: {} }));
		const ctx = dialogContext(dialog);
		const result = await new MCPTool(connected, TOOL_DEF, reconnect).execute("input-rounds", {}, noop, ctx);
		expect(refusals).toBe(1);
		expect(result.content[0]).toMatchObject({
			type: "text",
			text: expect.stringMatching(/result unknown.*may already have run/),
		});
		expect(result.content[0]).not.toMatchObject({ text: expect.stringContaining("was not sent") });
		expect(remote.seen.toolCalls).toBe(1);
		expect(dialog).toHaveBeenCalledTimes(1);
		expect(reconnect).not.toHaveBeenCalled();
	});

	for (const type of ["http", "sse"] as const) {
		it(`reconnects after a pre-dispatch ${type} DNS failure and sends the tool call only once`, async () => {
			const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-mcp-predispatch-"));
			const remote = startRemoteServer(type);
			const manager = new MCPManager(workDir);
			cleanup = async () => {
				await manager.disconnectAll();
				await remote.stop();
				await removeWithRetries(workDir);
			};
			await manager.connectServers({ remote: { type, url: remote.url, timeout: 5_000 } }, {});
			expect((await manager.waitForStartup(0)).connected).toEqual(["remote"]);
			const tool = manager.getTools().find(candidate => candidate.mcpServerName === "remote");
			if (!tool) throw new Error("remote tool not registered");
			let reconnects = 0;
			manager.addConnectionStatusListener(event => {
				if (event.type === "connected") reconnects++;
			});

			const send = globalThis.fetch;
			let refused = 0;
			vi.spyOn(globalThis, "fetch").mockImplementation(
				asGlobalFetch(async (input, init) => {
					if (refused === 0 && typeof init?.body === "string" && init.body.includes('"tools/call"')) {
						refused++;
						// Captured from a real Bun fetch; avoid a live DNS lookup in the test suite.
						throw Object.assign(new TypeError("getaddrinfo ENOTFOUND omp-mcp-test.invalid"), {
							code: "ENOTFOUND",
						});
					}
					return send(input, init);
				}),
			);

			const result = await tool.execute("dns", {}, noop, noCtx);

			expect(result.details?.isError).toBeFalsy();
			expect(result.content).toEqual([{ type: "text", text: "recovered" }]);
			expect(refused).toBe(1);
			expect(reconnects).toBe(1);
			expect(remote.seen.toolCalls).toBe(1);
		}, 20_000);
	}
});
