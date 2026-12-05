import { describe, expect, it, vi } from "bun:test";
import { resolveThresholdTokens } from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	describeModelCompactionPoint,
	GEMINI_4_NEON_DEFAULT_COMPACTION_TOKENS,
	previewModelCompactionPoint,
	resolveModelCompactionSettings,
} from "@oh-my-pi/pi-coding-agent/session/model-compaction-threshold";
import { IdleMaintenance, type IdleMaintenanceSession } from "@oh-my-pi/pi-coding-agent/session/idle-maintenance";
import {
	ephemeralSideTurnInvalidatesPromptCache,
	isPrefixBoundModel,
} from "@oh-my-pi/pi-coding-agent/session/session-tools";

function makeModel(provider: string, id: string, contextWindow = 1_000_000, prefixBinding?: boolean): Model {
	return {
		provider,
		id,
		name: id,
		api: "openai-completions",
		baseUrl: "https://example.invalid",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens: 65_536,
		...(prefixBinding !== undefined ? { thinking: { prefixBinding } } : {}),
	} as unknown as Model;
}

describe("gemini-4-neon compaction target (225K) and prefixBinding freeze", () => {
	it("defaults gemini-4-neon compaction threshold to 225K across providers and checks cutoff boundaries", () => {
		const settings = Settings.isolated({});
		for (const model of [
			makeModel("f2-stage-gateway", "vertex_ai/gemini-4-neon"),
			makeModel("f2-prod-gateway", "vertex_ai/gemini-4-neon"),
			makeModel("google-vertex", "gemini-4-neon"),
		]) {
			const resolved = resolveModelCompactionSettings(settings, model);
			expect(resolved.thresholdTokens).toBe(GEMINI_4_NEON_DEFAULT_COMPACTION_TOKENS);
			expect(resolved.thresholdTokens).toBe(225_000);
			const trigger = resolveThresholdTokens(model.contextWindow, resolved);
			expect(trigger).toBe(225_000);
			expect(224_999 >= trigger).toBe(false);
			expect(225_000 >= trigger).toBe(true);
			expect(describeModelCompactionPoint(settings, model).tokens).toBe(225_000);
		}
	});

	it("preserves explicit modelThresholds and global threshold overrides for gemini-4-neon", () => {
		const neon = makeModel("f2-stage-gateway", "vertex_ai/gemini-4-neon");
		const withModelOverride = Settings.isolated({
			"compaction.modelThresholds": { "f2-stage-gateway/vertex_ai/gemini-4-neon": "f240000" },
		});
		expect(resolveModelCompactionSettings(withModelOverride, neon).thresholdTokens).toBe(240_000);

		const withGlobalOverride = Settings.isolated({
			"compaction.thresholdTokens": 300_000,
		});
		expect(resolveModelCompactionSettings(withGlobalOverride, neon).thresholdTokens).toBe(300_000);

		const withGlobalPercentOverride = Settings.isolated({
			"compaction.thresholdPercent": 70,
		});
		const pctResolved = resolveModelCompactionSettings(withGlobalPercentOverride, neon);
		expect(pctResolved.thresholdPercent).toBe(70);
		expect(pctResolved.thresholdTokens).toBe(-1);

		const withPerAgentDisabled = Settings.isolated({
			"compaction.modelThresholdsEnabled": false,
			"compaction.thresholdPercent": 65,
		});
		const agentResolved = resolveModelCompactionSettings(withPerAgentDisabled, neon);
		expect(agentResolved.thresholdPercent).toBe(65);
		expect(agentResolved.thresholdTokens).toBe(-1);
	});

	it("handles null and undefined models safely without dereferencing", () => {
		const settings = Settings.isolated({});
		expect(() => resolveModelCompactionSettings(settings, null)).not.toThrow();
		expect(() => resolveModelCompactionSettings(settings, undefined)).not.toThrow();
		expect(resolveModelCompactionSettings(settings, null).thresholdTokens).toBe(-1);
	});

	it("aligns default-restore preview with the 225K Neon default instead of 690K", () => {
		const neon = makeModel("f2-stage-gateway", "vertex_ai/gemini-4-neon", 1_000_000);
		const settings = Settings.isolated({
			"compaction.modelThresholds": { "f2-stage-gateway/vertex_ai/gemini-4-neon": "f300000" },
		});
		const preview = previewModelCompactionPoint(settings, neon, "", undefined);
		expect(preview).toContain("resets:");
		expect(preview).toContain("225K");
	});

	it("leaves unaffected models at their normal compaction thresholds", () => {
		const settings = Settings.isolated({});
		for (const model of [
			makeModel("anthropic", "claude-opus-5-5", 1_000_000),
			makeModel("f2-stage-gateway", "vertex_ai/gemini-3.1-pro-preview", 1_000_000),
			makeModel("f2-stage-gateway", "marutai/MAI-Pro", 262_144),
		]) {
			const resolved = resolveModelCompactionSettings(settings, model);
			expect(resolved.thresholdTokens).toBe(-1);
		}
	});

	it("freezes prefixBinding on gemini-4-neon by default while respecting explicit false and leaving other models unaffected", () => {
		expect(isPrefixBoundModel(makeModel("f2-stage-gateway", "vertex_ai/gemini-4-neon"))).toBe(true);
		expect(isPrefixBoundModel(makeModel("google-vertex", "gemini-4-neon"))).toBe(true);
		expect(isPrefixBoundModel(makeModel("f2-stage-gateway", "vertex_ai/gemini-4-neon", 1_000_000, false))).toBe(
			false,
		);
		expect(isPrefixBoundModel(makeModel("anthropic", "claude-opus-5-5"))).toBe(false);
		expect(isPrefixBoundModel(makeModel("anthropic", "claude-opus-5-5", 1_000_000, true))).toBe(true);
		expect(isPrefixBoundModel(makeModel("f2-stage-gateway", "vertex_ai/gemini-3.1-pro-preview"))).toBe(false);
		expect(isPrefixBoundModel(undefined)).toBe(false);
	});

	it("identifies gemini-4-neon as cache-busting for background ephemeral side-turns without affecting other models", () => {
		expect(ephemeralSideTurnInvalidatesPromptCache(makeModel("f2-stage-gateway", "vertex_ai/gemini-4-neon"))).toBe(
			true,
		);
		expect(ephemeralSideTurnInvalidatesPromptCache(makeModel("google-vertex", "gemini-4-neon"))).toBe(true);
		expect(ephemeralSideTurnInvalidatesPromptCache(makeModel("anthropic", "claude-opus-5-5", 1_000_000, true))).toBe(
			false,
		);
		expect(ephemeralSideTurnInvalidatesPromptCache(makeModel("openai-codex", "gpt-6.1-sol"))).toBe(false);
		expect(ephemeralSideTurnInvalidatesPromptCache(undefined)).toBe(false);
	});

	it("skips idle recap ephemeral side-turns on gemini-4-neon while running them on non-Neon models", async () => {
		vi.useFakeTimers();
		try {
			const runIdleCheck = async (model: Model) => {
				let listener: ((event: any) => void) | undefined;
				let ephemeralCalls = 0;
				const settings = Settings.isolated({
					"recap.enabled": true,
					"recap.idleSeconds": 1,
					"compaction.idleEnabled": false,
				});
				const messages = [
					{ role: "user", content: "status?", timestamp: 1 },
					{ role: "assistant", content: [{ type: "text", text: "all good" }], stopReason: "stop", timestamp: 2 },
				];
				const session = {
					settings,
					sessionManager: {
						getSessionName: () => "test",
						recordRecap: () => {},
					},
					isCompacting: false,
					isSessionTransitioning: false,
					isRunActive: false,
					isStreaming: false,
					hasAdmittedSubmission: false,
					queuedMessageCount: 0,
					model,
					messages,
					subscribe: (fn: (event: any) => void) => {
						listener = fn;
						return () => {};
					},
					waitForRunEnd: async () => {},
					waitForAdmittedSubmissions: async () => {},
					getContextUsage: () => ({ tokens: 100_000 }),
					getGoalModeState: () => undefined,
					getTodoPhases: () => [],
					runIdleCompaction: async () => {},
					promptCacheEntry: undefined,
					runEphemeralTurn: async () => {
						ephemeralCalls++;
						return { replyText: "recap" };
					},
				} as unknown as IdleMaintenanceSession;

				const maint = new IdleMaintenance(session, {});
				listener?.({ type: "agent_end", messages });
				await Promise.resolve();
				await Promise.resolve();
				vi.advanceTimersByTime(1_500);
				await Promise.resolve();
				maint.dispose();
				return ephemeralCalls;
			};

			expect(await runIdleCheck(makeModel("f2-stage-gateway", "vertex_ai/gemini-4-neon"))).toBe(0);
			expect(await runIdleCheck(makeModel("anthropic", "claude-opus-5-5"))).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});
});
