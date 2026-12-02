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
try {
	await import(pathToFileURL(target).href);
} catch {
	// A compiled Bun binary's virtual `$bunfs` can refuse external file URLs at runtime. The fake
	// scripts import only `node:*` built-ins and use `Bun.*`/`process.*`, so a data URL is equivalent.
	const source = readFileSync(target, "utf8");
	await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
}
