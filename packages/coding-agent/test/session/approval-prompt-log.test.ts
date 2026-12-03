import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { appendApprovalPromptLog, scrubApprovalCommand } from "../../src/session/approval-prompt-log";

describe("approval-prompt-log", () => {
	it("appends 0600 JSONL records with scrubbed commands", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-approval-log-"));
		const logPath = path.join(dir, "approval-prompts.jsonl");
		try {
			appendApprovalPromptLog(
				{
					sessionId: "sess-1",
					cwd: "/tmp/work",
					toolCallId: "tc-1",
					toolName: "bash",
					command: "curl -H 'Authorization: Bearer supersecretvalue12345' https://example.invalid",
					approvalMode: "yolo",
					reason: "Prompt required by bash pattern: curl *",
					approved: true,
					elapsedMs: 420,
				},
				{ logPath },
			);
			const stat = fs.statSync(logPath);
			expect(stat.mode & 0o777).toBe(0o600);
			const lines = fs.readFileSync(logPath, "utf8").trim().split("\n");
			expect(lines).toHaveLength(1);
			const parsed = JSON.parse(lines[0]!);
			expect(parsed.toolName).toBe("bash");
			expect(parsed.approved).toBe(true);
			expect(parsed.elapsedMs).toBe(420);
			expect(parsed.command).not.toContain("supersecretvalue12345");
			expect(parsed.command).toContain("[REDACTED]");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rotates active log to .1 when size reaches maxBytes", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-approval-rot-"));
		const logPath = path.join(dir, "approval-prompts.jsonl");
		try {
			appendApprovalPromptLog(
				{
					sessionId: "s1",
					cwd: "/tmp",
					toolCallId: "tc-1",
					toolName: "bash",
					command: "git push --force origin main",
					approvalMode: "yolo",
					approved: false,
					elapsedMs: 100,
				},
				{ logPath, maxBytes: 50 },
			);
			appendApprovalPromptLog(
				{
					sessionId: "s1",
					cwd: "/tmp",
					toolCallId: "tc-2",
					toolName: "bash",
					command: "git branch -D main",
					approvalMode: "yolo",
					approved: true,
					elapsedMs: 200,
				},
				{ logPath, maxBytes: 50 },
			);
			expect(fs.existsSync(`${logPath}.1`)).toBe(true);
			expect(JSON.parse(fs.readFileSync(`${logPath}.1`, "utf8").trim()).toolCallId).toBe("tc-1");
			expect(JSON.parse(fs.readFileSync(logPath, "utf8").trim()).toolCallId).toBe("tc-2");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("truncates long commands and redacts GitHub/Slack/AWS tokens", () => {
		const scrubbed = scrubApprovalCommand(
			`ghp_1234567890abcdefghij xoxb-1234567890-abcdef AKIAIOSFODNN7EXAMPLE ${"a".repeat(1200)}`,
		);
		expect(scrubbed).not.toContain("ghp_1234567890abcdefghij");
		expect(scrubbed).not.toContain("xoxb-1234567890-abcdef");
		expect(scrubbed).not.toContain("AKIAIOSFODNN7EXAMPLE");
		expect(scrubbed.length).toBeLessThanOrEqual(1025);
	});
});
