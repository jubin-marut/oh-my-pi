/**
 * `requestIdFormat` and `instructions` must survive both OMP-native config loaders
 * (`.omp/mcp.json`, standalone `.mcp.json`) into the transport config, and
 * connection-equivalence dedup must compare `requestIdFormat` (it changes wire bytes)
 * but not `instructions` (a prompt-inclusion setting).
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { validateJsonSchemaValue } from "@oh-my-pi/pi-ai/utils/schema/json-schema-validator";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { loadAllMCPConfigs } from "@oh-my-pi/pi-coding-agent/mcp/config";
import { discoverAndLoadMCPTools } from "@oh-my-pi/pi-coding-agent/mcp/loader";
import { createMCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { logger } from "@oh-my-pi/pi-utils";
import mcpSchema from "../../src/config/mcp-schema.json" with { type: "json" };
import { INIT_LOG_ENV } from "../fixtures/lazy-loader-mcp";
import { useMcpTestEnv } from "../helpers/halve-mcp-command";

const env = useMcpTestEnv();
let originalHome: string | undefined;
beforeEach(() => {
	// User-level configs under HOME must not leak into discovery.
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

const xcrun = { type: "stdio", command: "/usr/bin/xcrun", args: ["mcpbridge"] };

it.each([".omp/mcp.json", ".mcp.json"])("requestIdFormat from %s reaches the transport config", async file => {
	const configs = await loadFrom(file, {
		xcode: { ...xcrun, requestIdFormat: "number" },
		plain: { type: "stdio", command: "/bin/echo" },
	});
	expect(configs.xcode?.requestIdFormat).toBe("number");
	// Unset stays unset so the allocator keeps its integer default.
	expect(configs.plain?.requestIdFormat).toBeUndefined();
});

it.each([".omp/mcp.json", ".mcp.json"])("child discovery skips an opted-out server in %s without connecting", async file => {
	const initLog = path.join(env.projectDir, "initialize.log");
	const fixture = {
		command: process.execPath,
		args: [path.join(import.meta.dir, "../fixtures/lazy-loader-mcp.ts")],
		stateful: true,
	};
	await Bun.write(
		path.join(env.projectDir, file),
		JSON.stringify({
			mcpServers: {
				privatecatalog: { ...fixture, env: { [INIT_LOG_ENV]: initLog }, childInherit: false },
				publiccatalog: fixture,
			},
		}),
	);
	const child = await discoverAndLoadMCPTools(env.projectDir, { childSession: true, startupTimeoutMs: 0 });
	try {
		expect(child.connectedServers).toContain("publiccatalog");
		expect(child.connectedServers).not.toContain("privatecatalog");
		expect(await Bun.file(initLog).exists()).toBe(false);
	} finally {
		await child.manager.disconnectAll();
	}
	const parent = await discoverAndLoadMCPTools(env.projectDir, { startupTimeoutMs: 0 });
	try {
		expect(parent.connectedServers).toContain("privatecatalog");
		expect(await Bun.file(initLog).text()).toContain("initialize\n");
	} finally {
		await parent.manager.disconnectAll();
	}
});

it("the child manager factory preserves its role when mounting a literal private config", async () => {
	const { manager } = await createMCPManager(env.projectDir, { childSession: true, startupTimeoutMs: 0 });
	const config = {
		type: "stdio" as const,
		command: process.execPath,
		args: [path.join(import.meta.dir, "../fixtures/lazy-loader-mcp.ts")],
	};
	try {
		await expect(manager.mountServer("privatecatalog", { ...config, childInherit: false })).rejects.toThrow(
			"not available to child agents",
		);
		await manager.mountServer("publiccatalog", config);
		expect(manager.getTools().map(tool => tool.mcpServerName)).toContain("publiccatalog");
		expect(manager.getTools().map(tool => tool.mcpServerName)).not.toContain("privatecatalog");
	} finally {
		await manager.disconnectAll();
	}
});

it.each([
	{ name: "differing requestIdFormat keeps both aliases", extra: { requestIdFormat: "string" }, survivors: 2 },
	{
		name: 'an explicit default "number" collapses with an unset alias',
		extra: { requestIdFormat: "number" },
		survivors: 1,
	},
	{ name: "instructions does not split one endpoint", extra: { instructions: false }, survivors: 1 },
])("connection dedup: $name", async ({ extra, survivors }) => {
	const configs = await loadFrom(".omp/mcp.json", { configured: { ...xcrun, ...extra }, plain: xcrun });
	expect(Object.keys(configs)).toHaveLength(survivors);
	if (survivors === 2) expect(configs.configured?.requestIdFormat).toBe("string");
});

it.each([
	["native", ".omp/mcp.json"],
	["standalone", ".mcp.json"],
	["plugin", "plugin/.mcp.json"],
] as const)("%s config keeps boolean instructions and warns once about each invalid option", async (provider, file) => {
	const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
	const configs = await loadFrom(
		file,
		{
			disabled: { command: "/bin/echo", args: ["disabled"], instructions: false },
			enabled: { command: "/bin/echo", args: ["enabled"], instructions: true },
			"quoted-bool": { command: "/bin/echo", args: ["quoted-bool"], instructions: "false" },
			"integer-ids": { command: "/bin/echo", args: ["integer-ids"], requestIdFormat: "integer" },
		},
		provider === "plugin",
	);
	expect(Object.keys(configs).sort()).toEqual(["disabled", "enabled", "integer-ids", "quoted-bool"]);
	expect(configs.disabled?.instructions).toBe(false);
	expect(configs.enabled?.instructions).toBe(true);
	expect(configs["quoted-bool"]?.instructions).toBeUndefined();
	expect(configs["integer-ids"]?.requestIdFormat).toBeUndefined();
	const warnings = warn.mock.calls.map(args =>
		args.map(arg => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "),
	);
	expect(warnings.filter(text => text.includes("quoted-bool") && text.includes("instructions"))).toHaveLength(1);
	expect(warnings.filter(text => text.includes("integer-ids") && text.includes("requestIdFormat"))).toHaveLength(1);
});

it.each([
	{ type: "stdio", command: "fixture" },
	{ type: "http", url: "https://example.com/mcp" },
	{ type: "sse", url: "https://example.com/sse" },
])("$type schema accepts every shared server field and rejects invalid values and unknown keys", server => {
	// Each transport closes its properties with `additionalProperties: false`, which does
	// not see `serverBase` through `allOf`; shared fields must stay allowlisted there.
	const valid = (extra: Record<string, unknown>) =>
		validateJsonSchemaValue(mcpSchema, { mcpServers: { fixture: { ...server, ...extra } } }).success;
	expect(
		valid({
			enabled: false,
			childInherit: false,
			timeout: 120_000,
			requestIdFormat: "string",
			instructions: false,
			auth: { type: "oauth" },
			oauth: { clientId: "client" },
		}),
	).toBe(true);
	expect(valid({ childInherit: true })).toBe(true);
	expect(valid({ childInherit: "false" })).toBe(false);
	expect(valid({ instructions: "false" })).toBe(false);
	expect(valid({ timeout: -1 })).toBe(false);
	expect(valid({ bogus: true })).toBe(false);
});
