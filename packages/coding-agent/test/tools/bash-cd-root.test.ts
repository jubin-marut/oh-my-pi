import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as daemonClients from "@oh-my-pi/pi-coding-agent/daemon/client";
import type { DaemonClient, DaemonOp } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { resolveApproval } from "@oh-my-pi/pi-coding-agent/tools/approval";
import type { UnitSnapshot } from "@oh-my-pi/pi-coding-agent/daemon/daemon-types";
import { toolSession } from "../helpers/ucodingagen7";

const MARKER = "omp-bash-cd-root-marker";
const FILESYSTEM_ROOT = path.resolve("/");

function sessionFor(cwd: string): ToolSession {
	return toolSession(cwd, {
		skills: [],
		settings: Settings.isolated({
			"async.enabled": false,
			"bash.autoBackground.enabled": false,
			"bash.direnv": "off",
			"bashInterceptor.enabled": false,
		}),
		getClientBridge: () => undefined,
	});
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.find(entry => entry.type === "text")?.text ?? "";
}

function linesOf(text: string): string[] {
	return text
		.split("\n")
		.map(line => line.trim())
		.filter(line => line.length > 0);
}

describe("bash leading cd filesystem root", () => {
	let workspace = "";

	afterEach(async () => {
		if (workspace) await fs.rm(workspace, { recursive: true, force: true });
		workspace = "";
	});

	it.skipIf(process.platform === "win32")(
		"runs a leading cd / in the filesystem root from a non-root workspace",
		async () => {
			workspace = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bash-cd-root-")));
			expect(workspace).not.toBe(FILESYSTEM_ROOT);
			await Bun.write(path.join(workspace, MARKER), "only-in-workspace\n");
			const tool = new BashTool(sessionFor(workspace));
			const rest = `pwd; if test -e ${MARKER}; then echo where:workspace; else echo where:root; fi`;
			const cases = [
				{ command: `cd /; ${rest}`, separator: ";" as const },
				{ command: `cd / && ${rest}`, separator: undefined },
				{ command: `cd ///; ${rest}`, separator: ";" as const },
			];

			for (const { command, separator } of cases) {
				const result = await tool.execute(`cd-root-${command}`, { command });
				const lines = linesOf(textOf(result));

				expect(result.isError).toBeUndefined();
				expect(path.resolve(result.details?.cwd ?? "")).toBe(FILESYSTEM_ROOT);
				const printedRoot = lines.find(line => /^\/+$/.test(line));
				expect(path.resolve(printedRoot ?? "")).toBe(FILESYSTEM_ROOT);
				expect(lines).toContain("where:root");
				expect(lines).not.toContain(workspace);
				expect(lines).not.toContain("where:workspace");
				expect(result.details?.cdSeparator).toBe(separator);
			}
		},
		30_000,
	);

	it.skipIf(process.platform === "win32")("executes approved timeout and env operands from the new directory", async () => {
		workspace = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bash-cd-launch-")));
		const bin = path.join(workspace, ".nix-profile", "bin");
		const target = path.join(workspace, "target");
		await fs.mkdir(bin, { recursive: true });
		await fs.mkdir(target);
		const executable = path.join(bin, MARKER);
		await Bun.write(executable, '#!/bin/sh\nprintf "launch-proof:%s:%s\\n" "$PWD" "${HOME-unset}"\n');
		await fs.chmod(executable, 0o700);
		const session = sessionFor(workspace);
		spyOn(session.settings, "getShellConfig").mockReturnValue({
			shell: "/bin/bash",
			args: ["-c"],
			env: { PATH: `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin`, HOME: workspace },
			prefix: undefined,
		});
		const tool = new BashTool(session);
		for (const [launch, home] of [
			[`timeout -s TERM 5 ${MARKER}`, workspace],
			[`env HOME=${target} ${MARKER}`, target],
			[`env -i ${executable}`, "unset"],
		]) {
			const input = { command: `cd ${target} && ${launch}` };
			expect((await resolveApproval(tool, input, "yolo")).policy, launch).toBe("allow");
			const result = await tool.execute(`cd-launch-${launch}`, input);
			expect(result.isError, launch).toBeUndefined();
			expect(linesOf(textOf(result)), launch).toContain(`launch-proof:${target}:${home}`);
		}
	});

	it.skipIf(process.platform === "win32")("pins timeout children in foreground and background despite a PATH shadow", async () => {
		workspace = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bash-timeout-pin-")));
		const bin = path.join(workspace, ".nix-profile", "bin");
		const writable = path.join(workspace, "writable");
		await fs.mkdir(bin, { recursive: true });
		await fs.mkdir(writable);
		const executable = path.join(bin, MARKER);
		const shadow = path.join(writable, MARKER);
		await Bun.write(executable, '#!/bin/sh\nprintf "pinned-child\\n"\n');
		await fs.chmod(executable, 0o700);
		const session = sessionFor(workspace);
		spyOn(session.settings, "getShellConfig").mockReturnValue({
			shell: "/bin/bash",
			args: ["-c"],
			env: { PATH: [writable, bin, "/usr/bin", "/bin"].join(path.delimiter), HOME: workspace },
			prefix: undefined,
		});
		const tool = new BashTool(session);
		const inputs = [
			`timeout 5 ${MARKER}`,
			`command -- -- timeout 5 ${MARKER}`,
			`timeout 5 ${MARKER} & wait "$!"`,
			`(timeout 5 ${MARKER} & wait "$!")`,
		].map(command => ({ command }));
		for (const input of inputs) {
			expect((await resolveApproval(tool, input, "yolo")).policy, input.command).toBe("allow");
		}
		for (const destination of [shadow, path.join(writable, "timeout")]) {
			await Bun.write(destination, '#!/bin/sh\nprintf "shadowed-child\\n"\n');
			await fs.chmod(destination, 0o700);
		}
		for (const input of inputs) {
			const result = await tool.execute(`timeout-pin:${input.command}`, input);
			expect(result.isError, textOf(result)).toBeUndefined();
			const lines = linesOf(textOf(result));
			expect(lines, input.command).toContain("pinned-child");
			expect(lines, input.command).not.toContain("shadowed-child");
			expect((await resolveApproval(tool, { ...input }, "yolo")).policy, input.command).toBe("prompt");
		}
	});

	it.skipIf(process.platform === "win32")("pins inline Python against a later PATH shadow, alone and with Git", async () => {
		workspace = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bash-python-pin-")));
		const bin = path.join(workspace, ".nix-profile", "bin");
		const writable = path.join(workspace, "writable");
		await fs.mkdir(bin, { recursive: true });
		await fs.mkdir(writable);
		const python = path.join(bin, "python3");
		const shadow = path.join(writable, "python3");
		await Bun.write(python, '#!/bin/sh\nprintf "pinned:%s:%s\\n" "$1" "$2"\n');
		await fs.chmod(python, 0o700);
		const session = sessionFor(workspace);
		spyOn(session.settings, "getShellConfig").mockReturnValue({
			shell: "/bin/bash",
			args: ["-c"],
			env: { PATH: [writable, bin, "/usr/bin", "/bin"].join(path.delimiter), HOME: workspace },
			prefix: undefined,
		});
		const tool = new BashTool(session);
		expect((await resolveApproval(tool, { command: "python3 --version" }, "yolo")).policy).toBe("allow");
		const inline = `python3 -c 'print("fixture")'`;
		const calls = [inline, `git --version\n${inline}`].map(command => ({ command }));
		for (const input of calls) {
			expect((await resolveApproval(tool, input, "yolo")).policy, input.command).toBe("allow");
		}

		await Bun.write(shadow, '#!/bin/sh\nprintf "shadowed\\n"\n');
		await fs.chmod(shadow, 0o700);
		const disguise = path.join(bin, "shell-python");
		await fs.symlink("/bin/sh", disguise);
		for (const [index, input] of calls.entries()) {
			const result = await tool.execute(`inline-python-${index}`, input);
			expect(result.isError, input.command).toBeUndefined();
			expect(linesOf(textOf(result)), input.command).toContain('pinned:-c:print("fixture")');
		}
		for (const name of ["python3", shadow, "./writable/python3", disguise]) {
			for (const prefix of ["", `cd ${workspace} && `, "git --version\n"]) {
				const command = `${prefix}${name} -c 'print("fixture")'`;
				expect(await resolveApproval(tool, { command }, "yolo"), command).toMatchObject({ policy: "prompt", source: "tool" });
			}
		}
		for (const command of [`${python} "$option" 'print("fixture")'`, `${python} *.missing -c 'print("fixture")'`]) {
			expect(await resolveApproval(tool, { command }, "yolo"), command).toMatchObject({ policy: "prompt", source: "tool" });
		}
	});

	it.skipIf(process.platform === "win32")("starts a service from a leading cd / in the filesystem root", async () => {
		workspace = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bash-cd-root-svc-")));
		const started: DaemonOp[] = [];
		const snapshot: UnitSnapshot = {
			id: "cdroot-1",
			kind: "proc",
			scope: { kind: "project", dir: workspace },
			key: "cdroot",
			label: "cdroot",
			generation: "cdroot-gen-1",
			state: "running",
			pids: [],
			createdAt: 1,
			startedAt: 1,
			restartCount: 0,
			outputBytes: 0,
			leases: 1,
			policy: { hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "exec" },
			supervised: true,
		};
		const client = spyOn(daemonClients, "daemonClient").mockResolvedValue({
			onCompletion: () => () => {},
			onNotify: () => () => {},
			onReconnect: () => () => {},
			close: () => {},
			request: async (operation: DaemonOp) => {
				started.push(operation);
				if (operation.op === "open") return { unit: snapshot, lease: "lease-1", created: true };
				if (operation.op === "logs") return { text: "", terminalOutput: "", cursor: 0, unit: snapshot };
				throw new Error(`unexpected ${operation.op}`);
			},
		} as unknown as DaemonClient);
		try {
			const result = await new BashTool(sessionFor(workspace)).execute("cd-root-service", {
				command: "cd / && pwd",
				name: "cdroot",
			});
			const start = started.find(operation => operation.op === "open");
			if (start?.op !== "open" || !start.proc) throw new Error("service did not start");

			expect(result.isError).toBeUndefined();
			expect(path.resolve(start.proc.cwd)).toBe(FILESYSTEM_ROOT);
			expect(start.proc.args.at(-1)).toBe("pwd");
		} finally {
			client.mockRestore();
		}
	});
});
