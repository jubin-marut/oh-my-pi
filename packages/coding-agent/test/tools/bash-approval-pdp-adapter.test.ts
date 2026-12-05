import { describe, expect, it } from "bun:test";
import {
	buildBashAuthzenRequest,
	createDurablePdpEvaluator,
	evaluateBashApprovalViaPdp,
	localSemanticBashPdpEvaluator,
	type AuthzenResponse,
} from "../../src/tools/bash-approval-pdp-adapter";
import type { SemanticBashGuardInput } from "../../src/tools/bash-approval-guards";

function makeInput(overrides: Partial<SemanticBashGuardInput> = {}): SemanticBashGuardInput {
	return {
		command: "echo ok",
		analysis: undefined,
		allowedEnvVars: [],
		cwd: "/tmp",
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

	it("preserves local semantic guard verdicts through the AuthZEN response projection", () => {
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
		expect(evaluateBashApprovalViaPdp(input)).toEqual({ kind: "none" });
	});

	it("maps external PDP allow, prompt, deny, and fail-closed unknown dispositions", () => {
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

		expect(evaluateBashApprovalViaPdp(input, () => makeResp(true, "allow"))).toEqual({ kind: "allow" });
		expect(evaluateBashApprovalViaPdp(input, () => makeResp(false, "prompt", "needs approval"))).toEqual({
			kind: "prompt",
			reason: "needs approval",
		});
		expect(evaluateBashApprovalViaPdp(input, () => makeResp(false, "deny", "blocked"))).toEqual({
			kind: "deny",
			reason: "blocked",
		});
		// Unexpected UNKNOWN without no_semantic_override fails closed to prompt.
		expect(evaluateBashApprovalViaPdp(input, () => makeResp(false, "unknown"))).toEqual({
			kind: "prompt",
			reason: "PDP returned unknown disposition",
		});
	});
});

	it("createDurablePdpEvaluator fails closed to prompt on missing binary / non-zero exit", () => {
		const evaluator = createDurablePdpEvaluator({
			binPath: "/nonexistent/durable-pdp",
			cedarDir: "/tmp/no-cedar",
		});
		const res = evaluateBashApprovalViaPdp(makeInput({ command: "echo hi" }), evaluator);
		expect(res.kind).toBe("prompt");
	});
