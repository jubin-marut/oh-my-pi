import { isRecord } from "@oh-my-pi/pi-utils";
import { MCPErrorCode } from "./protocol";
import type { JsonRpcError } from "./types";

/** MCP transport used by a failed operation. */
export type MCPTransportKind = "http" | "stdio" | "unknown";

/** Protocol stage at which an MCP operation failed. */
export type MCPFailureStage = "connect" | "send" | "receive" | "decode" | "protocol";

/** Stable failure classes exposed in MCP tool diagnostics. */
export type MCPFailureClass =
	| "connect"
	| "timeout"
	| "eof"
	| "reset"
	| "malformed_response"
	| "json_rpc"
	| "http_status"
	| "closed"
	| "unknown";

interface MCPHttpAuth {
	wwwAuthenticate?: string;
	mcpAuthServer?: string;
	jsonBody?: string;
}

interface MCPTransportErrorOptions {
	transport: MCPTransportKind;
	stage: MCPFailureStage;
	failure: MCPFailureClass;
	message: string;
	retryable: boolean;
	code?: string | number;
	data?: string;
	traceId?: string;
	httpAuth?: MCPHttpAuth;
	rpc?: JsonRpcError;
	cause?: unknown;
}

const MAX_MESSAGE_CHARS = 1_000;
const MAX_DATA_CHARS = 2_000;
const MAX_TRACE_ID_CHARS = 128;
const MAX_DATA_STRING_CHARS = 256;
const MAX_DATA_DEPTH = 5;
const MAX_DATA_ENTRIES = 30;
const FETCH_VERBOSE_ADVICE =
	/\s*For more information, pass `verbose: true` in the second argument to fetch\(\)\.?\s*$/i;
// Substring match, not exact: compound names (`client_secret`, `clientSecret`,
// `private_key`, `signingSecret`, `access_token`) must classify as secrets so
// their values never reach the exposed `data:` diagnostic.
const SENSITIVE_KEY =
	/(?:authorization|bearer|cookie|secret|passw(?:or)?d|pwd|token|credential|api[-_]?key|private[-_]?key|access[-_]?key|signature)/i;
// Tool errors can contain JSON-escaped whitespace even outside a JSON envelope.
const ESCAPED_SPACE = String.raw`\\(?:[nrt]|u000[9ad])`;
const ERROR_SPACE = String.raw`(?:\s|${ESCAPED_SPACE})`;
const AUTH_PARAM_SPACE = String.raw`(?:[ \t]|\\(?:t|u0009))`;
const DOUBLE_QUOTED = String.raw`"(?:\\.|[^"\\])*"`;
const SENSITIVE_FIELD = new RegExp(
	String.raw`(\b[\w-]*${SENSITIVE_KEY.source}[\w-]*["']?${ERROR_SPACE}*[:=]${ERROR_SPACE}*)(?!\[redacted\])(${DOUBLE_QUOTED}|'(?:\\.|[^'\\])*'|[^\s&,;}\]]+)`,
	"gi",
);
const REPLAY_KEY = /(?:idempotency|dedup(?:e|lication)?|retry|replay)[-_]?(?:key|token)/i;
const REPLAY_FIELD = new RegExp(
	String.raw`(?<![\w-])(?:\\?["'])?[\w-]*${REPLAY_KEY.source}[\w-]*(?:\\?["'])?${ERROR_SPACE}*[:=]`,
	"i",
);
const AUTH_SCHEME = String.raw`(?:\b|(?<=${ESCAPED_SPACE}))(Bearer|Basic)${ERROR_SPACE}+`;
const AUTH_CREDENTIAL = new RegExp(
	// Accept token68 or a quoted value, not a WWW-Authenticate parameter.
	// An unframed escaped quote has no reliable boundary, so withhold its tail.
	String.raw`${AUTH_SCHEME}(?![\w-]+${AUTH_PARAM_SPACE}*=${AUTH_PARAM_SPACE}*(?:\\?["']|[^=\\\s,;)\]]))(?:${DOUBLE_QUOTED}|[\w.~+/-]+=*(?=$|[\s,;)\]"'\\])|\\"[\s\S]*)`,
	"gi",
);
const ERROR_JSON = /(?:^\s*(?:(?:HTTP \d{3}|MCP error -?\d+|error):\s*)?| \|\s*)(?=[{\["])/i;
const HTTP_STATUS_LINE = /^[ \t]*(HTTP(?:\/\d+(?:\.\d+)?)?[ \t]+(\d{3}))(?=[: \t\r\n]|$)/i;
const HTTP_HEADER_BREAK = /\r?\n\r?\n/;
const DISPLAY_AUTH_PARAM = /^(?:realm|scopes?|error|resource_metadata)$/;
const LEGACY_AUTH_SUFFIX =
	/ \[(?:WWW-Authenticate: ([^\r\n]*?)(?:; Mcp-Auth-Server: ([^;\]\s]+))?|Mcp-Auth-Server: ([^;\]\s]+))\]$/i;
const INVALID_ERROR_JSON = "[redacted invalid MCP error JSON]";
const KEY_ESCAPE = /\\+(?:u([0-9a-f]{4})|([nrt/]))/gi;
const TRACE_KEYS = /^(?:trace[-_]?id|request[-_]?id|correlation[-_]?id|traceparent)$/i;

export class MCPTransportError extends Error {
	/** Transport implementation handling the failed operation. */
	readonly transport: MCPTransportKind;
	/** Protocol stage reached before failure. */
	readonly stage: MCPFailureStage;
	/** Stable machine-readable failure classification. */
	readonly failure: MCPFailureClass;
	/** Whether reconnecting and replaying follows the existing safe-retry policy. */
	readonly retryable: boolean;
	/** Transport, HTTP, subprocess, or JSON-RPC error code when available. */
	readonly code: string | number | undefined;
	/** Bounded, credential-redacted JSON-RPC error data. */
	readonly data: string | undefined;
	/** Safe server trace or request identifier. */
	readonly traceId: string | undefined;
	/**
	 * The server's JSON-RPC error as received, for {@link createMCPJsonRpcError}
	 * failures. The MCP host forwards it to sessions unchanged: `data` drives
	 * protocol decisions (`supported` versions, required capabilities) that the
	 * redacted {@link data} string cannot.
	 */
	readonly rpc: JsonRpcError | undefined;
	readonly #httpAuth: MCPTransportErrorOptions["httpAuth"];

	/** Challenge headers for OAuth control flow, separate from sanitized display text. */
	get httpAuth(): MCPTransportErrorOptions["httpAuth"] {
		return this.#httpAuth;
	}

	constructor(options: MCPTransportErrorOptions) {
		super(
			sanitizeDiagnosticText(options.message, MAX_MESSAGE_CHARS),
			options.cause === undefined ? undefined : { cause: options.cause },
		);
		this.name = "MCPTransportError";
		this.transport = options.transport;
		this.stage = options.stage;
		this.failure = options.failure;
		this.retryable = options.retryable;
		this.code = options.code;
		this.data = options.data;
		this.traceId = safeTraceId(options.traceId);
		this.rpc = options.rpc;
		this.#httpAuth = options.httpAuth;
	}
}

/** Read the older daemon's auth envelope from the wire message, before display redaction. */
export function parseLegacyMCPHttpAuth(message: string): MCPHttpAuth {
	// Only the old daemon's exact suffix is header data; an unframed
	// mention of WWW-Authenticate in the body is not a refusal to step up.
	const packed = LEGACY_AUTH_SUFFIX.exec(message);
	const wwwAuthenticate = packed?.[1];
	const mcpAuthServer = packed?.[2] ?? packed?.[3];
	const jsonBody = (packed ? message.slice(0, packed.index) : message).match(/\{[\s\S]*\}/)?.[0];
	return { wwwAuthenticate, mcpAuthServer, jsonBody };
}

/** The call's local wait expired; it may still have had an effect at the server. */
export function mcpToolTimeoutMessage(label: string, limitMs: number, connection: string): string {
	return `result unknown: MCP ${label} did not answer within ${limitMs / 1000} s (connection: ${connection})`;
}

/** The local deadline passed before the transport was given the request. */
export function mcpToolNotSentTimeoutMessage(label: string, limitMs: number, connection: string): string {
	return `MCP ${label} was not sent before its ${limitMs / 1000} s deadline (connection: ${connection})`;
}

/** Prevent replay once a request may have reached the server. */
export function nonRetryableMCPTransportError(error: MCPTransportError): MCPTransportError {
	if (!error.retryable) return error;
	return new MCPTransportError({
		transport: error.transport,
		stage: error.stage,
		failure: error.failure,
		message: error.message,
		retryable: false,
		code: error.code,
		data: error.data,
		traceId: error.traceId,
		httpAuth: error.httpAuth,
		rpc: error.rpc,
		cause: error,
	});
}

function errorCode(error: unknown): string | number | undefined {
	if (!isRecord(error)) return undefined;
	if (typeof error.code === "string" || typeof error.code === "number") return error.code;
	return error.cause === undefined ? undefined : errorCode(error.cause);
}

/** Keep a tool error's reason and outcome without exposing credentials or replay keys. */
export function redactMCPErrorText(value: string): string {
	return redactDiagnosticText(value, 0);
}

function redactDiagnosticText(value: string, depth: number): string {
	const http = redactHttpDiagnosticBlock(value, depth);
	if (http !== undefined) return http;
	const envelope = ERROR_JSON.exec(value);
	if (envelope !== null) {
		const start = envelope.index + envelope[0].length;
		const prefix = value.slice(0, start);
		if (!REPLAY_FIELD.test(prefix)) {
			return redactPlainMCPErrorText(prefix) + redactDiagnosticJson(value.slice(start), depth);
		}
	}
	return redactPlainMCPErrorText(value);
}

function redactDiagnosticJson(value: string, depth: number): string {
	try {
		// Decode before inspecting names and values, including Unicode-escaped names.
		return JSON.stringify(sanitizeData(JSON.parse(value), depth + 1, new WeakSet()));
	} catch {
		return INVALID_ERROR_JSON;
	}
}

/** A full HTTP diagnostic is a status line, a header block and a separate body. */
function redactHttpDiagnosticBlock(value: string, depth: number): string | undefined {
	const status = HTTP_STATUS_LINE.exec(value);
	if (!status) return undefined;
	const lineEnd = value.indexOf("\n", status[0].length);
	if (lineEnd === -1) return undefined;
	// A colon-framed JSON body on the status line is not a second header block.
	if (ERROR_JSON.exec(value)?.index === 0) return undefined;
	const boundary = HTTP_HEADER_BREAK.exec(value);
	if (!boundary) return undefined;

	const lines = [status[1]];
	for (const line of value.slice(lineEnd + 1, boundary.index).split(/\r?\n/)) {
		const field = /^([a-z][a-z\d-]*):[ \t]*(.*)$/i.exec(line);
		if (!field) continue;
		const [, name, input] = field;
		const key = name.toLowerCase();
		if (key === "www-authenticate") {
			lines.push(`${name}: ${displayAuthChallenges(input)}`);
		} else if (TRACE_KEYS.test(key.replace(/^x-/, ""))) {
			const id = safeTraceId(input);
			if (id) lines.push(`${name}: ${id}`);
		} else if (key === "content-type") {
			const mediaType = /^[\w.+-]+\/[\w.+-]+/.exec(input)?.[0];
			if (mediaType) lines.push(`${name}: ${mediaType}`);
		} else if (/^(?:authorization|proxy-authorization|set-cookie|cookie|(?:x-)?api-key)$/i.test(key)) {
			lines.push(`${name}: [redacted]`);
		}
	}
	const newline = boundary[0].startsWith("\r") ? "\r\n" : "\n";
	return lines.join(newline) + newline + newline + redactDiagnosticJson(value.slice(boundary.index + boundary[0].length), depth);
}

function displayAuthChallenges(value: string): string {
	// A comma outside a quoted string starts another challenge only if the
	// next item is not an auth-param. Never scan past an unterminated quote.
	const item = /(?:[^",]+|"(?:\\.|[^"\\])*")*/y;
	const parameterStart = /[ \t]*[!#$%&'*+.^_`|~\w-]+[ \t]*=/y;
	// Empty HTTP list members can occur before, between or after challenges.
	const separators = /[ \t,]*/y;
	const challenges: string[] = [];
	separators.exec(value);
	let start = separators.lastIndex;
	let position = start;
	while (position < value.length) {
		item.lastIndex = position;
		item.exec(value);
		if (item.lastIndex === value.length) break;
		if (value[item.lastIndex] !== ",") return "[redacted]";
		const end = item.lastIndex;
		separators.lastIndex = end + 1;
		separators.exec(value);
		position = separators.lastIndex;
		parameterStart.lastIndex = position;
		if (parameterStart.test(value)) continue;
		const display = displayAuthChallenge(value.slice(start, end).trim());
		if (display === undefined) return "[redacted]";
		challenges.push(display);
		start = position;
	}
	if (start < value.length) {
		const display = displayAuthChallenge(value.slice(start).trim());
		if (display === undefined) return "[redacted]";
		challenges.push(display);
	}
	return challenges.length ? challenges.join(", ") : "[redacted]";
}

function displayAuthChallenge(value: string): string | undefined {
	if (value === "[redacted]") return value;
	const scheme = /^[!#$%&'*+.^_`|~\w-]+(?=[ \t]|$)/.exec(value)?.[0];
	if (!scheme) return undefined;
	const known = /^(?:Bearer|Basic|Digest|Negotiate)$/i.test(scheme);
	const payload = value.slice(scheme.length).trim();
	if (payload === "") return known ? scheme : "[redacted]";
	// A standalone token68 is a credential, never an auth parameter.
	if (payload === "[redacted]" || /^[\w.~+/-]+=*$/.test(payload)) return known ? `${scheme} [redacted]` : "[redacted]";
	const parameter = /[ \t,]+([!#$%&'*+.^_`|~\w-]+)[ \t]*=[ \t]*("(?:\\.|[^"\\])*"|[!#$%&'*+.^_`|~\w-]+)(?=[ \t]*(?:,|$))/y;
	let position = scheme.length;
	let repeated = false;
	const parameters = new Map<string, string | undefined>();
	for (;;) {
		parameter.lastIndex = position;
		const match = parameter.exec(value);
		if (!match) break;
		position = parameter.lastIndex;
		const name = match[1].toLowerCase();
		// RFC 9110 allows one occurrence of each case-insensitive auth-param name.
		if (parameters.has(name)) repeated = true;
		else parameters.set(name, known && DISPLAY_AUTH_PARAM.test(name) ? match[2] : undefined);
	}
	// Validate the entire challenge before rendering any of its values.
	if (position !== value.length) return undefined;
	if (repeated || !known) return "[redacted]";
	const fields: string[] = [];
	let withheld = false;
	for (const [name, raw] of parameters) {
		if (raw === undefined) {
			withheld = true;
			continue;
		}
		let text = raw.startsWith('"') ? raw.slice(1, -1).replace(/\\(.)/g, "$1") : raw;
		if (name === "resource_metadata") {
			const url = URL.parse(text);
			if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
				withheld = true;
				continue;
			}
			url.username = url.password = url.search = url.hash = "";
			text = url.href;
		}
		fields.push(`${name}=${JSON.stringify(redactPlainMCPErrorText(text))}`);
	}
	if (withheld) fields.push("[redacted]");
	return fields.length ? `${scheme} ${fields.join(", ")}` : scheme;
}

function redactPlainMCPErrorText(value: string): string {
	const replay = REPLAY_FIELD.exec(value);
	// Without framing, pipes, spaces and newlines can all be part of the
	// caller's key, even if the suffix looks like an independent receipt.
	if (replay !== null) value = `${value.slice(0, replay.index)}[replay key redacted]`;
	return value
		.replace(AUTH_CREDENTIAL, "$1 [redacted]")
		.replace(/([?&](?:access[-_]?token|api[-_]?key|key|token|secret|password)=)[^&#\s"']+/gi, "$1[redacted]")
		.replace(SENSITIVE_FIELD, (_match: string, field: string, token: string) => {
			const quote = token[0] === '"' || token[0] === "'" ? token[0] : "";
			return `${field}${quote}[redacted]${quote}`;
		});
}

/** A field name can itself contain a pasted credential, not just label one. */
function omitDiagnosticMember(key: string): boolean {
	// A JSON wrapper can leave one further escape layer in a decoded name.
	for (let layer = 0; layer < 2 && key.includes("\\"); layer++) {
		const decoded = key.replace(KEY_ESCAPE, (_escape, hex: string | undefined, shorthand: string | undefined) =>
			hex !== undefined ? String.fromCharCode(Number.parseInt(hex, 16)) : shorthand === "/" ? "/" : " ",
		);
		if (decoded === key) break;
		key = decoded;
	}
	return (
		SENSITIVE_KEY.test(key) ||
		REPLAY_KEY.test(key) ||
		key.includes("=") ||
		/^\s*(?:[a-z][a-z\d+.-]*:)?\/\//i.test(key) ||
		redactPlainMCPErrorText(key) !== key
	);
}

export function redactMCPErrorData(value: unknown): unknown {
	return value === undefined ? undefined : sanitizeData(value, 0, new WeakSet());
}

function sanitizeDiagnosticText(value: string, maxChars: number, depth = 0): string {
	return redactDiagnosticText(value.replace(FETCH_VERBOSE_ADVICE, ""), depth).slice(0, maxChars).trim();
}

function sanitizeData(value: unknown, depth: number, seen: WeakSet<object>): unknown {
	if (depth > MAX_DATA_DEPTH) return "[truncated]";
	if (typeof value === "string") return sanitizeDiagnosticText(value, MAX_DATA_STRING_CHARS, depth);
	if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
	if (Array.isArray(value)) {
		if (seen.has(value)) return "[circular]";
		seen.add(value);
		return value.slice(0, MAX_DATA_ENTRIES).map(item => sanitizeData(item, depth + 1, seen));
	}
	if (!isRecord(value)) return String(value);
	if (seen.has(value)) return "[circular]";
	seen.add(value);
	const result: Record<string, unknown> = Object.create(null);
	let count = 0;
	for (const key in value) {
		if (count++ === MAX_DATA_ENTRIES) break;
		if (omitDiagnosticMember(key)) continue;
		result[key] = sanitizeData(value[key], depth + 1, seen);
	}
	return result;
}

function serializeData(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	try {
		const serialized = JSON.stringify(sanitizeData(value, 0, new WeakSet()));
		if (serialized.length <= MAX_DATA_CHARS) return serialized;
		let previewChars = MAX_DATA_CHARS - 64;
		for (;;) {
			const bounded = JSON.stringify({ truncated: true, preview: serialized.slice(0, previewChars) });
			if (bounded.length <= MAX_DATA_CHARS) return bounded;
			previewChars -= bounded.length - MAX_DATA_CHARS;
		}
	} catch {
		return undefined;
	}
}

function safeTraceId(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > MAX_TRACE_ID_CHARS || !/^[A-Za-z0-9._:/-]+$/.test(trimmed)) return undefined;
	return trimmed;
}

function findTraceId(value: unknown, depth = 0): string | undefined {
	if (depth > MAX_DATA_DEPTH || !isRecord(value)) return undefined;
	for (const key in value) {
		if (omitDiagnosticMember(key)) continue;
		const item = value[key];
		if (TRACE_KEYS.test(key)) {
			const traceId = safeTraceId(item);
			if (traceId) return traceId;
		}
		const nested = findTraceId(item, depth + 1);
		if (nested) return nested;
	}
	return undefined;
}

/** Extract a safe request or trace identifier from MCP HTTP response headers. */
export function mcpTraceIdFromHeaders(headers: Headers): string | undefined {
	for (const name of ["traceparent", "x-request-id", "x-trace-id", "x-correlation-id", "cf-ray"]) {
		const traceId = safeTraceId(headers.get(name));
		if (traceId) return traceId;
	}
	return undefined;
}

/** Preserve a server-provided JSON-RPC error without exposing credential-shaped data. */
export function createMCPJsonRpcError(
	transport: MCPTransportKind,
	error: JsonRpcError,
	traceId?: string,
	httpAuth?: MCPHttpAuth,
): MCPTransportError {
	return new MCPTransportError({
		transport,
		stage: "protocol",
		failure: "json_rpc",
		message:
			error.code === MCPErrorCode.MissingRequiredClientCapability
				? missingCapabilityMessage(error)
				: `MCP error ${error.code}: ${error.message}`,
		retryable: false,
		code: error.code,
		data: serializeData(error.data),
		traceId: safeTraceId(traceId) ?? findTraceId(error.data),
		httpAuth,
		rpc: error,
	});
}

/** The capabilities a `MissingRequiredClientCapabilityError` (-32021) lists in `data.requiredCapabilities`. */
function requiredCapabilities(error: JsonRpcError): string[] {
	const required = isRecord(error.data) ? error.data.requiredCapabilities : undefined;
	return isRecord(required) ? Object.keys(required) : [];
}

/** The message of a `MissingRequiredClientCapabilityError`: which capabilities the server needs. */
function missingCapabilityMessage(error: JsonRpcError): string {
	const names = requiredCapabilities(error);
	const listed = names.length > 0 ? names.map(name => `"${name}"`).join(", ") : "it did not name";
	return `MCP error ${error.code}: the server needs the client capability ${listed}, which this request did not declare`;
}

/** Classify an arbitrary transport exception while removing runtime-only advice. */
export function normalizeMCPTransportError(
	error: unknown,
	options: { transport: MCPTransportKind; stage: MCPFailureStage; traceId?: string },
): MCPTransportError {
	if (error instanceof MCPTransportError) return error;
	const rawMessage = error instanceof Error ? error.message : String(error);
	const httpStatusMatch = HTTP_STATUS_LINE.exec(rawMessage);
	const message = sanitizeDiagnosticText(rawMessage, MAX_MESSAGE_CHARS);
	let code = errorCode(error);
	const normalizedCode = typeof code === "string" ? code.toUpperCase() : code;
	let failure: MCPFailureClass = "unknown";
	let retryable = false;

	if (httpStatusMatch) {
		code = Number(httpStatusMatch[2]);
		failure = "http_status";
		retryable = code === 404 || code === 502 || code === 503;
	} else if (
		normalizedCode === "ECONNREFUSED" ||
		normalizedCode === "CONNECTIONREFUSED" ||
		normalizedCode === "ENETUNREACH" ||
		normalizedCode === "EHOSTUNREACH" ||
		normalizedCode === "ENOTFOUND" ||
		normalizedCode === "EAI_AGAIN" ||
		normalizedCode === "FAILEDTOOPENSOCKET" ||
		/\b(?:ECONNREFUSED|ConnectionRefused|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|FailedToOpenSocket)\b/i.test(
			message,
		)
	) {
		failure = "connect";
		retryable = true;
	} else if (normalizedCode === "ECONNRESET" || /\bECONNRESET\b/i.test(message)) {
		failure = "reset";
		retryable = true;
	} else if (normalizedCode === "EPIPE" || /\b(?:EPIPE|eof|transport closed|socket closed)\b/i.test(message)) {
		failure = "eof";
		retryable = true;
	} else if (/timeout|timed out/i.test(message)) {
		failure = "timeout";
		retryable = false;
	} else if (
		error instanceof SyntaxError ||
		/(?:invalid|unexpected end).*(?:json|jsonl)|jsonl? (?:parse|parser) error|malformed/i.test(message)
	) {
		failure = "malformed_response";
	} else if (/not connected|connection failed|fetch failed/i.test(message)) {
		failure = "connect";
		retryable = true;
	}

	return new MCPTransportError({
		transport: options.transport,
		stage: failure === "connect" ? "connect" : failure === "malformed_response" ? "decode" : options.stage,
		failure,
		message: message || "Unknown MCP transport failure",
		retryable,
		code,
		traceId: safeTraceId(options.traceId),
		cause: error,
	});
}

function nextStep(error: MCPTransportError): string {
	if (error.stage === "connect" && error.failure === "closed") {
		return "The request was not sent. Reconnect the MCP server before trying again.";
	}
	if (error.stage === "connect" && error.failure === "timeout") {
		return "The request was not sent. Adjust the applicable timeout if more time is needed.";
	}
	if (
		error.stage === "receive" &&
		!error.retryable &&
		(error.failure === "connect" ||
			error.failure === "eof" ||
			error.failure === "reset" ||
			error.failure === "closed")
	) {
		return "The connection was lost after the request was sent, so it may already have run; check its effect before retrying.";
	}
	switch (error.failure) {
		case "connect":
			return "Check that the MCP server is running and reachable, then retry.";
		case "timeout":
			return "Check whether the tool already ran before retrying. If the wait was expected, adjust the applicable timeout.";
		case "eof":
		case "reset":
			return error.transport === "stdio"
				? "Inspect the MCP subprocess logs, restart the server, then retry."
				: "Check the MCP server logs and availability, then retry.";
		case "malformed_response":
			return "Inspect the MCP server logs for an invalid JSON-RPC response.";
		case "json_rpc":
			if (error.rpc?.code === MCPErrorCode.MissingRequiredClientCapability) {
				return requiredCapabilities(error.rpc).includes("elicitation")
					? "The server asks questions, which a tool call can answer only where omp can show it a form: the TUI, --mode rpc-ui, or an ACP client with forms. Retrying here fails the same way."
					: "omp does not offer this capability, so retrying fails the same way.";
			}
			return "Address the server-reported MCP error before retrying.";
		case "http_status":
			return error.retryable
				? "Check the MCP server status, then retry."
				: "Check the MCP endpoint and authentication configuration.";
		case "closed":
			return "Reconnect the MCP server, then retry.";
		case "unknown":
			return "Inspect the MCP server logs and transport configuration.";
	}
}

/** Render an MCP tool failure as stable, actionable diagnostic fields. */
export function formatMCPToolFailure(error: unknown, serverName: string, toolName: string, outcomeUnknown = false): string {
	const diagnostic =
		error instanceof MCPTransportError
			? error
			: normalizeMCPTransportError(error, { transport: "unknown", stage: "protocol" });
	const lines = [
		"MCP failure",
		`server: ${sanitizeDiagnosticText(serverName, MAX_MESSAGE_CHARS)}`,
		`tool: ${sanitizeDiagnosticText(toolName, MAX_MESSAGE_CHARS)}`,
		`transport: ${diagnostic.transport}`,
		`stage: ${diagnostic.stage}`,
		`failure: ${diagnostic.failure}`,
		`retryable: ${!outcomeUnknown && diagnostic.retryable ? "yes" : "no"}`,
		`message: ${
			outcomeUnknown && diagnostic.failure === "timeout" && diagnostic.stage === "connect"
				? "The continuation did not reach the transport before its deadline."
				: diagnostic.message
		}`,
	];
	if (diagnostic.code !== undefined) lines.push(`code: ${String(diagnostic.code)}`);
	if (diagnostic.traceId !== undefined) lines.push(`trace_id: ${diagnostic.traceId}`);
	if (diagnostic.data !== undefined) lines.push(`data: ${diagnostic.data}`);
	lines.push(outcomeUnknown
		? "next: result unknown. The tool may already have run; check its effect before retrying."
		: `next: ${nextStep(diagnostic)}`);
	return lines.join("\n");
}
