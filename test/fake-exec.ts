import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	linkSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

/**
 * Cross-platform fake executables for the suites that drive real subprocesses.
 *
 * POSIX runs a `#!` script directly. Windows cannot, and its `spawn` refuses `.cmd`/`.bat` without
 * a shell, so a real PE binary is compiled once from `fake-launcher.ts` and hard-linked under each
 * fake's name; the launcher runs the sibling `<name>.script.mjs` in-process. `Bun.which` finds it
 * through `PATHEXT`, `routingSnapshot` gets real `stat` metadata, and killing the child kills the
 * only process.
 */

function stripShebang(source: string): string {
	return source.startsWith("#!") ? source.replace(/^#![^\n]*\n?/, "") : source;
}

/** Compile the shared launcher once per launcher-source hash, atomically and concurrency-safe. */
function launcherExecutable(): string {
	const launcher = join(import.meta.dir, "fake-launcher.ts");
	const digest = createHash("sha256")
		.update(`${Bun.version}\0`)
		.update(readFileSync(launcher))
		.digest("hex")
		.slice(0, 16);
	const cached = join(tmpdir(), `ytd-fake-launcher-${digest}.exe`);
	if (existsSync(cached)) return cached;
	const temporary = join(
		tmpdir(),
		`ytd-fake-launcher-${digest}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp.exe`
	);
	const build = Bun.spawnSync(
		[
			process.execPath,
			"build",
			"--compile",
			"--no-compile-autoload-dotenv",
			"--no-compile-autoload-bunfig",
			"--allow-unresolved",
			"*",
			"--outfile",
			temporary,
			launcher
		],
		{ stdout: "pipe", stderr: "pipe" }
	);
	if (build.exitCode !== 0) {
		rmSync(temporary, { force: true });
		throw new Error(
			`Fake launcher build failed: ${build.stderr.toString()}${build.stdout.toString()}`
		);
	}
	try {
		renameSync(temporary, cached);
	} catch (error) {
		rmSync(temporary, { force: true });
		// Another process won the race; its cached launcher is equivalent.
		if (!existsSync(cached)) throw error;
	}
	return cached;
}

/** Write one fake executable and return the path to spawn (a `.exe` on Windows). */
export function writeFakeExecutable(
	dir: string,
	name: string,
	source: string,
	mode = 0o755
): string {
	const body = stripShebang(source);
	if (process.platform !== "win32") {
		const path = join(dir, name);
		writeFileSync(path, `#!${process.execPath}\n${body}`, { mode });
		chmodSync(path, mode);
		return path;
	}
	const executable = join(dir, `${name}.exe`);
	const cached = launcherExecutable();
	// Always restore from the cached launcher: a previous tamper replaces this path with a text
	// file, and linking a compiled PE binary missing here would leave it unrunnable.
	rmSync(executable, { force: true });
	try {
		linkSync(cached, executable);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EXDEV") copyFileSync(cached, executable);
		else throw error;
	}
	writeFileSync(join(dir, `${name}.script.mjs`), body);
	return executable;
}

/**
 * Replace a fake's contents. On Windows the hard link is removed first, so the shared cached
 * launcher inode is never mutated; the new file still changes size/mtime/ino for drift checks.
 */
export function tamperFakeExecutable(
	executablePath: string,
	content = "#!/does-not-exist\n"
): void {
	if (process.platform === "win32") rmSync(executablePath, { force: true });
	writeFileSync(executablePath, content);
}

/** Clone an environment with exactly one PATH key (Windows inherits a case-insensitive duplicate). */
export function envWithPath(
	binDir: string,
	base: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
	const env = { ...base };
	const current = Object.entries(env).find(([key]) => /^path$/i.test(key))?.[1] ?? "";
	for (const key of Object.keys(env)) if (/^path$/i.test(key)) delete env[key];
	env.PATH = [binDir, current].filter(Boolean).join(delimiter);
	return env;
}

/** Clone an environment whose home directory is `homeDir` on both POSIX and Windows. */
export function envWithHome(
	homeDir: string,
	base: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
	return { ...base, HOME: homeDir, USERPROFILE: homeDir };
}

/** Add `binDir` to this process's PATH and return an idempotent restore closure. */
export function prependProcessPath(binDir: string): () => void {
	const original = process.env.PATH;
	process.env.PATH = [binDir, original].filter(Boolean).join(delimiter);
	return () => {
		if (original === undefined) delete process.env.PATH;
		else process.env.PATH = original;
	};
}
