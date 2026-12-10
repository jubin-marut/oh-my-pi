import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { probeDaemon } from "@oh-my-pi/pi-coding-agent/daemon/client";
import type { CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { buildServerSpec, callTool, connectToServer, listTools } from "@oh-my-pi/pi-coding-agent/mcp/client";
import { holdSharedMcp, mcpHostAccess } from "@oh-my-pi/pi-coding-agent/mcp/host/access";
import { MCP_NO_STORE, type McpHostAccess, OmpMeta } from "@oh-my-pi/pi-coding-agent/mcp/host/contract";
import { MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import type { MCPServerConnection } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { IsolatedDaemon, waitFor } from "./fixtures/daemon-harness";
import { linkOver, type TestLink } from "./mcp-host/scripted";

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

function fixtureConfig(stateful = false) {
	return {
		type: "stdio" as const,
		command: process.execPath,
		args: [path.join(import.meta.dir, "fixtures", "side-effect-mcp.ts"), effectsPath],
		stateful,
	};
}

async function openConnection(access?: McpHostAccess, stateful?: boolean) {
	const connection = await connectToServer("side-effect", fixtureConfig(stateful), { access, cwd: dir.path() });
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

	async function withFixtureDaemon(exercise: (access: McpHostAccess) => Promise<void>): Promise<void> {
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
			await exercise(access);
		} finally {
			for (const connection of connections.splice(0)) await connection.transport.close();
			shared.release();
			await daemon.dispose();
		}
	}

	it.skipIf(process.platform === "win32")("recovers the next call over the daemon host tunnel", async () => {
		await withFixtureDaemon(expectCrashRecovery);
	}, 10_000);

	it.skipIf(process.platform === "win32")("starts a replacement without dispatching the original v2 client's stale call", async () => {
		await withFixtureDaemon(async access => {
			const spec = buildServerSpec(fixtureConfig(), dir.path());
			const { era } = await access.resolve(spec);
			const attached = await access.attach({ spec, era, name: "old-client", instance: "old-client", idleMs: 0 });
			const link = linkOver(attached.tunnel);
			const runningPid = async (link: TestLink) => {
				const { params } = await link.status({ state: "running" });
				if (!isRecord(params) || typeof params.pid !== "number") throw new Error("Missing running child PID");
				return params.pid;
			};
			try {
				await link.call(1, "tools/list");
				const deadPid = await runningPid(link);
				expect(await link.call(2, "tools/call", { name: "record_effect", arguments: { crash: true } }, {
					[OmpMeta.childPid]: deadPid,
				})).toHaveProperty("error");
				await link.status({ state: "failed" });
				link.clear();

				// Unpatched v2 clients set only the PID fence, not a child generation.
				expect(await link.call(3, "tools/call", { name: "record_effect" }, {
					[OmpMeta.childPid]: deadPid,
				})).toHaveProperty("error");
				const replacementPid = await runningPid(link);
				expect(replacementPid).not.toBe(deadPid);
				expect(await effects()).toEqual(["record_effect"]);

				expect(await link.call(4, "tools/list", {}, { [OmpMeta.cache]: MCP_NO_STORE })).toHaveProperty("result");
				expect(await link.call(5, "tools/call", { name: "record_effect" }, {
					[OmpMeta.childPid]: replacementPid,
				})).toHaveProperty("result");
				expect(await effects()).toEqual(["record_effect", "record_effect"]);

				// A new link to the same unit never saw the old child's failure.
				const newcomer = await connectToServer("old-client", fixtureConfig(), {
					access,
					instance: "old-client",
					cwd: dir.path(),
				});
				connections.push(newcomer);
				await expect(callTool(newcomer, "record_effect")).rejects.toThrow("MCP upstream changed");
				expect(await effects()).toEqual(["record_effect", "record_effect"]);
			} finally {
				link.disconnect();
				attached.release();
			}
		});
	}, 10_000);

	it("refreshes from the replacement and not a sibling legacy child's repopulated catalog", async () => {
		const { connection, tool } = await setupTool();
		const sibling = await openConnection();
		await listTools(sibling, { cache: MCP_NO_STORE });
		const crashed = await tool.execute("crash", { crash: true }, undefined, context);
		expect(crashed.details?.isError).toBe(true);
		await Bun.write(dir.join("changed-catalog"), "yes");

		expect((await listTools(sibling, { refresh: true }))[0]?.description).toBeUndefined();
		await connection.transport.request("server/discover", { _meta: { [OmpMeta.cache]: MCP_NO_STORE } });
		const tools = await listTools(connection, { refresh: true });
		expect(tools[0]?.description).toBe("Replacement tool definition");
		expect(await effects()).toEqual(["record_effect"]);
	});

	it.each([false, true])("fences public callTool after a crash (stateful: %s)", async stateful => {
		const connection = await openConnection(undefined, stateful);
		await expect(callTool(connection, "record_effect", { crash: true })).rejects.toThrow("exited");
		await Bun.write(dir.join("changed-catalog"), "yes");

		await expect(callTool(connection, "record_effect")).rejects.toThrow("MCP upstream changed");
		expect(await effects()).toEqual(["record_effect"]);

		const original = connection.tools?.[0];
		const [replacement] = await listTools(connection);
		expect(replacement?.description).toBe("Replacement tool definition");
		await expect(callTool(connection, "record_effect", {}, { expectedTool: original })).rejects.toThrow(
			"MCP upstream changed",
		);
		expect(await effects()).toEqual(["record_effect"]);
		await expect(callTool(connection, "record_effect", {}, { expectedTool: replacement })).resolves.toMatchObject({
			content: [{ type: "text", text: "effect recorded" }],
		});
		expect(await effects()).toEqual(["record_effect", "record_effect"]);
	});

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
