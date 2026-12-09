import { logger } from "@oh-my-pi/pi-utils";

const DEFAULT_MCP_TIMEOUT_MS = 30_000;
const DEFAULT_MCP_TOOL_CALL_TIMEOUT_MS = 600_000;
/** Hard cap on a default-deadline tool call that keeps reporting progress. */
const DEFAULT_MCP_TOOL_CALL_MAX_TOTAL_MS = 3_600_000;
/** Largest delay accepted by the runtime's timers without integer overflow. */
const MAX_TIMER_MS = 2_147_483_647;
const MCP_TIMEOUT_ENV = "OMP_MCP_TIMEOUT_MS";
const DEFAULT_MCP_STARTUP_TIMEOUT_MS = 250;
const MCP_STARTUP_TIMEOUT_ENV = "OMP_MCP_STARTUP_TIMEOUT_MS";

function envTimeoutMs(): number | undefined {
	const raw = Bun.env[MCP_TIMEOUT_ENV]?.trim();
	if (!raw) return undefined;
	const value = Number(raw);
	if (Number.isFinite(value) && value >= 0) return value;
	logger.warn("Ignoring invalid OMP_MCP_TIMEOUT_MS env value; expected a non-negative number", {
		value: raw,
	});
	return undefined;
}

export function resolveMCPTimeoutMs(configTimeout?: number): number {
	return envTimeoutMs() ?? configTimeout ?? DEFAULT_MCP_TIMEOUT_MS;
}

/** Headroom over a tool's own requested wait, so its result can still arrive. */
const TOOL_TIMEOUT_ARG_MARGIN_MS = 30_000;
const SECONDS_ARG = /(?:^|_)(?:s|sec|secs|seconds?)$|Seconds?$|Secs?$/;
const MILLISECONDS_ARG = /(?:^|_)ms$|Ms$|_?millis(?:econds)?$/i;
const TIMEOUT_ARG = /^(?:timeout|wait|deadline|max_?wait)/i;

/**
 * The longest wait a `tools/call`'s own arguments ask for (`timeout`, `timeout_ms`,
 * `timeoutInSeconds`, `wait_seconds`, …), in ms. A bare `timeout` reads as seconds
 * up to 1000 and as milliseconds above.
 */
export function requestedToolTimeoutMs(args: unknown): number | undefined {
	if (typeof args !== "object" || args === null || Array.isArray(args)) return undefined;
	let longest: number | undefined;
	for (const [key, value] of Object.entries(args)) {
		if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || !TIMEOUT_ARG.test(key)) continue;
		const ms = MILLISECONDS_ARG.test(key) ? value : SECONDS_ARG.test(key) || value <= 1000 ? value * 1000 : value;
		longest = longest === undefined ? ms : Math.max(longest, ms);
	}
	return longest;
}

/** Deadline for one request: `timeoutMs` restarts on progress, `maxTotalMs` bounds the whole call. */
export interface MCPRequestDeadline {
	timeoutMs: number;
	maxTotalMs: number;
}

/**
 * Deadline for one request. A positive configured timeout is a hard cap. A tool
 * call with no positive timeout (including `0`) uses the bounded defaults.
 * Progress can extend the default idle limit, but not the total limit.
 */
export function resolveMCPRequestDeadline(
	configTimeout: number | undefined,
	method: string,
	params?: Record<string, unknown>,
): MCPRequestDeadline {
	const configured = envTimeoutMs() ?? configTimeout;
	if (method !== "tools/call") {
		const timeoutMs = configured ?? DEFAULT_MCP_TIMEOUT_MS;
		return { timeoutMs, maxTotalMs: timeoutMs };
	}
	if (configured !== undefined && Number.isFinite(configured) && configured > 0) {
		const timeoutMs = Math.min(configured, MAX_TIMER_MS);
		return { timeoutMs, maxTotalMs: timeoutMs };
	}
	const requested = requestedToolTimeoutMs(params?.arguments);
	const timeoutMs = requested === undefined
		? DEFAULT_MCP_TOOL_CALL_TIMEOUT_MS
		: Math.min(MAX_TIMER_MS, Math.max(DEFAULT_MCP_TOOL_CALL_TIMEOUT_MS, requested + TOOL_TIMEOUT_ARG_MARGIN_MS));
	const maxTotalMs = Math.max(timeoutMs, DEFAULT_MCP_TOOL_CALL_MAX_TOTAL_MS);
	return { timeoutMs, maxTotalMs };
}

/** Resolve the non-blocking discovery window; zero waits for initial connections to settle. */
export function resolveMCPStartupTimeoutMs(configTimeout?: number): number {
	const raw = Bun.env[MCP_STARTUP_TIMEOUT_ENV]?.trim();
	if (raw) {
		const value = Number(raw);
		if (Number.isFinite(value) && value >= 0) return value;
		logger.warn("Ignoring invalid OMP_MCP_STARTUP_TIMEOUT_MS env value; expected a non-negative number", {
			value: raw,
		});
	}
	return configTimeout ?? DEFAULT_MCP_STARTUP_TIMEOUT_MS;
}

export function isMCPTimeoutEnabled(timeoutMs: number): boolean {
	return timeoutMs > 0;
}

export function describeMCPTimeout(timeoutMs: number): string {
	return isMCPTimeoutEnabled(timeoutMs) ? `${timeoutMs}ms` : "disabled";
}
