import { afterAll, beforeAll } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Stable executable provenance for policy-only tests; never run these fixture programs. */
export function approvalProgramEnvironment(...names: string[]): Record<string, string> {
	const env: Record<string, string> = {};
	beforeAll(() => {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-approval-programs-"));
		const bin = path.join(home, ".nix-profile", "bin");
		fs.mkdirSync(bin, { recursive: true });
		for (const name of names) fs.writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 93\n", { mode: 0o700 });
		env.HOME = home;
		env.PATH = [bin, "/usr/bin", "/bin", process.env.PATH].filter(Boolean).join(path.delimiter);
	});
	afterAll(() => {
		if (env.HOME) fs.rmSync(env.HOME, { recursive: true, force: true });
	});
	return env;
}
