import { expect, it } from "bun:test";
import {
	formatMCPToolFailure,
	normalizeMCPTransportError,
	redactMCPErrorData,
	redactMCPErrorText,
} from "@oh-my-pi/pi-coding-agent/mcp/errors";

it.each([
	["pipe", "example|outcome"],
	["newline", "example\ncontinuation"],
	["whitespace", "example \tremainder  "],
	["Unicode", "example雪|🔑"],
	["escaped quotes", 'example\\"quoted"|remainder'],
])("omits a structured replay key containing %s without dropping receipt fields", (_label, replayKey) => {
	const outcome = { outcome: "unknown", request_id: "fixture-request" };
	const key = { idempotency_key: replayKey };
	for (const fields of [
		{ ...key, ...outcome },
		{ outcome: outcome.outcome, ...key, request_id: outcome.request_id },
		{ ...outcome, ...key },
	]) {
		const prefix = "error: checkpoint did not answer | ";
		const result = redactMCPErrorText(prefix + JSON.stringify(fields, null, 2));
		expect(result.startsWith(prefix)).toBe(true);
		expect(JSON.parse(result.slice(prefix.length))).toEqual(outcome);
	}
});

it.each([
	["start", ""],
	["middle", "request_id=fixture-request, "],
	["end", "result unknown; request_id=fixture-request; "],
])("omits the entire ambiguous unquoted value with the key at the %s", (_label, prefix) => {
	const unframedKey = 'first|outcome; second third\n一行"and \\" quotes\nrequest_id=not-a-receipt';
	const result = redactMCPErrorText(`${prefix}idempotency_key: ${unframedKey}`);
	expect(result).toBe(`${prefix}[replay key redacted]`);
});

it("fails closed on a truncated structured value rather than resuming at an embedded delimiter", () => {
	const prefix = "HTTP 429: ";
	const broken = String.raw`{"request_id":"untrusted", "synthetic-secret=placeholder":"discard-this`;
	expect(redactMCPErrorText(prefix + broken)).toBe(`${prefix}[redacted invalid MCP error JSON]`);
	expect(redactMCPErrorData({ status: 429, raw_metadata: broken })).toEqual({
		status: 429,
		raw_metadata: "[redacted invalid MCP error JSON]",
	});
});

it("never copies header-shaped body bytes out of malformed HTTP JSON", () => {
	const body = '[{"message":" [WWW-Authenticate: Bearer realm=fixture", "token fixture":"fixture-value",]';
	expect(redactMCPErrorText(`HTTP 429: ${body}`)).toBe("HTTP 429: [redacted invalid MCP error JSON]");
});

it.each([
	{ framing: "LF", newline: "\n", statusLine: "HTTP 401:" },
	{ framing: "CRLF", newline: "\r\n", statusLine: "HTTP/1.1 401 Unauthorized" },
])("scrubs a whole $framing HTTP diagnostic before displaying it", ({ newline, statusLine }) => {
	const block = [
		statusLine,
		'WWW-Authenticate: Bearer realm="fixture", scope="tools.read", error="invalid_token", resource_metadata="https://issuer.example.test/custom", token="fixture-header-value"',
		"Authorization: Bearer fixture-header-value",
		"X-Api-Key: fixture-header-value",
		"X-Request-Id: fixture-request",
		"Content-Type: application/json",
		"",
	].join(newline) + newline;
	const body = '{"status":401,"fixture-secret-member==":{"value":"fixture-body-value"},"request_id":"fixture-request"}';
	const display = redactMCPErrorText(block + body);
	const normalized = normalizeMCPTransportError(new Error(block + body), { transport: "http", stage: "receive" });
	const formatted = formatMCPToolFailure(normalized, "wire-fixture", "checkpoint");
	expect(normalized).toMatchObject({ failure: "http_status", code: 401 });
	expect(JSON.parse(display.split(newline + newline)[1])).toEqual({ status: 401, request_id: "fixture-request" });
	for (const text of [display, formatted]) {
		expect(text).toContain('realm="fixture"');
		expect(text).toContain('scope="tools.read"');
		expect(text).toContain('error="invalid_token"');
		expect(text).toContain('resource_metadata="https://issuer.example.test/custom"');
		expect(text).toContain("X-Request-Id: fixture-request");
		expect(text).toContain("Authorization: [redacted]");
		expect(text).not.toMatch(/fixture-header-value|fixture-secret-member|fixture-body-value/);
	}
	const malformed = redactMCPErrorText(block + body.slice(0, -1));
	expect(malformed.split(newline + newline)[1]).toBe("[redacted invalid MCP error JSON]");
});

it("keeps allowed params from each combined authentication challenge", () => {
	const value = [
		"HTTP/1.1 401 Unauthorized",
		'WWW-Authenticate: Basic realm="fixture, Bearer scopes=not-a-separate-challenge", password="fixture-private", Bearer scope="tools.read,tools.write", error="insufficient_scope", resource_metadata="https://fixture.test/metadata?token=fixture-private"',
		"",
		'{"status":401}',
	].join("\r\n");
	const text = redactMCPErrorText(value);
	expect(text).toContain('Basic realm="fixture, Bearer scopes=not-a-separate-challenge", [redacted], Bearer scope="tools.read,tools.write"');
	expect(text).toContain('error="insufficient_scope", resource_metadata="https://fixture.test/metadata"');
	expect(text).not.toContain("fixture-private");
});

it.each([
	'Bearer realm="fixture-secret-first", scope="fixture-secret-unterminated',
	'Basic realm="fixture-secret-first"fixture-junk, Bearer scope="fixture-secret-second"',
])("withholds the entire malformed authentication header", challenge => {
	const value = `HTTP 401 Unauthorized\nWWW-Authenticate: ${challenge}\n\n{"status":401}`;
	const normalized = normalizeMCPTransportError(new Error(value), { transport: "http", stage: "receive" });
	const formatted = formatMCPToolFailure(normalized, "fixture", "checkpoint");
	expect(redactMCPErrorText(value)).toBe('HTTP 401\nWWW-Authenticate: [redacted]\n\n{"status":401}');
	expect(formatted).toContain('WWW-Authenticate: [redacted]\n\n{"status":401}');
	expect(formatted).not.toContain("fixture-secret");
});

it("retains a JSON diagnostic and its outcome when a quoted value contains escaped quotes", () => {
	const body = JSON.stringify({
		outcome: "unknown",
		message: 'Bearer\n"first \\"quoted secret\\" second" suffix',
		request_id: "fixture-request",
	});
	expect(JSON.parse(redactMCPErrorText(body))).toEqual({
		outcome: "unknown",
		message: "Bearer [redacted] suffix",
		request_id: "fixture-request",
	});
});

it("does not confuse padded token68 before an escaped line break with an auth parameter", () => {
	expect(redactMCPErrorText(String.raw`Basic first=\t\u000aDiagnostic line`)).toBe(
		String.raw`Basic [redacted]\t\u000aDiagnostic line`,
	);
	expect(redactMCPErrorText(String.raw`Bearer\trealm="fixture", scopes="orders.read"`)).toBe(
		String.raw`Bearer\trealm="fixture", scopes="orders.read"`,
	);
});

it("omits credential-shaped member names from text and structured diagnostics", () => {
	const fields = {
		outcome: "unknown",
		request_id: "fixture-request",
		"Bearer\nfixture-plain-name": "first",
		nested: {
			[String.raw`Basic\u000afixture-escaped-name==`]: "second",
			status: "pending",
		},
	};
	const expected = { outcome: "unknown", request_id: "fixture-request", nested: { status: "pending" } };
	expect(JSON.parse(redactMCPErrorText(JSON.stringify(fields)))).toEqual(expected);
	expect(redactMCPErrorData(fields)).toEqual(expected);
});

it("omits sensitive, URL and assignment-shaped keys inside nested diagnostics", () => {
	const wrapped = JSON.parse(String.raw`{
		"status":429,
		"request_id":"fixture-request",
		"raw_metadata":[
			{
				"synthetic Token":"discard-this",
				"synthetic api-key-member":"discard-this",
				"x-apikey":"discard-this",
				"synthetic password":"discard-this",
				"synthetic COOKIE":"discard-this",
				"credential-like":"discard-this",
				"k=fixture-key":"discard-this",
				"https:\/\/fixture.test\/receipt?access_token=fixture-key":"discard-this",
				"\u0042eArEr\u0020fixture-key":"discard-this",
				"\\u0061uthorization":"discard-this",
				"\\u0062asic\\u0020fixture-key":"discard-this",
				"status":"pending"
			}
		]
	}`);
	const expected = { status: 429, request_id: "fixture-request", raw_metadata: [{ status: "pending" }] };
	expect(redactMCPErrorData(wrapped)).toEqual(expected);
	expect(JSON.parse(redactMCPErrorText(JSON.stringify(wrapped)))).toEqual(expected);
	expect(JSON.parse(redactMCPErrorText(String.raw`{"status":429,"\u0042earer\u0020fixture-key":"discard-this"}`))).toEqual({ status: 429 });
});
