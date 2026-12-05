import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface FuzzyClassificationInput {
	command: string;
	cwd?: string;
	role?: string;
	cedarReason?: string;
}

export interface FuzzyClassificationResult {
	verdict: "allow" | "prompt";
	confidence: number;
	reason: string;
	bubbleToInbox: boolean;
}

export const FUZZY_ALLOW_CONFIDENCE_THRESHOLD = 0.9;
export const FUZZY_CLOSE_CASE_MIN_CONFIDENCE = 0.45;

const SYSTEM_PROMPT = [
	"You are a strict bash command safety classifier for a developer workstation.",
	"You are ONLY called when deterministic Cedar policies had no matching rule.",
	"Classify whether the command is clearly safe to auto-allow without human approval.",
	"Return ONLY valid JSON: {\"verdict\":\"allow\"|\"prompt\",\"confidence\":0.0-1.0,\"reason\":\"short reason\"}.",
	"Rules:",
	"- allow (>=0.90): purely read-only inspection, local tests/builds/linters, scratch /tmp cleanup, local git status/diff/log/fetch, non-prod kstage/dev reads.",
	"- prompt: any production mutation, destructive rm outside /tmp, force push, secret/credential access, repo-wide irreversible action, or anything ambiguous.",
].join("\n");

function getLogPath(): string {
	return path.join(os.homedir(), ".local/state/omp/pdp-fuzzy-decisions.jsonl");
}

function appendFuzzyLog(entry: Record<string, unknown>): void {
	try {
		const logPath = getLogPath();
		fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
		fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
	} catch {
		// never break approval flow on log failure
	}
}

function bubbleCloseCaseToInbox(input: FuzzyClassificationInput, result: FuzzyClassificationResult): void {
	try {
		const digest = crypto
			.createHash("sha256")
			.update(`${input.role ?? "omp"}:${input.command}`)
			.digest("hex")
			.slice(0, 12);
		const summary = [
			`[PDP fuzzy close-case] role=${input.role ?? "omp"} confidence=${result.confidence.toFixed(2)} verdict=${result.verdict}`,
			`Reason: ${result.reason}`,
			`Command: ${input.command.replace(/\s+/g, " ").slice(0, 240)}`,
			`Promote to deterministic Cedar rule in agent-work-config/policies/cedar/bash/policies.cedar if recurring.`,
		].join("\n");
		Bun.spawn(
			[
				"mcp__durable_send",
				"inbox",
				summary,
				"--idempotency-key",
				`pdp-fuzzy-close-${digest}`,
			],
			{ stdout: "ignore", stderr: "ignore" },
		);
	} catch {
		// best-effort notification only
	}
}

export function isFuzzyClassifierEnabled(): boolean {
	if (process.env.OMP_PDP_FUZZY_CLASSIFIER === "0") return false;
	if (process.env.OMP_PDP_FUZZY_CLASSIFIER === "1") return true;
	return fs.existsSync(path.join(os.homedir(), ".config/durable/pdp-fuzzy-enabled"));
}

/**
 * Synchronous MAI-Pro fuzzy classifier (4s hard timeout, fail-closed on any error).
 * Invoked ONLY on Cedar fail-closed `no_matching_allow` prompts — NEVER on `deny` or explicit `@disposition("prompt")`.
 */
export function classifyAmbiguousBashWithMaiPro(
	input: FuzzyClassificationInput,
	timeoutMs = 6_000,
): FuzzyClassificationResult {
	const helper = `
const fs = require("fs"), os = require("os"), path = require("path");
const req = JSON.parse(fs.readFileSync(0, "utf8"));
const cfg = Bun.YAML.parse(fs.readFileSync(path.join(os.homedir(), ".omp/agent/models.yml"), "utf8"));
const prov = cfg?.providers?.["f2-prod-gateway"] || cfg?.providers?.["f2-stage-gateway"];
if (!prov?.baseUrl || !prov?.apiKey) { console.log(JSON.stringify({ verdict: "prompt", confidence: 0, reason: "f2 gateway not configured" })); process.exit(0); }
let key = prov.apiKey;
if (key.startsWith("!")) { const r = Bun.spawnSync(["sh", "-c", key.slice(1)], { stdout: "pipe" }); key = r.stdout.toString().trim(); }
else if (/^[A-Z0-9_]+$/.test(key)) { key = process.env[key] || ""; }
if (!key) { console.log(JSON.stringify({ verdict: "prompt", confidence: 0, reason: "f2 gateway key missing" })); process.exit(0); }
const resp = await fetch(prov.baseUrl.replace(/\\/$/, "") + "/chat/completions", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: "Bearer " + key },
  body: JSON.stringify({
    model: "marutai/MAI-Pro",
    temperature: 0,
    max_tokens: 600,
    messages: [
      { role: "system", content: req.system },
      { role: "user", content: JSON.stringify({ role: req.role, cwd: req.cwd, command: req.command }) },
    ],
  }),
});
if (!resp.ok) { console.log(JSON.stringify({ verdict: "prompt", confidence: 0, reason: "MAI-Pro HTTP " + resp.status })); process.exit(0); }
const data = await resp.json();
const raw = data?.choices?.[0]?.message?.content || "";
const match = raw.match(/\\{[\\s\\S]*\\}/);
if (!match) { console.log(JSON.stringify({ verdict: "prompt", confidence: 0, reason: "MAI-Pro non-JSON reply" })); process.exit(0); }
const parsed = JSON.parse(match[0]);
console.log(JSON.stringify({
  verdict: parsed.verdict === "allow" ? "allow" : "prompt",
  confidence: typeof parsed.confidence === "number" ? Math.max(0, Math.min(1, parsed.confidence)) : 0,
  reason: typeof parsed.reason === "string" ? parsed.reason.slice(0, 200) : "no reason",
}));
`;
	try {
		const proc = Bun.spawnSync(["bun", "-e", helper], {
			stdin: Buffer.from(
				JSON.stringify({
					system: SYSTEM_PROMPT,
					role: input.role ?? "omp",
					cwd: input.cwd ?? "",
					command: input.command,
				}),
			),
			stdout: "pipe",
			stderr: "pipe",
			timeout: timeoutMs,
		});
		if (proc.exitCode !== 0) {
			return { verdict: "prompt", confidence: 0, reason: "MAI-Pro classifier failed", bubbleToInbox: false };
		}
		const parsed = JSON.parse(proc.stdout.toString()) as {
			verdict?: string;
			confidence?: number;
			reason?: string;
		};
		const confidence = typeof parsed.confidence === "number" ? parsed.confidence : 0;
		const allow = parsed.verdict === "allow" && confidence >= FUZZY_ALLOW_CONFIDENCE_THRESHOLD;
		const bubbleToInbox =
			!allow && confidence >= FUZZY_CLOSE_CASE_MIN_CONFIDENCE && confidence < FUZZY_ALLOW_CONFIDENCE_THRESHOLD;
		const result: FuzzyClassificationResult = {
			verdict: allow ? "allow" : "prompt",
			confidence,
			reason: parsed.reason ?? "MAI-Pro classified",
			bubbleToInbox,
		};
		appendFuzzyLog({
			ts: new Date().toISOString(),
			role: input.role ?? "omp",
			cwd: input.cwd,
			command: input.command,
			...result,
		});
		if (bubbleToInbox) {
			bubbleCloseCaseToInbox(input, result);
		}
		return result;
	} catch {
		return { verdict: "prompt", confidence: 0, reason: "MAI-Pro classifier error", bubbleToInbox: false };
	}
}
