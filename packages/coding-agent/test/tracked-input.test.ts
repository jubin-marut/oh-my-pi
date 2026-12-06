import { expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { TrackedInputs } from "../src/session/tracked-input";

function input(): AgentMessage {
	return { role: "user", content: "same input body", timestamp: 0 };
}

function end(status: AssistantMessage["stopReason"], fields: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		api: "openai-responses",
		provider: "openai",
		model: "fixture",
		timestamp: 0,
		content: [],
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: status,
		...fields,
	};
}

it("emits only the correlated bounded native failure class, never a spend-limit guess", async () => {
	for (const [fields, expected] of [
		[{ errorStatus: 429, errorMessage: "fixture monthly limit copy" }, "rate_limited"],
		[{ errorMessage: "429 fixture monthly limit copy" }, "unknown"],
	] as const) {
		const registry = new TrackedInputs();
		const pending = registry.open("canonical-key", "fixture", 1, new AbortController().signal)!;
		const message = input();
		expect(registry.bind(pending, message, 1)).toBe(true);
		registry.consume(message, 1);
		const consumed = await pending.receipt.consumed;
		expect(consumed?.inputId).toBe(pending.receipt.inputId);
		registry.closeRun([end("error", fields)]);
		registry.closeRun([end("stop")]);
		const disposition = await pending.receipt.disposition;
		expect(disposition).toMatchObject({ ...consumed, status: "failed", errorClass: expected });
		expect(JSON.stringify(disposition)).not.toContain("fixture monthly limit copy");
	}
});

it("cannot attribute a cloned input, stale generation or a closed run to a new receipt", async () => {
	const registry = new TrackedInputs();
	const old = registry.open("canonical-old", "fixture", 2, new AbortController().signal)!;
	const oldMessage = input();
	expect(registry.bind(old, oldMessage, 2)).toBe(true);
	registry.consume(oldMessage, 2);
	const oldExecution = (await old.receipt.consumed)?.executionId;
	registry.abandon();
	expect(await old.receipt.disposition).toEqual({ status: "unavailable" });

	const current = registry.open(old.receipt.inputId, "fixture", 3, new AbortController().signal)!;
	const currentMessage = input();
	expect(registry.bind(current, currentMessage, 3)).toBe(true);
	registry.consume(oldMessage, 3);
	registry.consume({ ...currentMessage }, 3);
	registry.consume(currentMessage, 2);
	registry.closeRun([end("stop")]);
	registry.consume(currentMessage, 3);
	const now = await current.receipt.consumed;
	expect(now?.executionId).not.toBe(oldExecution);
	registry.closeRun([end("aborted")]);
	expect(await current.receipt.disposition).toMatchObject({
		...now,
		status: "aborted",
		consumedInputIds: [current.receipt.inputId],
	});
});

it("keeps consumed provenance when the native ending carries no assistant result", async () => {
	const registry = new TrackedInputs();
	const pending = registry.open("canonical-missing-result", "fixture", 1, new AbortController().signal)!;
	const message = input();
	registry.bind(pending, message, 1);
	registry.consume(message, 1);
	const consumption = await pending.receipt.consumed;
	registry.closeRun([]);
	expect(await pending.receipt.disposition).toMatchObject({
		...consumption,
		status: "failed",
		errorClass: "unknown",
		consumedInputIds: [pending.receipt.inputId],
		endedAt: expect.any(String),
	});
});
