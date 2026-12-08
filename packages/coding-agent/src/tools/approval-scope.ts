import { AsyncLocalStorage } from "node:async_hooks";

/** The interactive gate for the exact tool invocation that reached execution. */
export const toolApprovalScope = new AsyncLocalStorage<{
	toolCallId: string;
	request: (reason?: string) => Promise<void>;
}>();
