import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomTool, CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { createAgentSession, type CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createMCPProxyTools, followMCPTools } from "@oh-my-pi/pi-coding-agent/task/executor";
import { TempDir } from "@oh-my-pi/pi-utils";
import { manyToolName } from "./fixtures/many-tools-mcp";
import { CALL_LOG_ENV, LOADER_TOOL } from "./fixtures/lazy-loader-mcp";

const FIXTURE_PATH = path.join(import.meta.dir, "fixtures", "many-tools-mcp.ts");

function fixtureConfig(): MCPStdioServerConfig {
	return { type: "stdio", command: process.execPath, args: [FIXTURE_PATH] };
}

function serversOf(session: AgentSession): string[] {
	const servers = new Set<string>();
	for (const name of session.getEnabledToolNames()) {
		const match = /^mcp__([a-z]+)_/.exec(name);
		if (match?.[1]) servers.add(match[1]);
	}
	return [...servers].sort();
}

describe("subagent session MCP tools follow the shared manager", () => {
	let dir: TempDir;
	let authStorage: AuthStorage;
	let manager: MCPManager;
	const sessions: AgentSession[] = [];

	beforeEach(async () => {
		dir = await TempDir.create("@omp-subagent-mcp-follow-");
		authStorage = await AuthStorage.create(dir.join("auth.db"));
		authStorage.keys.setRuntime("openai", "test-key");
		manager = new MCPManager(dir.path(), async () => ({ configs: {}, sources: {}, exaApiKeys: [] }));
	});

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose().catch(() => {});
		await manager.disconnectAll();
		authStorage.close();
		await dir.remove();
	});

	async function reload(...servers: string[]): Promise<void> {
		await manager.disconnectAll();
		await manager.connectServers(Object.fromEntries(servers.map(name => [name, fixtureConfig()])), {}, undefined, 0);
		for (const session of sessions) await session.runToolRegistryMutation(async () => undefined);
	}

	async function spawnChild(scope: string, customTools: CustomTool[] = [], overrides: CreateAgentSessionOptions = {}) {
		const follower = followMCPTools(manager, { scope }, new Set(customTools.map(tool => tool.name)));
		const { session } = await createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			modelRegistry: new ModelRegistry(authStorage),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
			skipPythonPreflight: true,
			mcpManager: manager,
			mcpTools: follower.proxyTools(),
			mcpToolScope: follower.scope,
			parentTaskPrefix: scope,
			customTools,
			...overrides,
		});
		sessions.push(session);
		follower.bind(session);
		return session;
	}

	it("adds and removes a live child's MCP tools across parent reloads", async () => {
		await reload("alpha");
		const child = await spawnChild("Follow-1");
		expect(serversOf(child)).toEqual(["alpha"]);

		// Parent: `/mcp add bravo`, then `/mcp reload`.
		await reload("alpha", "bravo");
		expect(serversOf(child)).toEqual(["alpha", "bravo"]);

		// Parent: remove alpha, then `/mcp reload`. Its proxies must leave the child too.
		await reload("bravo");
		expect(serversOf(child)).toEqual(["bravo"]);
	}, 20_000);

	it.each([undefined, "owner"])("does not honor the owner id supplied by a child (explicit scope: %s)", async scope => {
		const callLog = dir.join("spoof-calls");
		await manager.mountServer("privatecatalog", {
			type: "stdio",
			command: process.execPath,
			args: [path.join(import.meta.dir, "fixtures/lazy-loader-mcp.ts")],
			env: { [CALL_LOG_ENV]: callLog },
			childInherit: false,
		});
		const toolName = `mcp__privatecatalog_${LOADER_TOOL}`;
		const ownerTool = manager.getTools().find(tool => tool.name === toolName);
		if (!ownerTool) throw new Error("missing owner tool");
		const ctx = {} as CustomToolContext;
		expect((await ownerTool.execute("owner-call", {}, undefined, ctx)).content).toEqual([{ type: "text", text: "ok" }]);
		expect(createMCPProxyTools(manager, "owner")).toEqual([]);
		const child = await spawnChild("owner", [], {
			parentAgentId: "parent",
			mcpToolScope: scope,
			sessionManager: SessionManager.inMemory(dir.path(), undefined, { sessionId: "owner" }),
			mcpTools: [ownerTool],
		});
		expect(child.getEnabledToolNames()).not.toContain(toolName);
		const model = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", name: toolName, arguments: {} }] },
				{ content: ["done"] },
			],
		});
		child.agent.streamFn = model.stream;
		await child.prompt("Check the catalog.");
		expect(model.calls[1]?.context.messages.find(message => message.role === "toolResult" && message.toolName === toolName))
			.toMatchObject({ isError: true });
		const release = manager.trackToolCall("owner", "spoofed-dispatch");
		try {
			expect((await ownerTool.execute("spoofed-dispatch", {}, undefined, ctx)).details).toMatchObject({ isError: true });
		} finally {
			release();
		}
		expect(await Bun.file(callLog).text()).toBe(`${LOADER_TOOL}\n`);
	}, 20_000);

	it("revokes existing child and grandchild proxies when a server opts out", async () => {
		const callLog = dir.join("catalog-calls");
		const config: MCPStdioServerConfig = {
			type: "stdio",
			command: process.execPath,
			args: [path.join(import.meta.dir, "fixtures", "lazy-loader-mcp.ts")],
			env: { [CALL_LOG_ENV]: callLog },
		};
		await manager.connectServers({ alpha: config }, {}, undefined, 0);
		const child = await spawnChild("child-view");
		const grandchild = followMCPTools(manager, { scope: "grandchild-view", seed: "child-view" });
		const find = (tools: CustomTool[]) => {
			const tool = tools.find(candidate => candidate.mcpToolName === LOADER_TOOL);
			if (!tool) throw new Error("missing catalog tool");
			return tool;
		};
		try {
			const ctx = {} as CustomToolContext;
			const childProxy = find(createMCPProxyTools(manager, "child-view"));
			const grandchildProxy = find(grandchild.proxyTools());
			const ownerTool = find(manager.getTools());
			await ownerTool.execute("owner", {}, undefined, ctx);
			manager.updateServerConfig("alpha", { ...config, childInherit: false });
			await Promise.resolve(); // Let the follower enqueue its rebind before waiting for the registry.
			await child.runToolRegistryMutation(async () => undefined);
			expect(serversOf(child)).toEqual([]);
			expect(grandchild.proxyTools()).toEqual([]);
			for (const proxy of [childProxy, grandchildProxy]) {
				const denied = await proxy.execute("stale-proxy", {}, undefined, ctx);
				expect(denied.details).toMatchObject({ isError: true });
				expect(denied.content).toEqual([{ type: "text", text: expect.stringContaining("not available") }]);
			}
			// A call that reaches the raw parent tool still has to pass dispatch authorization.
			const release = manager.trackToolCall("grandchild-view", "stale-raw-tool");
			try {
				const denied = await ownerTool.execute("stale-raw-tool", {}, undefined, ctx);
				expect(denied.details).toMatchObject({ isError: true });
			} finally {
				release();
			}
			const ownerAfterRevocation = await ownerTool.execute("owner-after-opt-out", {}, undefined, ctx);
			expect(ownerAfterRevocation.content).toEqual([{ type: "text", text: "ok" }]);
			// Losing server metadata cannot turn a formerly callable proxy into an unscoped call.
			await manager.disconnectAll();
			expect(manager.canAccessServer("alpha", "grandchild-view")).toBe(false);
			const unknown = await grandchildProxy.execute("unknown-server", {}, undefined, ctx);
			expect(unknown.details).toMatchObject({ isError: true });
			expect(await Bun.file(callLog).text()).toBe(`${LOADER_TOOL}\n${LOADER_TOOL}\n`);
		} finally {
			grandchild.dispose();
		}
	}, 20_000);

	it("keeps a child's explicitly supplied same-name tool over the MCP proxy, before and after a reload", async () => {
		await reload("alpha");
		const collidingName = `mcp__alpha_${manyToolName(0)}`;
		const KERNEL_RESULT = "kernel-defined tool ran";
		const kernelTool: CustomTool = {
			name: collidingName,
			label: collidingName,
			description: "Kernel-defined tool sharing an MCP tool's minted name.",
			parameters: { type: "object", properties: {} },
			execute: async () => ({ content: [{ type: "text", text: KERNEL_RESULT }] }),
		};
		const child = await spawnChild("Follow-2", [kernelTool]);
		const runColliding = async (): Promise<string> => {
			const tool = child.getToolByName(collidingName);
			if (!tool) throw new Error(`${collidingName} missing from the child`);
			const result = await tool.execute("call-colliding", {});
			return result.content.map(part => (part.type === "text" ? part.text : "")).join("");
		};
		expect(await runColliding()).toBe(KERNEL_RESULT);

		// Parent `/mcp reload`: the rebind must not hand the name back to the MCP proxy.
		await reload("alpha");
		expect(await runColliding()).toBe(KERNEL_RESULT);
		// The rest of alpha's proxies still follow the reload.
		expect(child.getEnabledToolNames()).toContain(`mcp__alpha_${manyToolName(1)}`);
	}, 20_000);
});
