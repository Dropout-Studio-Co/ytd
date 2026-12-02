/**
 * Test-only launcher for Windows fake executables.
 *
 * Windows cannot execute a POSIX `#!` script, and `node:child_process` refuses `.cmd`/`.bat`
 * without a shell, so the fake executables used across the suites are compiled PE binaries. Each
 * one is a hard link to this launcher, with its script stored beside it as `<name>.script.mjs`.
 * Running the script in this process (rather than spawning another) keeps `child.pid` the fake's
 * own PID, so cancellation leaves no orphan grandchildren.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const target = process.execPath.replace(/\.exe$/i, ".script.mjs");
// Match a POSIX shebang script's argv: argv[1] is the script path, user arguments stay at 2.
process.argv[1] = process.execPath.replace(/\.exe$/i, "");

/** True only when the failure is Bun refusing to resolve/load the script, never a runtime throw. */
function isLoadFailure(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const code = (error as { code?: string }).code;
	if (code === "ERR_MODULE_NOT_FOUND" || code === "ENOENT") return true;
	if (error.name === "ResolveMessage") return true;
	return /Cannot find module|\$bunfs/.test(error.message);
}

try {
	await import(pathToFileURL(target).href);
} catch (error) {
	if (!isLoadFailure(error)) throw error;
	// A compiled Bun binary's virtual `$bunfs` can refuse external file URLs at runtime. The fake
	// scripts import only `node:*` built-ins and use `Bun.*`/`process.*`, so a data URL is equivalent.
	const source = readFileSync(target, "utf8");
	await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
}
