import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { probeDaemon } from "@oh-my-pi/pi-coding-agent/daemon/client";
import type { CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { connectToServer, listTools } from "@oh-my-pi/pi-coding-agent/mcp/client";
import { holdSharedMcp, mcpHostAccess } from "@oh-my-pi/pi-coding-agent/mcp/host/access";
import type { McpHostAccess } from "@oh-my-pi/pi-coding-agent/mcp/host/contract";
import { MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import type { MCPServerConnection } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { IsolatedDaemon, waitFor } from "./fixtures/daemon-harness";

const connections: MCPServerConnection[] = [];
let dir: TempDir;
let effectsPath: string;
let auth: AuthStorage;
let context: CustomToolContext;

beforeEach(async () => {
	dir = TempDir.createSync("@omp-mcp-no-replay-");
	effectsPath = dir.join("effects.txt");
	auth = await AuthStorage.create(":memory:");
	context = {
		sessionManager: SessionManager.inMemory(),
		modelRegistry: new ModelRegistry(auth),
		model: undefined,
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
	};
});

afterEach(async () => {
	for (const connection of connections) await connection.transport.close();
	connections.length = 0;
	auth.close();
	await dir.remove();
});

async function openConnection(access?: McpHostAccess): Promise<MCPServerConnection> {
	const connection = await connectToServer(
		"side-effect",
		{
			type: "stdio",
			command: process.execPath,
			args: [path.join(import.meta.dir, "fixtures", "side-effect-mcp.ts"), effectsPath],
		},
		{ access, cwd: dir.path() },
	);
	connections.push(connection);
	await listTools(connection);
	return connection;
}

async function effects(): Promise<string[]> {
	return (await Bun.file(effectsPath).text()).trimEnd().split("\n").filter(Boolean);
}

describe("MCP tool calls after dispatch", () => {
	async function setupTool(access?: McpHostAccess) {
		const connection = await openConnection(access);
		let reconnects = 0;
		const tool = new MCPTool(connection, connection.tools![0], async () => {
			reconnects++;
			return openConnection(access);
		});
		return { tool, connection, reconnects: () => reconnects };
	}

	async function expectCrashRecovery(access?: McpHostAccess) {
		const { tool, reconnects } = await setupTool(access);

		const failed = await tool.execute("crash", { crash: true }, undefined, context);

		expect(failed.details?.isError).toBe(true);
		const diagnostic = failed.content[0];
		if (diagnostic?.type !== "text") throw new Error("Expected MCP failure diagnostics");
		expect(diagnostic.text).toContain("retryable: no");
		expect(diagnostic.text).toContain("may already have run; check its effect before retrying");
		expect(reconnects()).toBe(0);
		expect(await effects()).toEqual(["record_effect"]);

		const recovered = await tool.execute("recover", {}, undefined, context);

		expect(recovered.details?.isError).toBeFalsy();
		expect(recovered.content).toEqual([{ type: "text", text: "effect recorded" }]);
		// The host starts a fresh server for the next request; the session has nothing to reconnect.
		expect(reconnects()).toBe(0);
		expect(await effects()).toEqual(["record_effect", "record_effect"]);
	}

	it("does not replay a crashed MCPTool call and recovers for the next call", async () => {
		await expectCrashRecovery();
	});

	it.skipIf(process.platform === "win32")("recovers the next call over the daemon host tunnel", async () => {
		const daemon = await IsolatedDaemon.create();
		const entry = path.join(import.meta.dir, "..", "src", "daemon", "server.ts");
		const shared = holdSharedMcp(true);
		try {
			const child = Bun.spawn(
				[
					process.execPath,
					"-e",
					`import { startDaemonFromEnvironment } from ${JSON.stringify(entry)};
					await startDaemonFromEnvironment();`,
				],
				{ env: process.env, stderr: "inherit" },
			);
			daemon.track(child.pid);
			const ready = await waitFor(() => probeDaemon(), "fixture daemon", 3_000);
			ready.close();
			const access = await mcpHostAccess();
			expect(access.shared).toBe(true);
			await expectCrashRecovery(access);
		} finally {
			for (const connection of connections.splice(0)) await connection.transport.close();
			shared.release();
			await daemon.dispose();
		}
	}, 10_000);

	it("does not dispatch a fresh call if the replacement offers a different tool definition", async () => {
		const { tool, reconnects } = await setupTool();
		const crashed = await tool.execute("crash", { crash: true }, undefined, context);
		expect(crashed.details?.isError).toBe(true);
		await Bun.write(dir.join("changed-catalog"), "yes");

		const result = await tool.execute("stale-definition", {}, undefined, context);
		expect(result.details?.isError).toBe(true);
		expect(result.content[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining("MCP upstream changed"),
		});
		expect(reconnects()).toBe(0);
		expect(await effects()).toEqual(["record_effect"]);
	});

	it("bounds repeated crashes without replaying any invocation", async () => {
		const { tool, reconnects } = await setupTool();
		for (let n = 1; n <= 5; n++) {
			const crashed = await tool.execute(`crash-${n}`, { crash: true }, undefined, context);
			expect(crashed.content[0]).toMatchObject({
				type: "text",
				text: expect.stringContaining("may already have run"),
			});
			expect(await effects()).toEqual(Array(n).fill("record_effect"));
		}
		const refused = await tool.execute("after-crash-limit", {}, undefined, context);
		expect(refused.content[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining("failed 5 times"),
		});
		expect(reconnects()).toBe(0);
		expect(await effects()).toEqual(Array(5).fill("record_effect"));
	});

	it("reconnects and retries a definitely unsent call exactly once", async () => {
		const { tool, connection, reconnects } = await setupTool();
		await connection.transport.close();

		const result = await tool.execute("unsent", {}, undefined, context);

		expect(result.content).toEqual([{ type: "text", text: "effect recorded" }]);
		expect(result.details?.isError).toBeFalsy();
		expect(reconnects()).toBe(1);
		expect(await effects()).toEqual(["record_effect"]);
	});

	it("does not dispatch when reconnect becomes ready after a stalled deadline but before the timer fires", async () => {
		const connection = await openConnection();
		const replacement = await openConnection();
		connection.config.timeout = 5_000;
		await connection.transport.close();
		const now = performance.now.bind(performance);
		let elapsed = 0;
		const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + elapsed);
		try {
			const tool = new MCPTool(connection, connection.tools![0], async () => {
				elapsed = 5_001;
				return replacement;
			});
			const result = await tool.execute("late-reconnect", {}, undefined, context);
			expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("was not sent before") });
			expect(await Bun.file(effectsPath).exists()).toBe(false);
		} finally {
			clock.mockRestore();
		}
	});

	it("does not replay a tool that wrote an effect before returning an expired-session error", async () => {
		const { tool, reconnects } = await setupTool();
		const result = await tool.execute("expired-session", { expiredSession: true }, undefined, context);
		expect(result.content[0]).toMatchObject({
			type: "text",
			text: expect.stringMatching(/result unknown.*may already have run/),
		});
		expect(reconnects()).toBe(0);
		expect(await effects()).toEqual(["record_effect"]);
	});
});
