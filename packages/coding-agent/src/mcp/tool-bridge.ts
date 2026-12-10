/**
 * MCP to CustomTool bridge.
 *
 * Converts MCP tool definitions to CustomTool format for the agent.
 */
import * as path from "node:path";
import { formatMCPProgress, MCP_TOOL_NAME_PREFIX, type MCPToolDetails } from "../tools/details/mcp";
import type { MCPProgress } from "../tools/mcp-progress";
import type { AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, TextContent, TSchema } from "@oh-my-pi/pi-ai";
import { normalizeSchemaForMCP } from "@oh-my-pi/pi-ai/utils/schema";
import { isRecord, logger, untilAborted, withTimeout } from "@oh-my-pi/pi-utils";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import type { CustomTool, CustomToolContext, CustomToolResult } from "../extensibility/custom-tools/types";
import { extractUriScheme } from "../internal-urls/parse";
import { InternalUrlRouter } from "../internal-urls/router";
import { formatApprovalArguments } from "../tools/approval";
import { ToolAbortError, throwIfAborted } from "../tools/tool-errors";
import { MCP_MEDIA_DIR } from "../session/artifacts-dir-entries";
import { startRuntimeWait } from "../session/runtime-waits";
import { schemaDeclaresIntentField } from "../utils/tool-schema";
import { buildServerSpec, callTool, listTools } from "./client";
import { elicitHandler } from "./elicitation";
import {
	formatMCPToolFailure,
	MCPTransportError,
	mcpToolNotSentTimeoutMessage,
	mcpToolTimeoutMessage,
	nonRetryableMCPTransportError,
	redactMCPErrorData,
	redactMCPErrorText,
} from "./errors";
import { MCP_NO_STORE, type McpServerSpec, mcpRoutingIdentity } from "./host/contract";
import { HostLink, type McpUpstreamIdentity, McpUpstreamChangedError } from "./link";
import { insufficientScopeOf } from "./oauth-discovery";
import { resolveMCPRequestDeadline } from "./timeout";
import type {
	MCPAuthChallenge,
	MCPInputRequestOptions,
	MCPRequestOptions,
	MCPServerConnection,
	MCPToolCallParams,
	MCPToolCallResult,
	MCPToolDefinition,
} from "./types";
import type { MCPContent } from "../tools/details/mcp";

/** Options of an {@link MCPReconnect}. */
export interface MCPReconnectOptions {
	/** Authorize first: the server answered the call with this challenge. */
	authChallenge?: MCPAuthChallenge;
}

/** Reconnect callback: brings a failed connection back, optionally authorizing first. */
export type MCPReconnect = (options?: MCPReconnectOptions) => Promise<MCPServerConnection | null>;

/**
 * Told about every MCP tool call when it starts, by tool-call id; returns a
 * callback whose catalog wait is independent of the tool's own deadline.
 */
export type MCPToolCallObserver = (toolCallId: string) => () => Promise<void>;

/** Let a quick catalog refresh land before the next call, but never hide a known result behind it. */
const CATALOG_SETTLE_TIMEOUT_MS = 1_000;

/** Only errors that establish that the call was not delivered qualify for reconnect and replay. */
const PRE_DISPATCH = /\b(?:ECONNREFUSED|ENETUNREACH|EHOSTUNREACH)\b/i;
const EXPIRED_SESSION = /(?:unknown|expired|invalid) session|session (?:not found|expired|is invalid)/i;

export function isRetriableConnectionError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	if (error instanceof MCPTransportError) {
		return error.stage === "connect" && error.retryable;
	}
	return PRE_DISPATCH.test(error.message);
}

/** A session error received from the server is not evidence that the call never ran. */
function isStaleSessionError(error: unknown): error is MCPTransportError {
	return (
		error instanceof MCPTransportError &&
		((error.failure === "http_status" && error.code === 404) || (error.failure === "json_rpc" && error.code === -32001)) &&
		EXPIRED_SESSION.test(error.message)
	);
}

function reconnectEndpoint(connection: MCPServerConnection): string {
	const { transport, config } = connection;
	const spec = transport instanceof HostLink ? transport.spec : buildServerSpec(config);
	return mcpRoutingIdentity(spec);
}

type MCPToolArgs = NonNullable<MCPToolCallParams["arguments"]>;

function normalizeToolArgs(value: unknown): MCPToolArgs {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return {};
	}
	return value as MCPToolArgs;
}

function isUnusedOptionalPlaceholder(value: unknown): boolean {
	return (
		value === undefined ||
		value === "" ||
		(typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === 0)
	);
}

function omitUnusedOptionalArgs(args: MCPToolArgs, inputSchema: MCPToolDefinition["inputSchema"]): MCPToolArgs {
	const properties = inputSchema.properties;
	if (!properties) return args;

	let cleaned: MCPToolArgs | undefined;
	const required = new Set(inputSchema.required ?? []);
	for (const [key, value] of Object.entries(args)) {
		if (required.has(key) || !Object.hasOwn(properties, key) || !isUnusedOptionalPlaceholder(value)) {
			continue;
		}
		cleaned ??= { ...args };
		delete cleaned[key];
	}

	return cleaned ?? args;
}

/**
 * Drop the harness-internal intent field (`INTENT_FIELD`) before forwarding
 * args to an MCP server. The harness injects `i` into every tool's wire
 * schema; the direct model tool-call path strips it via `extractIntent` and
 * the `eval` `tool.*` bridge drops it in `callSessionTool`, but other
 * in-process callers (Task proxies, `ctx.invokeTool`) may still forward args
 * verbatim. Strict-schema servers (Linear, anything with
 * `additionalProperties:false` / Zod `.strict()`) reject every call that
 * carries `i`. The MCP boundary is the authoritative guard so callers don't
 * have to pre-strip.
 *
 * Leaves `i` in place when the server's own input schema declares or
 * constrains it, so legitimate tool data is not discarded at forwarding.
 */
function stripHarnessIntent(args: MCPToolArgs, inputSchema: MCPToolDefinition["inputSchema"]): MCPToolArgs {
	if (!Object.hasOwn(args, INTENT_FIELD)) return args;
	if (schemaDeclaresIntentField(inputSchema)) return args;
	const { [INTENT_FIELD]: _intent, ...rest } = args;
	return rest;
}

/** Replace string args that are file-backed internal URLs with the local path backing them. */
async function resolveOutboundUrlArgs(
	value: unknown,
	context: CustomToolContext,
	seen: WeakSet<object> = new WeakSet(),
): Promise<unknown> {
	if (typeof value === "string") {
		// Only arguments that are themselves URLs: the router's repair of a
		// cwd-prefixed `…/local://x` path must not rewrite free text that merely
		// mentions one.
		if (!extractUriScheme(value)) return value;
		const router = InternalUrlRouter.instance();
		const url = router.normalize(value);
		if (!router.canHandle(url)) return value;
		const scheme = extractUriScheme(url);
		if (!scheme || router.spec(scheme)?.backing !== "file") return value;
		const located = await router.locate(url, {
			cwd: context.sessionManager?.getCwd?.(),
			settings: context.settings,
			localProtocolOptions: context.localProtocolOptions,
		});
		return located ?? value;
	}
	if (typeof value !== "object" || value === null) return value;
	if (seen.has(value)) return value;
	seen.add(value);

	if (Array.isArray(value)) {
		let resolved: unknown[] | undefined;
		for (let index = 0; index < value.length; index++) {
			const item = value[index];
			const next = await resolveOutboundUrlArgs(item, context, seen);
			if (next === item && !resolved) continue;
			resolved ??= value.slice();
			resolved[index] = next;
		}
		return resolved ?? value;
	}

	const input = value as Record<string, unknown>;
	let resolved: Record<string, unknown> | undefined;
	for (const key in input) {
		const item = input[key];
		const next = await resolveOutboundUrlArgs(item, context, seen);
		if (next === item && !resolved) continue;
		resolved ??= { ...input };
		resolved[key] = next;
	}
	return resolved ?? value;
}

/**
 * Normalize raw tool params into the outbound `tools/call` arguments: strip
 * the harness intent field, drop optional empty placeholders the server
 * declares but doesn't require, then translate file-backed internal URLs to paths
 * external MCP servers can read.
 */
async function prepareOutboundArgs(
	params: unknown,
	inputSchema: MCPToolDefinition["inputSchema"],
	context: CustomToolContext,
): Promise<MCPToolArgs> {
	const args = omitUnusedOptionalArgs(stripHarnessIntent(normalizeToolArgs(params), inputSchema), inputSchema);
	return (await resolveOutboundUrlArgs(args, context)) as MCPToolArgs;
}

/**
 * Write base64 media an MCP tool returned inline (embedded resource blobs, audio) into the session's artifacts
 * directory so the agent can read or transcribe it; the file path, or `undefined` for a session without one.
 */
async function saveMediaBlob(
	data: string,
	mimeType: string | undefined,
	uri: string | undefined,
	sessionManager: CustomToolContext["sessionManager"],
): Promise<string | undefined> {
	const dir = sessionManager.getArtifactsDir();
	if (!dir) return undefined;
	const named = uri ? path.extname(uri.split(/[?#]/)[0] ?? "") : "";
	const subtype = mimeType?.split("/")[1]?.split(/[;+]/)[0];
	const ext = /^\.[a-z0-9]{1,8}$/i.test(named)
		? named
		: subtype && /^[a-z0-9]{1,8}$/i.test(subtype)
			? `.${subtype}`
			: "";
	const file = path.join(dir, MCP_MEDIA_DIR, `${Bun.hash(data).toString(36)}${ext}`);
	try {
		await Bun.write(file, Buffer.from(data, "base64"));
	} catch (error) {
		// The tool call succeeded; a full or read-only artifacts dir only costs the file.
		logger.warn("Failed to save MCP media to the session artifacts", { file, error: String(error) });
		return undefined;
	}
	return file;
}

/** Image types providers accept inline; other `image/*` (SVG, TIFF) is saved as a file. */
const INLINE_IMAGE_TYPES: Record<string, true> = {
	"image/png": true,
	"image/jpeg": true,
	"image/gif": true,
	"image/webp": true,
};

/** `[Resource: uri (mime, N bytes) …]` for media that reaches the model as a file, not inline. */
function mediaNote(label: string, mimeType: string | undefined, data: string, saved: string | undefined): string {
	const kind = [mimeType, `${Buffer.byteLength(data, "base64")} bytes`].filter(Boolean).join(", ");
	return `[${label} (${kind}) ${saved ? `saved to ${saved}` : "binary content not available"}]`;
}

/**
 * Convert MCP content to agent content: images stay inline; other binary media (embedded resource blobs, audio) is
 * saved as a file the agent can open (#14598).
 */
async function formatMCPContent(
	content: MCPContent[],
	sessionManager: CustomToolContext["sessionManager"],
): Promise<Array<TextContent | ImageContent>> {
	const blocks: Array<TextContent | ImageContent> = [];
	let text = "";
	const flushText = () => {
		if (!text) return;
		blocks.push({ type: "text", text });
		text = "";
	};
	const appendText = (value: string) => {
		text += text ? `\n\n${value}` : value;
	};

	for (const item of content) {
		switch (item.type) {
			case "text":
				appendText(item.text);
				break;
			case "image":
				flushText();
				blocks.push(item);
				break;
			case "audio": {
				const saved = await saveMediaBlob(item.data, item.mimeType, undefined, sessionManager);
				appendText(mediaNote("Audio", item.mimeType, item.data, saved));
				break;
			}
			case "resource": {
				const { uri, mimeType, text: resourceText, blob } = item.resource;
				if (blob === undefined || resourceText) {
					appendText(resourceText ? `[Resource: ${uri}]\n${resourceText}` : `[Resource: ${uri}]`);
				} else if (mimeType && Object.hasOwn(INLINE_IMAGE_TYPES, mimeType)) {
					flushText();
					blocks.push({ type: "image", data: blob, mimeType });
				} else {
					const saved = await saveMediaBlob(blob, mimeType, uri, sessionManager);
					appendText(mediaNote(`Resource: ${uri}`, mimeType, blob, saved));
				}
				break;
			}
			case "resource_link": {
				// Title and description tell the model whether the link is worth reading.
				const header = item.mimeType ? `[Resource: ${item.uri} (${item.mimeType})]` : `[Resource: ${item.uri}]`;
				appendText([header, item.title ?? item.name, item.description].filter(Boolean).join("\n"));
				break;
			}
		}
	}
	flushText();
	return blocks.length > 0 ? blocks : [{ type: "text", text: "" }];
}

/**
 * Serialize an MCP result's structured payload as a fenced JSON block so it
 * reaches the model through the standard content channel — and the eval
 * `tool.*` and subagent proxy bridges that read the same result. Subject to the
 * usual spill/byte-cap machinery like any other text block.
 * Programmatic consumers use details.structuredContent instead of parsing this rendering.
 */
function formatStructuredContent(structured: unknown): string {
	let json: string;
	try {
		json = JSON.stringify(structured, null, 2);
	} catch {
		return "";
	}
	return `\`\`\`json\n${json}\n\`\`\``;
}

/**
 * True when a trimmed text block carries a value: a verbatim string echo, or a
 * JSON block parsing to a deep-equal value. `parsed` is `undefined` when the
 * block is not JSON (`JSON.parse` never yields `undefined` itself).
 */
function textCarries(trimmed: string, parsed: unknown, value: unknown): boolean {
	return (typeof value === "string" && trimmed === value) || (parsed !== undefined && Bun.deepEquals(parsed, value));
}

/**
 * True when text already carries the structured payload. Beyond a verbatim
 * echo, this covers the MCP SDK's `{ result: value }` wrapper for non-object
 * tool returns: the SDK auto-wraps list/string returns, so `structuredContent`
 * never verbatim-matches the `content` text blocks that carry the same value.
 *
 * A partial match does NOT count: if content covers only part of the wrapped
 * payload (extra items, extra keys), the rendering is kept so the model still
 * sees the full structured result.
 *
 * Out of scope: the Python SDK's `_convert_to_content` flattens nested lists via
 * `chain.from_iterable` (`[[1,2],[3]]` → 3 blocks vs 2), drops `None` items, and
 * whitespace-padded item strings fail the verbatim comparison — those shapes still render.
 */
function structuredContentAlreadyInText(structured: unknown, content: MCPContent[]): boolean {
	const wrapped =
		isRecord(structured) && Object.hasOwn(structured, "result") && Object.keys(structured).length === 1
			? structured.result
			: undefined;
	const wrappedItems = Array.isArray(wrapped) ? wrapped : undefined;
	const blocks: Array<{ trimmed: string; parsed: unknown }> = [];
	for (const item of content) {
		if (item.type !== "text") continue;
		const trimmed = item.text.trim();
		if (trimmed.length === 0) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			parsed = undefined;
		}
		if (textCarries(trimmed, parsed, structured)) return true;
		if (wrapped !== undefined && textCarries(trimmed, parsed, wrapped)) return true;
		blocks.push({ trimmed, parsed });
	}
	return (
		wrappedItems !== undefined &&
		blocks.length > 0 &&
		wrappedItems.length === blocks.length &&
		wrappedItems.every((value, i) => {
			const block = blocks[i];
			return block !== undefined && value !== undefined && textCarries(block.trimmed, block.parsed, value);
		})
	);
}

/** Build a CustomToolResult from a callTool response. */
async function buildResult(
	result: MCPToolCallResult,
	sessionManager: CustomToolContext["sessionManager"],
	serverName: string,
	mcpToolName: string,
	provider?: string,
	providerName?: string,
): Promise<CustomToolResult<MCPToolDetails>> {
	const rawContent = result.isError
		? result.content.map(block =>
				block.type === "text" ? { ...block, text: redactMCPErrorText(block.text) } : block,
			)
		: result.content;
	const content = await formatMCPContent(rawContent, sessionManager);
	const metadata = result.isError ? redactMCPErrorData(result._meta) : result._meta;
	const details: MCPToolDetails = {
		serverName,
		mcpToolName,
		isError: result.isError,
		rawContent,
		mcpMeta: isRecord(metadata) ? metadata : undefined,
		provider,
		providerName,
	};
	if (result.isError) {
		if (content[0]?.type === "text") {
			content[0] = { type: "text", text: `Error: ${content[0].text}` };
		} else {
			content.unshift({ type: "text", text: "Error:" });
		}
	}
	// Any JSON value is allowed. Details carry the object form their consumers
	// expect; other values reach them through the rendered text, and `null`
	// says nothing worth rendering.
	const structured = result.isError ? redactMCPErrorData(result.structuredContent) : result.structuredContent;
	if (isRecord(structured)) details.structuredContent = structured;
	if (structured !== undefined && structured !== null && !structuredContentAlreadyInText(structured, rawContent)) {
		const rendered = formatStructuredContent(structured);
		if (rendered.length > 0) {
			content.push({ type: "text", text: rendered });
		}
	}
	const toolResult: CustomToolResult<MCPToolDetails> = { content, details };
	if (result.isError) {
		toolResult.isError = true;
	}
	return toolResult;
}

/** Build an error CustomToolResult from a caught exception. */
function buildErrorResult(
	error: unknown,
	serverName: string,
	mcpToolName: string,
	outcomeUnknown: boolean,
	provider?: string,
	providerName?: string,
): CustomToolResult<MCPToolDetails> {
	const message = formatMCPToolFailure(error, serverName, mcpToolName, outcomeUnknown);
	return {
		content: [{ type: "text", text: message }],
		details: { serverName, mcpToolName, isError: true, provider, providerName },
		isError: true,
	};
}

type MCPToolCallAttempt = {
	connection: MCPServerConnection;
	result?: MCPToolCallResult;
	error?: unknown;
};

type MCPDispatchGuard = {
	possible: boolean;
	/** An input-required reply proves an earlier round reached the server. */
	continuing: boolean;
	beforeSend(): boolean;
	checkDeadline(): void;
};

/** Minimum spacing between one call's progress updates; a burst coalesces to its newest progress. */
export const PROGRESS_UPDATE_INTERVAL_MS = 50;

interface ProgressUpdater {
	onProgress: NonNullable<MCPRequestOptions["onProgress"]>;
	/** Stop updating once the call settles; a coalesced update still waiting is dropped. */
	close(): void;
}

/**
 * Turn a call's progress notifications into tool updates. The first progress
 * shows immediately; progress inside the following interval waits and only
 * the newest is shown when it ends. Heartbeats that repeat the displayed text
 * (the same phase message) emit nothing.
 */
function progressUpdater(
	onUpdate: AgentToolUpdateCallback<MCPToolDetails> | undefined,
	serverName: string,
	mcpToolName: string,
	provider?: string,
	providerName?: string,
): ProgressUpdater | undefined {
	if (!onUpdate) return undefined;
	let lastText: string | undefined;
	let waiting: MCPProgress | undefined;
	let cooldown: NodeJS.Timeout | undefined;
	let closed = false;
	const show = (progress: MCPProgress) => {
		const text = formatMCPProgress(progress);
		if (text === lastText) return;
		lastText = text;
		onUpdate({
			content: [{ type: "text", text }],
			details: { serverName, mcpToolName, provider, providerName, progress },
		});
		cooldown = setTimeout(() => {
			cooldown = undefined;
			const next = waiting;
			waiting = undefined;
			if (next) show(next);
		}, PROGRESS_UPDATE_INTERVAL_MS);
	};
	return {
		onProgress: progress => {
			if (closed) return;
			if (cooldown) waiting = progress;
			else show(progress);
		},
		close: () => {
			closed = true;
			clearTimeout(cooldown);
			cooldown = undefined;
			waiting = undefined;
		},
	};
}

function getMcpAuthChallenge(result: MCPToolCallResult): MCPAuthChallenge | undefined {
	if (!result.isError) return undefined;
	const values = result._meta?.["mcp/www_authenticate"];
	if (!Array.isArray(values)) return undefined;
	const wwwAuthenticate = values.filter((value): value is string => typeof value === "string" && value.trim() !== "");
	return wwwAuthenticate.length > 0 ? { wwwAuthenticate } : undefined;
}

/**
 * An HTTP auth refusal can precede execution. Other statuses can carry the
 * same challenge as metadata without establishing that replay is safe.
 */
function getStepUpChallenge(error: unknown): MCPAuthChallenge | undefined {
	if (!(error instanceof MCPTransportError) || error.failure !== "http_status") return undefined;
	const challenge = error.httpAuth?.wwwAuthenticate;
	if (challenge === undefined || (error.code !== 401 && error.code !== 403)) return undefined;
	const wwwAuthenticate = [challenge];
	if (error.code === 403 && insufficientScopeOf(wwwAuthenticate) === undefined) return undefined;
	return { wwwAuthenticate };
}

async function callToolWithAuthRetry(
	connection: MCPServerConnection,
	dispatch: (connection: MCPServerConnection, replacement?: boolean) => Promise<MCPToolCallResult>,
	reconnect: MCPReconnect | undefined,
	signal: AbortSignal | undefined,
	guard: MCPDispatchGuard,
): Promise<MCPToolCallAttempt> {
	let refused: MCPToolCallAttempt;
	let authChallenge: MCPAuthChallenge | undefined;
	try {
		const result = await dispatch(connection);
		refused = { connection, result };
		if (guard.continuing) return refused;
		authChallenge = getMcpAuthChallenge(result);
	} catch (error) {
		if (guard.continuing) throw error;
		// Step up only after an HTTP auth refusal, and retry once after consent.
		authChallenge = getStepUpChallenge(error);
		if (!authChallenge || !reconnect) throw error;
		refused = { connection, error };
	}
	if (!authChallenge || !reconnect) return refused;

	let newConnection: MCPServerConnection | null;
	try {
		newConnection = await reconnectWithAbort(reconnect, signal, { authChallenge });
	} catch (error) {
		rethrowIfAborted(error, signal);
		return { connection, error };
	}
	// Authorization declined or failed: the refusal stands.
	if (!newConnection) return refused;

	try {
		return {
			connection: newConnection,
			result: await dispatch(newConnection, true),
		};
	} catch (error) {
		rethrowIfAborted(error, signal);
		return { connection, error };
	}
}

/** Re-throw abort-related errors so they bypass error-result handling. */
function rethrowIfAborted(error: unknown, signal?: AbortSignal): void {
	if (error instanceof ToolAbortError) throw error;
	if (error instanceof Error && error.name === "AbortError") throw new ToolAbortError();
	if (signal?.aborted) throw new ToolAbortError();
}

async function reconnectWithAbort(
	reconnect: MCPReconnect,
	signal?: AbortSignal,
	options?: MCPReconnectOptions,
): Promise<MCPServerConnection | null> {
	try {
		return await untilAborted(signal, () => reconnect(options));
	} catch (error) {
		rethrowIfAborted(error, signal);
		return null;
	}
}

/**
 * Create a unique tool name for an MCP tool.
 *
 * Prefixes with server name to avoid conflicts. If the tool name already
 * starts with the server name (e.g., server "puppeteer" with tool
 * "puppeteer_screenshot"), strips the redundant prefix to produce
 * "mcp__puppeteer_screenshot" instead of "mcp__puppeteer_puppeteer_screenshot".
 */
function sanitizeMCPToolNamePart(value: string, fallback: string, keepDigits: boolean): string {
	const sanitized = value
		.toLowerCase()
		.replace(keepDigits ? /[^a-z0-9_]+/g : /[^a-z_]+/g, "_")
		.replace(/_+/g, "_")
		.replace(/^_+|_+$/g, "");

	return sanitized.length > 0 ? sanitized : fallback;
}

/**
 * Shared mint pipeline. `keepDigits` selects the sanitizer variant: the
 * current mint keeps `0-9`, the legacy variant strips them exactly as the
 * pre-fix `sanitizeMCPToolNamePart` did. Both halves route through this one
 * function so the two mints can only ever differ by that character class —
 * if the prefix-strip or cap rules change, the legacy alias changes with them.
 */
function mintMCPToolName(serverName: string, toolName: string, keepDigits: boolean): string {
	const parts = nameParts(serverName, toolName, keepDigits);
	return capMCPToolNameLength(`mcp__${parts.server}_${parts.tool}`);
}

function nameParts(serverName: string, toolName: string, keepDigits: boolean): { server: string; tool: string } {
	const server = sanitizeMCPToolNamePart(serverName, "server", keepDigits);
	const tool = sanitizeMCPToolNamePart(toolName, "tool", keepDigits);
	// Strip redundant server name prefix from tool name if present
	const prefix = `${server}_`;
	return { server, tool: tool.startsWith(prefix) ? tool.slice(prefix.length) : tool };
}

/**
 * Sanitized server and tool halves of {@link createMCPToolName}, before the
 * length cap: `mcp__<server>_<tool>`. Eval namespaces (`mcp/eval-namespaces.ts`)
 * present them as `<server>.<tool>(…)`.
 */
export function mcpToolNameParts(serverName: string, toolName: string): { server: string; tool: string } {
	return nameParts(serverName, toolName, true);
}

/**
 * Mint the name {@link createMCPToolName} produced before digits were kept in
 * sanitized parts (`[^a-z_]+` collapsed to `_`). Digit-bearing servers/tools
 * were renamed by that fix, so user config keys written against the old form
 * (`tools.approval`, `tools.commandInline`) would no longer match.
 * Approval resolution consults this legacy key as a fail-closed fallback.
 * Returns `undefined` when minting is unchanged (no digits involved).
 */
export function createLegacyMCPToolName(serverName: string, toolName: string): string | undefined {
	const legacyName = mintMCPToolName(serverName, toolName, false);
	const currentName = createMCPToolName(serverName, toolName);
	return legacyName !== currentName ? legacyName : undefined;
}

/**
 * Longest tool name strict validators accept. OpenAI Responses/Completions and
 * Meta Responses enforce `^[a-zA-Z0-9_-]{1,64}$`; names over 64 chars are
 * rejected with HTTP 400 `name must be at most 64 characters` (#9130).
 */
const MAX_MCP_TOOL_NAME_LENGTH = 64;
/** Length of the deterministic hash suffix appended when a minted name overflows. */
const MCP_TOOL_NAME_HASH_LENGTH = 8;

/**
 * Cap a minted MCP tool name at {@link MAX_MCP_TOOL_NAME_LENGTH}. An overlong
 * name keeps a readable prefix and gains a deterministic base-36 hash suffix of
 * the full name, so distinct long names stay unique and the same name is stable
 * across turns — the model must call the exact registry key, and the hash is
 * seed-fixed so it never shifts between processes.
 */
function capMCPToolNameLength(name: string): string {
	if (name.length <= MAX_MCP_TOOL_NAME_LENGTH) return name;
	const hash = Bun.hash(name).toString(36).slice(0, MCP_TOOL_NAME_HASH_LENGTH);
	const keep = MAX_MCP_TOOL_NAME_LENGTH - hash.length - 1;
	return `${name.slice(0, keep)}_${hash}`;
}

export function createMCPToolName(serverName: string, toolName: string): string {
	return mintMCPToolName(serverName, toolName, true);
}

/**
 * Registry keys a model-emitted MCP tool name may have meant, in priority
 * order. Empty when the name is not `mcp__`-prefixed or is already canonical.
 *
 * {@link createMCPToolName} joins the sanitized server and tool with a SINGLE
 * underscore, but OMP presents itself as Claude Code, whose convention is
 * `mcp__<server>__<tool>` — so a primed model reliably emits the doubled
 * separator, often keeping the raw unsanitized server spelling as well
 * (`mcp__seedpatch-client__bank` for a server named `seedpatch-client`). Those
 * names are strictly unregistered, so dispatch dead-ends on a tool the session
 * really does expose.
 *
 * Candidates, because the doubled separator carries information the collapsed
 * form loses:
 *
 * 1. Split at a `__` and re-mint through the whole of `createMCPToolName`.
 *    Re-minting (rather than only sanitizing) is what reproduces
 *    redundant-server-prefix stripping — server `puppeteer` + tool
 *    `puppeteer_screenshot` registers as `mcp__puppeteer_screenshot`, not
 *    `mcp__puppeteer_puppeteer_screenshot` — and the 64-char
 *    {@link capMCPToolNameLength} hash. EVERY `__` is tried as the boundary:
 *    a *sanitized* server segment can never contain one, but the model
 *    routinely emits the RAW server name, which can (`foo__bar`), so the first
 *    occurrence is not necessarily the split. Earlier boundaries rank first
 *    since a server name without `__` is overwhelmingly the common case.
 * 2. Sanitize the whole suffix, for a single-separator name whose punctuation
 *    still differs from the minted key (`mcp__seedpatch-client_bank`). This
 *    candidate is capped too: without a boundary there is nothing to re-mint,
 *    but the registered key was still length-capped, so an overlong spelling
 *    would otherwise never match its hashed form. Unlike a split, it has no
 *    minted fallback shape to reproduce, so a suffix that sanitizes away yields
 *    nothing.
 *
 * This is normalization, not fuzzy matching: every candidate is derived from
 * the emitted name by the same rules that minted the registry, never selected
 * from siblings. `sanitizeMCPToolNamePart` is idempotent and registry keys are
 * already in its output form, so an already-registered name yields no
 * candidates at all and stays on the exact-match path. Callers try each
 * candidate as an exact lookup and keep failing when none is registered.
 */
export function canonicalMCPToolNameCandidates(name: string): string[] {
	if (!name.startsWith(MCP_TOOL_NAME_PREFIX)) return [];
	const suffix = name.slice(MCP_TOOL_NAME_PREFIX.length);
	if (suffix.length === 0) return [];
	const candidates: string[] = [];
	const add = (candidate: string): void => {
		if (candidate !== name && !candidates.includes(candidate)) candidates.push(candidate);
	};

	// A split needs both halves NONEMPTY — not to survive sanitization.
	// `createMCPToolName` substitutes its `server`/`tool` placeholder for a part
	// that sanitizes away, and it is the same function registration uses, so a
	// server named `123` (valid per `validateServerName`) really does register as
	// `mcp__server_bank`. Re-minting therefore reproduces that key instead of
	// inventing one, and requiring the halves to survive sanitization would drop
	// exactly the names that need recovering. Only a genuinely absent half
	// (`mcp____bank`, `mcp__srv__`) describes no split at all.
	for (let boundary = suffix.indexOf("__"); boundary >= 0; boundary = suffix.indexOf("__", boundary + 1)) {
		const serverName = suffix.slice(0, boundary);
		const toolName = suffix.slice(boundary + 2);
		if (serverName.length > 0 && toolName.length > 0) add(createMCPToolName(serverName, toolName));
	}
	// The whole-suffix candidate has no boundary, so there is no minted fallback
	// shape to reproduce: a suffix that sanitizes away is a dead end.
	const sanitizedSuffix = sanitizeMCPToolNamePart(suffix, "", true);
	if (sanitizedSuffix.length > 0) {
		add(capMCPToolNameLength(`${MCP_TOOL_NAME_PREFIX}${sanitizedSuffix}`));
	}
	return candidates;
}

/**
 * Resolve a Claude Code-spelled MCP call through an EXPLICIT lookup.
 *
 * The lookup is a required argument rather than something read from ambient
 * state, because the set a call must resolve against is the one offered to the
 * agent that emitted it. A resolver closing over one agent's tools and then
 * shared with another — the primary session's resolver also handed to the
 * isolated auto-learn capture agent, say — would let a capture response reach a
 * main-session tool it was never offered. Naming the source at every call site
 * makes that mistake unrepresentable.
 *
 * A caller whose tools span several presentation sets (mounted tool commands
 * plus advertised top-level tools) MUST pass one lookup covering the union.
 * Checking each set with its own call and taking the first hit would let set
 * order silently break the uniqueness rule below.
 *
 * Resolution requires a UNIQUE match. Two different boundaries can both name a
 * registered tool — server `foo` + tool `bar__foo_bar_baz` and server
 * `foo__bar` + tool `foo_bar_baz` mint distinct keys yet share the spelling
 * `mcp__foo__bar__foo_bar_baz` — and nothing in the emitted name says which was
 * meant. Picking whichever boundary sorts first would execute an MCP operation
 * the model did not ask for, side effects included, so an ambiguous alias
 * resolves to nothing and the call stays a recoverable `not found`.
 *
 * Returns `undefined` unless exactly one {@link canonicalMCPToolNameCandidates}
 * entry resolves, so an already-registered name never reaches here and a
 * non-MCP name can never resolve at all.
 */
export function resolveMCPToolAlias<T extends { readonly name: string }>(
	name: string,
	lookup: (candidate: string) => T | undefined,
): T | undefined {
	const matches: T[] = [];
	for (const candidate of canonicalMCPToolNameCandidates(name)) {
		const match = lookup(candidate);
		if (match !== undefined && !matches.some(seen => seen.name === match.name)) matches.push(match);
	}
	return matches.length === 1 ? matches[0] : undefined;
}

export interface MCPToolOriginSource {
	readonly name: string;
	readonly mcpServerName?: unknown;
	readonly mcpToolName?: unknown;
}

/** Stable identity for a tool's original MCP route, before its public name was normalized. */
export function getMCPToolOriginKey(tool: MCPToolOriginSource): string | undefined {
	if (typeof tool.mcpServerName !== "string" || typeof tool.mcpToolName !== "string") return undefined;
	return `${tool.mcpServerName}\u0000${tool.mcpToolName}`;
}

/**
 * Keeps one MCP tool per minted name and logs collisions between distinct MCP
 * origins. The winner is chosen by a stable origin key (server name + original
 * tool name), NOT array order: MCPManager re-appends a reconnecting server's
 * tools, so insertion order is mutable across reconnects and first-wins would
 * silently flip ownership of the minted name. Non-MCP tools pass through
 * unchanged.
 */
export function deduplicateMCPToolsByName<T extends MCPToolOriginSource>(tools: readonly T[]): T[] {
	const deduplicated: T[] = [];
	const registered = new Map<string, { tool: T; originKey: string; index: number }>();

	for (const tool of tools) {
		const originKey = getMCPToolOriginKey(tool);
		if (originKey === undefined) {
			deduplicated.push(tool);
			continue;
		}
		const existing = registered.get(tool.name);
		if (!existing) {
			registered.set(tool.name, { tool, originKey, index: deduplicated.length });
			deduplicated.push(tool);
			continue;
		}

		if (existing.originKey === originKey) continue;

		// Deterministic winner regardless of encounter order across reconnects.
		const keepExisting = existing.originKey < originKey;
		const winner = keepExisting ? existing.tool : tool;
		const loser = keepExisting ? tool : existing.tool;
		if (!keepExisting) {
			deduplicated[existing.index] = tool;
			existing.tool = tool;
			existing.originKey = originKey;
		}
		logger.warn("MCP tool name collision; keeping stable winner", {
			name: tool.name,
			keptServer: winner.mcpServerName,
			keptTool: winner.mcpToolName,
			ignoredServer: loser.mcpServerName,
			ignoredTool: loser.mcpToolName,
		});
	}

	return deduplicated;
}

/**
 * CustomTool wrapping an MCP tool with an active connection.
 */
export class MCPTool implements CustomTool<TSchema, MCPToolDetails> {
	#catalogUpstream: McpUpstreamIdentity | undefined;
	#catalogSpec: McpServerSpec | undefined;
	readonly #retryEndpoint: string | undefined;
	readonly name: string;
	/**
	 * Name this tool had before digits were kept in minted names, if different.
	 * Approval resolution honors `deny`/`prompt` user policies written against
	 * this key so the rename cannot silently unblock a restricted MCP server.
	 */
	readonly legacyName?: string;
	readonly label: string;
	readonly description: string;
	readonly parameters: TSchema;
	/** Original MCP tool name (before normalization) */
	readonly mcpToolName: string;
	/** Server name */
	readonly mcpServerName: string;
	/** Server-declared read-only behavior for prewalk; approval stays conservative. */
	readonly mcpReadOnlyHint: boolean | undefined;
	readonly approval = "write" as const;
	/** Render completed MCP calls with the result header replacing the pending call header. */
	readonly mergeCallAndResult = true;
	/**
	 * MCP-backed tools opt out of strict structured-output grammar. The server
	 * owns validation, and strict mode makes OpenAI-family models over-fill
	 * mutually exclusive optional fields (#4336/#4340). Serializers preserve an
	 * explicit `false`; an omitted flag would leave nothing to preserve.
	 */
	readonly strict = false as const;
	readonly formatApprovalDetails = formatApprovalArguments;

	/** Create MCPTool instances for all tools from an MCP server connection */
	static fromTools(
		connection: MCPServerConnection,
		tools: MCPToolDefinition[],
		reconnect?: MCPReconnect,
		observeCall?: MCPToolCallObserver,
	): MCPTool[] {
		return tools.map(tool => new MCPTool(connection, tool, reconnect, observeCall));
	}

	constructor(
		private connection: MCPServerConnection,
		private readonly tool: MCPToolDefinition,
		private readonly reconnect?: MCPReconnect,
		private readonly observeCall?: MCPToolCallObserver,
	) {
		if (connection.transport instanceof HostLink) {
			this.#catalogUpstream = connection.transport.upstreamIdentity;
			this.#catalogSpec = connection.transport.spec;
		}
		if (reconnect) this.#retryEndpoint = reconnectEndpoint(connection);
		this.name = createMCPToolName(connection.name, tool.name);
		this.legacyName = createLegacyMCPToolName(connection.name, tool.name);
		this.label = `${connection.name}/${tool.name}`;
		this.description = tool.description ?? `MCP tool from ${connection.name}`;
		this.parameters = normalizeSchemaForMCP(tool.inputSchema) as TSchema;
		this.mcpToolName = tool.name;
		this.mcpServerName = connection.name;
		this.mcpReadOnlyHint = tool.annotations?.readOnlyHint;
	}

	async execute(
		toolCallId: string,
		params: unknown,
		onUpdate: AgentToolUpdateCallback<MCPToolDetails> | undefined,
		ctx: CustomToolContext,
		signal?: AbortSignal,
	): Promise<CustomToolResult<MCPToolDetails>> {
		throwIfAborted(signal);
		const timeoutMs = resolveMCPRequestDeadline(this.connection.config.timeout, "tools/call", {
			arguments: params,
		}).maxTotalMs;
		const shellRemaining = ctx.shellMcpWait?.remainingMs?.();
		const limitMs = shellRemaining == null ? timeoutMs : Math.min(timeoutMs, Math.floor(shellRemaining));
		const deadline = new AbortController();
		const callSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
		const transportState = () => this.connection.transport.connected ? "attached" : "detached";
		const state = () => this.#connectionState;
		const startedAt = Date.now();
		const hardDeadline = startedAt + limitMs;
		const cutoff = performance.now() + limitMs;
		const wait = startRuntimeWait({
			wait_kind: "mcp",
			session_id: ctx.sessionManager?.getSessionId() ?? null,
			tool_call_id: toolCallId,
			parent_job_id: ctx.shellMcpWait?.jobId ?? null,
			mcp_server: this.connection.name,
			mcp_method: this.tool.name,
		}, startedAt, hardDeadline, state());
		const dispatch: MCPDispatchGuard = {
			possible: false,
			continuing: false,
			beforeSend() {
				// A ready continuation can run before the timer after an event-loop stall.
				if (performance.now() >= cutoff && !deadline.signal.aborted) expire();
				return !callSignal.aborted;
			},
			checkDeadline() {
				if (!this.beforeSend()) throwIfAborted(callSignal);
			},
		};
		const expire = () =>
			deadline.abort(new MCPTransportError({
				transport: this.#transportKind,
				stage: dispatch.possible ? "receive" : "connect",
				failure: "timeout",
				message: dispatch.possible
					? mcpToolTimeoutMessage(this.label, limitMs, state())
					: mcpToolNotSentTimeoutMessage(this.label, limitMs, state()),
				retryable: false,
			}));
		let shellTimeout: string | undefined;
		const finishWait = ctx.shellMcpWait?.begin?.(this.label, state);
		const timer = setTimeout(expire, Math.max(0, limitMs));
		let settle: (() => Promise<void>) | undefined;
		let result: CustomToolResult<MCPToolDetails> | undefined;
		try {
			dispatch.checkDeadline();
			settle = this.observeCall?.(toolCallId);
			result = await untilAborted(callSignal, async () => {
				const result = await this.#call(params, onUpdate, ctx, {
					signal: callSignal,
					elicit: elicitHandler(ctx),
					expectedTool: this.tool,
					onInputRequired: () => {
						dispatch.continuing = true;
						dispatch.possible = true;
					},
					beforeSend: () => dispatch.beforeSend(),
					onRequestSent: () => { dispatch.possible = true; },
					onRequestTiming: (id, deadlineAt) => {
						wait?.request(id, Math.min(hardDeadline, deadlineAt), state());
					},
					onProgress: wait ? () => wait.progress() : undefined,
				}, dispatch);
				if (!result.isError && this.#catalogExpired()) throw new McpUpstreamChangedError();
				return result;
			});
			// Adapter notifications can lag the tool reply. Only live waits use
			// adapter status; record the actual tool outcome and transport state.
			wait?.finish(result.isError ? "failed" : "completed", null, transportState());
			return result;
		} catch (caught) {
			if (signal?.aborted) {
				wait?.finish("cancelled", dispatch.possible ? "unknown" : "not_sent", transportState());
				throw new ToolAbortError();
			}
			const error = deadline.signal.aborted ? deadline.signal.reason : caught;
			const transportError = error instanceof MCPTransportError ? error : undefined;
			const disconnected =
				!this.connection.transport.connected ||
				(transportError?.failure === "closed" && transportError.stage === "connect") ||
				(transportError?.stage === "receive" &&
					(transportError.failure === "closed" || transportError.failure === "eof" || transportError.failure === "reset"));
			const timedOut = transportError?.failure === "timeout";
			const outcomeUnknown = dispatch.continuing || isStaleSessionError(error);
			const executionUnknown = outcomeUnknown || dispatch.possible;
			if (timedOut && shellRemaining != null && limitMs < timeoutMs) {
				// The transport may only be describing the last round; the shell owns the whole invocation.
				shellTimeout = (executionUnknown ? mcpToolTimeoutMessage : mcpToolNotSentTimeoutMessage)(
					this.label,
					limitMs,
					state(),
				);
			}
			const uncertain = outcomeUnknown || timedOut || disconnected || (transportError?.failure === "http_status" && Number(transportError.code) >= 500);
			wait?.finish(
				timedOut ? "timed_out" : disconnected ? (dispatch.possible ? "disconnected" : "not_sent") : "failed",
				uncertain ? (executionUnknown ? "unknown" : "not_sent") : null,
				transportState(),
			);
			rethrowIfAborted(error, signal);
			return buildErrorResult(
				error instanceof MCPTransportError && !isRetriableConnectionError(error) ? nonRetryableMCPTransportError(error) : error,
				this.connection.name,
				this.tool.name,
				outcomeUnknown && (!timedOut || transportError?.stage === "connect"),
				this.connection._source?.provider,
				this.connection._source?.providerName,
			);
		} finally {
			clearTimeout(timer);
			finishWait?.(shellTimeout);
			const refreshed = settle?.().catch(error => logger.debug("MCP tool observer failed", { error }));
			// A native shell deadline can discard a callback still awaiting the
			// catalog; return the observed outcome without holding that callback.
			if (refreshed && result && !result.isError && !ctx.shellMcpWait?.remainingMs) {
				await withTimeout(refreshed, CATALOG_SETTLE_TIMEOUT_MS, "MCP catalog is still refreshing", signal).catch(
					error => logger.debug("Stopped waiting for MCP catalog refresh", { error }),
				);
			}
		}
	}

	get #transportKind(): "http" | "stdio" {
		const { type } = this.connection.config;
		return type === "http" || type === "sse" ? "http" : "stdio";
	}

	get #connectionState(): string {
		const { transport } = this.connection;
		if (transport instanceof HostLink) return transport.connectionState;
		return transport.connected ? "attached" : "detached";
	}

	#catalogExpired(connection = this.connection): boolean {
		const link = connection.transport;
		return (
			this.#catalogUpstream?.pid !== undefined &&
			(!(link instanceof HostLink) || link.upstreamIdentity !== this.#catalogUpstream)
		);
	}

	async #call(
		params: unknown,
		onUpdate: AgentToolUpdateCallback<MCPToolDetails> | undefined,
		ctx: CustomToolContext,
		options: MCPInputRequestOptions,
		guard: MCPDispatchGuard,
	): Promise<CustomToolResult<MCPToolDetails>> {
		const { signal } = options;
		throwIfAborted(signal);
		if (this.#catalogExpired()) {
			const link = this.connection.transport;
			if (
				!(link instanceof HostLink) ||
				!link.connected ||
				link.spec !== this.#catalogSpec ||
				link.spec.transport !== "stdio" ||
				link.spec.stateful
			) {
				throw new McpUpstreamChangedError();
			}
			// Only a new invocation reaches here. Start the new child with a live
			// catalog lookup, and dispatch only if its tool still matches ours.
			const upstream = link.upstreamIdentity;
			const tools = await listTools(this.connection, { signal, cache: MCP_NO_STORE });
			if (
				link.upstreamIdentity !== upstream ||
				!Bun.deepEquals(tools.find(tool => tool.name === this.tool.name), this.tool)
			) {
				throw new McpUpstreamChangedError();
			}
			this.#catalogUpstream = upstream;
		}
		const args = await prepareOutboundArgs(params, this.tool.inputSchema, ctx);
		const provider = this.connection._source?.provider;
		const providerName = this.connection._source?.providerName;
		const progress = progressUpdater(onUpdate, this.connection.name, this.tool.name, provider, providerName);
		const recordProgress = options.onProgress;
		options.onProgress = recordProgress || progress
			? update => { recordProgress?.(update); progress?.onProgress(update); }
			: undefined;

		const dispatch = (connection: MCPServerConnection, replacement = false) => {
			const link = connection.transport instanceof HostLink ? connection.transport : undefined;
			// A stateless child can be replaced after a certified-unsent attempt,
			// but only after validating the original endpoint and tool definition.
			const adoptUpstream = replacement && link !== undefined && !link.spec.stateful;
			const changedUpstream = !adoptUpstream && this.#catalogExpired(connection);
			if (
				this.#retryEndpoint !== undefined &&
				(connection.name !== this.mcpServerName ||
					reconnectEndpoint(connection) !== this.#retryEndpoint ||
					changedUpstream ||
					(replacement && link?.spec.stateful && link.upstreamIdentity !== this.#catalogUpstream) ||
					((replacement || connection.tools !== undefined) &&
						!Bun.deepEquals(connection.tools?.find(tool => tool.name === this.tool.name), this.tool)))
			) {
				throw new MCPTransportError({
					transport: this.#transportKind,
					stage: "connect",
					failure: "closed",
					message: `MCP upstream changed; ${this.label} was not sent. Wait for its current catalog.`,
					retryable: false,
				});
			}
			if (changedUpstream) throw new McpUpstreamChangedError();
			guard.checkDeadline();
			if (replacement) {
				if (adoptUpstream) {
					this.#catalogUpstream = link.upstreamIdentity;
					this.#catalogSpec = link.spec;
				}
				this.connection = connection;
			}
			if (!link) guard.possible = true;
			return callTool(connection, this.tool.name, args, options);
		};
		try {
			let attempt: MCPToolCallAttempt;
			try {
				// Nothing reached this transport, unlike a closure while awaiting a reply.
				if (!this.connection.transport.connected) {
					throw new MCPTransportError({
						transport: this.#transportKind,
						stage: "connect",
						failure: "closed",
						message: `MCP ${this.label} was not sent (connection: ${this.#connectionState})`,
						retryable: this.reconnect !== undefined,
					});
				}
				attempt = await callToolWithAuthRetry(this.connection, dispatch, this.reconnect, signal, guard);
			} catch (error) {
				rethrowIfAborted(error, signal);
				if (guard.continuing || !isRetriableConnectionError(error)) throw error;
				guard.possible = false;
				if (!this.reconnect) throw error;
				guard.checkDeadline();
				const replacement = await reconnectWithAbort(this.reconnect, signal);
				guard.checkDeadline();
				if (!replacement) throw error;
				attempt = { connection: replacement, result: await dispatch(replacement, true) };
			}

			if (attempt.error !== undefined) throw attempt.error;
			if (!attempt.result) throw new Error("MCP tool call returned no result");
			return await buildResult(
				attempt.result,
				ctx.sessionManager,
				attempt.connection.name,
				this.tool.name,
				attempt.connection._source?.provider ?? provider,
				attempt.connection._source?.providerName ?? providerName,
			);
		} finally {
			progress?.close();
		}
	}
}
