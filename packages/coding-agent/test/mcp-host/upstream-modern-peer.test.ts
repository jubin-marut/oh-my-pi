import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { MCPTransportError } from "@oh-my-pi/pi-coding-agent/mcp/errors";
import { LocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import type { McpPeer } from "@oh-my-pi/pi-coding-agent/mcp/host/peer";
import { mcpUpstreams } from "@oh-my-pi/pi-coding-agent/mcp/host/peers";
import { McpStore } from "@oh-my-pi/pi-coding-agent/mcp/host/store";
import { HostLink } from "@oh-my-pi/pi-coding-agent/mcp/link";
import { MCPMeta, requestMeta } from "@oh-my-pi/pi-coding-agent/mcp/protocol";
import { FIXTURES, isAlive, realDeps, stdioSpec, toolJson } from "./upstream-support";

const MODERN = path.join(FIXTURES, "modern-mcp.ts");
const ROGUE = path.join(import.meta.dir, "upstream-rogue-server.ts");

function call(name: string, args: Record<string, unknown> = {}): Record<string, unknown> {
	return { name, arguments: args, _meta: requestMeta() };
}

async function withDurableLink(
	version: number,
	stateful: boolean,
	use: (link: HostLink) => Promise<void>,
): Promise<void> {
	const host = new LocalMcpHost({ store: McpStore.memory(), upstreams: mcpUpstreams });
	const link = new HostLink({
		name: "fixture",
		spec: { ...stdioSpec(MODERN, [], { MODERN_MCP_DURABLE_STATUS_VERSION: String(version) }), stateful },
		instance: "durable-status-test",
		roots: () => [],
		idleMs: 5_000,
		access: host,
	});
	try {
		await link.connect();
		await link.request("server/discover");
		await use(link);
	} finally {
		await link.close();
		await host.dispose();
	}
}

function emitDurableStatus(link: HostLink, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
	return link.request("tools/call", { name: "durable_status_fixture", arguments: args });
}

it.each([
	{ version: 1, stateful: true, sentStatus: true, status: "role lease unheld, listener dropped" },
	{ version: 2, stateful: true, sentStatus: true, status: "running" },
	{ version: 1, stateful: false, sentStatus: false, status: "running" },
])("routes durable status only from an isolated child with the supported version ($version/$stateful)", async ({
	version, stateful, sentStatus, status,
}) => {
	await withDurableLink(version, stateful, async link => {
		const forwarded: string[] = [];
		link.onNotification = method => forwarded.push(method);
		expect(toolJson(await emitDurableStatus(link))).toEqual({ sentStatus });
		expect(link.connectionState).toBe(status);
		expect(forwarded).not.toContain("notifications/fixture/private");
	});
});

it("quarantines a regressed generation until the host attaches a fresh link", async () => {
	await withDurableLink(1, true, async link => {
		await emitDurableStatus(link, { generation: 2, rpc: true });
		expect(link.connectionState).toBe("RPC in flight, lease unverified");
		const pid = link.status?.pid;
		for (const generation of [1, 2, 3]) {
			await emitDurableStatus(link, { generation, rpc: true });
			expect(link.connectionState).toBe("durable status unverified");
		}
		expect(link.status?.pid).toBe(pid);

		await link.retarget(link.spec);
		await link.request("server/discover");
		await emitDurableStatus(link, { generation: 1, rpc: true });
		expect(link.connectionState).toBe("RPC in flight, lease unverified");
	});
});

it.each([
	{ malformed: "unrecognized adapter state", args: { fields: { adapter_state: "unknown" } } },
	{ malformed: "invalid RPC field type", args: { fields: { rpc_inflight: "not an object" } } },
	{ malformed: "valid generation with an invalid lower frame", args: { generation: 1, fields: { adapter_state: "unknown" } } },
	{ malformed: "invalid higher frame", args: { omit: "listener_state", generation: 9 } },
	{ malformed: "missing generation", args: { omit: "link_generation" } },
])("clears the last RPC state after $malformed", async ({ args }) => {
	await withDurableLink(1, true, async link => {
		await emitDurableStatus(link, { generation: 2, rpc: true });
		expect(link.connectionState).toBe("RPC in flight, lease unverified");

		await emitDurableStatus(link, args);
		expect(link.connectionState).toBe("durable status unverified");
		await emitDurableStatus(link, { generation: 4, rpc: true });
		expect(link.connectionState).toBe("RPC in flight, lease unverified");
	});
});

it("shows an in-flight RPC without assuming a disconnected generation has regained its lease", async () => {
	await withDurableLink(1, true, async link => {
		await emitDurableStatus(link, {
			fields: { adapter_state: "disconnected", connection_state: "disconnected", role_hold: "unknown", listener_state: "active" },
		});
		expect(link.connectionState).toBe("adapter disconnected, lease unverified");
		await emitDurableStatus(link, { rpc: true, fields: { role_hold: "unknown", listener_state: "active" } });
		expect(link.connectionState).toBe("RPC in flight, lease unverified");
		await emitDurableStatus(link, { rpc: true, fields: { role_hold: "unheld", listener_state: "active" } });
		expect(link.connectionState).toBe("RPC in flight, role lease unheld");
		await emitDurableStatus(link, {
			generation: 3,
			fields: { adapter_state: "held", role_hold: "held", listener_state: "active" },
		});
		expect(link.connectionState).toBe("running");
	});
});

it("recovers from a disconnect at the same generation and shows the next RPC on the same stdio child", async () => {
	await withDurableLink(1, true, async link => {
		const pid = link.status?.pid;
		expect(pid).toBeGreaterThan(0);
		await emitDurableStatus(link, {
			generation: 6,
			fields: { adapter_state: "disconnected", connection_state: "disconnected", role_hold: "unknown", listener_state: "active" },
		});
		expect(link.connectionState).toBe("adapter disconnected, lease unverified");
		await emitDurableStatus(link, {
			generation: 6,
			fields: { adapter_state: "held", role_hold: "held", listener_state: "active" },
		});
		expect(link.connectionState).toBe("running");
		await emitDurableStatus(link, { generation: 6, rpc: true, fields: { role_hold: "held", listener_state: "active" } });
		expect(link.connectionState).toBe("RPC in flight");
		expect(link.status?.pid).toBe(pid);
	});
});

it("clears temporary lease uncertainty on a verified same-generation report", async () => {
	await withDurableLink(1, true, async link => {
		await emitDurableStatus(link, { rpc: true, fields: { listener_state: "active" } });
		expect(link.connectionState).toBe("RPC in flight, lease unverified");
		await emitDurableStatus(link, { fields: { adapter_state: "held", role_hold: "held", listener_state: "active" } });
		expect(link.connectionState).toBe("running");
		await emitDurableStatus(link, { rpc: true, fields: { role_hold: "held", listener_state: "active" } });
		expect(link.connectionState).toBe("RPC in flight");
	});
});

it("lets a valid same-generation report replace an unrecognized adapter state", async () => {
	await withDurableLink(1, true, async link => {
		await emitDurableStatus(link, { fields: { listener_state: "active" } });
		await emitDurableStatus(link, { fields: { adapter_state: "unknown", listener_state: "active" } });
		expect(link.connectionState).toBe("durable status unverified");
		await emitDurableStatus(link, { rpc: true, fields: { role_hold: "held", listener_state: "active" } });
		expect(link.connectionState).toBe("RPC in flight");
		await emitDurableStatus(link, { generation: 3, rpc: true, fields: { role_hold: "held", listener_state: "active" } });
		expect(link.connectionState).toBe("RPC in flight");
	});
});

it("clears a disconnected observation on an unrecognized state without quarantining the attachment", async () => {
	await withDurableLink(1, true, async link => {
		await emitDurableStatus(link, {
			fields: { adapter_state: "disconnected", connection_state: "disconnected", role_hold: "unknown", listener_state: "active" },
		});
		expect(link.connectionState).toBe("adapter disconnected, lease unverified");
		await emitDurableStatus(link, { fields: { adapter_state: "unknown", role_hold: "unknown" } });
		expect(link.connectionState).toBe("durable status unverified");
		await emitDurableStatus(link, { fields: { listener_state: "active" } });
		expect(link.connectionState).toBe("role lease unheld");
	});
});

describe("modern peer over a subprocess", () => {
	let peer: McpPeer | undefined;

	afterEach(async () => {
		await peer?.close("test over");
		peer = undefined;
	});

	async function start(script = MODERN): Promise<McpPeer> {
		peer = await mcpUpstreams.start(stdioSpec(script), "modern", realDeps());
		return peer;
	}

	/** Every line the rogue server received so far. Answered in order, so it covers all that was written before. */
	async function framesAt(rogue: McpPeer): Promise<Record<string, unknown>[]> {
		const frames = toolJson(await rogue.request("tools/call", call("frames")));
		if (!Array.isArray(frames)) throw new Error("fixture did not return its frames");
		return frames;
	}

	it("forwards a request with the caller's metadata and returns the server's result untouched", async () => {
		const modern = await start();

		const result = await modern.request("tools/call", call("whoami"));

		expect(result.resultType).toBe("complete");
		expect(toolJson(result)).toEqual({ pid: modern.pid, calls: 1, client: "omp-coding-agent" });
	});

	it("delivers progress for the request that asked for it, without the token", async () => {
		const modern = await start();
		const progress: Record<string, unknown>[] = [];

		const result = await modern.request("tools/call", call("slow", { ms: 20 }), {
			onProgress: update => progress.push(update),
		});

		expect(toolJson(result)).toEqual({ done: true });
		expect(progress).toEqual([{ progress: 1 }]);
	});

	it("opens a subscription, routes its notifications without the subscription id, and ends it on close", async () => {
		const modern = await start();
		const seen: { method: string; params: Record<string, unknown> }[] = [];

		const subscription = await modern.listen(
			{ toolsListChanged: true, promptsListChanged: true },
			requestMeta(),
			(method, params) => seen.push({ method, params }),
		);
		expect(subscription.acknowledged).toEqual({ toolsListChanged: true });

		await modern.request("tools/call", call("add_tool"));
		expect(seen).toEqual([{ method: "notifications/tools/list_changed", params: { _meta: {} } }]);
		expect(seen[0].params._meta).not.toHaveProperty(MCPMeta.subscriptionId);

		subscription.close();
		await subscription.ended;
		// Cancelled upstream: the server has nobody left to notify.
		await modern.request("tools/call", call("add_tool"));
		expect(seen).toHaveLength(1);
	});

	it("routes resource updates only to the subscription that listed the URI", async () => {
		const modern = await start();
		const first: string[] = [];
		const second: string[] = [];
		const a = await modern.listen({ resourceSubscriptions: ["fixture://one"] }, requestMeta(), (_method, params) =>
			first.push(String(params.uri)),
		);
		const b = await modern.listen({ resourceSubscriptions: ["fixture://two"] }, requestMeta(), (_method, params) =>
			second.push(String(params.uri)),
		);

		await modern.request("tools/call", call("touch", { uri: "fixture://two" }));

		expect(first).toEqual([]);
		expect(second).toEqual(["fixture://two"]);
		a.close();
		b.close();
	});

	it("reports a crash: the in-flight request fails, subscriptions end, and closed carries code and stderr", async () => {
		const modern = await start();
		const pid = modern.pid;
		const subscription = await modern.listen({ toolsListChanged: true }, requestMeta(), () => {});

		const failure = await modern
			.request("tools/call", call("crash", { code: 5, stderr: "fixture fell over\n" }))
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(MCPTransportError);
		expect(failure).toMatchObject({ retryable: false, code: 5 });
		expect(await modern.closed).toEqual({ code: 5, signal: undefined, stderr: "fixture fell over\n" });
		await subscription.ended;
		expect(pid !== undefined && isAlive(pid)).toBe(false);
	});

	it("calls a subscription off upstream when its signal aborts before the acknowledgement", async () => {
		const rogue = await start(ROGUE);
		const controller = new AbortController();
		const listening = rogue.listen({ toolsListChanged: true }, requestMeta(), () => {}, controller.signal);
		const listen = (await framesAt(rogue)).find(frame => frame.method === "subscriptions/listen");
		expect(listen?.id).toBeDefined();

		controller.abort(new Error("link went away"));

		const failure = await listening.catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(MCPTransportError);
		const cancelled = (await framesAt(rogue)).filter(frame => frame.method === "notifications/cancelled");
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0].params).toMatchObject({ requestId: listen?.id });
	});

	it("writes nothing for a subscription whose signal was already aborted", async () => {
		const rogue = await start(ROGUE);

		const failure = await rogue
			.listen({ toolsListChanged: true }, requestMeta(), () => {}, AbortSignal.abort(new Error("too late")))
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(MCPTransportError);
		expect((await framesAt(rogue)).map(frame => frame.method)).toEqual(["tools/call"]);
	});

	it("leaves an acknowledged subscription open when the signal it was opened with aborts", async () => {
		const modern = await start();
		const controller = new AbortController();
		const seen: string[] = [];
		const subscription = await modern.listen(
			{ toolsListChanged: true },
			requestMeta(),
			method => seen.push(method),
			controller.signal,
		);

		controller.abort();
		await modern.request("tools/call", call("add_tool"));

		expect(seen).toEqual(["notifications/tools/list_changed"]);
		subscription.close();
	});

	it("never answers a request a modern server sends, since the revision forbids client responses", async () => {
		const rogue = await start(ROGUE);

		await rogue.request("tools/call", call("ask"));
		// A response would be written while the request is handled; give it time to arrive before looking.
		await Bun.sleep(50);

		const written = await framesAt(rogue);
		expect(written.filter(frame => frame.method === undefined)).toEqual([]);
		expect(written.map(frame => frame.method)).toEqual(["tools/call", "tools/call"]);
	});

	it("kills the child when the start is aborted", async () => {
		const deps = realDeps();
		const controller = new AbortController();
		const spec = stdioSpec(path.join(FIXTURES, "cancellable-mcp.ts"), [
			path.join(import.meta.dir, `.abort-frames-${process.pid}.log`),
			"hang-initialize",
		]);
		const starting = mcpUpstreams.start(spec, "legacy", deps, controller.signal);
		while (deps.pids.length === 0) await Bun.sleep(5);

		controller.abort(new Error("nobody is waiting"));

		const failure = await starting.catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(MCPTransportError);
		expect(isAlive(deps.pids[0])).toBe(false);
		await Bun.file(spec.args[1])
			.delete()
			.catch(() => {});
	});
});
