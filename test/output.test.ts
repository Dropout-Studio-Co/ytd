import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Manifest } from "../src/manifest.ts";
import {
	detectOutputMode,
	loadDirectorySnapshot,
	publishDirectoryBatch,
	readLocalSourceIds,
	recoverDirectoryPublication,
	resolveOutputPath,
	resolveOutputTarget,
	validateOutputWritable,
	verifyDirectoryPublication
} from "../src/output.ts";
import {
	PalaceBaseChangedError,
	fieldNotesPath,
	globalMaxM,
	type PublishInput
} from "../src/palace.ts";

const dirs: string[] = [];
function tempDir(prefix = "ytd-output-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function batchInput(base: string, over: Partial<PublishInput> = {}): PublishInput {
	return {
		room: "content",
		channel: "Creator",
		channelUrl: "https://youtube.com/@creator",
		dateStr: "2026-10-23",
		runId: "local-run-1",
		expectedBase: base,
		titles: new Map([
			["aaaaaaaaaaa", "Earlier video"],
			["bbbbbbbbbbb", "New video"]
		]),
		principles: [
			{
				theme: "Systems",
				principle: "Keep recoverable checkpoints.",
				ids: ["aaaaaaaaaaa", "bbbbbbbbbbb"]
			}
		],
		halalNotes: ["Reviewed: no concerns."],
		...over
	};
}

test("resolveOutputPath expands ~, ~/ and ~\\, resolves relative paths, and rejects unsafe inputs", () => {
	const home = "/Users/example";
	const cwd = "/work/project";
	expect(resolveOutputPath("~", cwd, home)).toBe(resolve(home));
	expect(resolveOutputPath("~/notes/yt", cwd, home)).toBe(resolve(home, "notes/yt"));
	expect(resolveOutputPath("~\\notes\\yt", cwd, home)).toBe(resolve(home, "notes/yt"));
	expect(resolveOutputPath("./out", cwd, home)).toBe(resolve(cwd, "./out"));
	expect(resolveOutputPath("nested/notes", cwd, home)).toBe(resolve(cwd, "nested/notes"));
	expect(resolveOutputPath("/abs/path", cwd, home)).toBe(resolve("/abs/path"));

	for (const bad of [
		"",
		"   ",
		"\t",
		"bad\u0000path",
		"bad\npath",
		"bad\u001bpath",
		"~alice",
		"~bob/notes"
	]) {
		expect(() => resolveOutputPath(bad, cwd, home), JSON.stringify(bad)).toThrow();
	}
});

test("resolveOutputTarget enforces precedence flag > env > settings > default", () => {
	const cwd = "/work";
	const home = "/home/u";
	const defaultPalaceDir = "/home/u/Desktop/projects/mind-palace";

	expect(
		resolveOutputTarget({
			flag: "./from-flag",
			env: "./from-env",
			saved: "./from-saved",
			cwd,
			home,
			defaultPalaceDir
		})
	).toEqual({ dir: resolve(cwd, "from-flag"), mode: "directory", source: "flag" });

	expect(
		resolveOutputTarget({
			env: "  ~/from-env  ",
			saved: "./from-saved",
			cwd,
			home,
			defaultPalaceDir
		})
	).toEqual({ dir: resolve(home, "from-env"), mode: "directory", source: "env" });

	// Blank env falls through to saved settings.
	expect(
		resolveOutputTarget({
			env: "   ",
			saved: "~/from-saved",
			cwd,
			home,
			defaultPalaceDir
		})
	).toEqual({ dir: resolve(home, "from-saved"), mode: "directory", source: "settings" });

	expect(resolveOutputTarget({ cwd, home, defaultPalaceDir })).toEqual({
		dir: resolve(defaultPalaceDir),
		mode: "palace",
		source: "default"
	});

	// Explicit invalid flag fails closed instead of falling through.
	expect(() =>
		resolveOutputTarget({
			flag: "",
			env: "./from-env",
			saved: "./from-saved",
			cwd,
			home,
			defaultPalaceDir
		})
	).toThrow();
});

test("detectOutputMode fails closed on default palace and detects custom palace repos", () => {
	const brokenDefault = tempDir("ytd-default-");
	expect(detectOutputMode(brokenDefault, "default")).toBe("palace");
	expect(detectOutputMode(brokenDefault, "flag")).toBe("directory");

	const customPalace = tempDir("ytd-palace-");
	mkdirSync(join(customPalace, ".git"), { recursive: true });
	mkdirSync(join(customPalace, "scripts"), { recursive: true });
	writeFileSync(join(customPalace, "scripts", "mind-palace-sync"), "#!/bin/sh\n");
	expect(detectOutputMode(customPalace, "flag")).toBe("palace");
	expect(detectOutputMode(customPalace, "env")).toBe("palace");
	expect(detectOutputMode(customPalace, "settings")).toBe("palace");

	// Missing mind-palace-sync stays a plain directory.
	const plainGit = tempDir("ytd-git-");
	mkdirSync(join(plainGit, ".git"), { recursive: true });
	expect(detectOutputMode(plainGit, "flag")).toBe("directory");
});

test("validateOutputWritable creates missing dirs, checks dry-run read-only, and rejects files/unwritable targets", () => {
	const root = tempDir();
	const missing = join(root, "deep", "nested", "notes");
	validateOutputWritable({ dir: missing, mode: "directory", source: "flag" }, { dryRun: true });
	expect(existsSync(missing)).toBe(false);

	validateOutputWritable({ dir: missing, mode: "directory", source: "flag" });
	expect(existsSync(missing)).toBe(true);

	const file = join(root, "not-a-dir");
	writeFileSync(file, "content");
	expect(() => validateOutputWritable({ dir: file, mode: "directory", source: "flag" })).toThrow(
		"not a directory"
	);
	expect(() =>
		validateOutputWritable(
			{ dir: join(file, "child"), mode: "directory", source: "flag" },
			{ dryRun: true }
		)
	).toThrow("not a directory");

	if (
		process.platform !== "win32" &&
		typeof process.getuid === "function" &&
		process.getuid() !== 0
	) {
		const readonlyDir = join(root, "readonly");
		mkdirSync(readonlyDir);
		chmodSync(readonlyDir, 0o555);
		try {
			expect(() =>
				validateOutputWritable({ dir: readonlyDir, mode: "directory", source: "flag" })
			).toThrow("not writable");
		} finally {
			chmodSync(readonlyDir, 0o755);
		}
	}
});

test("palace fieldNotesPath and globalMaxM accept an optional root directory", async () => {
	const root = tempDir();
	expect(fieldNotesPath("content", root)).toBe(join(root, "content", "field-notes.md"));
	mkdirSync(join(root, "content"), { recursive: true });
	mkdirSync(join(root, "other"), { recursive: true });
	writeFileSync(join(root, "content", "field-notes.md"), "# Note [M7]\n");
	writeFileSync(join(root, "other", "field-notes.md"), "# Note [M42]\n");
	expect(await globalMaxM(root)).toBe(42);
});

test("local directory publication writes append-only notes with global IDs, halal gate, idempotency, recovery, and stale-base protection", async () => {
	const root = join(tempDir(), "notes");
	const initial = await loadDirectorySnapshot(root);
	expect(initial.notes).toEqual([]);
	expect(initial.base).toMatch(/^[a-f0-9]{64}$/);

	// Seed existing unrelated room so global [Mn] allocation respects it.
	mkdirSync(join(root, "unrelated-room"), { recursive: true });
	writeFileSync(join(root, "unrelated-room", "field-notes.md"), "# Existing [M52]\n");
	mkdirSync(join(root, "content"), { recursive: true });
	writeFileSync(
		join(root, "content", "field-notes.md"),
		'# Existing\n- **[M7]** "Earlier" — Creator · YouTube `aaaaaaaaaaa` · logged 2026-01-01\n'
	);

	const seeded = await loadDirectorySnapshot(root);
	expect(seeded.base).not.toBe(initial.base);

	const firstInput = batchInput(seeded.base);
	const first = await publishDirectoryBatch(firstInput, root);
	expect(first.commit).toBe("local");
	expect(first.path).toBe("content/field-notes.md");
	expect(first.idToM).toEqual({ aaaaaaaaaaa: 7, bbbbbbbbbbb: 53 });

	const contentText = readFileSync(join(root, "content", "field-notes.md"), "utf8");
	expect(contentText.startsWith('# Existing\n- **[M7]** "Earlier"')).toBe(true);
	expect(contentText).toContain(first.marker);
	expect(contentText).toContain("## ⚠️ Halal gate");
	expect(contentText).toContain("Reviewed: no concerns.");
	expect(contentText).toContain("[M53]");

	// Idempotent re-publish returns the exact same receipt without appending a duplicate block.
	const duplicate = await publishDirectoryBatch(firstInput, root);
	expect(duplicate.blockHash).toBe(first.blockHash);
	expect(readFileSync(join(root, "content", "field-notes.md"), "utf8")).toBe(contentText);

	// Stale base throws PalaceBaseChangedError for a different room/batch.
	await expect(
		publishDirectoryBatch(batchInput(seeded.base, { room: "craft" }), root)
	).rejects.toBeInstanceOf(PalaceBaseChangedError);

	// Second room against updated base reuses global [Mn] IDs.
	const second = await publishDirectoryBatch(
		batchInput(first.verifiedHead, { room: "craft", halalNotes: [] }),
		root
	);
	expect(second.idToM).toEqual({ aaaaaaaaaaa: 7, bbbbbbbbbbb: 53 });
	const craftText = readFileSync(join(root, "craft", "field-notes.md"), "utf8");
	expect(craftText).toContain("## ⚠️ Halal gate");
	expect(craftText).toContain("No halal concerns were recorded.");

	// Recovery and verification read the committed local block.
	const recovered = await recoverDirectoryPublication(
		{ runId: firstInput.runId, room: "content", channel: firstInput.channel },
		root
	);
	expect(recovered?.blockHash).toBe(first.blockHash);
	expect((await verifyDirectoryPublication(first, "Creator", root)).blockHash).toBe(
		first.blockHash
	);
	expect(
		await recoverDirectoryPublication(
			{ runId: "absent", room: "content", channel: "Creator" },
			root
		)
	).toBeNull();

	// Read-only source ID scan picks up both seeded and newly published IDs.
	const sourceIds = await readLocalSourceIds(root);
	expect([...sourceIds].sort()).toEqual(["aaaaaaaaaaa", "bbbbbbbbbbb"]);
	expect((await readLocalSourceIds(join(root, "missing"))).size).toBe(0);
});

test("verifyDirectoryPublication rejects tampered content", async () => {
	const root = tempDir();
	const snap = await loadDirectorySnapshot(root);
	const receipt = await publishDirectoryBatch(
		batchInput(snap.base, {
			titles: new Map([["ccccccccccc", "Video C"]]),
			principles: [{ theme: "T", principle: "P", ids: ["ccccccccccc"] }]
		}),
		root
	);
	const notesPath = join(root, "content", "field-notes.md");
	writeFileSync(
		notesPath,
		readFileSync(notesPath, "utf8").replace("Reviewed: no concerns.", "Tampered.")
	);
	await expect(verifyDirectoryPublication(receipt, "Creator", root)).rejects.toThrow("changed");
});

test("Manifest.distilledIds excludes superseded runs and handles missing runs table", () => {
	const dataDir = tempDir("ytd-distilled-");
	const dbPath = join(dataDir, "manifest.sqlite");
	const db = new Database(dbPath);
	try {
		db.run("CREATE TABLE runs (id TEXT PRIMARY KEY, status TEXT NOT NULL)");
		db.run(
			"CREATE TABLE run_videos (run_id TEXT NOT NULL, id TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY(run_id, id))"
		);
		db.run("INSERT INTO runs (id, status) VALUES ('r-old', 'superseded'), ('r-cur', 'active')");
		db.run(
			"INSERT INTO run_videos (run_id, id, status) VALUES ('r-old', 'superseded1', 'distilled'), ('r-cur', 'active12345', 'done')"
		);
	} finally {
		db.close();
	}
	expect([...Manifest.distilledIds(dataDir)]).toEqual(["active12345"]);

	// Fallback when a legacy manifest has run_videos without a runs table.
	const legacyDir = tempDir("ytd-distilled-legacy-");
	const legacyDb = new Database(join(legacyDir, "manifest.sqlite"));
	try {
		legacyDb.run(
			"CREATE TABLE run_videos (run_id TEXT NOT NULL, id TEXT NOT NULL, status TEXT NOT NULL)"
		);
		legacyDb.run(
			"INSERT INTO run_videos (run_id, id, status) VALUES ('r1', 'legacy12345', 'distilled')"
		);
	} finally {
		legacyDb.close();
	}
	expect([...Manifest.distilledIds(legacyDir)]).toEqual(["legacy12345"]);
});
