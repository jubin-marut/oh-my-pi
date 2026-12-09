import * as fs from "node:fs";
import * as path from "node:path";
import { isBunTestRuntime, logger, sanitizeText } from "@oh-my-pi/pi-utils";
import { writeFileAtomically } from "../utils/atomic-file";
import { resolveApprovalPromptLogPath } from "./approval-prompt-log";

export type WaitOutcome = "pending" | "completed" | "failed" | "cancelled" | "timed_out" | "disconnected" | "not_sent";
export type WaitExecution = "unknown" | "not_sent" | null;

interface WaitIds {
	wait_kind: "mcp" | "background_job";
	session_id: string | null;
	tool_call_id: string;
	parent_job_id: string | null;
	mcp_server: string | null;
	mcp_method: string | null;
}

interface WaitRecord extends WaitIds {
	mcp_request_id: string | number | null;
	started_at: number;
	last_progress_at: number | null;
	deadline_at: number | null;
	transport_state: string | null;
	outcome: WaitOutcome;
	execution_outcome: WaitExecution;
	ended_at: number | null;
}

const TERMINAL_LIMIT = 32;
const PROGRESS_WRITE_INTERVAL_MS = 1_000;
const startedAt = Math.round(Date.now() - process.uptime() * 1000);
const active = new Set<WaitRecord>();
const recent: WaitRecord[] = [];
let snapshotPath: string | undefined;
let publishTimer: NodeJS.Timeout | undefined;
let writing = false;
let dirty = false;

function publish(): void {
	clearTimeout(publishTimer);
	publishTimer = undefined;
	if (!snapshotPath) return;
	dirty = true;
	if (!writing) void flush(snapshotPath);
}

async function flush(file: string): Promise<void> {
	writing = true;
	while (dirty) {
		dirty = false;
		try {
			await writeFileAtomically(file, JSON.stringify({
				version: 1,
				pid: process.pid,
				process_started_at: startedAt,
				updated_at: Date.now(),
				active: [...active],
				recent,
			}));
		} catch (error) {
			logger.debug("Could not publish runtime wait status", { error });
		}
	}
	writing = false;
}

function label(value: string | null): string | null {
	return value === null ? null : sanitizeText(value).replace(/[\r\n\t]/g, " ").slice(0, 256);
}

/** A process-local observation, never a queue or an authorization record. */
export class RuntimeWait {
	constructor(private readonly record: WaitRecord) {}

	request(id: number, deadline: number, transport: string): void {
		if (this.record.ended_at !== null) return;
		const oldId = this.record.mcp_request_id;
		const oldTransport = this.record.transport_state;
		this.record.mcp_request_id = id;
		this.record.deadline_at = deadline;
		this.record.transport_state = transport;
		if (oldId !== id || oldTransport !== transport) publish();
		else this.#publishProgress();
	}

	progress(): void {
		if (this.record.ended_at !== null) return;
		this.record.last_progress_at = Date.now();
		this.#publishProgress();
	}

	#publishProgress(): void {
		publishTimer ??= setTimeout(publish, PROGRESS_WRITE_INTERVAL_MS).unref();
	}

	finish(outcome: Exclude<WaitOutcome, "pending">, execution: WaitExecution = null, transport?: string): void {
		if (!active.delete(this.record)) return;
		this.record.outcome = outcome;
		this.record.execution_outcome = execution;
		this.record.ended_at = Date.now();
		if (transport !== undefined) this.record.transport_state = transport;
		recent.push(this.record);
		if (recent.length > TERMINAL_LIMIT) recent.shift();
		publish();
	}
}

export function startRuntimeWait(
	ids: WaitIds,
	start: number,
	deadline: number | null,
	transport: string | null,
): RuntimeWait | undefined {
	if (isBunTestRuntime() && !process.env.OMP_APPROVAL_LOG_PATH) return undefined;
	if (!snapshotPath) {
		try {
			const dir = path.join(path.dirname(resolveApprovalPromptLogPath()), "runtime-waits");
			fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
			const target = path.join(dir, `${process.pid}.json`);
			process.once("exit", () => {
				try {
					fs.rmSync(target, { force: true });
				} catch {
					// Watchdogs ignore snapshots from dead processes.
				}
			});
			snapshotPath = target;
		} catch (error) {
			logger.debug("Could not initialize runtime wait status", { error });
			return undefined;
		}
	}
	const record: WaitRecord = {
		wait_kind: ids.wait_kind,
		session_id: label(ids.session_id),
		tool_call_id: label(ids.tool_call_id) ?? "",
		parent_job_id: label(ids.parent_job_id),
		mcp_server: label(ids.mcp_server),
		mcp_method: label(ids.mcp_method),
		mcp_request_id: null,
		started_at: start,
		last_progress_at: null,
		deadline_at: deadline,
		transport_state: transport,
		outcome: "pending",
		execution_outcome: null,
		ended_at: null,
	};
	active.add(record);
	publish();
	return new RuntimeWait(record);
}
