import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { analyzeBashApproval } from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import type { ExtensionRunner } from "../../src/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "../../src/extensibility/extensions/wrapper";
import type { ToolSession } from "../../src/tools";
import { BashTool } from "../../src/tools/bash";
import {
	buildBashAuthzenRequest,
	createDurablePdpEvaluator,
	evaluateBashApprovalViaPdp,
	localSemanticBashPdpEvaluator,
	type AuthzenRequest,
	type AuthzenResponse,
} from "../../src/tools/bash-approval-pdp-adapter";
import * as pdp from "../../src/tools/bash-approval-pdp-adapter";
import type { SemanticBashGuardInput } from "../../src/tools/bash-approval-guards";
import type { BashToolDetails } from "../../src/tools/details/bash";

function makeInput(overrides: Partial<SemanticBashGuardInput> = {}): SemanticBashGuardInput {
	return {
		command: "echo ok",
		analysis: null,
		allowedEnvVars: [],
		cwd: "/tmp",
		extensionRoot: "/tmp",
		baseKind: "allow",
		matchesPattern: () => false,
		...overrides,
	};
}

describe("bash-approval-pdp-adapter (AuthZEN 1.0 seam)", () => {
	it("builds an AuthZEN 1.0 request with subject, resource, action.properties, and context", () => {
		const req = buildBashAuthzenRequest(makeInput({ command: "git status", cwd: "/tmp/repo" }));
		expect(req.subject.type).toBe("omp_session");
		expect(req.resource.type).toBe("bash_command");
		expect(req.action.name).toBe("bash.execute");
		expect(req.action.properties.command).toBe("git status");
		expect(req.action.properties.cwd).toBe("/tmp/repo");
	});

	it("preserves local semantic guard verdicts through the AuthZEN response projection", async () => {
		const input = makeInput({
			command: "git -C /tmp/repo worktree remove -f /tmp/.worktrees/foo",
			baseKind: "prompt",
			basePromptMatch: "git -C * worktree remove *-f*",
		});
		const resp = localSemanticBashPdpEvaluator(buildBashAuthzenRequest(input), input);
		expect(resp.decision).toBe(false);
		expect(resp.context.disposition).toBe("unknown");
		expect(resp.context.reason_codes).toContain("no_semantic_override");
		expect(resp.context.input_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(await evaluateBashApprovalViaPdp(input, localSemanticBashPdpEvaluator)).toEqual({ kind: "none" });
	});

	it("maps external PDP allow, prompt, deny, and fail-closed unknown dispositions", async () => {
		const input = makeInput({ command: "echo hi" });
		const makeResp = (decision: boolean, disposition: AuthzenResponse["context"]["disposition"], reason?: string): AuthzenResponse => ({
			decision,
			context: {
				disposition,
				reason_codes: [],
				obligations: [],
				catalog_digest: "sha256:test",
				input_digest: "sha256:test",
				reason,
			},
		});

		expect(await evaluateBashApprovalViaPdp(input, () => makeResp(true, "allow"))).toEqual({ kind: "allow" });
		expect(await evaluateBashApprovalViaPdp(input, () => makeResp(false, "prompt", "needs approval"))).toEqual({
			kind: "prompt",
			reason: "needs approval",
		});
		expect(await evaluateBashApprovalViaPdp(input, () => makeResp(false, "deny", "blocked"))).toEqual({
			kind: "deny",
			reason: "blocked",
		});
		// Unexpected UNKNOWN without no_semantic_override fails closed to prompt.
		expect(await evaluateBashApprovalViaPdp(input, () => makeResp(false, "unknown"))).toEqual({
			kind: "prompt",
			reason: "PDP returned unknown disposition",
		});
	});
});

async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
	const home = await fs.mkdtemp("/tmp/omp-pdp-");
	const homedir = spyOn(os, "homedir").mockReturnValue(home);
	try {
		await run(home);
	} finally {
		homedir.mockRestore();
		await fs.rm(home, { recursive: true, force: true });
	}
}

it("keeps local guard evaluation for an unselected role", async () => {
	await withTempHome(async home => {
		const local = process.env.OMP_USE_LOCAL_PDP;
		const durable = process.env.OMP_USE_DURABLE_PDP;
		delete process.env.OMP_USE_LOCAL_PDP;
		delete process.env.OMP_USE_DURABLE_PDP;
		const info = spyOn(logger, "info").mockImplementation(() => {});
		try {
			expect(await evaluateBashApprovalViaPdp(makeInput({ cwd: home }))).toEqual({ kind: "none" });
			expect(info).toHaveBeenCalledWith("Bash approval decision", expect.objectContaining({
				pdpSelected: false,
				cedarDisposition: undefined,
				reasonCodes: ["no_semantic_override"],
				fuzzyConsulted: false,
				finalKind: "none",
			}));
		} finally {
			info.mockRestore();
			if (local !== undefined) process.env.OMP_USE_LOCAL_PDP = local;
			if (durable !== undefined) process.env.OMP_USE_DURABLE_PDP = durable;
		}
	});
});

async function writeSlowPdp(home: string, responseDelay: number): Promise<string> {
	const binPath = path.join(home, "fixture-pdp.mjs");
	await fs.writeFile(binPath, `#!${process.execPath}
import { renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";

const socketPath = process.argv[process.argv.indexOf("--socket") + 1];
if (!socketPath.startsWith(${JSON.stringify(home + "/")})) throw new Error("Fixture socket escaped its temporary home");
let requests = 0;
const server = createServer(socket => {
	let line = "";
	socket.setEncoding("utf8");
	socket.on("data", chunk => {
		line += chunk;
		if (!line.endsWith("\\n")) return;
		requests++;
		const req = JSON.parse(line);
		setTimeout(() => {
			if (socket.destroyed) return;
			socket.end(JSON.stringify({
				decision: true,
				context: {
					disposition: "allow", reason_codes: ["fixture"], obligations: [],
					catalog_digest: "${digest}", input_digest: "${digest}",
					request_id: req.context.request_id,
					pdp_socket_protocol: 1, pdp_generation: "${"a".repeat(32)}", pdp_revision: 1,
				},
			}) + "\\n");
		}, ${responseDelay});
	});
});
// Real time is necessary here: the separate process must bind after the client deadline.
await Bun.sleep(150);
process.umask(0o177);
server.listen(socketPath, () => {
	setTimeout(() => server.close(), 250);
});
server.on("close", () => {
	const marker = ${JSON.stringify(path.join(home, "finished"))};
	writeFileSync(marker + ".tmp", String(requests));
	renameSync(marker + ".tmp", marker);
});
`, { mode: 0o700 });
	return binPath;
}

type SocketReply = (request: AuthzenRequest, socket: Socket) => void;

async function listen(socketPath: string, reply: SocketReply): Promise<() => Promise<void>> {
	const server = createServer(socket => {
		let line = "";
		socket.setEncoding("utf8");
		socket.on("data", chunk => {
			line += chunk;
			if (line.endsWith("\n")) reply(JSON.parse(line) as AuthzenRequest, socket);
		});
	});
	const ready = Promise.withResolvers<void>();
	server.once("error", ready.reject);
	server.listen(socketPath, ready.resolve);
	await ready.promise;
	await fs.chmod(socketPath, 0o600);
	return async () => {
		const stopped = Promise.withResolvers<void>();
		server.close(error => error ? stopped.reject(error) : stopped.resolve());
		await stopped.promise;
	};
}

const digest = `sha256:${"a".repeat(64)}`;
function respond(
	socket: Socket,
	request: AuthzenRequest,
	disposition: "allow" | "deny" | "prompt" = "allow",
	extra: Record<string, unknown> = {},
): void {
	socket.write(`${JSON.stringify({
		decision: disposition === "allow",
		context: {
			disposition, reason_codes: ["fixture"], obligations: [],
			catalog_digest: digest, input_digest: digest,
			request_id: request.context.request_id,
			pdp_socket_protocol: 1, pdp_generation: "a".repeat(32), pdp_revision: 1,
			...extra,
		},
	})}\n`);
}

const unavailable = { kind: "prompt", reason: expect.stringContaining("Cedar PDP unavailable") } as const;
describe.skipIf(process.platform === "win32")("durable PDP socket", () => {
	async function withSocket(run: (directory: string, socketPath: string) => Promise<void>): Promise<void> {
		const directory = await fs.mkdtemp("/tmp/omp-pdp-");
		try {
			await run(directory, path.join(directory, "pdp.sock"));
		} finally {
			await fs.rm(directory, { recursive: true, force: true });
		}
	}

	it.each([
		{ scenario: "returns the first answer after startup", timeoutMs: undefined, responseDelay: 0, kind: "allow", requests: "1" },
		{ scenario: "does not query after startup times out", timeoutMs: 75, responseDelay: 0, kind: "prompt", requests: "0" },
		{ scenario: "prompts when the cold query itself times out", timeoutMs: undefined, responseDelay: 180, kind: "prompt", requests: "1" },
	])("$scenario", async ({ timeoutMs, responseDelay, kind, requests }) => {
		await withTempHome(async home => {
			const serverDir = path.join(home, ".local/state/durable/pdp");
			const binPath = await writeSlowPdp(home, responseDelay);
			const evaluator = createDurablePdpEvaluator({ binPath, cedarDir: home, timeoutMs });
			const result = await evaluateBashApprovalViaPdp(makeInput(), evaluator);
			expect(result).toEqual(kind === "allow" ? { kind: "allow" } : unavailable);
			const info = await fs.lstat(serverDir);
			expect(info.mode & 0o7777).toBe(0o700);
			expect(info.uid).toBe(process.getuid?.() ?? -1);
			const marker = path.join(home, "finished");
			const finished = Bun.file(marker);
			const deadline = performance.now() + 1_500;
			while (!(await finished.exists()) && performance.now() < deadline) await Bun.sleep(15);
			expect(await fs.readFile(marker, "utf8")).toBe(requests);
		});
	});

	it("prompts with a specific error and leaves an existing 0755 socket directory untouched", async () => {
		await withTempHome(async home => {
			const directory = path.join(home, ".local/state/durable/pdp");
			await fs.mkdir(directory, { mode: 0o755, recursive: true });
			await fs.chmod(directory, 0o755);
			const original = await fs.lstat(directory);
			const socketPath = path.join(directory, "pdp.sock");
			const stop = await listen(socketPath, (request, socket) => respond(socket, request));
			const warn = spyOn(logger, "warn").mockImplementation(() => {});
			try {
				const evaluator = createDurablePdpEvaluator({ binPath: process.execPath, cedarDir: home, socketPath });
				expect(await evaluateBashApprovalViaPdp(makeInput(), evaluator)).toEqual({
					kind: "prompt", reason: "PDP socket dir not private: 0755",
				});
				expect(warn).toHaveBeenCalledWith("PDP socket dir not private: 0755");
				const current = await fs.lstat(directory);
				expect(current.mode & 0o7777).toBe(0o755);
				expect(current.ino).toBe(original.ino);
			} finally {
				warn.mockRestore();
				await stop();
			}
		});
	});

	it("logs the redacted decision path and never consults fuzzy on a Cedar deny", async () => {
		await withSocket(async (directory, socketPath) => {
			const evaluator = createDurablePdpEvaluator({ binPath: process.execPath, cedarDir: directory, socketPath });
			const command = "printf 'private-approval-input'";
			const stop = await listen(socketPath, (request, socket) => {
				const deny = request.action.properties.baseKind === "deny";
				respond(socket, request, deny ? "deny" : "prompt", {
					reason_codes: ["no_matching_allow", command],
					reason: `Cedar detail: ${command}`,
				});
			});
			const info = spyOn(logger, "info").mockImplementation(() => {});
			let consultations = 0;
			const fuzzy = () => {
				consultations++;
				return { verdict: "prompt" as const, confidence: 1, reason: command, bubbleToInbox: false };
			};
			try {
				for (const baseKind of ["unmatched", "deny"] as const) {
					const result = await evaluateBashApprovalViaPdp(makeInput({ command, baseKind }), evaluator, fuzzy);
					expect(result.kind).toBe(baseKind === "deny" ? "deny" : "prompt");
				}
				expect(consultations).toBe(1);
				expect(info).toHaveBeenCalledTimes(2);
				for (const [i, [message, fields]] of info.mock.calls.entries()) {
					const deny = i === 1;
					expect(message).toBe("Bash approval decision");
					expect(fields).toMatchObject({
						requestIdHash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
						pdpSelected: true,
						cedarDisposition: deny ? "deny" : "prompt",
						reasonCodes: ["no_matching_allow", "[redacted]"],
						fuzzyConsulted: !deny,
						fuzzyVerdict: deny ? undefined : "prompt",
						finalKind: deny ? "deny" : "prompt",
						elapsedMs: expect.any(Number),
					});
				}
				expect(JSON.stringify(info.mock.calls)).not.toContain("private-approval-input");
			} finally {
				info.mockRestore();
				await stop();
			}
		});
	});

	it("prompts when missing or restarting, never reuses a previous allow, then accepts a live deny", async () => {
		await withSocket(async (directory, socketPath) => {
			const evaluator = createDurablePdpEvaluator({ binPath: path.join(directory, "missing"), cedarDir: directory, socketPath });
			const input = makeInput({ command: "git status" });
			expect(await evaluateBashApprovalViaPdp(input, evaluator)).toEqual(unavailable);
			const stop = await listen(socketPath, (request, socket) => respond(socket, request));
			try {
				expect(await evaluateBashApprovalViaPdp(input, evaluator)).toEqual({ kind: "allow" });
			} finally {
				await stop();
			}
			expect(await evaluateBashApprovalViaPdp(input, evaluator)).toEqual(unavailable);
			const stopRestarted = await listen(socketPath, (request, socket) =>
				respond(socket, request, "deny", { pdp_generation: "b".repeat(32) }),
			);
			try {
				expect((await evaluateBashApprovalViaPdp(input, evaluator)).kind).toBe("deny");
			} finally {
				await stopRestarted();
			}
		});
	});

	it("never accepts an incomplete reply, an old protocol, or an allow for another request", async () => {
		await withSocket(async (directory, socketPath) => {
			const evaluator = createDurablePdpEvaluator({ binPath: process.execPath, cedarDir: directory, socketPath });
			const stop = await listen(socketPath, (request, socket) => {
				switch (request.action.properties.command) {
					case "echo incomplete":
						socket.end('{"decision":true}\n');
						break;
					case "echo protocol":
						respond(socket, request, "allow", { pdp_socket_protocol: undefined });
						break;
					default:
						respond(socket, request, "allow", { request_id: "stale-request" });
				}
			});
			try {
				for (const command of ["echo incomplete", "echo protocol", "echo stale"]) {
					expect(await evaluateBashApprovalViaPdp(makeInput({ command }), evaluator)).toEqual(unavailable);
				}
			} finally {
				await stop();
			}
		});
	});

	it("does not join allows from different policy snapshots", async () => {
		await withSocket(async (directory, socketPath) => {
			const evaluator = createDurablePdpEvaluator({ binPath: process.execPath, cedarDir: directory, socketPath });
			const stop = await listen(socketPath, (request, socket) =>
				respond(socket, request, "allow", { pdp_revision: request.action.properties.command === "printf a" ? 1 : 2 }),
			);
			try {
				const command = "printf a; printf b";
				const input = makeInput({ command, analysis: analyzeBashApproval(command, "bash") });
				expect(await evaluateBashApprovalViaPdp(input, evaluator)).toEqual(unavailable);
			} finally {
				await stop();
			}
		});
	});

	it("keeps the event loop responsive and applies one deadline over all slow segments", async () => {
		await withSocket(async (directory, socketPath) => {
			const timeoutMs = 120;
			const evaluator = createDurablePdpEvaluator({ binPath: process.execPath, cedarDir: directory, socketPath, timeoutMs });
			let queried = 0;
			// Fake clocks would hide a blocked event loop; the two real replies straddle the total budget.
			const stop = await listen(socketPath, (request, socket) => {
				queried++;
				setTimeout(() => {
					if (!socket.destroyed) respond(socket, request);
				}, 80);
			});
			try {
				const command = "printf a; printf b";
				const input = makeInput({ command, analysis: analyzeBashApproval(command, "bash") });
				const started = performance.now();
				let timerElapsed = Infinity;
				const tick = setTimeout(() => { timerElapsed = performance.now() - started; }, 15);
				try {
					expect(await evaluateBashApprovalViaPdp(input, evaluator)).toEqual(unavailable);
					expect(timerElapsed).toBeLessThan(80);
					expect(performance.now() - started).toBeLessThan(200);
					expect(queried).toBe(2);
				} finally {
					clearTimeout(tick);
				}
			} finally {
				await stop();
			}
		});
	});

	it("awaits the original and revised command at the wrapper gates and the command at execution time", async () => {
		await withSocket(async (directory, socketPath) => {
			const evaluator = createDurablePdpEvaluator({ binPath: process.execPath, cedarDir: directory, socketPath });
			const commands: string[] = [];
			let delayedRequests = 0;
			const stop = await listen(socketPath, (request, socket) => {
				const command = request.action.properties.command;
				commands.push(command);
				if (command === "printf delayed" && ++delayedRequests === 2) {
					socket.end('{"decision":true}\n');
					return;
				}
				respond(socket, request, command === "printf blocked" ? "deny" : "allow");
			});
			const evaluate = evaluateBashApprovalViaPdp;
			const useSocket = spyOn(pdp, "evaluateBashApprovalViaPdp").mockImplementation(input => evaluate(input, evaluator));
			try {
				const settings = Settings.isolated({
					"tools.approvalMode": "yolo",
					shellPath: "/bin/bash",
					"async.enabled": false,
					"bash.autoBackground.enabled": false,
					"bashInterceptor.enabled": false,
				});
				const toolSession = {
					settings, cwd: directory, hasUI: false,
					getSessionFile: () => null, getSessionSpawns: () => "*",
				} as unknown as ToolSession;
				let revision = "printf blocked";
				let prompts = 0;
				const runner = {
					hasHandlers: (event: string) => event === "tool_call",
					emitToolCall: async () => ({ input: { command: revision } }),
					hasUI: () => true,
					getUIContext: () => ({
						approve: async () => {
							prompts++;
							return "deny" as const;
						},
					}),
					consumeToolCallEmitted: () => false, sessionId: "pdp-call", cwd: directory,
					runScoped: <T>(fn: () => T): T => fn(),
				} as unknown as ExtensionRunner;
				const bash = new BashTool(toolSession);
				const wrapper = new ExtensionToolWrapper<typeof bash.parameters, BashToolDetails>(bash, runner);
				const context = { settings, toolNames: ["bash"] } as unknown as AgentToolContext;
				await expect(wrapper.execute("pre", { command: "printf blocked" }, undefined, undefined, context)).rejects.toThrow("blocked");
				await expect(wrapper.execute("final", { command: "printf original" }, undefined, undefined, context)).rejects.toThrow("blocked");
				revision = "printf executed";
				const result = await wrapper.execute("exec", { command: "printf original" }, undefined, undefined, context);
				expect(result.content).toContainEqual({ type: "text", text: "executed" });
				expect(commands).toEqual([
					"printf blocked", "printf original", "printf blocked", "printf original", "printf executed", "printf executed",
				]);
				revision = "printf delayed";
				await expect(wrapper.execute("late", { command: "printf original" }, undefined, undefined, context)).rejects.toThrow(
					"Tool call denied by user: bash",
				);
				expect(prompts).toBe(1);
			} finally {
				useSocket.mockRestore();
				await stop();
			}
		});
	});
});
