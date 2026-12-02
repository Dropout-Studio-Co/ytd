import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { runCommand } from "../src/process.ts";
import {
	envWithHome,
	envWithPath,
	prependProcessPath,
	tamperFakeExecutable,
	writeFakeExecutable
} from "./fake-exec.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temp(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

/** An environment whose PATH is exactly `dir`, without a case-duplicate key on Windows. */
function onlyPath(dir: string, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const env = { ...base };
	for (const key of Object.keys(env)) if (/^path$/i.test(key)) delete env[key];
	env.PATH = dir;
	return env;
}

/** Wait until an owned PID is gone, so a leaked child fails the test instead of passing silently. */
async function waitDead(pid: number, timeoutMs = 10_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			process.kill(pid, 0);
		} catch {
			return true;
		}
		await Bun.sleep(25);
	}
	return false;
}

test("fake executables resolve through Bun.which and run without a shell", async () => {
	const dir = temp("ytd-fake-which-");
	const executable = writeFakeExecutable(
		dir,
		"fixture",
		`console.log(JSON.stringify(process.argv.slice(2)));`
	);
	const found = Bun.which("fixture", { PATH: dir });
	expect(found).toBeTruthy();
	expect(realpathSync(found!)).toBe(realpathSync(executable));
	// Quotes, shell metacharacters and spaces must reach the fake verbatim: no shell is involved.
	const args = [`quoted"name`, "$(touch /never)", "semi;colon", "back`tick`", "a b"];
	const result = await runCommand([found!, ...args]);
	expect(result.stderr).toBe("");
	expect(result.code).toBe(0);
	expect(JSON.parse(result.stdout)).toEqual(args);
}, 120_000);

test("stdin, stdout and stderr are piped independently", async () => {
	const dir = temp("ytd-fake-streams-");
	const executable = writeFakeExecutable(
		dir,
		"fixture",
		`const input = await new Response(Bun.stdin.stream()).text();
console.log("stdout:" + input);
console.error("stderr:" + input);`
	);
	const result = await runCommand([executable], { input: "payload" });
	expect(result.code).toBe(0);
	expect(result.stdout.trim()).toBe("stdout:payload");
	expect(result.stderr.trim()).toBe("stderr:payload");
}, 120_000);

test("a non-zero exit code is preserved with its stderr", async () => {
	const dir = temp("ytd-fake-exit-");
	const executable = writeFakeExecutable(
		dir,
		"fixture",
		`console.error("boom");
process.exit(7);`
	);
	const result = await runCommand([executable]);
	expect(result.code).toBe(7);
	expect(result.stderr.trim()).toBe("boom");
}, 120_000);

test("cancellation terminates the fake process without orphan PIDs", async () => {
	const dir = temp("ytd-fake-cancel-");
	const pidFile = join(dir, "pid");
	const executable = writeFakeExecutable(
		dir,
		"fixture",
		`import { writeFileSync } from "node:fs";
writeFileSync(process.env.YTD_FAKE_PID, String(process.pid));
setInterval(() => {}, 1000);`
	);
	const controller = new AbortController();
	const pending = runCommand([executable], {
		env: { ...process.env, YTD_FAKE_PID: pidFile },
		signal: controller.signal
	});
	const deadline = Date.now() + 10_000;
	while (!existsSync(pidFile) && Date.now() < deadline) await Bun.sleep(10);
	expect(existsSync(pidFile)).toBe(true);
	const pid = Number(await Bun.file(pidFile).text());
	controller.abort();
	const result = await pending;
	expect(result.cancelled).toBe(true);
	expect(await waitDead(pid)).toBe(true);
}, 120_000);

test("tampering changes one fake's metadata without corrupting a sibling", async () => {
	const dir = temp("ytd-fake-tamper-");
	const target = writeFakeExecutable(dir, "target", `console.log("target");`);
	const sibling = writeFakeExecutable(dir, "sibling", `console.log("sibling");`);
	const before = statSync(target);
	tamperFakeExecutable(target);
	const after = statSync(target);
	// Routing snapshots pin size, mtime and inode; a tampered executable must drift.
	expect(
		after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ino !== before.ino
	).toBe(true);
	const result = await runCommand([sibling]);
	expect(result.code).toBe(0);
	expect(result.stdout.trim()).toBe("sibling");
}, 120_000);

test("writeFakeExecutable restores a tampered fake and runs its new source", async () => {
	const dir = temp("ytd-fake-restore-");
	const target = writeFakeExecutable(dir, "target", `console.log("before");`);
	tamperFakeExecutable(target);
	const restored = writeFakeExecutable(dir, "target", `console.log("after");`);
	expect(realpathSync(restored)).toBe(realpathSync(target));
	const result = await runCommand([restored]);
	expect(result.code).toBe(0);
	expect(result.stdout.trim()).toBe("after");
}, 120_000);

test("envWithPath removes every case variant of PATH and joins with the platform delimiter", () => {
	const base: NodeJS.ProcessEnv = {
		PATH: join("base", "one"),
		Path: join("base", "two"),
		HOME: "home"
	};
	const env = envWithPath(join("bins", "fake"), base);
	expect(Object.keys(env).filter((key) => /^path$/i.test(key))).toEqual(["PATH"]);
	expect(env.PATH).toBe([join("bins", "fake"), join("base", "one")].join(delimiter));
	expect(env.HOME).toBe("home");
});

test("envWithHome sets both HOME and USERPROFILE", () => {
	const env = envWithHome("/home/fixture", { HOME: "old", USERPROFILE: "old", KEEP: "1" });
	expect(env.HOME).toBe("/home/fixture");
	expect(env.USERPROFILE).toBe("/home/fixture");
	expect(env.KEEP).toBe("1");
});

test("prependProcessPath adds the directory and restores idempotently", () => {
	const original = process.env.PATH;
	const restore = prependProcessPath("/bins/fixture");
	expect(process.env.PATH).toBe(["/bins/fixture", original].filter(Boolean).join(delimiter));
	restore();
	restore();
	expect(process.env.PATH).toBe(original);
});

test("jsRuntimeArgs resolves node with Bun.which and never spawns an external which", async () => {
	const dir = temp("ytd-fake-runtime-");
	const home = temp("ytd-fake-runtime-home-");
	const marker = join(dir, "which-ran");
	writeFakeExecutable(dir, "node", `console.log("node");`);
	const whichSource = `import { writeFileSync } from "node:fs";
writeFileSync(process.env.YTD_WHICH_MARKER, "ran");
console.log("fake which");`;
	writeFakeExecutable(dir, "which", whichSource);
	const config = JSON.stringify(join(import.meta.dir, "../src/config.ts"));
	const probe = `import { existsSync } from "node:fs";
import { jsRuntimeArgs } from ${config};
const args = jsRuntimeArgs();
console.log(JSON.stringify({
	args,
	node: Bun.which("node", { PATH: process.env.PATH }),
	marker: existsSync(process.env.YTD_WHICH_MARKER)
}));`;
	const withNode = await runCommand([process.execPath, "-e", probe], {
		env: { ...onlyPath(dir, envWithHome(home, process.env)), YTD_WHICH_MARKER: marker }
	});
	expect(withNode.stderr).toBe("");
	expect(withNode.code).toBe(0);
	const resolved = JSON.parse(withNode.stdout) as {
		args: string[];
		node: string | null;
		marker: boolean;
	};
	expect(resolved.args).toHaveLength(2);
	expect(resolved.args[0]).toBe("--js-runtimes");
	expect(resolved.args[1]!.startsWith("node:")).toBe(true);
	expect(existsSync(resolved.args[1]!.slice("node:".length))).toBe(true);
	expect(resolved.node).toBeTruthy();
	expect(resolved.marker).toBe(false);

	// With no node anywhere on PATH or in the home directory, resolution returns no arguments
	// and still never invokes the `which` binary that happens to be there.
	const emptyBin = temp("ytd-fake-runtime-bin-");
	const emptyHome = temp("ytd-fake-runtime-empty-");
	const emptyMarker = join(emptyBin, "which-ran");
	writeFakeExecutable(emptyBin, "which", whichSource);
	const withoutNode = await runCommand([process.execPath, "-e", probe], {
		env: {
			...onlyPath(emptyBin, envWithHome(emptyHome, process.env)),
			YTD_WHICH_MARKER: emptyMarker
		}
	});
	expect(withoutNode.stderr).toBe("");
	expect(withoutNode.code).toBe(0);
	const absent = JSON.parse(withoutNode.stdout) as { args: string[]; marker: boolean };
	expect(absent.args).toEqual([]);
	expect(absent.marker).toBe(false);
}, 120_000);
