import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isExecutable } from "@oh-my-pi/pi-utils";

const trustedSystemDirectories = [
	"/usr/bin",
	"/bin",
	"/usr/sbin",
	"/sbin",
	"/opt/homebrew/bin",
];

function isWithin(candidate: string, directory: string): boolean {
	return candidate.startsWith(`${directory}/`);
}

function canonicalPath(candidate: string): string | undefined {
	try {
		return fs.realpathSync(candidate);
	} catch {
		return undefined;
	}
}

function hasUnprovableTraversal(candidate: string): boolean {
	const components = candidate.split("/");
	if (!components.includes("..")) return false;
	let prefix = "";
	try {
		for (const component of components) {
			if (!component) continue;
			prefix += `/${component}`;
			// realpath may normalize ".." before following symlinks. Inspect
			// each unnormalized prefix instead; mixed traversal fails closed.
			if (fs.lstatSync(prefix).isSymbolicLink()) return true;
		}
		return false;
	} catch {
		return true;
	}
}

function trustedExecutable(candidate: string, home: string): string | undefined {
	const canonical = canonicalPath(candidate);
	if (!canonical || !isExecutable(canonical)) return undefined;
	if (trustedSystemDirectories.some(directory => isWithin(canonical, directory))) return canonical;

	const canonicalHome = path.isAbsolute(home) ? canonicalPath(home) : undefined;
	const profile = canonicalHome && path.join(canonicalHome, ".nix-profile", "bin");
	if (profile && isWithin(canonical, profile)) return canonical;
	if (!isWithin(canonical, "/nix/store")) return undefined;

	// Anyone who can build a derivation can place an executable in the store.
	// It must be the executable selected by an installed profile for this name.
	const name = path.basename(candidate);
	const profiles = [profile, `/etc/profiles/per-user/${os.userInfo().username}/bin`, "/run/current-system/sw/bin"];
	if (profiles.some(root => root && canonicalPath(path.join(root, name)) === canonical)) return canonical;

	// Home Manager may install a named executable outside the user's Nix
	// profile. Read the active immutable generation, not the deployed shim.
	const generation = canonicalHome && canonicalPath(path.join(canonicalHome, ".local/state/nix/profiles/home-manager"));
	if (!generation || path.dirname(generation) !== "/nix/store" || !generation.endsWith("-home-manager-generation")) {
		return undefined;
	}
	for (const relative of ["home-path/bin", "home-files/.local/bin", "home-files/bin"]) {
		const anchor = canonicalPath(path.join(generation, relative));
		if (anchor && isWithin(anchor, "/nix/store") && canonicalPath(path.join(anchor, name)) === canonical) {
			return canonical;
		}
	}
	return undefined;
}

/**
 * Prove executable provenance for approval classification, without executing it.
 * Nix store executables must be selected by a trusted profile or the active
 * Home Manager generation for the name.
 * Paths mixing ".." with any symlink component are deliberately unprovable.
 *
 * PATH lookup is uncached and stops at its first executable file. An unknown cwd
 * makes an earlier relative/empty PATH entry unprovable, never safe to skip.
 * Returns the trusted canonical executable, never a mutable PATH shim.
 */
export function resolveTrustedApprovalExecutable(
	executable: string,
	searchPath: string | undefined = process.env.PATH,
	cwd?: string,
	home: string = os.homedir(),
): string | undefined {
	if (!executable || executable.includes("\0")) return undefined;
	if (path.isAbsolute(executable)) {
		return !hasUnprovableTraversal(executable) ? trustedExecutable(executable, home) : undefined;
	}
	if (executable.includes("/") || searchPath === undefined) return undefined;

	for (const entry of searchPath.split(path.delimiter)) {
		let directory = entry;
		if (!path.isAbsolute(directory)) {
			if (cwd === undefined || !path.isAbsolute(cwd)) return undefined;
			// Preserve traversal for filesystem lookup: normalizing before lookup
			// would change the meaning of a directory symlink followed by "..".
			directory = `${cwd}/${entry || "."}`;
		}
		const candidate = `${directory}/${executable}`;
		if (hasUnprovableTraversal(candidate)) return undefined;
		if (isExecutable(candidate)) return trustedExecutable(candidate, home);
	}
	return undefined;
}

/** Prove absence, not lack of trust. An inaccessible candidate or an unknown cwd is inconclusive. */
export function isMissingApprovalExecutable(
	executable: string,
	searchPath: string | undefined,
	cwd: string | undefined,
	pathExt: string | undefined,
): boolean {
	if (executable.includes("\0") || executable.includes("://")) return false;
	const windows = process.platform === "win32";
	const extensions = windows
		? (pathExt ?? "").split(";").map(ext => ext.trim().toLowerCase()).filter(Boolean)
			.map(ext => ext.startsWith(".") ? ext : `.${ext}`)
		: [];
	if (windows && extensions.length === 0) extensions.push(".com", ".exe", ".bat", ".cmd");
	const lower = windows ? executable.toLowerCase() : executable;
	const hasSuffix = extensions.some(ext => lower.endsWith(ext));
	const missing = (candidate: string): boolean =>
		isAbsent(candidate) && (hasSuffix || extensions.every(ext => isAbsent(candidate + ext)));
	if (path.isAbsolute(executable)) return missing(executable);
	const localCwd = cwd && path.isAbsolute(cwd) ? cwd : undefined;
	if (executable.includes("/") || (windows && /[\\:]/u.test(executable))) {
		return localCwd !== undefined && missing(`${localCwd}/${executable}`);
	}
	if (searchPath === undefined) return false;
	for (const entry of searchPath.split(path.delimiter)) {
		if (!path.isAbsolute(entry) && localCwd === undefined) return false;
		// Do not normalize away symlink traversals or treat virtual paths as absent.
		if (entry.includes("://")) return false;
		const directory = path.isAbsolute(entry) ? entry : `${localCwd}/${entry || "."}`;
		if (!missing(`${directory}/${executable}`)) return false;
	}
	return true;
}

function isAbsent(candidate: string): boolean {
	try {
		// Even a non-executable or dangling entry isn't a typo.
		return fs.lstatSync(candidate, { throwIfNoEntry: false }) === undefined;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code === "ENOENT" || code === "ENOTDIR";
	}
}
