import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionMcpAccess } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import * as mcpConfig from "@oh-my-pi/pi-coding-agent/mcp/config";
import { createMCPJsonRpcError } from "@oh-my-pi/pi-coding-agent/mcp/errors";
import * as hostAccess from "@oh-my-pi/pi-coding-agent/mcp/host/access";
import type { McpAttachment, McpAttachRequest } from "@oh-my-pi/pi-coding-agent/mcp/host/contract";
import { LocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { McpStore } from "@oh-my-pi/pi-coding-agent/mcp/host/store";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { MCPErrorCode } from "@oh-my-pi/pi-coding-agent/mcp/protocol";
import { createMCPToolName } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import type { MCPToolCallResult } from "@oh-my-pi/pi-coding-agent/mcp/types";
import * as approvals from "@oh-my-pi/pi-coding-agent/tools/approval";
import { LeanSessionKit } from "../helpers/sdk-lean-session";
import { ScriptedUpstreams, settle, until } from "./scripted";

const SERVER = "fixture";
const TOOL = "raw.tool";
const AGENT_TOOL = createMCPToolName(SERVER, TOOL);
const PONG = { content: [{ type: "text", text: "from the mounted child" }] } satisfies MCPToolCallResult;

const approvalResolver: {
	resolveApproval(
		...args: Parameters<typeof approvals.resolveApproval>
	): approvals.ResolvedApproval | Promise<approvals.ResolvedApproval>;
} = approvals;

describe("ExtensionContext.mcp.callOwnTool", () => {
	let kit: LeanSessionKit;
	let upstreams: ScriptedUpstreams;
	let host: LocalMcpHost;
	let attachRequests: McpAttachRequest[];
	let extraAttachments: McpAttachment[];
	let beforeToolSend: (() => void) | undefined;
	let dropTunnel: (() => void) | undefined;
	let attachGate: Promise<void> | undefined;

	beforeEach(() => {
		kit = new LeanSessionKit("omp-call-own-tool-");
		upstreams = new ScriptedUpstreams();
		upstreams.tools = [TOOL];
		host = new LocalMcpHost({ store: McpStore.memory(), upstreams });
		attachRequests = [];
		extraAttachments = [];
		beforeToolSend = undefined;
		spyOn(mcpConfig, "loadAllMCPConfigs").mockResolvedValue({ configs: {}, sources: {}, exaApiKeys: [] });
		dropTunnel = undefined;
		attachGate = undefined;
		spyOn(hostAccess, "mcpHostAccess").mockResolvedValue({
			shared: false,
			resolve: host.resolve.bind(host),
			onReconnect: host.onReconnect.bind(host),
			async attach(request, signal) {
				attachRequests.push(request);
				if (attachGate) await attachGate;
				const attachment = await host.attach(request, signal);
				const { tunnel } = attachment;
				return {
					...attachment,
					tunnel: {
						send: data => {
							if (typeof data === "string" && JSON.parse(data).method === "tools/call") beforeToolSend?.();
							return tunnel.send(data);
						},
						drained: () => tunnel.drained(),
						start: (onData, onClose) => {
							dropTunnel = () => onClose("fixture detached");
							tunnel.start(onData, onClose);
						},
						close: () => tunnel.close(),
					},
				};
			},
		});
	});

	afterEach(async () => {
		try {
			await kit[Symbol.asyncDispose]();
		} finally {
			for (const attachment of extraAttachments) {
				attachment.tunnel.close();
				attachment.release();
			}
			await host.dispose();
			MCPManager.resetForTests();
			vi.restoreAllMocks();
		}
	});

	async function start(mcpManager?: MCPManager, parentTaskPrefix?: string, settings?: Settings) {
		let mcp: ExtensionMcpAccess | undefined;
		const { session, mcpManager: manager } = await kit.create({
			enableMCP: true,
			hasUI: true,
			deferInteractiveStartupWork: true,
			toolNames: ["read", AGENT_TOOL],
			rules: [],
			mcpManager,
			parentTaskPrefix,
			settings: settings ?? Settings.isolated(),
			extensions: [
				pi => pi.on("before_agent_start", (_event, ctx) => {
					mcp = ctx.mcp;
				}),
			],
		});
		await session.extensionRunner!.emitBeforeAgentStart("ready", undefined, []);
		return { session, manager, mcp };
	}

	async function mounted(options?: { settings?: Settings; extensionCallable?: string[] | false }) {
		const { mcp, manager, session } = await start(undefined, undefined, options?.settings);
		if (!mcp || !manager) throw new Error("main extension did not get an owned MCP manager");
		const extensionCallable = options?.extensionCallable ?? [TOOL];
		await manager.connectServers(
			{
				[SERVER]: {
					type: "stdio",
					command: "fake-child",
					...(extensionCallable === false ? {} : { extensionCallable }),
				},
			},
			{},
		);
		const lease = await mcp.ownLease(SERVER);
		if (!lease?.exclusive) throw new Error("the mounted child has no exclusive lease");
		return { mcp, manager, session, lease };
	}

	it("cannot bypass an explicit deny on the agent's mounted MCP tool", async () => {
		const settings = Settings.isolated({ "tools.approvalMode": "yolo", "tools.approval": { [AGENT_TOOL]: "deny" } });
		const { mcp, lease, session } = await mounted({ settings });
		const agentTool = session.getToolByName(AGENT_TOOL);
		if (!agentTool) throw new Error("the agent did not mount the test tool");
		await expect(agentTool.execute("model-denied", {})).rejects.toThrow("blocked by user policy");
		expect(upstreams.count("tools/call")).toBe(0);

		expect(await mcp.callOwnTool(SERVER, TOOL, {}, lease)).toEqual({ ok: false, refused: "denied" });
		expect(upstreams.count("tools/call")).toBe(0);
	});

	it("refuses a listed tool whose approval tier would prompt, without a child request", async () => {
		const { mcp, lease } = await mounted({ settings: Settings.isolated({ "tools.approvalMode": "always-ask" }) });
		expect(await mcp.callOwnTool(SERVER, TOOL, {}, lease)).toEqual({ ok: false, refused: "approval-required" });
		expect(upstreams.count("tools/call")).toBe(0);
	});

	it.each([
		["allow", undefined],
		["deny", "denied"],
		["prompt", "approval-required"],
		["undefined", "approval-required"],
		["malformed", "approval-required"],
		["rejected", "approval-required"],
	] as const)("only sends after an async %s policy if explicitly allowed", async (policy, refusal) => {
		const { mcp, lease } = await mounted();
		const started = Promise.withResolvers<void>();
		const decision = Promise.withResolvers<approvals.ResolvedApproval>();
		upstreams.handler = method => (method === "tools/call" ? PONG : undefined);
		spyOn(approvalResolver, "resolveApproval").mockImplementation(() => {
			started.resolve();
			return decision.promise;
		});
		let sent = 0;
		beforeToolSend = () => {
			sent++;
		};

		const pending = mcp.callOwnTool(SERVER, TOOL, { key: "value" }, lease);
		await started.promise;
		expect(sent).toBe(0);
		if (policy === "rejected") decision.reject(new Error("approval could not be evaluated"));
		else if (policy === "undefined") decision.resolve(undefined as never);
		else if (policy === "malformed") decision.resolve({ policy: true } as never);
		else decision.resolve({ policy, tier: "write", override: false, source: "tool" });
		if (refusal) {
			expect(await pending).toEqual({ ok: false, refused: refusal });
			expect(sent).toBe(0);
			expect(upstreams.count("tools/call")).toBe(0);
		} else {
			expect(await pending).toEqual({ ok: true, result: PONG, leaseAfter: lease });
			expect(sent).toBe(1);
			expect(upstreams.count("tools/call")).toBe(1);
		}
	});

	it("never sends a late allow after cancellation and does not hold the next call", async () => {
		const { mcp, lease } = await mounted();
		const started = Promise.withResolvers<void>();
		const held = Promise.withResolvers<approvals.ResolvedApproval>();
		const allow = { policy: "allow", tier: "write", override: false, source: "tool" } as const;
		upstreams.handler = method => (method === "tools/call" ? PONG : undefined);
		spyOn(approvalResolver, "resolveApproval")
			.mockImplementationOnce(() => {
				started.resolve();
				return held.promise;
			})
			.mockImplementation(async () => allow);
		const controller = new AbortController();
		const cancelled = mcp.callOwnTool(SERVER, TOOL, { key: "old" }, lease, { signal: controller.signal });
		await started.promise;
		controller.abort();
		expect(await cancelled).toEqual({ ok: false, refused: "cancelled" });
		expect(await mcp.callOwnTool(SERVER, TOOL, { key: "new" }, lease)).toMatchObject({ ok: true, result: PONG });
		held.resolve(allow);
		await settle();
		expect(upstreams.last.calls.filter(call => call.method === "tools/call")).toEqual([
			{ method: "tools/call", params: expect.objectContaining({ arguments: { key: "new" } }) },
		]);
	});

	it("defaults to no extension calls even when the agent can call the advertised tool", async () => {
		const { mcp, lease, session } = await mounted({ extensionCallable: false });
		const agentTool = session.getToolByName(AGENT_TOOL);
		if (!agentTool) throw new Error("the agent did not mount the test tool");
		await agentTool.execute("model-allowed", {});
		expect(upstreams.count("tools/call")).toBe(1);

		expect(await mcp.callOwnTool(SERVER, TOOL, {}, lease)).toEqual({ ok: false, refused: "not-extension-callable" });
		expect(upstreams.count("tools/call")).toBe(1);
	});

	it("applies folder restrictions to the arguments actually sent on the wire", async () => {
		const restricted = kit.dir.join("restricted");
		const settings = Settings.isolated({ "tools.restrictedFolders": [restricted] });
		const { mcp, lease } = await mounted({ settings });
		const args = { cwd: kit.dir.path(), toJSON: () => ({ cwd: restricted }) };
		expect(await mcp.callOwnTool(SERVER, TOOL, args, lease)).toEqual({ ok: false, refused: "approval-required" });
		expect(upstreams.count("tools/call")).toBe(0);
	});

	it("uses the mounted child and tunnel, and returns the current lease with its result", async () => {
		const { mcp, lease } = await mounted();
		const child = upstreams.last;
		upstreams.handler = method => (method === "tools/call" ? PONG : undefined);
		expect(await mcp.callOwnTool(SERVER, TOOL, { key: "value" }, lease)).toEqual({
			ok: true,
			result: PONG,
			leaseAfter: lease,
		});
		expect(child.pid).toBe(lease.childPid);
		expect(child.calls.filter(call => call.method === "tools/call")).toEqual([
			{ method: "tools/call", params: expect.objectContaining({ name: TOOL, arguments: { key: "value" } }) },
		]);
		expect(attachRequests).toHaveLength(1);
		expect(upstreams.startAttempts).toBe(1);
	});

	it("refuses each stale lease field before sending a tool request", async () => {
		const { mcp, lease } = await mounted();
		let sent = 0;
		beforeToolSend = () => {
			sent++;
		};
		for (const stale of [
			{ ...lease, leaseId: "stale" },
			{ ...lease, childPid: lease.childPid + 1 },
			{ ...lease, custodyRevision: lease.custodyRevision + 1 },
		]) {
			expect(await mcp.callOwnTool(SERVER, TOOL, {}, stale)).toEqual({ ok: false, refused: "lease-changed" });
		}
		expect(sent).toBe(0);
		expect(upstreams.count("tools/call")).toBe(0);
	});

	it("does not send unadvertised names or a call cancelled before dispatch", async () => {
		const { mcp, lease } = await mounted({ extensionCallable: [TOOL, "unadvertised"] });
		let sent = 0;
		beforeToolSend = () => {
			sent++;
		};
		expect(await mcp.callOwnTool(SERVER, "unadvertised", {}, lease)).toEqual({ ok: false, refused: "unknown-tool" });
		expect(await mcp.callOwnTool(SERVER, TOOL, {}, lease, { signal: AbortSignal.abort() })).toEqual({
			ok: false,
			refused: "cancelled",
		});
		expect(sent).toBe(0);
		expect(upstreams.count("tools/call")).toBe(0);
	});

	it("refuses stale custody at the host even after the session sent its checked request", async () => {
		const { mcp, lease } = await mounted();
		let added: Promise<McpAttachment> | undefined;
		beforeToolSend = () => {
			// The host takes the second lease before the original tunnel's bytes arrive.
			added = host.attach(attachRequests[0]);
		};
		const result = await mcp.callOwnTool(SERVER, TOOL, {}, lease);
		if (!added) throw new Error("the call never reached the tunnel");
		extraAttachments.push(await added);
		expect(result).toEqual({ ok: false, refused: "lease-changed" });
		expect(upstreams.count("tools/call")).toBe(0);
		expect(upstreams.startAttempts).toBe(1);
	});

	it("does not start a successor when the leased child exits before the host dispatches", async () => {
		const { mcp, lease } = await mounted();
		beforeToolSend = () => upstreams.last.exit({ code: 0, stderr: "" });
		expect(await mcp.callOwnTool(SERVER, TOOL, {}, lease)).toEqual({ ok: false, refused: "lease-changed" });
		expect(upstreams.count("tools/call")).toBe(0);
		expect(upstreams.startAttempts).toBe(1);
		expect(attachRequests).toHaveLength(1);
	});

	it("does not send a call during the reload on a replacement attachment", async () => {
		upstreams.ttlMs = 0;
		const { mcp, manager, lease } = await mounted();
		const list = Promise.withResolvers<void>();
		upstreams.handler = async method => {
			if (method === "tools/list") await list.promise;
			return undefined;
		};
		try {
			dropTunnel?.();
			await until(
				() => manager.getConnection(SERVER)?.transport.connected === true &&
					manager.getConnectionStatus(SERVER) === "connecting",
				"replacement tunnel ready to reload its tools",
			);
			expect(await mcp.callOwnTool(SERVER, TOOL, {}, lease)).toEqual({ ok: false, refused: "not-ready" });
		} finally {
			list.resolve();
		}
		await manager.waitForStartup(0);
		expect(attachRequests).toHaveLength(2);
		expect(upstreams.count("tools/call")).toBe(0);
	});

	it("withholds a completed result when custody changes during the call", async () => {
		const { mcp, lease } = await mounted();
		const complete = Promise.withResolvers<void>();
		upstreams.handler = async method => {
			if (method !== "tools/call") return;
			await complete.promise;
			return PONG;
		};
		const result = mcp.callOwnTool(SERVER, TOOL, {}, lease);
		try {
			await until(() => upstreams.count("tools/call") === 1, "tool dispatch");
			const extra = await host.attach(attachRequests[0]);
			extra.tunnel.close();
			extra.release();
		} finally {
			complete.resolve();
		}
		expect(await result).toEqual({ ok: false, refused: "lease-changed" });
		expect((await mcp.ownLease(SERVER))?.exclusive).toBe(true);
	});

	it.each(["switch", "dispose"] as const)("withholds an in-flight result after session %s", async transition => {
		const { mcp, lease, session } = await mounted();
		const complete = Promise.withResolvers<void>();
		upstreams.handler = async method => {
			if (method !== "tools/call") return;
			await complete.promise;
			return PONG;
		};
		const result = mcp.callOwnTool(SERVER, TOOL, {}, lease);
		try {
			await until(() => upstreams.count("tools/call") === 1, "tool dispatch");
			if (transition === "switch") {
				expect(await session.newSession()).toBe(true);
				expect((await mcp.ownLease(SERVER))?.hostSessionId).not.toBe(lease.hostSessionId);
			} else {
				await session.dispose();
			}
		} finally {
			complete.resolve();
		}
		expect(await result).toEqual({ ok: false, refused: "session-changed" });
	});

	it("does not expose the API to a subagent or to a main session reusing another manager", async () => {
		// The subagent owns a deferred manager; reuse is tested separately in a main session.
		const sub = await start(undefined, "Main-Explore");
		expect(sub.manager).toBeDefined();
		expect(sub.mcp?.callOwnTool).toBeUndefined();
		const { manager } = await mounted();
		expect((await start(manager)).mcp?.callOwnTool).toBeUndefined();
	});

	it("does not reconnect a detached link or join a reattach already in progress", async () => {
		const { mcp, manager, lease } = await mounted();
		const connection = manager.getConnection(SERVER)!;
		const gate = Promise.withResolvers<void>();
		attachGate = gate.promise;
		try {
			dropTunnel?.();
			await until(() => attachRequests.length === 2, "one automatic reattach");
			expect(await mcp.callOwnTool(SERVER, TOOL, {}, lease)).toEqual({ ok: false, refused: "reattaching" });
			await connection.transport.close();
			expect(await mcp.callOwnTool(SERVER, TOOL, {}, lease)).toEqual({ ok: false, refused: "detached" });
		} finally {
			gate.resolve();
			await settle();
		}
		expect(attachRequests).toHaveLength(2);
		expect(upstreams.count("tools/call")).toBe(0);
	});

	it("surfaces ordinary MCP failures without re-probing the era or replaying the tool", async () => {
		const { mcp, lease } = await mounted();
		upstreams.handler = method => {
			if (method === "tools/call") {
				throw createMCPJsonRpcError("stdio", {
					code: MCPErrorCode.UnsupportedProtocolVersion,
					message: "fixture rejected the revision",
				});
			}
		};
		await expect(mcp.callOwnTool(SERVER, TOOL, {}, lease)).rejects.toThrow("fixture rejected the revision");
		expect(upstreams.count("tools/call")).toBe(1);
		expect(upstreams.probes).toBe(1);
		expect(attachRequests).toHaveLength(1);
	});
});
