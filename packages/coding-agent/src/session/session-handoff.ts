/** Handoff document generation. Committing the document as a compaction entry is owned by SessionMaintenance. */

import * as path from "node:path";
import { type Agent, type AgentMessage, resolveTelemetry, type StreamFn } from "@oh-my-pi/pi-agent-core";
import {
	CompactionCancelledError,
	generateHandoffFromContext,
	renderHandoffPrompt,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Context, Message, Model, ServiceTier, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { markPerCallContextMessage } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { logger, ptree, Snowflake } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import { obfuscateProviderContext } from "../secrets/message-transform";
import type { SecretObfuscator } from "../secrets/obfuscator";
import { journalCompletion } from "./model-usage-journal";
import type { SessionManager } from "./session-manager";

import { cfgCompactionHandoffSaveToDisk, cfgCompactionHandoffTimeoutSeconds } from "./context-settings";

function createHandoffFileName(date = new Date()): string {
	const fileTimestamp = date.toISOString().replace(/[:.]/g, "-");
	return `handoff-${fileTimestamp}.md`;
}

function throwIfHandoffAborted(signal: AbortSignal): void {
	if (signal.aborted) throw new CompactionCancelledError(undefined, { cause: signal.reason });
}

/** A fired deadline is a failure, not a cancel, so automatic maintenance moves on to its next method. */
function throwIfHandoffTimedOut(deadline: AbortSignal | undefined, timeoutSeconds: number): void {
	if (deadline?.aborted) {
		throw new Error(`Handoff timed out after ${timeoutSeconds}s (compaction.handoffTimeoutSeconds)`);
	}
}

/** Request snapshot and cancellation owned by the compaction pass. */
export interface HandoffGenerationOptions {
	model: Model;
	signal: AbortSignal;
	messages?: readonly AgentMessage[];
	autoTriggered?: boolean;
	/** Sees every provider attempt's response, billed or failed, beside the spend journal. */
	onAttempt?: (message: AssistantMessage) => void;
}

/** Capabilities borrowed from the owning AgentSession. */
export interface SessionHandoffHost {
	agent: Agent;
	sessionManager: SessionManager;
	settings: Settings;
	modelRegistry: ModelRegistry;
	sideStreamFn: StreamFn;
	obfuscator(): SecretObfuscator | undefined;
	sessionId(): string;
	getPromptCacheKeyForModel(model: Model): string | undefined;
	obfuscateTextForProvider(text: string | undefined): string | undefined;
	convertMessagesToLlm(messages: AgentMessage[], signal: AbortSignal | undefined, model: Model): Promise<Message[]>;
	prepareSimpleStreamOptions(options: SimpleStreamOptions, provider?: string): SimpleStreamOptions;
	effectiveServiceTier(model: Model | undefined): ServiceTier | undefined;
}

interface LiveRequestPrefix {
	model: Model;
	transcriptId: string;
	leafId: string | null;
	context: Omit<Context, "messages">;
	streamOptions: SimpleStreamOptions;
}

/** Generates handoff documents with a cache-friendly oneshot LLM call. */
export class SessionHandoff {
	readonly #host: SessionHandoffHost;
	#liveRequest?: LiveRequestPrefix;

	constructor(host: SessionHandoffHost) {
		this.#host = host;
	}

	/** Remember only the request prefix and controls, not its history or credentials. */
	recordLiveRequest(model: Model, context: Context, options: SimpleStreamOptions = {}): void {
		const session = this.#host.sessionManager;
		this.#liveRequest = {
			model,
			transcriptId: session.getSessionId(),
			leafId: session.getLeafId(),
			context: {
				systemPrompt: context.systemPrompt,
				tools: context.tools,
				inactiveTools: context.inactiveTools,
			},
			streamOptions: {
				parentSessionId: options.sessionId,
				promptCacheKey: options.promptCacheKey ?? this.#host.getPromptCacheKeyForModel(model) ?? options.sessionId,
				preferWebsockets: options.preferWebsockets,
				reasoning: options.reasoning,
				disableReasoning: options.disableReasoning,
				forceReasoningOff: options.forceReasoningOff,
				cacheRetention: options.cacheRetention,
				promptCache: options.promptCache,
				storeResponses: options.storeResponses,
				textVerbosity: options.textVerbosity,
				kimiApiFormat: options.kimiApiFormat,
				hideThinkingSummary: options.hideThinkingSummary,
				thinkingBudgets: options.thinkingBudgets,
				toolChoice: options.toolChoice,
				temperature: options.temperature,
				topP: options.topP,
				topK: options.topK,
				minP: options.minP,
				presencePenalty: options.presencePenalty,
				repetitionPenalty: options.repetitionPenalty,
				serviceTier: options.serviceTier,
			},
		};
	}

	#prefixFor(model: Model): LiveRequestPrefix | undefined {
		const request = this.#liveRequest;
		const session = this.#host.sessionManager;
		if (
			request?.model === model &&
			request.transcriptId === session.getSessionId() &&
			(request.leafId === null || session.getBranchView().findLast(entry => entry.id === request.leafId) !== undefined)
		) {
			return request;
		}
	}

	/**
	 * Generate a handoff document with a oneshot LLM call.
	 *
	 * The request is built through the same pipeline a live turn uses so the
	 * oneshot reads the provider prompt cache the main turn populated. The
	 * caller (SessionMaintenance) commits the returned document as a compaction
	 * entry; this method rewrites no history.
	 *
	 * Auto generation returns undefined for unusable output so maintenance can try its next method.
	 */
	async generateDocument(
		customInstructions: string | undefined,
		{ model, signal: cancelSignal, messages, autoTriggered, onAttempt }: HandoffGenerationOptions,
	): Promise<string | undefined> {
		const timeoutSeconds = cfgCompactionHandoffTimeoutSeconds.get(this.#host.settings);
		const deadline = timeoutSeconds > 0 ? AbortSignal.timeout(timeoutSeconds * 1000) : undefined;
		// Every request step observes the deadline; cancellation checks keep reading
		// `cancelSignal` so only the caller's abort reports as a cancel.
		const signal = ptree.combineSignals(cancelSignal, deadline) ?? cancelSignal;
		const agent = this.#host.agent;
		const providerSessionState = agent.providerSessionState;
		let sideSessionId: string | undefined;
		try {
			throwIfHandoffAborted(cancelSignal);

			// As in /btw, give the side request a fresh conversation lineage, but
			// reuse the primary request's cache key and provider effort state.
			const cacheSessionId = this.#host.sessionId();
			const live = this.#prefixFor(model);
			const handoffPromptText = renderHandoffPrompt(this.#host.obfuscateTextForProvider(customInstructions));
			const handoffPrompt: AgentMessage = {
				role: "user",
				content: [{ type: "text", text: handoffPromptText }],
				attribution: "agent",
				timestamp: Date.now(),
			};
			markPerCallContextMessage(handoffPrompt);
			const handoffSnapshot = [...(messages ?? agent.state.messages), handoffPrompt];
			// Every handoff document is committed as a compaction entry.
			const journal = journalCompletion(this.#host.sessionManager, {
				purpose: "compaction:handoff",
				usageOnly: true,
			});
			const apiKey = await this.#host.modelRegistry.getApiKey(model, cacheSessionId);
			if (!apiKey) throw new Error(`No API key for ${model.provider}`);
			const handoffLlmMessages = await this.#host.convertMessagesToLlm(handoffSnapshot, signal, model);
			const sideContext = await agent.buildSideRequestContext(handoffLlmMessages, undefined, signal);
			// The system prompt and tool catalog on the last primary request are
			// authoritative, including per-turn overrides and provider transforms.
			const handoffContext = live ? { ...sideContext, ...live.context } : sideContext;
			sideSessionId = `${cacheSessionId}:side:${Snowflake.next()}`;
			const handoffStreamOptions = this.#host.prepareSimpleStreamOptions(
				{
					...(live?.streamOptions ?? {
						parentSessionId: agent.sessionId,
						promptCacheKey: this.#host.getPromptCacheKeyForModel(model) ?? agent.sessionId,
						reasoning: agent.state.thinkingLevel,
						disableReasoning: agent.state.disableReasoning,
						hideThinkingSummary: agent.hideThinkingSummary,
						serviceTier: this.#host.effectiveServiceTier(model),
					}),
					apiKey: this.#host.modelRegistry.resolver(model, cacheSessionId),
					sessionId: sideSessionId,
					providerSessionState,
					initiatorOverride: "agent",
					signal,
				},
				model.provider,
			);
			throwIfHandoffAborted(cancelSignal);
			const handoffText = await generateHandoffFromContext(
				obfuscateProviderContext(this.#host.obfuscator(), handoffContext),
				model,
				{
					streamOptions: handoffStreamOptions,
					completeImpl: async (requestModel, requestContext, requestOptions) => {
						const stream = await this.#host.sideStreamFn(requestModel, requestContext, requestOptions);
						const message = await stream.result();
						// One call per provider attempt, so a retried or failed one is billed too.
						journal?.(message);
						onAttempt?.(message);
						return message;
					},
					telemetry: resolveTelemetry(agent.telemetry, cacheSessionId),
				},
			);

			throwIfHandoffAborted(cancelSignal);
			// An aborted stream returns its partial text; never validate or commit it.
			throwIfHandoffTimedOut(deadline, timeoutSeconds);
			const failure = !handoffText?.trim()
				? "no content"
				: !/^## Goal[ \t]*\r?$/m.test(handoffText)
					? "an invalid document"
					: undefined;
			if (failure) {
				logger.warn(`Handoff generation produced ${failure}`, {
					providerSessionId: cacheSessionId,
					autoTriggered: autoTriggered ?? false,
				});
				// Auto-handoff is best-effort: maintenance can try the next method
				// without committing a document that replaces the user's goal.
				if (autoTriggered) {
					return undefined;
				}
				throw new Error(`Handoff generation produced ${failure}`);
			}

			if (autoTriggered && cfgCompactionHandoffSaveToDisk.get(this.#host.settings)) {
				const artifactsDir = this.#host.sessionManager.getArtifactsDir();
				if (artifactsDir) {
					const handoffFilePath = path.join(artifactsDir, createHandoffFileName());
					try {
						await Bun.write(handoffFilePath, `${handoffText}\n`);
					} catch (error) {
						logger.warn("Failed to save handoff document to disk", {
							path: handoffFilePath,
							error: error instanceof Error ? error.message : String(error),
						});
					}
				} else {
					logger.debug("Skipping handoff document save because session is not persisted");
				}
			}

			throwIfHandoffAborted(cancelSignal);
			return handoffText;
		} catch (error) {
			throwIfHandoffAborted(cancelSignal);
			throwIfHandoffTimedOut(deadline, timeoutSeconds);
			throw error;
		} finally {
			if (sideSessionId !== undefined && providerSessionState) {
				for (const [providerKey, state] of providerSessionState) {
					try {
						state.releaseSession?.(sideSessionId);
					} catch (error) {
						logger.warn("Failed to release handoff provider state", { providerKey, error: String(error) });
					}
				}
			}
		}
	}
}
