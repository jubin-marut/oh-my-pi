/**
 * Mounted tools as bare commands of the bash tool's embedded engine, end to end
 * through `BashTool.execute` (and the eval `sh()` bridge): output, dispatch
 * records, images, precedence over the session's functions and aliases, and the
 * runners that never see tool commands (pty, client terminals).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { watch } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import type { JsStatusEvent } from "@oh-my-pi/pi-coding-agent/eval/js/shared/types";
import { runEvalShell } from "@oh-my-pi/pi-coding-agent/eval/shell-bridge";
import { releaseShellSessions } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { CustomToolAdapter } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/wrapper";
import { MCP_DURABLE_STATUS_METHOD, MCP_STATUS_METHOD, OmpMeta } from "@oh-my-pi/pi-coding-agent/mcp/host/contract";
import { HostLink } from "@oh-my-pi/pi-coding-agent/mcp/link";
import { MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import type { MCPServerConnection } from "@oh-my-pi/pi-coding-agent/mcp/types";
import type { ClientBridge, ClientBridgeTerminalHandle } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { resolveApproval } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { resolveToolCommand, type ToolCommandState } from "@oh-my-pi/pi-coding-agent/tools/tool-commands";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { convertImageToPng } from "@oh-my-pi/pi-coding-agent/utils/png-conversion";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { IsolatedDaemon, isAlive, waitFor } from "./fixtures/daemon-harness";
import { FakeHost, REMOTE_SPEC } from "./mcp-host/link-fake-host";
import { stdioSpec } from "./mcp-host/scripted";

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

const flagSchema = type({ flag: "string" });

let cwd: string;
let snapshotDir: string;

beforeAll(async () => {
	// The publisher uses one path for the lifetime of the process.
	snapshotDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-mcp-wait-snapshots-"));
});

afterAll(async () => {
	await fs.rm(snapshotDir, { recursive: true, force: true });
});

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-bash-tool-commands-"));
});

interface WaitSnapshot {
	active: {
		mcp_request_id: number | null;
		tool_call_id: string;
		transport_state: string | null;
		wait_kind: "mcp" | "background_job";
		parent_job_id: string | null;
	}[];
	recent: WaitSnapshot["active"];
}

/** Subscribe before reading, so a rename between reads cannot lose the notification. */
async function nextSnapshot(
	file: string,
	matches: (snapshot: WaitSnapshot) => boolean,
): Promise<{ raw: string; snapshot: WaitSnapshot }> {
	const dir = path.dirname(file);
	const basename = path.basename(file);
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	let changed = Promise.withResolvers<void>();
	const watcher = watch(dir, { persistent: false }, (_event, name) => {
		if (name === null || name === basename) changed.resolve();
	});
	try {
		for (;;) {
			const raw = await fs.readFile(file, "utf8").catch(error => {
				if (error.code === "ENOENT") return undefined;
				throw error;
			});
			if (raw !== undefined) {
				const snapshot: WaitSnapshot = JSON.parse(raw);
				if (matches(snapshot)) return { raw, snapshot };
			}
			await changed.promise;
			changed = Promise.withResolvers<void>();
		}
	} finally {
		watcher.close();
	}
}

afterEach(async () => {
	releaseShellSessions(cwd);
	await fs.rm(cwd, { recursive: true, force: true });
});

/** Tool printing `<name>:<flag>`, recording every argument object it ran with. */
function flagTool(name: string, executed: unknown[] = []): AgentTool<typeof flagSchema> {
	return {
		name,
		label: name,
		description: `Fixture tool command ${name}.`,
		parameters: flagSchema,
		async execute(_id, args) {
			executed.push(args);
			return { content: [{ type: "text", text: `${name}:${args.flag}` }] };
		},
	};
}

function bashSession(tools: readonly Tool[], overrides: Partial<ToolSession> = {}): ToolSession {
	const toolCommands: ToolCommandState = {
		tools: new Map(tools.map(tool => [tool.name, tool])),
		mountedNames: new Set(tools.map(tool => tool.name)),
		builtInNames: new Set(),
		isActive: () => false,
		resolve: name => resolveToolCommand(toolCommands, name),
	};
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionId: () => cwd,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "bash.autoBackground.enabled": false }),
		toolCommands,
		isToolActive: name => name === "bash",
		...overrides,
	};
}

/** The context the agent loop hands a tool call; tool commands reach the run's hooks through it. */
function agentContext(): AgentToolContext {
	return {
		sessionManager: SessionManager.inMemory(),
		modelRegistry: {} as AgentToolContext["modelRegistry"],
		model: undefined,
		isIdle: () => false,
		hasQueuedMessages: () => false,
		abort: () => {},
	};
}

/** Auto-background threshold of the verdict-hold tests: long enough for the shell to reach `propose`. */
const HOLD_THRESHOLD_MS = 500;

/**
 * Resolve `verdict` once the proposal was asked and the auto-background threshold has passed. Real time:
 * the native shell runs the line on the platform clock, which fake timers do not drive.
 */
async function answerPastThreshold(asked: Promise<void>, verdict: PromiseWithResolvers<void>): Promise<void> {
	await asked;
	await Bun.sleep(HOLD_THRESHOLD_MS + 300);
	verdict.resolve();
}

async function run(tool: BashTool, command: string, context?: AgentToolContext) {
	const result = await tool.execute("bash-tool-commands", { command }, undefined, undefined, context);
	const text = result.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
	return { result, text };
}

/** Capture only the MCP cap during synchronous tool entry; leave startup and I/O on real timers. */
function holdToolDeadline(tool: MCPTool, timeout: number): () => void {
	let expire: (() => void) | undefined;
	const execute = tool.execute.bind(tool);
	const entry = spyOn(tool, "execute").mockImplementation((...args) => {
		entry.mockRestore();
		const schedule = globalThis.setTimeout;
		const timer = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, delay?: number, ...rest: unknown[]) => {
			if (delay !== timeout || expire !== undefined) return schedule(fn, delay, ...rest);
			expire = fn;
			// No real alarm remains armed; MCPTool can still clear this handle.
			const handle = schedule(() => {}, 0);
			clearTimeout(handle);
			return handle;
		}) as typeof setTimeout);
		try {
			return execute(...args);
		} finally {
			timer.mockRestore();
		}
	});
	return () => {
		if (!expire) throw new Error("MCP tool did not install its deadline");
		expire();
	};
}

describe.skipIf(process.platform === "win32")("tool commands in the bash tool", () => {
	it.each([
		{ source: "MCP", timeout: 250, bashTimeout: 0, seconds: "0.25" },
		{ source: "Bash", timeout: 5_000, bashTimeout: 1, seconds: undefined },
	])("names a silent MCP command in the background and reports the $source timeout without replay", async ({
		timeout,
		bashTimeout,
		seconds,
	}) => {
		const host = new FakeHost();
		const link = new HostLink({
			name: "fixture",
			spec: REMOTE_SPEC,
			instance: "shell-test",
			roots: () => [],
			idleMs: 1_000,
			access: host,
		});
		const jobs = new AsyncJobManager({});
		const settled = Promise.withResolvers<void>();
		const unsubscribe = jobs.onJobSettled(settled.resolve);
		const previousLogPath = process.env.OMP_APPROVAL_LOG_PATH;
		if (seconds) process.env.OMP_APPROVAL_LOG_PATH = path.join(snapshotDir, "approval-prompts.jsonl");
		try {
			await link.connect();
			const connection: MCPServerConnection = {
				name: "fixture",
				config: { type: "http", url: REMOTE_SPEC.url, timeout },
				transport: link,
				serverInfo: { name: "fixture", version: "1" },
				capabilities: { tools: {} },
			};
			const reconnect = spyOn(link, "connect");
			const mcp = new MCPTool(connection, {
				name: "checkpoint",
				inputSchema: { type: "object", properties: { note: { type: "string" } } },
			}, async () => {
				await link.connect();
				return connection;
			});
			const expire = seconds ? holdToolDeadline(mcp, timeout) : undefined;
			const mounted = CustomToolAdapter.wrap(mcp, agentContext);
			const bash = new BashTool(bashSession([mounted], { asyncJobManager: jobs }));
			const started = await bash.execute(
				"mcp-bash",
				{ command: `${mounted.name} --note private-payload`, async: true, timeout: bashTimeout },
				undefined,
				undefined,
				agentContext(),
			);
			const jobId = started.details?.async?.jobId;
			if (!jobId) throw new Error("expected a background job");
			const request = await host.tunnel.next("tools/call");
			expect(jobs.getJob(jobId)?.process?.waitingFor?.()).toEqual(["MCP fixture/checkpoint"]);
			const snapshot = path.join(snapshotDir, "runtime-waits", `${process.pid}.json`);
			if (expire) {
				const live = await nextSnapshot(snapshot, data =>
					data.active.some(row => row.parent_job_id === jobId && row.mcp_request_id === request.id) &&
					data.active.some(row => row.parent_job_id === jobId && row.wait_kind === "background_job"),
				);
				expect(live.raw).not.toContain("private-payload");
				expect(live.snapshot.active).toEqual(expect.arrayContaining([
					expect.objectContaining({ wait_kind: "background_job", parent_job_id: jobId, outcome: "pending" }),
					expect.objectContaining({
						wait_kind: "mcp",
						parent_job_id: jobId,
						mcp_server: "fixture",
						mcp_method: "checkpoint",
						mcp_request_id: request.id,
						deadline_at: expect.any(Number),
						transport_state: "attached",
						outcome: "pending",
					}),
				]));
				expire();
			}
			await settled.promise;
			expect(jobs.getJob(jobId)?.status).toBe("failed");
			const error = jobs.getJob(jobId)?.errorText;
			expect(error).toMatch(/result unknown: MCP fixture\/checkpoint did not answer within (?:0\.\d+|1) s \(connection: attached\)/);
			if (seconds) expect(error).toContain(`within ${seconds} s`);
			if (seconds) {
				const { snapshot: finished } = await nextSnapshot(snapshot, data =>
					data.active.length === 0 && data.recent.some(row => row.parent_job_id === jobId && row.mcp_request_id === request.id),
				);
				expect(finished.active).toEqual([]);
				expect(finished.recent).toContainEqual(expect.objectContaining({
					wait_kind: "mcp",
					parent_job_id: jobId,
					mcp_request_id: request.id,
					outcome: "timed_out",
					execution_outcome: "unknown",
				}));
			}
			expect(host.tunnel.sent.filter(message => message.method === "tools/call")).toHaveLength(1);
			expect(reconnect).not.toHaveBeenCalled();
		} finally {
			unsubscribe();
			if (previousLogPath === undefined) delete process.env.OMP_APPROVAL_LOG_PATH;
			else process.env.OMP_APPROVAL_LOG_PATH = previousLogPath;
			await link.close();
			await jobs.dispose();
		}
	});

	it("persists the completed MCP reply even when the adapter's terminal status arrives later", async () => {
		const host = new FakeHost();
		const spec = { ...stdioSpec("fixture"), stateful: true };
		const link = new HostLink({ name: "durable", spec, instance: "snapshot", roots: () => [], idleMs: 1_000, access: host });
		const savedLogPath = process.env.OMP_APPROVAL_LOG_PATH;
		process.env.OMP_APPROVAL_LOG_PATH = path.join(snapshotDir, "approval-prompts.jsonl");
		try {
			await link.connect();
			const pid = 51;
			host.tunnel.push({ method: MCP_STATUS_METHOD, params: { era: "modern", state: "running", pid, links: 1 } });
			const status = (running: boolean) => host.tunnel.push({
				method: MCP_DURABLE_STATUS_METHOD,
				params: {
					[OmpMeta.childPid]: pid,
					link_generation: 1,
					observed_at: "2026-12-08T23:00:00Z",
					adapter_state: running ? "rpc_inflight" : "held",
					connection_state: running ? "rpc_inflight" : "connected",
					role_hold: "held",
					listener_state: "active",
					rpc_inflight: running ? {} : null,
				},
			});
			const connection: MCPServerConnection = {
				name: "durable",
				config: { type: "stdio", command: spec.command },
				transport: link,
				serverInfo: { name: "fixture", version: "1" },
				capabilities: { tools: {} },
			};
			const tool = new MCPTool(connection, { name: "checkpoint", inputSchema: { type: "object" } });
			const call = tool.execute("checkpoint-before-status", {}, undefined, agentContext());
			const request = await host.tunnel.next("tools/call");
			status(true);
			expect(link.connectionState).toBe("RPC in flight");
			const snapshot = path.join(snapshotDir, "runtime-waits", `${process.pid}.json`);
			const matches = (entry: WaitSnapshot["recent"][number]) => entry.tool_call_id === "checkpoint-before-status";
			await nextSnapshot(snapshot, data =>
				data.active.some(row => matches(row) && row.transport_state === "RPC in flight"),
			);

			host.tunnel.push({ id: request.id, result: { content: [{ type: "text", text: "checkpoint applied" }] } });
			expect((await call).content).toEqual([{ type: "text", text: "checkpoint applied" }]);
			const { snapshot: terminal } = await nextSnapshot(snapshot, data => data.recent.some(matches));
			expect(link.connectionState).toBe("RPC in flight");
			const record = terminal.recent.find(matches);
			expect(record).toMatchObject({
				outcome: "completed",
				execution_outcome: null,
				transport_state: "attached",
				mcp_request_id: request.id,
			});
			status(false);
			expect(link.connectionState).toBe("running");
			const afterNotice: WaitSnapshot = await Bun.file(snapshot).json();
			expect(afterNotice.active.some(matches)).toBe(false);
			expect(afterNotice.recent.find(matches)).toEqual(record);
		} finally {
			if (savedLogPath === undefined) delete process.env.OMP_APPROVAL_LOG_PATH;
			else process.env.OMP_APPROVAL_LOG_PATH = savedLogPath;
			await link.close();
		}
	});

	it("withdraws a tool call after the deadline while the tunnel is backed up", async () => {
		const host = new FakeHost();
		const spec = stdioSpec("fixture");
		let effects = 0;
		host.answer = (message, tunnel) => {
			if (message.method !== "tools/call") return;
			effects++;
			tunnel.push({ id: message.id, result: { content: [{ type: "text", text: "effect recorded" }] } });
		};
		const link = new HostLink({ name: "fixture", spec, instance: "snapshot", roots: () => [], idleMs: 1_000, access: host });
		const savedLogPath = process.env.OMP_APPROVAL_LOG_PATH;
		process.env.OMP_APPROVAL_LOG_PATH = path.join(snapshotDir, "approval-prompts.jsonl");
		const now = performance.now.bind(performance);
		let elapsed = 0;
		const clock = spyOn(performance, "now").mockImplementation(() => now() + elapsed);
		try {
			await link.connect();
			host.tunnel.full = true;
			await link.notify("notifications/fixture");
			const connection: MCPServerConnection = {
				name: "fixture",
				config: { type: "stdio", command: spec.command, timeout: 5_000 },
				transport: link,
				serverInfo: { name: "fixture", version: "1" },
				capabilities: { tools: {} },
			};
			const tool = new MCPTool(connection, { name: "checkpoint", inputSchema: { type: "object" } });
			const call = tool.execute("queued-checkpoint", {}, undefined, agentContext());
			const file = path.join(snapshotDir, "runtime-waits", `${process.pid}.json`);
			const matches = (entry: WaitSnapshot["recent"][number]) => entry.tool_call_id === "queued-checkpoint";
			await nextSnapshot(file, data => data.active.some(row => matches(row) && row.mcp_request_id !== null));

			elapsed = 5_001;
			host.tunnel.drain();

			expect((await call).content[0]).toMatchObject({ type: "text", text: expect.stringContaining("was not sent before") });
			const { snapshot } = await nextSnapshot(file, data => data.recent.some(matches));
			expect(snapshot.recent.find(matches)).toMatchObject({ outcome: "timed_out", execution_outcome: "not_sent" });
			expect(effects).toBe(0);
		} finally {
			clock.mockRestore();
			if (savedLogPath === undefined) delete process.env.OMP_APPROVAL_LOG_PATH;
			else process.env.OMP_APPROVAL_LOG_PATH = savedLogPath;
			await link.close();
		}
	});

	it("reports an unknown invocation in the Bash timeout footer when its continuation never reached the tunnel", async () => {
		const host = new FakeHost();
		let effects = 0;
		host.answer = (message, tunnel) => {
			if (message.method !== "tools/call") return;
			effects++;
			tunnel.full = true;
			tunnel.push({ id: message.id, result: { resultType: "input_required", requestState: "continue" } });
		};
		const link = new HostLink({
			name: "fixture",
			spec: REMOTE_SPEC,
			instance: "shell-test",
			roots: () => [],
			idleMs: 1_000,
			// Let the queued continuation expire while the native shell still has time.
			timeout: 100,
			access: host,
		});
		try {
			await link.connect();
			const connection: MCPServerConnection = {
				name: "fixture",
				config: { type: "http", url: REMOTE_SPEC.url, timeout: 5_000 },
				transport: link,
				serverInfo: { name: "fixture", version: "1" },
				capabilities: { tools: {} },
			};
			const mcp = new MCPTool(connection, { name: "checkpoint", inputSchema: { type: "object" } });
			const mounted = CustomToolAdapter.wrap(mcp, agentContext);
			const bash = new BashTool(bashSession([mounted]));
			const result = await bash.execute(
				"mcp-continuation-timeout",
				{ command: `${mounted.name}; sleep 3`, timeout: 1 },
				undefined,
				undefined,
				agentContext(),
			);
			const text = result.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
			expect(result.details?.timedOut).toBe(true);
			expect(text).toMatch(/^result unknown: MCP fixture\/checkpoint did not answer/m);
			expect(text).not.toContain("MCP fixture/checkpoint was not sent");
			expect(effects).toBe(1);
		} finally {
			await link.close();
		}
	});

	it.each([
		{
			label: "structured",
			message: 'error: no reply (Bearer example-value) | {"outcome":"unknown","idempotency_key":"private-value"}',
			outcome: '"outcome":"unknown"',
		},
		{
			label: "unframed with a space",
			message: "error: result unknown | idempotency_key: private-value example-value",
			outcome: "result unknown",
		},
		{
			label: "unframed with a semicolon",
			message: "error: result unknown | idempotency_key: private-value;example-value",
			outcome: "result unknown",
		},
		{
			label: "multiline Bearer",
			message: "error: result unknown (Bearer\n  example-value)",
			outcome: "result unknown",
		},
		{
			label: "multiline Basic",
			message: "error: result unknown (Basic\r\n\texample-value==)",
			outcome: "result unknown",
		},
		...["n", "r", "t", "u000a"].flatMap((escape, index) => [
			{
				label: `escaped ${escape} after an auth scheme`,
				message: `error: result unknown (${index % 2 === 0 ? "Bearer" : "Basic"}\\${escape}example-value)`,
				outcome: "result unknown",
			},
			{
				label: `escaped ${escape} after a replay-key name`,
				message: String.raw`error: result unknown | \"idempotency_key\"${`\\${escape}`}: \"example-value\\\"private-value\"`,
				outcome: "result unknown",
			},
		]),
		{
			label: "JSON diagnostic with a quoted credential",
			message: JSON.stringify({ message: 'error: result unknown (Bearer\n"example-value \\"private-value\\"")' }),
			outcome: "result unknown",
		},
		{
			label: "padded Basic followed by a diagnostic line",
			message: "error: result unknown\nBasic example-value= \nDiagnostic line should remain",
			outcome: "Diagnostic line should remain",
		},
		{
			label: "padded Bearer followed by an escaped diagnostic line",
			message: String.raw`error: result unknown\nBearer example-value=\t\nDiagnostic line should remain`,
			outcome: "Diagnostic line should remain",
		},
		{
			label: "JSON diagnostic with a credential as a field name",
			message: JSON.stringify({ message: "result unknown", nested: { "Bearer\nexample-value": "private-value" } }),
			outcome: "result unknown",
		},
		{
			label: "JSON diagnostic with an escaped scheme in a member name",
			message: String.raw`{"message":"result unknown","\u0042earer example-value":"private-value"}`,
			outcome: "result unknown",
		},
		{
			label: "JSON diagnostic with a mixed-case escaped scheme and separator",
			message: String.raw`{"message":"result unknown","b\u0045aReR\u0020example-value":"private-value"}`,
			outcome: "result unknown",
		},
		{
			label: "JSON diagnostic with a Unicode-escaped Basic member name",
			message: String.raw`{"message":"result unknown","\u0042aSiC\u0020example-value==":"private-value"}`,
			outcome: "result unknown",
		},
		{
			label: "JSON diagnostic with a double-escaped member name or URL key",
			message: String.raw`{"message":"result unknown","\\u0042earer\\u0020example-value":"private-value","https://example.test/key?token=example-value":"private-value"}`,
			outcome: "result unknown",
		},
		{
			label: "malformed JSON diagnostic",
			message: String.raw`error: result unknown | {"api-key=example-value":"private-value`,
			outcome: "[redacted invalid MCP error JSON]",
		},
	])("keeps a $label credential out of tool results and mounted-command stderr", async ({ message, outcome }) => {
		const diagnosticData = {
			status: 429,
			request_id: "fixture-request",
			raw_metadata: [{
				"synthetic token": "private-value",
				"Bearer\nexample-value": "private-value",
				[String.raw`\\u0042earer\\u0020example-value`]: "private-value",
				"https://example.test/key?token=example-value": "private-value",
			}],
		};
		const host = new FakeHost();
		const link = new HostLink({
			name: "durable",
			spec: REMOTE_SPEC,
			instance: "redaction-test",
			roots: () => [],
			idleMs: 1_000,
			access: host,
		});
		try {
			host.answer = (request, tunnel) => {
				if (request.method !== "tools/call") return;
				tunnel.push({
					id: request.id,
					result: {
						isError: true,
						content: [{ type: "text", text: message }],
						structuredContent: diagnosticData,
						_meta: { raw_metadata: diagnosticData },
					},
				});
			};
			await link.connect();
			const connection: MCPServerConnection = {
				name: "durable",
				config: { type: "http", url: REMOTE_SPEC.url },
				transport: link,
				serverInfo: { name: "fixture", version: "1" },
				capabilities: { tools: {} },
			};
			const context = agentContext();
			const mcp = new MCPTool(connection, { name: "durable_checkpoint", inputSchema: { type: "object" } });
			const direct = await mcp.execute("direct-checkpoint", {}, undefined, context);
			const mounted = CustomToolAdapter.wrap(mcp, agentContext);
			const { result } = await run(
				new BashTool(bashSession([mounted])),
				`${mounted.name} >stdout.txt 2>stderr.txt`,
				context,
			);
			expect(result.isError).toBe(true);
			expect(await Bun.file(path.join(cwd, "stdout.txt")).text()).toBe("");
			const stderr = await Bun.file(path.join(cwd, "stderr.txt")).text();
			expect(direct.content[0]).toMatchObject({ type: "text", text: expect.stringContaining(outcome) });
			expect(stderr).toContain(outcome);
			const safeDiagnostic = { status: 429, request_id: "fixture-request", raw_metadata: [{}] };
			expect(direct.details?.structuredContent).toEqual(safeDiagnostic);
			expect(direct.details?.mcpMeta).toEqual({ raw_metadata: safeDiagnostic });
			expect(stderr).toContain("fixture-request");
			for (const rendered of [JSON.stringify(direct), stderr]) {
				expect(rendered).not.toContain("private-value");
				expect(rendered).not.toContain("example-value");
			}
		} finally {
			await link.close();
		}
	});

	it("pipes an adopted service's log tail and unregisters it without stopping the process", async () => {
		const daemon = await IsolatedDaemon.create();
		const output = path.join(cwd, "service.log");
		await Bun.write(output, "");
		const child = Bun.spawn(["/bin/sh", "-c", "printf 'earlier\\nlatest\\n'; exec sleep 30"], {
			stdout: Bun.file(output),
			stderr: "ignore",
		});
		try {
			await waitFor(async () => (await Bun.file(output).text()).includes("latest"), "service output", 1_000);
			const settings = Settings.isolated({ "launch.enabled": true, "bashInterceptor.enabled": false });
			spyOn(settings, "getShellConfig").mockReturnValue({
				shell: "/bin/sh", args: ["-c"], env: { PATH: "/usr/bin:/bin" }, prefix: undefined,
			});
			const tool = new BashTool(bashSession([], { settings }));
			expect((await resolveApproval(tool, { command: "o2ctl services list" }, "yolo")).policy).toBe("allow");

			const added = await run(tool, `o2ctl services add adopted ${child.pid}`);
			expect(added.text).toContain(`pid ${child.pid}`);
			const status = await run(tool, "o2ctl services status adopted");
			expect(status.text).toContain(`pid ${child.pid}`);
			const tail = await run(tool, "o2ctl services logs adopted --lines 1 | sed 's/^/tail: /'");
			expect(tail.text).toContain("tail: latest");
			expect(tail.text).not.toContain("earlier");
			const invalid = await run(tool, "o2ctl services logs adopted --lines 0");
			expect(invalid.result.isError).toBe(true);

			const detached = await run(tool, "o2ctl services detach adopted");
			expect(detached.result.isError).not.toBe(true);
			expect((await run(tool, "o2ctl services list")).text).not.toContain("adopted");
			expect(isAlive(child.pid)).toBe(true);
			expect(await Bun.file(output).text()).toBe("earlier\nlatest\n");
		} finally {
			child.kill("SIGKILL");
			await child.exited;
			await daemon.dispose();
		}
	});

	it("restarts a managed service from its command and can stop its replacement", async () => {
		const daemon = await IsolatedDaemon.create();
		try {
			const settings = Settings.isolated({ "launch.enabled": true, "bashInterceptor.enabled": false });
			const tool = new BashTool(bashSession([], { settings }));
			await run(tool, "omp_service_helper() { :; }; export -f omp_service_helper; export OMP_SERVICE_FIXTURE=present BASH_ENV=/tmp/omp-no-startup-fixture; HOME=/tmp/omp-other-home");
			const launched = await tool.execute("test-launch", {
				name: "managed",
				command: "test \"$OMP_SERVICE_FIXTURE\" = present && test -z \"${BASH_ENV-}\" && test \"$HOME\" != /tmp/omp-other-home && ! command -v omp_service_helper && printf 'ready\\n'; exec sleep 30",
				pty: false,
				ready: { log: "^ready$", timeout: 2 },
			});
			const firstPid = launched.details?.service?.pid;
			if (firstPid === undefined) throw new Error("Managed service did not start");
			daemon.track(firstPid);
			const restarted = await run(tool, "o2ctl services restart managed");
			const secondPid = Number(/\bpid (\d+)/.exec(restarted.text)?.[1]);
			if (!secondPid) throw new Error(`Managed service did not restart: ${restarted.text}`);
			daemon.track(secondPid);
			expect(secondPid).not.toBe(firstPid);
			expect(isAlive(firstPid)).toBe(false);
			expect(isAlive(secondPid)).toBe(true);

			const stopped = await run(tool, "o2ctl services stop managed");
			expect(stopped.text).toContain("exited");
			expect(isAlive(secondPid)).toBe(false);
		} finally {
			await daemon.dispose();
		}
	});

	it("records mounted commands and their parsed arguments in invocation order", async () => {
		const executed: unknown[] = [];
		const tool = new BashTool(bashSession([flagTool("fake", executed), flagTool("other", executed)]));
		const { result, text } = await run(tool, "fake --flag a; other --flag b");
		expect(text).toMatch(/fake:a[\s\S]*other:b/);
		expect(executed).toEqual([{ flag: "a" }, { flag: "b" }]);
		expect(result.details?.toolCommands).toMatchObject([
			{ tool: "fake", mode: "execute", exitCode: 0, args: { flag: "a" } },
			{ tool: "other", mode: "execute", exitCode: 0, args: { flag: "b" } },
		]);
	});

	it("pipes a tool's stdout into the next command", async () => {
		const { text } = await run(new BashTool(bashSession([flagTool("fake")])), "fake --flag piped | tr a-z A-Z");
		expect(text).toContain("FAKE:PIPED");
	});

	it("redirects a large result whole, not its display spill (#21396)", async () => {
		const json = JSON.stringify({ label: "payload", data: "x".repeat(120_000) });
		const emptySchema = type({});
		const large = wrapToolWithMetaNotice<AgentTool<typeof emptySchema>>({
			name: "large",
			label: "Large",
			description: "Returns JSON past the artifact spill threshold.",
			parameters: emptySchema,
			async execute() {
				return { content: [{ type: "text", text: json }] };
			},
		});
		const out = path.join(cwd, "out.json");

		const { result } = await run(new BashTool(bashSession([large])), `large > '${out}'`, agentContext());

		expect(result.isError).not.toBe(true);
		expect(await Bun.file(out).text()).toBe(`${json}\n`);
	});

	it("keeps a tool's notices out of its stdout when the caller passes no context", async () => {
		const emptySchema = type({});
		const limited = wrapToolWithMetaNotice<AgentTool<typeof emptySchema>>({
			name: "limited",
			label: "Limited",
			description: "Returns rows with a result-limit notice.",
			parameters: emptySchema,
			async execute() {
				return {
					content: [{ type: "text", text: "row" }],
					details: { meta: { limits: { resultLimit: { reached: 1, suggestion: 2 } } } },
				};
			},
		});
		const out = path.join(cwd, "out.txt");
		const tool = new BashTool(bashSession([limited], { getToolContext: agentContext }));

		await run(tool, `limited > '${out}'`);

		expect(await Bun.file(out).text()).toBe("row\n");
	});

	it("prints a tool's usage for --help without executing it", async () => {
		const executed: unknown[] = [];
		const { result, text } = await run(new BashTool(bashSession([flagTool("fake", executed)])), "fake --help");

		expect(text).toContain("--flag");
		expect(executed).toEqual([]);
		expect(result.details?.toolCommands).toEqual([
			expect.objectContaining({ tool: "fake", mode: "help", exitCode: 0 }),
		]);
	});

	it("attaches a tool's image to the bash result and saves it to a linked file", async () => {
		const image: ImageContent = await convertImageToPng({ type: "image", mimeType: "image/png", data: PNG_1X1 });
		const snapSchema = type({});
		const snap: AgentTool<typeof snapSchema> = {
			name: "snap",
			label: "Snap",
			description: "Returns an image.",
			parameters: snapSchema,
			async execute() {
				return { content: [{ type: "text", text: "captured" }, image] };
			},
		};

		const { result, text } = await run(new BashTool(bashSession([snap])), "snap");
		const saved = /^Image saved: (.+)$/mu.exec(text)?.[1];
		try {
			expect(text).toContain("captured");
			expect(text).not.toContain("\x1b_G");
			expect(result.content.filter(block => block.type === "image")).toEqual([
				expect.objectContaining({ type: "image", mimeType: "image/png", data: image.data }),
			]);
			expect(saved).toBeDefined();
			expect(await Bun.file(saved ?? "").exists()).toBe(true);
		} finally {
			if (saved) await fs.rm(saved, { force: true });
		}
	});

	it.each([
		{ kind: "function", define: "fake() { echo shadowed; }", inspect: "declare -f fake" },
		{ kind: "alias", define: "shopt -s expand_aliases; alias fake='echo shadowed'", inspect: "alias fake" },
	])("runs a mounted tool before a conflicting shell $kind", async ({ define, inspect }) => {
		const executed: unknown[] = [];
		const tool = new BashTool(bashSession([flagTool("fake", executed)]));
		await run(tool, define);
		expect((await run(tool, inspect)).text).toContain("shadowed");
		const { text } = await run(tool, "fake --flag v");
		expect(text).toContain("fake:v");
		expect(text).not.toContain("shadowed");
		expect(executed).toEqual([{ flag: "v" }]);
	});

	it("refuses pty for a line naming a tool command before running anything", async () => {
		const executed: unknown[] = [];
		const tool = new BashTool(bashSession([flagTool("fake", executed)]));
		const marker = path.join(cwd, "ran");

		await expect(
			tool.execute("bash-tool-commands-pty", { command: `touch '${marker}' && fake --flag v`, pty: true }),
		).rejects.toThrow(ToolError);

		expect(executed).toEqual([]);
		expect(await Bun.file(marker).exists()).toBe(false);
	});

	it("keeps a tool-command line on the embedded engine when the client advertises a terminal", async () => {
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-tool-commands",
			waitForExit: async () => ({ exitCode: 0, signal: null }),
			currentOutput: async () => ({ output: "from-client-terminal\n", truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		const createTerminal = spyOn(bridge, "createTerminal");
		// The client route resolves the configured shell; any existing file stands in for it.
		const shellPath = path.join(cwd, "bash");
		await Bun.write(shellPath, "");
		const tool = new BashTool(
			bashSession([flagTool("fake")], {
				settings: Settings.isolated({ "bash.autoBackground.enabled": false, shellPath }),
				getClientBridge: () => bridge,
			}),
		);

		// Control: a plain line does go to the client terminal.
		expect((await run(tool, "echo plain")).text).toContain("from-client-terminal");
		expect(createTerminal).toHaveBeenCalledTimes(1);

		const { text } = await run(tool, "fake --flag v");
		expect(text).toContain("fake:v");
		expect(createTerminal).toHaveBeenCalledTimes(1);
	});

	it.skipIf(process.platform === "win32")("routes a quoted apply_patch heredoc to the enabled edit tool", async () => {
		const settings = Settings.isolated({ "bashInterceptor.enabled": false });
		spyOn(settings, "getShellConfig").mockReturnValue({
			shell: "/bin/sh", args: ["-c"], env: { HOME: cwd, PATH: "/usr/bin:/bin" }, prefix: undefined,
		});
		const session = bashSession([], { settings });
		const edit = new EditTool(session, "apply_patch");
		session.getToolForEvalBridge = name => name === "apply_patch" ? edit as Tool : undefined;
		const tool = new BashTool(session);
		const input = { command: "apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: patched.txt\n+patched through edit\n*** End Patch\nEOF" };
		expect((await resolveApproval(tool, input, "yolo")).policy).toBe("allow");
		expect((await tool.execute("apply-patch-heredoc", input)).isError).not.toBe(true);
		expect(await Bun.file(path.join(cwd, "patched.txt")).text()).toBe("patched through edit\n");
	});

	it("waits on a plan proposal's verdict in the foreground past the auto-background threshold (#21296)", async () => {
		const manager = new AsyncJobManager({});
		const verdict = Promise.withResolvers<void>();
		const asked = Promise.withResolvers<void>();
		let proposals = 0;
		const tool = new BashTool(
			bashSession([], {
				settings: Settings.isolated({ "bash.autoBackground.thresholdMs": HOLD_THRESHOLD_MS }),
				asyncJobManager: manager,
				peekPlanProposalHandler: () => async title => {
					proposals++;
					asked.resolve();
					await verdict.promise;
					return { content: [{ type: "text", text: `approved ${title}` }] };
				},
			}),
		);
		try {
			const pending = run(tool, "propose my-plan", agentContext());
			// The user answers well after the threshold; real time, since the native shell runs the line.
			await answerPastThreshold(asked.promise, verdict);
			const { result, text } = await pending;
			expect(result.details?.async).toBeUndefined();
			expect(text).toContain("approved my-plan");
			expect(proposals).toBe(1);
		} finally {
			await manager.dispose();
		}
	});

	it("holds a line that runs a program beside the proposal in the foreground while the user decides", async () => {
		const manager = new AsyncJobManager({});
		const verdict = Promise.withResolvers<void>();
		const asked = Promise.withResolvers<void>();
		const tool = new BashTool(
			bashSession([], {
				settings: Settings.isolated({ "bash.autoBackground.thresholdMs": HOLD_THRESHOLD_MS }),
				asyncJobManager: manager,
				peekPlanProposalHandler: () => async title => {
					asked.resolve();
					await verdict.promise;
					return { content: [{ type: "text", text: `approved ${title}` }] };
				},
			}),
		);
		try {
			const pending = run(tool, "propose my-plan && echo decided", agentContext());
			await answerPastThreshold(asked.promise, verdict);
			const { result, text } = await pending;
			expect(result.details?.async).toBeUndefined();
			expect(text).toContain("decided");
		} finally {
			await manager.dispose();
		}
	});

	it("does not count the time the user takes on a proposal against the call's deadline", async () => {
		const verdict = Promise.withResolvers<void>();
		const tool = new BashTool(
			bashSession([], {
				peekPlanProposalHandler: () => async title => {
					await verdict.promise;
					return { content: [{ type: "text", text: `approved ${title}` }] };
				},
			}),
		);
		// A 1 s deadline; the user answers after 2 s, then the line goes on.
		const pending = tool.execute(
			"bash-tool-commands",
			{ command: "propose my-plan && echo decided", timeout: 1 },
			undefined,
			undefined,
			agentContext(),
		);
		setTimeout(() => verdict.resolve(), 2_000);
		const result = await pending;
		const text = result.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
		expect(text).toContain("approved my-plan");
		expect(text).toContain("decided");
	});

	it("still auto-backgrounds a line that runs a program beside the proposal", async () => {
		const manager = new AsyncJobManager({});
		const tool = new BashTool(
			bashSession([], {
				settings: Settings.isolated({ "bash.autoBackground.thresholdMs": 50 }),
				asyncJobManager: manager,
				peekPlanProposalHandler: () => async title => ({ content: [{ type: "text", text: `approved ${title}` }] }),
			}),
		);
		try {
			const { result } = await run(tool, "propose my-plan && sleep 1", agentContext());
			expect(result.details?.async?.state).toBe("running");
			await manager.waitForAll();
		} finally {
			await manager.dispose();
		}
	});
});

describe.skipIf(process.platform === "win32")("tool commands in eval sh()", () => {
	it("runs a mounted tool and reports it under its tool name", async () => {
		const executed: unknown[] = [];
		const statuses: JsStatusEvent[] = [];

		const result = await runEvalShell(
			{ command: "fake --flag v" },
			{ session: bashSession([flagTool("fake", executed)]), emitStatus: event => statuses.push(event) },
		);

		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("fake:v");
		expect(executed).toEqual([{ flag: "v" }]);
		expect(statuses).toContainEqual(expect.objectContaining({ op: "fake", mode: "execute", code: 0 }));
	});
});

describe("eval sh() bash interceptor (#20033)", () => {
	beforeEach(async () => {
		await Bun.write(path.join(cwd, "f.txt"), "content");
	});
	function interceptedSession(enabled: boolean): ToolSession {
		return bashSession([], {
			settings: Settings.isolated({ "bash.autoBackground.enabled": false, "bashInterceptor.enabled": enabled }),
			getToolContext: () => ({ toolNames: ["bash", "read"] }) as unknown as AgentToolContext,
		});
	}

	it("refuses a matching command with the interceptor's guidance", async () => {
		const result = await runEvalShell({ command: "cat f.txt" }, { session: interceptedSession(true) });
		expect(result.exitCode).toBe(1);
		expect(result.output).toStartWith("Blocked:");
		expect(result.output).toContain("Original command: cat f.txt");
		expect(result.output).not.toContain("content");
	});

	it("runs non-matching commands, and everything when disabled", async () => {
		const ok = await runEvalShell({ command: "echo hi" }, { session: interceptedSession(true) });
		expect(ok).toEqual({ output: "hi\n", exitCode: 0 });
		const off = await runEvalShell({ command: "cat f.txt" }, { session: interceptedSession(false) });
		expect(off).toEqual({ output: "content", exitCode: 0 });
	});
});
