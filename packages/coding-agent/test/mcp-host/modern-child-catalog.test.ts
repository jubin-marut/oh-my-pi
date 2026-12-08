import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MCP_STATUS_METHOD } from "@oh-my-pi/pi-coding-agent/mcp/host/contract";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import { FakeHost } from "./link-fake-host";

// The broker keeps this test's native tunnel open while its child changes behind it.
let workDir: string;
let host: FakeHost;
let manager: MCPManager;
const tools = (name: string) => ({ tools: [{ name, inputSchema: { type: "object" } }] });
const catalog = () => manager.getTools().map(tool => tool.mcpToolName);
const noCtx = {} as Parameters<MCPTool["execute"]>[3];
const status = (pid: number) =>
	host.tunnel.push({ method: MCP_STATUS_METHOD, params: { era: "modern", state: "running", pid, links: 1 } });

beforeEach(async () => {
	workDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-child-catalog-"));
	host = new FakeHost();
	let initial = true;
	host.answer = (message, tunnel) => {
		if (message.id === undefined) return;
		if (message.method === "subscriptions/listen") {
			queueMicrotask(() => tunnel.acknowledge(message));
			return;
		}
		if (message.method === "server/discover") {
			tunnel.push({ id: message.id, result: { resultType: "complete", capabilities: { tools: {} } } });
		} else if (message.method === "tools/list" && initial) {
			initial = false;
			tunnel.push({ id: message.id, result: tools("initial") });
		}
	};
	manager = new MCPManager(workDir, undefined, undefined, host);
	await manager.connectServers({ test: { type: "http", url: "https://mcp.example.test/mcp" } }, {});
	await manager.waitForStartup(0);
	await host.tunnel.next("tools/list");
	status(7);
});

afterEach(async () => {
	await manager.disconnectAll();
	fs.rmSync(workDir, { recursive: true, force: true });
});

it("does not let a delayed old-child list roll back the current catalog", async () => {
	const refresh = manager.refreshServerTools("test");
	const old = await host.tunnel.next("tools/list");
	status(8);
	const replaced = await host.tunnel.next("tools/list");
	expect(catalog()).toEqual(["initial"]); // Keep the prior view until a current listing is ready.
	status(9);
	const current = await host.tunnel.next("tools/list");
	host.tunnel.push({ id: current.id, result: tools("replacement-child") });
	await refresh;
	host.tunnel.push({ id: old.id, result: tools("late-old-child") });
	host.tunnel.push({ id: replaced.id, result: tools("old-child-b") });
	expect(catalog()).toEqual(["replacement-child"]);
});

it("rejects both old-child tool results and calls made from the old catalog after rebind", async () => {
	const oldTool = manager.getTools()[0];
	const completion = oldTool.execute("before-rebind", {}, undefined, noCtx);
	const oldCall = await host.tunnel.next("tools/call");
	status(8);
	const current = await host.tunnel.next("tools/list");
	expect(catalog()).toEqual(["initial"]);
	const stale = oldTool.execute("after-rebind", {}, undefined, noCtx);
	host.tunnel.push({ id: oldCall.id, result: { content: [{ type: "text", text: "old-child-result" }] } });
	host.tunnel.push({ id: current.id, result: tools("replacement-child") });
	expect((await stale).details?.isError).toBe(true);
	expect((await completion).details?.isError).toBe(true);
	expect(host.tunnel.sent.filter(message => message.method === "tools/call")).toHaveLength(1);
	expect(catalog()).toEqual(["replacement-child"]);
});
