import { expect, it } from "bun:test";
import { analyzeBashApproval } from "@oh-my-pi/pi-natives";
import { createDurablePdpEvaluator, evaluateBashApprovalViaPdp } from "../../src/tools/bash-approval-pdp-adapter";

// Opt in with a checkout of the fleet Cedar pack and its real durable-pdp executable.
const cedarDir = process.env.OMP_CEDAR_E2E_POLICY_DIR;
const binPath = process.env.DURABLE_PDP_BIN;
const socketPath = process.env.DURABLE_PDP_TEST_SOCKET;
const cases = [
	["marut -p auditless-prod-2 api GET /v1/runs | somebin", "allow", "prompt"],
	["cat x | somebin", "unmatched", "prompt"],
	["cat x | somebin --help", "allow", "prompt"],
	["cat x | somebin", "prompt", "prompt"],
	["echo start && cat x | somebin && echo done", "allow", "prompt"],
	["echo start && cat x | (somebin) && echo done", "allow", "prompt"],
	["cat x |& somebin", "allow", "prompt"],
	["cat x | sort -o report.txt", "allow", "prompt"],
	["cat x | # pipe continues on the next line\nsomebin", "allow", "prompt"],
	["cat x | somebin", "deny", "deny"],
	["marut -p auditless-prod-2 api GET /v1/runs", "prompt", "allow"],
	["cat x && somebin", "unmatched", "allow"],
	["cat 'x|y'", "allow", "allow"],
	["cat x # comment | somebin", "allow", "allow"],
	["cat x | head -n 5 | tail -n 2 | grep -E x | sort | cut -c 1 | tr x y | uniq | wc -c", "allow", "allow"],
] as const;

it.skipIf(!cedarDir).each(cases)("Cedar native approval: %s (%s → %s)", async (command, baseKind, expected) => {
	if (!cedarDir || !binPath) throw new Error("Set DURABLE_PDP_BIN to the real durable-pdp executable");
	const evaluator = createDurablePdpEvaluator({ binPath, cedarDir, ...(socketPath && { socketPath }) });
	const result = await evaluateBashApprovalViaPdp(
		{
			command,
			analysis: analyzeBashApproval(command, "bash"),
			cwd: "/tmp",
			searchPath: "/usr/bin:/bin",
			allowedEnvVars: [],
			extensionRoot: "/tmp/extensions",
			baseKind,
			matchesPattern: () => false,
		},
		evaluator,
		() => ({ verdict: "allow", confidence: 1, reason: "generic fuzzy fallback", bubbleToInbox: false }),
	);
	if (expected === "prompt") expect(result).toMatchObject({ kind: "prompt", reason: expect.stringMatching(/pipeline/i) });
	else expect(result.kind).toBe(expected);
});
