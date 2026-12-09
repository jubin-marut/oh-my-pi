import { expect, it } from "bun:test";
import { redactMCPErrorText } from "@oh-my-pi/pi-coding-agent/mcp/errors";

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
	const prefix = 'error: result unknown | {"request_id":"fixture-request", ';
	const result = redactMCPErrorText(`${prefix}"idempotency_key":"first|rest \\"escaped\"\n continuation`);
	expect(result).toBe(`${prefix}[replay key redacted]`);
});
