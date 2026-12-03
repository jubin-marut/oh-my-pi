import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { validateJsonSchemaValue } from "@oh-my-pi/pi-ai/utils/schema/json-schema-validator";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { buildServerSpec, connectToServer, disconnectServer } from "@oh-my-pi/pi-coding-agent/mcp/client";
import { loadAllMCPConfigs } from "@oh-my-pi/pi-coding-agent/mcp/config";
import { mcpIdentity, mcpUnitKey, mcpUnitPolicy } from "@oh-my-pi/pi-coding-agent/mcp/host/contract";
import type { McpEndpoint } from "@oh-my-pi/pi-coding-agent/mcp/host/endpoint";
import { LocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { McpStore } from "@oh-my-pi/pi-coding-agent/mcp/host/store";
import { logger } from "@oh-my-pi/pi-utils";
import mcpSchema from "../../src/config/mcp-schema.json" with { type: "json" };
import { useMcpTestEnv } from "../helpers/halve-mcp-command";
import { attachLink, ScriptedUpstreams, scriptedEndpoint, stdioSpec, until } from "./scripted";

describe("per-server stateful MCP option", () => {
	const env = useMcpTestEnv();
	let originalHome: string | undefined;

	beforeEach(() => {
		originalHome = process.env.HOME;
		process.env.HOME = env.agentDir;
		vi.spyOn(os, "homedir").mockReturnValue(env.agentDir);
	});

	afterEach(() => {
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
	});

	async function loadFrom(file: string, mcpServers: Record<string, unknown>, plugin = false) {
		await Bun.write(path.join(env.projectDir, file), JSON.stringify({ mcpServers }));
		clearFsCache();
		const { configs } = await loadAllMCPConfigs(env.projectDir, {
			extensionRoots: {
				explicit: plugin ? [path.join(env.projectDir, "plugin")] : [],
				mode: "explicit-only",
				configured: [],
				configuredLevel: "project",
			},
		});
		return configs;
	}

	it.each([
		["native", ".omp/mcp.json"],
		["standalone", ".mcp.json"],
		["plugin", "plugin/.mcp.json"],
	] as const)("%s config parses boolean stateful and warns on invalid values", async (_provider, file) => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const configs = await loadFrom(
			file,
			{
				durable: { command: "/bin/echo", args: ["durable"], stateful: true },
				plain: { command: "/bin/echo", args: ["plain"], stateful: false },
				bad: { command: "/bin/echo", args: ["bad"], stateful: "yes" },
			},
			file.startsWith("plugin/"),
		);
		expect(configs.durable?.stateful).toBe(true);
		expect(configs.plain?.stateful).toBe(false);
		expect(configs.bad?.stateful).toBeUndefined();
		expect(warn).toHaveBeenCalled();
	});

	it("schema accepts boolean stateful and rejects non-boolean stateful", () => {
		const valid = validateJsonSchemaValue(mcpSchema, {
			mcpServers: {
				durable: { type: "stdio", command: "/bin/echo", stateful: true },
				remote: { type: "http", url: "https://example.invalid/mcp", stateful: false },
			},
		});
		expect(valid.success).toBe(true);

		const invalid = validateJsonSchemaValue(mcpSchema, {
			mcpServers: {
				durable: { type: "stdio", command: "/bin/echo", stateful: "true" },
			},
		});
		expect(invalid.success).toBe(false);
	});

	it("connection dedup separates stateful: true from unset/false while collapsing stateful: false with unset", async () => {
		const base = { type: "stdio", command: "/bin/echo", args: ["same"] };
		const separated = await loadFrom(".omp/mcp.json", {
			stateful: { ...base, stateful: true },
			plain: base,
		});
		expect(Object.keys(separated)).toHaveLength(2);

		const collapsed = await loadFrom(".omp/mcp.json", {
			explicitFalse: { ...base, stateful: false },
			plain: base,
		});
		expect(Object.keys(collapsed)).toHaveLength(1);
	});

	it("isolates modern and legacy stateful units per instance and sets unit-level idleMs to 0", () => {
		const baseSpec = buildServerSpec({ type: "stdio", command: "/bin/echo", args: ["durable"] }, "/tmp");
		const statefulSpec = buildServerSpec(
			{ type: "stdio", command: "/bin/echo", args: ["durable"], stateful: true },
			"/tmp",
		);
		expect(baseSpec.stateful).toBeUndefined();
		expect(statefulSpec.stateful).toBe(true);

		expect(mcpUnitKey(baseSpec, "modern", "inst-a")).toBe(mcpUnitKey(baseSpec, "modern", "inst-b"));
		expect(mcpUnitKey(statefulSpec, "modern", "inst-a")).not.toBe(mcpUnitKey(statefulSpec, "modern", "inst-b"));
		expect(mcpUnitKey(statefulSpec, "modern", "inst-a")).toBe(`${mcpIdentity(statefulSpec)}#stateful#modern#inst-a`);
		// Legacy stateful and stateless servers — and modern vs legacy stateful eras — must never collide on unit key.
		expect(mcpUnitKey(statefulSpec, "legacy", "inst-a")).not.toBe(mcpUnitKey(baseSpec, "legacy", "inst-a"));
		expect(mcpUnitKey(statefulSpec, "legacy", "inst-a")).not.toBe(mcpUnitKey(statefulSpec, "modern", "inst-a"));
		expect(mcpUnitPolicy(baseSpec, "modern", 300_000).idleMs).toBe(300_000);
		expect(mcpUnitPolicy(statefulSpec, "modern", 300_000).idleMs).toBe(0);
	});
});

describe("stateful MCP endpoint and client lifecycle", () => {
	let store: McpStore;
	let upstreams: ScriptedUpstreams;
	let host: LocalMcpHost;
	let endpoints: McpEndpoint[];

	beforeEach(() => {
		store = McpStore.memory();
		upstreams = new ScriptedUpstreams();
		host = new LocalMcpHost({ store, upstreams });
		endpoints = [];
	});

	afterEach(async () => {
		for (const endpoint of endpoints) await endpoint.stop("test over");
		await host.dispose();
	});

	it("never idle-stops a modern stateful upstream while its session stays attached", async () => {
		const endpoint = scriptedEndpoint({
			store,
			upstreams,
			idleMs: 25,
			era: "modern",
			spec: { ...stdioSpec("durable"), stateful: true },
		});
		endpoints.push(endpoint);
		const link = attachLink(endpoint);
		await link.call(1, "server/discover", {});
		const peer = upstreams.last;
		await link.status({ state: "running", pid: peer.pid });

		// Real short wait verifying the platform idle timer does not fire past idleMs (25ms).
		await Bun.sleep(90);
		expect(peer.gone).toBe(false);
		expect(peer.closeReasons).toEqual([]);
		expect(endpoint.pids()).toEqual([peer.pid]);
	});

	it("eagerly connects past cached discovery, stays alive past idleMs, isolates instances, and stops on disconnect", async () => {
		const baseConfig = { type: "stdio" as const, command: "scripted", args: ["durable"] };
		const statefulConfig = { ...baseConfig, stateful: true };
		const access = {
			shared: false,
			resolve: (spec: Parameters<LocalMcpHost["resolve"]>[0], signal?: AbortSignal) => host.resolve(spec, signal),
			attach: (req: Parameters<LocalMcpHost["attach"]>[0], signal?: AbortSignal) => host.attach(req, signal),
			onReconnect: () => host.onReconnect(),
		};
		// Seed the shared store by connecting a stateless modern session first, then letting it idle-stop.
		const seed = await connectToServer("durable", baseConfig, {
			cwd: "/tmp",
			instance: "seed",
			idleMs: 20,
			access,
		});
		const seedPeer = upstreams.last;
		await disconnectServer(seed);
		await until(() => seedPeer.gone, "seed upstream stopped");
		const attemptsAfterSeed = upstreams.startAttempts;

		// A subsequent stateless session answers server/discover from the warm store without starting a peer.
		const lazy = await connectToServer("durable", baseConfig, {
			cwd: "/tmp",
			instance: "lazy-1",
			idleMs: 20,
			access,
		});
		expect(upstreams.startAttempts).toBe(attemptsAfterSeed);
		await disconnectServer(lazy);

		// A stateful session bypasses cached discovery, starts its upstream eagerly, and stays alive past idleMs.
		const first = await connectToServer("durable", statefulConfig, {
			cwd: "/tmp",
			instance: "session-1",
			idleMs: 20,
			access,
		});
		expect(upstreams.startAttempts).toBe(attemptsAfterSeed + 1);
		const peer1 = upstreams.last;

		// A second concurrent stateful session gets its own isolated upstream process.
		const second = await connectToServer("durable", statefulConfig, {
			cwd: "/tmp",
			instance: "session-2",
			idleMs: 20,
			access,
		});
		expect(upstreams.startAttempts).toBe(attemptsAfterSeed + 2);
		const peer2 = upstreams.last;
		expect(peer2.pid).not.toBe(peer1.pid);

		// Both stay running well past idleMs while attached.
		await Bun.sleep(80);
		expect(peer1.gone).toBe(false);
		expect(peer2.gone).toBe(false);

		// Disconnecting session-1 immediately stops peer1 without affecting peer2.
		await disconnectServer(first);
		await until(() => peer1.gone, "peer1 stopped on disconnect");
		expect(peer2.gone).toBe(false);

		// Disconnecting session-2 immediately stops peer2.
		await disconnectServer(second);
		await until(() => peer2.gone, "peer2 stopped on disconnect");
	});

	it("retargets an existing link when toggling stateful: false -> true via retarget", async () => {
		const baseConfig = { type: "stdio" as const, command: "scripted", args: ["toggle"] };
		const statefulConfig = { ...baseConfig, stateful: true };
		const access = {
			shared: false,
			resolve: (spec: Parameters<LocalMcpHost["resolve"]>[0], signal?: AbortSignal) => host.resolve(spec, signal),
			attach: (req: Parameters<LocalMcpHost["attach"]>[0], signal?: AbortSignal) => host.attach(req, signal),
			onReconnect: () => host.onReconnect(),
		};
		const reattached: boolean[] = [];
		const conn = await connectToServer("toggle", baseConfig, {
			cwd: "/tmp",
			instance: "inst-toggle",
			idleMs: 25,
			access,
			onReattach: change => {
				reattached.push(change.identityChanged);
			},
		});
		const statefulSpec = buildServerSpec(statefulConfig, "/tmp");
		await conn.transport.retarget(statefulSpec);
		expect(conn.transport.spec.stateful).toBe(true);
		expect(reattached).toEqual([true]);
		// Eagerly invoke on the new stateful unit and verify it does not idle-stop past idleMs.
		await conn.transport.request("server/discover", {});
		const statefulPeer = upstreams.last;
		// Real short wait verifying the platform idle timer does not fire past idleMs (25ms).
		await Bun.sleep(80);
		expect(statefulPeer.gone).toBe(false);
		await disconnectServer(conn);
		await until(() => statefulPeer.gone, "retargeted stateful peer stopped on disconnect");
	});
});
