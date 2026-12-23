import { describe, expect, it } from "bun:test";
import { ClientCapabilitiesSchema, InitializeRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { encodeJsonLine } from "@oh-my-pi/pi-coding-agent/mcp/host/contract";
import { MCP_LEGACY_INITIALIZE_PARAMS } from "@oh-my-pi/pi-coding-agent/mcp/host/legacy-session";

describe("legacy initialize wire params", () => {
	it("serializes capability values as objects accepted by the MCP initialize schema", () => {
		const wire: unknown = JSON.parse(
			encodeJsonLine({ jsonrpc: "2.0", id: 1, method: "initialize", params: MCP_LEGACY_INITIALIZE_PARAMS }),
		);
		expect(InitializeRequestSchema.safeParse(wire).success).toBe(true);
		expect(
			ClientCapabilitiesSchema.safeParse({ experimental: { durableStatus: true } }).success,
			"the invalid boolean fixture must be rejected independently of production",
		).toBe(false);
	});
});
