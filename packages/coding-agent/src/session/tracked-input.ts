import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";

export interface TrackedInputConsumption {
	readonly inputId: string;
	readonly executionId: string;
	readonly sessionId: string;
}

export type TrackedInputDisposition =
	| { readonly status: "unavailable" }
	| (TrackedInputConsumption & {
			readonly endedAt: string;
			readonly consumedInputIds: readonly string[];
	  } & (
				| { readonly status: "completed" | "aborted" }
				| {
						readonly status: "failed";
						readonly errorClass: "rate_limited" | "provider_error" | "internal" | "unknown";
				  }
			));

export interface TrackedInputReceipt {
	readonly inputId: string;
	readonly consumed: Promise<TrackedInputConsumption | null>;
	readonly disposition: Promise<TrackedInputDisposition>;
}

interface Pending {
	readonly receipt: TrackedInputReceipt;
	readonly generation: number;
	readonly sessionId: string;
	readonly signal: AbortSignal;
	readonly cancel: () => void;
	readonly consumption: PromiseWithResolvers<TrackedInputConsumption | null>;
	readonly disposition: PromiseWithResolvers<TrackedInputDisposition>;
	queued: boolean;
	started?: TrackedInputConsumption;
}

function classify(message: AssistantMessage | undefined) {
	if (message?.stopReason === "stop") return { status: "completed" } as const;
	if (message?.stopReason === "aborted") return { status: "aborted" } as const;
	if (message?.stopReason !== "error") return { status: "failed", errorClass: "unknown" } as const;
	const errorClass = message.errorFromAgentLoop
		? "internal"
		: message.errorStatus === 429
			? "rate_limited"
			: typeof message.errorStatus === "number"
				? "provider_error"
				: "unknown";
	return { status: "failed", errorClass } as const;
}

/** Opaque native input ownership. No id is embedded in content, persisted messages or extension events. */
export class TrackedInputs {
	readonly #pending = new Map<string, Pending>();
	readonly #inputs = new WeakMap<AgentMessage, Pending>();
	// Native consumption outlives any individual observer's AbortSignal.
	#execution?: { id: string; consumedInputIds: Set<string> };

	open(inputId: string, sessionId: string, generation: number, signal: AbortSignal): Pending | undefined {
		if (!inputId || this.#pending.has(inputId) || this.#execution?.consumedInputIds.has(inputId)) return;
		const consumption = Promise.withResolvers<TrackedInputConsumption | null>();
		const disposition = Promise.withResolvers<TrackedInputDisposition>();
		const receipt = { inputId, consumed: consumption.promise, disposition: disposition.promise };
		const pending: Pending = {
			receipt,
			sessionId,
			generation,
			signal,
			consumption,
			disposition,
			queued: false,
			cancel: () => this.#settle(pending, { status: "unavailable" }),
		};
		this.#pending.set(inputId, pending);
		if (signal.aborted) pending.cancel();
		else signal.addEventListener("abort", pending.cancel, { once: true });
		return pending;
	}

	bind(pending: Pending, message: AgentMessage, generation: number): boolean {
		if (this.#pending.get(pending.receipt.inputId) !== pending || pending.generation !== generation) return false;
		this.#inputs.set(message, pending);
		return true;
	}

	consume(message: AgentMessage, generation: number): void {
		const pending = this.#inputs.get(message);
		if (
			!pending ||
			this.#pending.get(pending.receipt.inputId) !== pending ||
			pending.generation !== generation ||
			pending.started
		)
			return;
		const execution = (this.#execution ??= { id: crypto.randomUUID(), consumedInputIds: new Set() });
		execution.consumedInputIds.add(pending.receipt.inputId);
		pending.started = {
			inputId: pending.receipt.inputId,
			executionId: execution.id,
			sessionId: pending.sessionId,
		};
		pending.consumption.resolve(pending.started);
	}

	closeRun(messages?: readonly AgentMessage[]): void {
		const execution = this.#execution;
		if (!execution) return;
		this.#execution = undefined;
		const disposition = messages
			? classify(messages.findLast((message): message is AssistantMessage => message.role === "assistant"))
			: undefined;
		let result: { endedAt: string; consumedInputIds: readonly string[] } | undefined;
		for (const inputId of execution.consumedInputIds) {
			const pending = this.#pending.get(inputId);
			if (!pending?.started) continue;
			if (!disposition) pending.cancel();
			else {
				result ??= {
					endedAt: new Date().toISOString(),
					consumedInputIds: Object.freeze(Array.from(execution.consumedInputIds)),
				};
				this.#settle(pending, { ...pending.started, ...disposition, ...result });
			}
		}
	}

	abandon(): void {
		this.#execution = undefined;
		for (const pending of this.#pending.values()) pending.cancel();
	}

	#settle(pending: Pending, disposition: TrackedInputDisposition): void {
		if (this.#pending.get(pending.receipt.inputId) !== pending) return;
		this.#pending.delete(pending.receipt.inputId);
		pending.signal.removeEventListener("abort", pending.cancel);
		pending.consumption.resolve(null);
		pending.disposition.resolve(disposition);
	}
}
