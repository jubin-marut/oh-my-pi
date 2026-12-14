import { describe, expect, it } from "bun:test";
import { analyzeBashApproval } from "@oh-my-pi/pi-natives";
import { githubMutationApproval } from "../../src/tools/bash-approval-github-guard";
import { evaluateSemanticBashGuards } from "../../src/tools/bash-approval-guards";

function mutation(command: string): string | undefined {
	const invocation = analyzeBashApproval(command, "bash").single;
	if (!invocation) throw new Error(`expected one simple command: ${command}`);
	return githubMutationApproval(invocation.argv, invocation.unknownWordIndices ?? [], false);
}

describe("typed Work PR domain guards", () => {
	it.each([
		"gh pr create --repo jubin-marut/f2 --base main --fill",
		"gh -R jubin-marut/f2 pr create --base main --fill --draft --head agents/native-pr",
		"gh pr -R jubin-marut/f2 create --base main --title 'typed guard' --body 'from parsed argv' --assignee @me",
		"gh pr create --repo=jubin-marut/f2 --base=main --fill --title override --body explanation",
		"gh pr create -Rjubin-marut/f2 -Bmain -f -d",
		"gh pr create -R=jubin-marut/f2 -B=main -fd",
		"command -- gh pr edit -R jubin-marut/f2 137 --body correction",
		"gh pr edit 137 -Rjubin-marut/f2 --title correction --base main",
		"gh pr edit --repo jubin-marut/f2 --title correction",
		"/usr/local/bin/gh pr create -Rjubin-marut/f2 -B main -t typed -b body -H agents/pr -a @me",
		"ghx run work -- pr create --repo jubin-marut/f2 --base main --fill",
	] as const)("admits canonical Work create/edit arguments: %s", command => {
		expect(mutation(command)).toBeUndefined();
	});

	it.each([
		"gh pr create --base main --fill",
		"gh pr create -R other/f2 -B main --fill",
		"gh pr create -R jubin-marut-other/f2 -B main --fill",
		"gh pr create -R https://github.com/jubin-marut/f2 -B main --fill",
		"gh pr create -Rjubin-marut/f2 --base production --fill",
		"gh pr create -Rjubin-marut/f2 -Bproduction --fill",
		"gh pr create -Rjubin-marut/f2 -dBproduction --fill",
		"gh pr create -Rjubin-marut/f2 -B main --fill -fR other/f2",
		"gh -Rjubin-marut/f2 -R other/f2 pr create -Bmain --fill",
		"gh -Rjubin-marut/f2 pr -R other/f2 create -Bmain --fill",
		"gh pr create -Rjubin-marut/f2 -Rother/f2 -Bmain --fill",
		"gh pr create -Rjubin-marut/f2 -Bmain --fill=false",
		"gh pr create --repo=jubin-marut/f2 --repo=other/f2 --base=main --fill",
		"gh pr create --repo jubin-marut --base main --fill",
		"gh pr create --repo --base main --fill",
		"gh pr create -Rjubin-marut/f2 -Bmain --fill --web",
		"gh pr create -Rjubin-marut/f2 -Bmain --fill -w",
		"gh pr create -Rjubin-marut/f2 -Bmain --fill --editor",
		"gh pr create -Rjubin-marut/f2 -Bmain --fill -e",
		"gh pr create -Rjubin-marut/f2 -Bmain --fill -r octocat",
		"gh pr create -Rjubin-marut/f2 -Bmain --fill --reviewer @copilot",
		"gh pr create -Rjubin-marut/f2 -Bmain --title",
		"gh pr edit -Rjubin-marut/f2 https://github.com/jubin-marut/f2/pull/137 --title correction",
		"gh pr edit -Rjubin-marut/f2 0 --title correction",
		"gh pr edit -Rjubin-marut/f2 137 --title topic --title other",
		"gh pr edit -Rjubin-marut/f2 137 --base production --title topic",
		"gh pr new -Rjubin-marut/f2 -Bmain",
		"gh pr create -Rjubin-marut/f2 --fill",
		"gh pr edit -Rjubin-marut/f2 137 --remove-reviewer octocat",
		"gh pr merge 137 -Rjubin-marut/f2",
		"gh pr close 137 -Rjubin-marut/f2",
		"gh pr ready 137 -Rjubin-marut/f2",
		"gh pr review 137 --approve -Rjubin-marut/f2",
		"ghx run example -- pr create --repo jubin-marut/f2 --base main --fill",
		"ghx run example -- -R jubin-marut/f2 pr create --base main --fill",
		"ghx run personal -- --repo=jubin-marut/f2 pr edit 137 --title correction",
	] as const)("retains explicit approval for out-of-domain writes: %s", command => {
		expect(mutation(command)).toBe("pr");
	});

	it.each(["gh pr view 137", "gh pr -Rjubin-marut/f2 view 137 --json title"] as const)(
		"retains parsed PR reads: %s",
		command => expect(mutation(command)).toBeUndefined(),
	);

	it.each([
		["gh pr create --repo jubin-marut/f2 --base main --fill", "none"],
		["gh pr create --repo example/f2 --base main --fill", "prompt"],
	] as const)("applies the typed result under a permit: %s", (command, kind) => {
		expect(
			evaluateSemanticBashGuards({
				command,
				analysis: analyzeBashApproval(command, "bash"),
				allowedEnvVars: [],
				extensionRoot: "/tmp/extensions",
				baseKind: "allow",
				matchesPattern: () => false,
				resolution: { onGuardedProgram() {}, onExecutable: () => undefined, onStandardPath() {} },
			}).kind,
		).toBe(kind);
	});

	it("retains the prompt for expanded PR option values", () => {
		const command = 'gh pr create -Rjubin-marut/f2 -Bmain --title "$title"';
		const result = evaluateSemanticBashGuards({
			command,
			analysis: analyzeBashApproval(command, "bash"),
			allowedEnvVars: [],
			extensionRoot: "/tmp/extensions",
			baseKind: "allow",
			matchesPattern: () => false,
		});
		expect(result.kind).toBe("prompt");
	});
});
