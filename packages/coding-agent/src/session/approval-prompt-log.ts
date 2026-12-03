import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import type { ApprovalMode } from "../tools/approval";

const MAX_LOG_BYTES = 5 * 1024 * 1024;
const MAX_COMMAND_CHARS = 1024;

export interface ApprovalPromptLogEntry {
	ts: string;
	pid: number;
	sessionId: string;
	cwd: string;
	toolCallId: string;
	toolName: string;
	command?: string;
	approvalMode: ApprovalMode;
	reason?: string;
	approved: boolean;
	resolvedReason?: string;
	elapsedMs: number;
}

const SECRET_PATTERNS: readonly [RegExp, string][] = [
	[/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1[REDACTED]"],
	[/\b(Authorization:\s*(?:Bearer|Basic|Token)\s+)\S+/gi, "$1[REDACTED]"],
	[/\bgh[opsu]_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_GH_TOKEN]"],
	[/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_SK]"],
	[/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED_SLACK_TOKEN]"],
	[/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]"],
];

export function scrubApprovalCommand(raw: string): string {
	let text = raw.length > MAX_COMMAND_CHARS ? `${raw.slice(0, MAX_COMMAND_CHARS)}…` : raw;
	for (const [pattern, replacement] of SECRET_PATTERNS) {
		text = text.replace(pattern, replacement);
	}
	return text;
}

export function resolveApprovalPromptLogPath(env: NodeJS.ProcessEnv = process.env): string {
	const override = env.OMP_APPROVAL_LOG_PATH?.trim();
	if (override) return override;
	const stateRoot = env.XDG_STATE_HOME?.trim() || path.join(env.HOME || os.homedir(), ".local", "state");
	return path.join(stateRoot, "omp", "approval-prompts.jsonl");
}

/**
 * Appends one resolved approval prompt record to the centralized 0600 JSONL log,
 * rotating to `.1` once the active file reaches `maxBytes` (default 5 MiB).
 * Never throws: logging failure must never block tool execution.
 */
export function appendApprovalPromptLog(
	entry: Omit<ApprovalPromptLogEntry, "ts" | "pid">,
	options?: { logPath?: string; maxBytes?: number },
): void {
	try {
		const logPath = options?.logPath ?? resolveApprovalPromptLogPath();
		const maxBytes = options?.maxBytes ?? MAX_LOG_BYTES;
		fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
		try {
			const stat = fs.statSync(logPath);
			if (stat.size >= maxBytes) {
				fs.renameSync(logPath, `${logPath}.1`);
			}
		} catch {
			// File does not exist yet.
		}
		const record: ApprovalPromptLogEntry = {
			ts: new Date().toISOString(),
			pid: process.pid,
			...entry,
			...(entry.command !== undefined ? { command: scrubApprovalCommand(entry.command) } : {}),
		};
		fs.appendFileSync(logPath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
	} catch (error) {
		logger.debug("Failed to append centralized approval prompt log", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
}
