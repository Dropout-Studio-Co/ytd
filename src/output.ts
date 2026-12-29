import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PALACE_DIR } from "./config.ts";
import { stableHash } from "./manifest.ts";
import {
	PalaceBaseChangedError,
	maxMInText,
	publicationBlock,
	publicationKey,
	renderBatch,
	safeAppend,
	sourceMappings,
	validatePublicationInput,
	type PalaceSnapshot,
	type PublicationReceipt,
	type PublishInput
} from "./palace.ts";

export type OutputMode = "palace" | "directory";
export type OutputSource = "flag" | "env" | "settings" | "default";

export interface OutputTarget {
	dir: string;
	mode: OutputMode;
	source: OutputSource;
}

const digest = (value: string): string => createHash("sha256").update(value).digest("hex");

/** Expand ~, ~/ and ~\ cross-platform, reject unsafe inputs, and resolve relative to cwd. */
export function resolveOutputPath(raw: string, cwd = process.cwd(), home = homedir()): string {
	if (/\p{Cc}/u.test(raw)) {
		throw new Error("Output path must not contain control characters");
	}
	const trimmed = raw.trim();
	if (!trimmed) {
		throw new Error("Output path must not be empty");
	}
	if (/^~[^/\\]/.test(trimmed)) {
		throw new Error(`Unsupported home expansion syntax in output path: ${trimmed}`);
	}
	let expanded = trimmed;
	if (trimmed === "~") {
		expanded = home;
	} else if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		expanded = join(home, trimmed.slice(2).replace(/\\/g, "/"));
	}
	return resolve(cwd, expanded);
}

/** Default output always stays in palace mode (fail-closed) so a broken repo never gets loose files. */
export function detectOutputMode(dir: string, source: OutputSource): OutputMode {
	if (source === "default") return "palace";
	if (existsSync(join(dir, ".git")) && existsSync(join(dir, "scripts", "mind-palace-sync"))) {
		return "palace";
	}
	return "directory";
}

/** Resolve output destination with strict precedence: flag > env > saved settings > default. */
export function resolveOutputTarget(
	options: {
		flag?: string;
		env?: string;
		saved?: string;
		cwd?: string;
		home?: string;
		defaultPalaceDir?: string;
	} = {}
): OutputTarget {
	const cwd = options.cwd ?? process.cwd();
	const home = options.home ?? homedir();
	const defaultPalaceDir = options.defaultPalaceDir ?? PALACE_DIR;
	let dir: string;
	let source: OutputSource;
	if (options.flag !== undefined) {
		dir = resolveOutputPath(options.flag, cwd, home);
		source = "flag";
	} else if (options.env !== undefined && options.env.trim() !== "") {
		dir = resolveOutputPath(options.env, cwd, home);
		source = "env";
	} else if (options.saved !== undefined && options.saved.trim() !== "") {
		dir = resolveOutputPath(options.saved, cwd, home);
		source = "settings";
	} else {
		dir = resolve(cwd, defaultPalaceDir);
		source = "default";
	}
	return { dir, mode: detectOutputMode(dir, source), source };
}

/** Ensure a directory target is a writable directory; dry-run checks without creating anything. */
export function validateOutputWritable(
	target: OutputTarget,
	options: { dryRun?: boolean } = {}
): void {
	if (target.mode !== "directory") return;
	if (existsSync(target.dir)) {
		if (!statSync(target.dir).isDirectory()) {
			throw new Error(`Output path is not a directory: ${target.dir}`);
		}
	}
	if (options.dryRun) {
		let current = target.dir;
		while (!existsSync(current)) {
			const parent = dirname(current);
			if (parent === current) break;
			current = parent;
		}
		if (existsSync(current) && !statSync(current).isDirectory()) {
			throw new Error(`Output path ancestor is not a directory: ${current}`);
		}
		return;
	}
	try {
		mkdirSync(target.dir, { recursive: true });
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		const message = error instanceof Error ? error.message : String(error);
		if (code === "ENOTDIR" || code === "EEXIST") {
			throw new Error(`Output path is not a directory: ${target.dir} (${message})`, {
				cause: error
			});
		}
		throw new Error(`Output directory is not writable: ${target.dir} (${message})`, {
			cause: error
		});
	}
	const probe = join(target.dir, `.ytd-write-probe-${process.pid}-${crypto.randomUUID()}`);
	let fd: number;
	try {
		fd = openSync(probe, "wx", 0o600);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Output directory is not writable: ${target.dir} (${message})`, {
			cause: error
		});
	}
	try {
		closeSync(fd);
	} finally {
		rmSync(probe, { force: true });
	}
}

/** Read all field-notes.md files under a local directory without invoking Git. */
export async function loadDirectorySnapshot(dir: string): Promise<PalaceSnapshot> {
	const notes: PalaceSnapshot["notes"] = [];
	if (existsSync(dir)) {
		for await (const rel of new Bun.Glob("**/field-notes.md").scan({
			cwd: dir,
			onlyFiles: true
		})) {
			const path = rel.replace(/\\/g, "/");
			notes.push({ path, text: await Bun.file(join(dir, rel)).text() });
		}
		notes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	}
	return { base: stableHash(notes), notes };
}

async function verifyLocal(
	dir: string,
	input: Pick<PublishInput, "runId" | "room" | "channel">,
	expectedHash?: string
): Promise<PublicationReceipt | null> {
	const snapshot = await loadDirectorySnapshot(dir);
	const path = `${input.room}/field-notes.md`;
	const key = publicationKey(input);
	const marker = `<!-- ytd:${key} -->`;
	const block = publicationBlock(snapshot.notes.find((n) => n.path === path)?.text ?? "", marker);
	if (!block) return null;
	const blockHash = digest(block);
	if (expectedHash && blockHash !== expectedHash) {
		throw new Error("Local publication content changed; receipt not accepted");
	}
	if (!block.includes("## ⚠️ Halal gate")) {
		throw new Error("Local publication lacks its halal gate");
	}
	const mappings = sourceMappings([block]);
	if (!mappings.size) {
		throw new Error("Local publication has no verifiable source mappings");
	}
	const validIds = new Set(mappings.values());
	for (const match of block.matchAll(/\[M-?(\d+)\]/g)) {
		if (!validIds.has(Number(match[1]))) {
			throw new Error("Local publication has an unresolved citation");
		}
	}
	return {
		room: input.room,
		runId: input.runId,
		marker,
		commit: "local",
		verifiedHead: snapshot.base,
		idToM: Object.fromEntries(mappings),
		path,
		blockHash
	};
}

/** Append one room batch to a local directory with idempotency, base check, and global [Mn] IDs. */
export async function publishDirectoryBatch(
	input: PublishInput,
	dir: string
): Promise<PublicationReceipt> {
	validatePublicationInput(input);
	const existing = await verifyLocal(dir, input);
	if (existing) return existing;
	const snapshot = await loadDirectorySnapshot(dir);
	if (snapshot.base !== input.expectedBase) {
		throw new PalaceBaseChangedError(
			`Output directory changed since deduplication; retry against current notes in ${dir}`
		);
	}
	const idToM = sourceMappings(snapshot.notes.map((n) => n.text));
	let max = Math.max(0, ...snapshot.notes.map((n) => maxMInText(n.text)));
	for (const id of new Set(input.principles.flatMap((p) => p.ids))) {
		if (!idToM.has(id)) idToM.set(id, ++max);
	}
	const key = publicationKey(input);
	const marker = `<!-- ytd:${key} -->`;
	const block = `${marker}\n${renderBatch({ ...input, idToM })}<!-- /ytd:${key} -->`;
	const relPath = `${input.room}/field-notes.md`;
	mkdirSync(join(dir, input.room), { recursive: true });
	await safeAppend(join(dir, input.room, "field-notes.md"), `\n\n${block}\n`);
	const updated = await loadDirectorySnapshot(dir);
	const blockMappings = sourceMappings([block]);
	return {
		room: input.room,
		runId: input.runId,
		marker,
		commit: "local",
		verifiedHead: updated.base,
		idToM: Object.fromEntries(blockMappings),
		path: relPath,
		blockHash: digest(block)
	};
}

/** Recover a locally saved room batch after interruption without re-appending. */
export async function recoverDirectoryPublication(
	input: Pick<PublishInput, "runId" | "room" | "channel">,
	dir: string
): Promise<PublicationReceipt | null> {
	return verifyLocal(dir, input);
}

/** Revalidate a durable local receipt against the field-notes file on disk. */
export async function verifyDirectoryPublication(
	receipt: PublicationReceipt,
	channel: string,
	dir: string
): Promise<PublicationReceipt> {
	const verified = await verifyLocal(dir, { ...receipt, channel }, receipt.blockHash);
	if (!verified || verified.commit !== receipt.commit) {
		throw new Error("Local publication receipt could not be verified");
	}
	return verified;
}

/** Read-only scan for logged YouTube source IDs under dir (never invokes Git). */
export async function readLocalSourceIds(dir: string): Promise<Set<string>> {
	const ids = new Set<string>();
	if (!existsSync(dir)) return ids;
	for await (const rel of new Bun.Glob("**/field-notes.md").scan({
		cwd: dir,
		onlyFiles: true
	})) {
		const text = await Bun.file(join(dir, rel)).text();
		for (const line of text.split("\n")) {
			const match = line.match(/^\s*-\s*\*\*\[M-?\d+\]\*\*.*?YouTube\s+`([A-Za-z0-9_-]{11})`/);
			if (match) ids.add(match[1]!);
		}
	}
	return ids;
}
