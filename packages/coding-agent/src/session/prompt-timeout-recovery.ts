import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AgentSessionHandle } from "./agent-session-handle";

type RecoverySession = Pick<AgentSessionHandle, "messages" | "steer">;

/** Queue at most one recovery steer per genuine user turn, until the user answers a prompt. */
class PromptTimeoutRecovery {
	readonly #last = new WeakMap<RecoverySession, AgentMessage | null>();

	reset(session: RecoverySession): void {
		this.#last.delete(session);
	}

	queue(session: RecoverySession, text: string, onError: (error: unknown) => void): void {
		const latest = session.messages.findLast(
			message => message.role === "user" && !message.synthetic && !message.parentIrc && message.attribution !== "agent",
		) ?? null;
		if (this.#last.get(session) === latest) return;
		this.#last.set(session, latest);
		// Settle the tool immediately even if enqueueing the steer stalls.
		void Promise.resolve()
			.then(() => session.steer(text, undefined, { attribution: "agent" }))
			.catch(onError);
	}
}

export const promptTimeoutRecovery = new PromptTimeoutRecovery();
