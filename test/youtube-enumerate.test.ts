import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "../src/process.ts";
import {
	discoverStream,
	enumerateChannelStream,
	metadataDetail,
	readSingleMetadata,
	type enumerate
} from "../src/enumerate.ts";
import { envWithPath, writeFakeExecutable } from "./fake-exec.ts";

const channel = "https://www.youtube.com/@fixture";
const video = (id: string, creator: string) => ({
	id,
	title: `${creator}'s video`,
	channel: creator,
	channel_url: `https://www.youtube.com/@${creator.toLowerCase()}`
});
const first = video("aaaaaaaaaaa", "Alice");
const second = video("bbbbbbbbbbb", "Bob");
const third = video("ccccccccccc", "Carol");
interface Response {
	rows?: unknown[];
	stderr?: string;
	code?: number;
	wait?: boolean;
}

async function fixture(responses: Record<string, Response>, url = channel, cancel = false) {
	const root = mkdtempSync(join(tmpdir(), "ytd-enumerate-"));
	try {
		writeFakeExecutable(
			root,
			"yt-dlp",
			`import {appendFileSync, readFileSync} from "node:fs";
const args=process.argv.slice(2);
appendFileSync(process.env.YTD_LISTING_CALLS,JSON.stringify(args)+"\\n");
const response=JSON.parse(readFileSync(process.env.YTD_LISTING_RESPONSES,"utf8"))[args.at(-1)];
if(!response) { console.error("Unexpected URL: "+args.at(-1)); process.exit(3); }
if(response.wait) await new Promise(()=>{});
for(const row of response.rows ?? []) console.log(typeof row === "string" ? row : JSON.stringify(row));
if(response.stderr) console.error(response.stderr);
process.exit(response.code ?? 0);
`
		);
		const source = join(import.meta.dir, "../src/enumerate.ts");
		const data = join(root, "responses.json");
		const calls = join(root, "calls.jsonl");
		writeFileSync(data, JSON.stringify(responses));
		const command = await runCommand(
			[
				process.execPath,
				"-e",
				`import {existsSync,statSync} from "node:fs";
import {enumerate} from ${JSON.stringify(source)};
const controller=new AbortController();
const timer=process.env.YTD_LISTING_CANCEL ? setInterval(()=>{
 if(existsSync(process.env.YTD_LISTING_CALLS) && statSync(process.env.YTD_LISTING_CALLS).size > 0) controller.abort();
},10) : undefined;
try { console.log(JSON.stringify(await enumerate(process.argv[1],controller.signal))); }
catch(error) { console.error(error.message); process.exitCode=1; }
finally {clearInterval(timer);}`,
				url
			],
			{
				env: {
					...envWithPath(root),
					YTD_LISTING_RESPONSES: data,
					YTD_LISTING_CALLS: calls,
					YTD_LISTING_CANCEL: cancel ? "1" : ""
				},
				timeoutMs: process.platform === "win32" ? 30_000 : 5000
			}
		);
		return {
			...command,
			listing:
				command.code === 0
					? (JSON.parse(command.stdout) as Awaited<ReturnType<typeof enumerate>>)
					: undefined,
			calls: existsSync(calls)
				? readFileSync(calls, "utf8")
						.trim()
						.split("\n")
						.map((line) => JSON.parse(line) as string[])
				: []
		};
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

const absent = (tab: string) =>
	`ERROR: [youtube:tab] UCfixture: This channel does not have a ${tab} tab`;

test("channels without an optional videos or Shorts tab succeed with an empty tab", async () => {
	for (const tab of ["videos", "shorts"]) {
		const other = tab === "videos" ? "shorts" : "videos";
		const result = await fixture({
			[`${channel}/${other}`]: { rows: [first] },
			[`${channel}/${tab}`]: { stderr: `WARNING: old version\n${absent(tab)}`, code: 1 }
		});
		expect(result.code).toBe(0);
		expect(result.listing?.items.map((item) => item.id)).toEqual([first.id]);
		expect(result.listing?.perTab).toEqual({ [other]: 1, [tab]: 0 });
		expect(result.listing?.listingFailures).toEqual([]);
	}
}, 60_000);

test("missing-tab handling retains genuine failures, partial rows and additional errors", async () => {
	for (const response of [
		{ stderr: "ERROR: Sign in to confirm you're not a bot", code: 1 },
		{ stderr: absent("videos"), code: 1 },
		{ stderr: absent("shorts"), code: 2 },
		{ stderr: `${absent("shorts")}\nERROR: Network failure`, code: 1 },
		{ stderr: absent("shorts"), rows: [second], code: 1 }
	]) {
		const result = await fixture({
			[`${channel}/videos`]: { rows: [first] },
			[`${channel}/shorts`]: response
		});
		expect(result.listing?.listingFailures).toEqual(["shorts: listing failed"]);
		expect(result.listing?.items[0].id).toBe(first.id);
		if (response.rows) expect(result.listing?.items[1].id).toBe(second.id);
	}
}, 60_000);

test("channel tabs deduplicate identities while retaining distinct creators", async () => {
	const result = await fixture({
		[`${channel}/videos`]: { rows: [first, second] },
		[`${channel}/shorts`]: { rows: [second, third] }
	});
	expect(result.listing?.perTab).toEqual({ videos: 2, shorts: 2 });
	expect(result.listing?.items.map((item) => [item.id, item.creator])).toEqual([
		[first.id, "Alice"],
		[second.id, "Bob"],
		[third.id, "Carol"]
	]);
	expect(result.listing?.listingFailures).toEqual([]);
}, 60_000);

test("playlists enumerate once directly and keep mixed creators", async () => {
	const playlist = "https://www.youtube.com/playlist?list=PLfixture";
	for (const url of [playlist, "https://youtube.com/embed/videoseries?list=PLfixture"]) {
		const result = await fixture({ [playlist]: { rows: [first, second] } }, url);
		expect(result.calls.map((args) => args.at(-1))).toEqual([playlist]);
		expect(result.listing?.perTab).toEqual({ playlist: 2 });
		expect(result.listing?.items.map((item) => item.creator)).toEqual(["Alice", "Bob"]);
	}
	const failed = await fixture({ [playlist]: { stderr: absent("shorts"), code: 1 } }, playlist);
	expect(failed.listing?.listingFailures).toEqual(["playlist: listing failed"]);
}, 60_000);

test("malformed listing rows are reported without dropping confirmed videos", async () => {
	const result = await fixture({
		[`${channel}/videos`]: { rows: [first, "{broken", { id: "bad" }, second] },
		[`${channel}/shorts`]: { rows: [] }
	});
	expect(result.listing?.items.map((item) => item.id)).toEqual([first.id, second.id]);
	expect(result.listing?.perTab).toEqual({ videos: 2, shorts: 0 });
	expect(result.listing?.listingFailures).toEqual([
		"videos: malformed listing row",
		"videos: malformed listing row"
	]);
}, 60_000);

test("video URL variants invoke only the canonical single-video lookup", async () => {
	const canonical = "https://www.youtube.com/watch?v=aaaaaaaaaaa";
	for (const url of [
		canonical,
		"https://youtu.be/aaaaaaaaaaa?t=30",
		"https://m.youtube.com/watch?v=aaaaaaaaaaa&list=PLfixture",
		"https://music.youtube.com/watch?v=aaaaaaaaaaa",
		"https://youtube.com/shorts/aaaaaaaaaaa",
		"https://youtube.com/live/aaaaaaaaaaa",
		"https://youtube.com/embed/aaaaaaaaaaa"
	]) {
		const result = await fixture({ [canonical]: { rows: [first] } }, url);
		expect(result.listing?.listingFailures).toEqual([]);
		expect(result.listing?.items[0].id).toBe(first.id);
		expect(result.calls).toHaveLength(1);
		expect(result.calls[0]).toContain("--no-playlist");
		expect(result.calls[0].at(-1)).toBe(canonical);
	}
}, 60_000);

test("single-video metadata failures preserve the requested identity for fetch retry", async () => {
	const url = "https://www.youtube.com/watch?v=aaaaaaaaaaa";
	const result = await fixture({ [url]: { rows: [second], code: 1 } }, url);
	expect(result.listing?.items).toEqual([{ id: first.id, title: "", creator: "unknown" }]);
	// The exit code is named rather than reported as a generic unavailability; this fixture writes
	// no stderr, so there is no provider line to attach and none is invented.
	expect(result.listing?.listingFailures).toEqual([
		"single: metadata lookup exited unsuccessfully (exit 1)"
	]);
	// The failed lookup is still reported as a failed lookup, not as a clean listing: the
	// inventory stays a partial one and fetching still retries the requested identity.
	expect(result.listing?.items).toHaveLength(1);
}, 60_000);

/**
 * The metadata lookup's failure modes, driven through the real reader.
 *
 * These are the cases that used to be indistinguishable: every one of them printed the same
 * `single: metadata unavailable` line, so nothing an operator saw could tell a timed-out lookup
 * from a challenge, an invalid payload from a video ID that came back as a different video.
 */
test("every single-video metadata failure names its own cause", () => {
	const id = "aaaaaaaaaaa";
	const result = (over: Partial<Parameters<typeof readSingleMetadata>[0]> = {}) => ({
		stdout: "",
		stderr: "",
		code: 0,
		timedOut: false,
		cancelled: false,
		overflow: false,
		...over
	});
	// A success is silent, and nothing about it changes: the parsed item is returned as-is.
	const ok = readSingleMetadata(result({ stdout: JSON.stringify(first) }), id);
	expect(ok.failure).toBeNull();
	expect(ok.item).toEqual({
		id: first.id,
		title: first.title,
		creator: "Alice",
		creatorUrl: first.channel_url
	});
	// Every case is read through the real reader, and the reader's verdict (both its reason and
	// whether it produced an item) is kept per case rather than collapsed into one assertion loop.
	const cases = [
		result({ timedOut: true }),
		result({ overflow: true }),
		result({ code: 2, stderr: "ERROR: Sign in to confirm" }),
		result({ stdout: "   " }),
		result({ stdout: "{broken" }),
		result({ stdout: "{}" }),
		result({ stdout: JSON.stringify(second) })
	].map((reading) => readSingleMetadata(reading, id));
	const reasons = cases.map((reading) => reading.failure);
	for (const reason of reasons) expect(reason).toBeTruthy();
	// Recoverability is unchanged in every case: the caller still falls back to the request.
	for (const reading of cases) expect(reading.item).toBeNull();
	// Each cause is distinguishable from every other, which is the whole point of the change.
	expect(new Set(reasons).size).toBe(reasons.length);
	expect(reasons[0]).toContain("timed out");
	expect(reasons[1]).toContain("capture limit");
	expect(reasons[2]).toBe(
		"single: metadata lookup exited unsuccessfully (exit 2): ERROR: Sign in to confirm"
	);
	expect(reasons[3]).toContain("returned no output");
	expect(reasons[4]).toContain("invalid JSON");
	expect(reasons[5]).toContain("no usable metadata");
	// A mismatch names both identities, because the received one is what makes it actionable.
	expect(reasons[6]).toBe(
		`single: metadata video ID did not match the requested source (requested ${id}, received ${second.id})`
	);
});

test("metadata diagnostics stay one bounded line and never print credentials", () => {
	// A provider capture is untrusted text: it can be many lines, it can carry the operator's
	// home directory, and it can echo back a cookie or a token. One sanitised line is attached.
	expect(metadataDetail("WARNING: noise\nERROR: Sign in to confirm you're not a bot\nmore")).toBe(
		"ERROR: Sign in to confirm you're not a bot"
	);
	expect(metadataDetail("spawn yt-dlp ENOENT")).toBe("spawn yt-dlp ENOENT");
	expect(metadataDetail("\n\n")).toBe("");
	const leaky = metadataDetail(`ERROR: bad request --cookies /tmp/c.txt\napi_key: sk-secret-value`);
	expect(leaky).not.toContain("sk-secret-value");
	expect(leaky).not.toContain("\n");
	const long = metadataDetail(`ERROR: ${"x".repeat(900)}`);
	expect(long.length).toBeLessThanOrEqual(200);
});

test("cancelling a channel listing stops enumeration before the next tab", async () => {
	const result = await fixture({ [`${channel}/videos`]: { wait: true } }, channel, true);
	expect(result.code).toBe(1);
	expect(result.stderr).toContain("Listing cancelled");
	expect(result.calls).toHaveLength(1);
}, 60_000);

test("limit caps distinct discovered videos across tabs without marking partial or fetching later tabs", async () => {
	const root = mkdtempSync(join(tmpdir(), "ytd-enumerate-limit-"));
	try {
		writeFakeExecutable(
			root,
			"yt-dlp",
			`import {appendFileSync, readFileSync} from "node:fs";
const args=process.argv.slice(2);
appendFileSync(process.env.YTD_LISTING_CALLS,JSON.stringify(args)+"\\n");
const response=JSON.parse(readFileSync(process.env.YTD_LISTING_RESPONSES,"utf8"))[args.at(-1)];
if(!response) { console.error("Unexpected URL: "+args.at(-1)); process.exit(3); }
for(const row of response.rows ?? []) console.log(JSON.stringify(row));
if(response.wait) { setInterval(()=>{},1000); await new Promise(()=>{}); }
process.exit(response.code ?? 0);
`
		);
		const source = join(import.meta.dir, "../src/enumerate.ts");
		const data = join(root, "responses.json");
		const calls = join(root, "calls.jsonl");
		// Videos tab emits 2 items (with a duplicate of first) then hangs; shorts tab should never run.
		writeFileSync(
			data,
			JSON.stringify({
				[`${channel}/videos`]: { rows: [first, first, second, third], wait: true },
				[`${channel}/shorts`]: { rows: [third] }
			})
		);
		const run = async (limit: number, outerAbort = false) => {
			writeFileSync(calls, "");
			const cmd = await runCommand(
				[
					process.execPath,
					"-e",
					`import {discoverStream, enumerateChannelStream} from ${JSON.stringify(source)};
const controller=new AbortController();
if(process.env.YTD_OUTER_ABORT) setTimeout(()=>controller.abort(), 100);
const items=[];
try {
 const res=await discoverStream(process.argv[1],["videos","shorts"],controller.signal,(batch)=>{items.push(...batch);},{limit:Number(process.argv[2])});
 console.log(JSON.stringify({res,ids:items.map(i=>i.id)}));
} catch(error) { console.error(error.message); process.exitCode=1; }`,
					channel,
					String(limit)
				],
				{
					env: {
						...envWithPath(root),
						YTD_LISTING_RESPONSES: data,
						YTD_LISTING_CALLS: calls,
						YTD_OUTER_ABORT: outerAbort ? "1" : ""
					},
					timeoutMs: process.platform === "win32" ? 30_000 : 10_000
				}
			);
			return {
				...cmd,
				calls: readFileSync(calls, "utf8")
					.trim()
					.split("\n")
					.filter(Boolean)
					.map((line) => JSON.parse(line) as string[])
			};
		};

		// Exact cap inside a tab that would otherwise keep running: clean result, partial=false, 1 tab called.
		const capped = await run(2);
		expect(capped.code).toBe(0);
		const parsed = JSON.parse(capped.stdout) as {
			res: Awaited<ReturnType<typeof discoverStream>>;
			ids: string[];
		};
		expect(parsed.ids).toEqual([first.id, second.id]);
		expect(parsed.res.discovered).toBe(2);
		expect(parsed.res.partial).toBe(false);
		expect(parsed.res.listingFailures).toEqual([]);
		expect(capped.calls).toHaveLength(1);
		expect(capped.calls[0].at(-1)).toBe(`${channel}/videos`);

		// Across tabs: duplicate in shorts is skipped and total caps cleanly across both tabs.
		writeFileSync(
			data,
			JSON.stringify({
				[`${channel}/videos`]: { rows: [first] },
				[`${channel}/shorts`]: { rows: [first, second, third] }
			})
		);
		const across = await run(2);
		expect(across.code).toBe(0);
		const parsedAcross = JSON.parse(across.stdout) as {
			res: Awaited<ReturnType<typeof enumerateChannelStream>>;
			ids: string[];
		};
		expect(parsedAcross.ids).toEqual([first.id, second.id]);
		expect(parsedAcross.res.partial).toBe(false);
		expect(across.calls).toHaveLength(2);

		// Outer cancellation still throws Listing cancelled even when limit is set.
		writeFileSync(data, JSON.stringify({ [`${channel}/videos`]: { rows: [], wait: true } }));
		const cancelled = await run(2, true);
		expect(cancelled.code).toBe(1);
		expect(cancelled.stderr).toContain("Listing cancelled");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 60_000);

test("discoverStream rejects invalid limit for single-video URLs before fetching metadata", async () => {
	for (const limit of [0, -1, 1.5, Number.NaN]) {
		await expect(
			discoverStream("https://youtu.be/dQw4w9WgXcQ", ["videos"], undefined, () => {}, { limit })
		).rejects.toThrow("Limit must be a positive integer.");
	}
});

test("discovery uses lightweight yt-dlp flags for single videos and lazy streaming for channels", async () => {
	const singleUrl = "https://www.youtube.com/watch?v=aaaaaaaaaaa";
	const single = await fixture({ [singleUrl]: { rows: [first] } }, singleUrl);
	expect(single.code).toBe(0);
	expect(single.calls).toHaveLength(1);
	expect(single.calls[0]).toContain("--ignore-no-formats-error");
	expect(single.calls[0]).toContain("--extractor-args");
	expect(single.calls[0]).toContain(
		"youtube:player_skip=js,configs;skip=hls,dash,translated_subs;player_client=web"
	);
	expect(single.calls[0]).toContain("--dump-single-json");
	expect(single.calls[0]).not.toContain("--js-runtimes");

	const chan = await fixture({
		[`${channel}/videos`]: { rows: [first] },
		[`${channel}/shorts`]: { rows: [second] }
	});
	expect(chan.code).toBe(0);
	expect(chan.calls).toHaveLength(2);
	for (const args of chan.calls) {
		expect(args).toContain("--flat-playlist");
		expect(args).toContain("--lazy-playlist");
		expect(args).toContain("--dump-json");
		expect(args).not.toContain("--js-runtimes");
	}
}, 60_000);

test("concurrentTabs overlaps unbounded channel tabs, deduplicates IDs, and stays sequential when limited", async () => {
	const root = mkdtempSync(join(tmpdir(), "ytd-enumerate-concurrent-"));
	try {
		const barrier = join(root, "barrier");
		const calls = join(root, "calls.jsonl");
		// Videos tab waits until shorts tab has also started, proving genuine concurrent overlap.
		writeFakeExecutable(
			root,
			"yt-dlp",
			`import {appendFileSync, existsSync, writeFileSync} from "node:fs";
const args=process.argv.slice(2);
const url=args.at(-1);
appendFileSync(process.env.YTD_CALLS, JSON.stringify(args)+"\\n");
if (url.endsWith("/shorts")) {
  writeFileSync(process.env.YTD_BARRIER, "shorts-started");
  console.log(JSON.stringify(${JSON.stringify(second)}));
  console.log(JSON.stringify(${JSON.stringify(third)}));
} else if (url.endsWith("/videos")) {
  if (process.env.YTD_WAIT_FOR_SHORTS === "1") {
    const deadline = Date.now() + 5000;
    while (!existsSync(process.env.YTD_BARRIER)) {
      if (Date.now() > deadline) { console.error("ERROR: tabs did not overlap"); process.exit(1); }
      await Bun.sleep(10);
    }
  }
  console.log(JSON.stringify(${JSON.stringify(first)}));
  console.log(JSON.stringify(${JSON.stringify(second)}));
}
`
		);
		const source = join(import.meta.dir, "../src/enumerate.ts");
		const runOverlap = await runCommand(
			[
				process.execPath,
				"-e",
				`import {discoverStream} from ${JSON.stringify(source)};
const items=[];
const res=await discoverStream(process.argv[1],["videos","shorts"],undefined,(b)=>{items.push(...b);},{concurrentTabs:true});
console.log(JSON.stringify({res,ids:items.map(i=>i.id).sort()}));`,
				channel
			],
			{
				env: {
					...envWithPath(root),
					YTD_CALLS: calls,
					YTD_BARRIER: barrier,
					YTD_WAIT_FOR_SHORTS: "1"
				},
				timeoutMs: 15_000
			}
		);
		expect(runOverlap.code).toBe(0);
		const parsed = JSON.parse(runOverlap.stdout) as {
			res: Awaited<ReturnType<typeof discoverStream>>;
			ids: string[];
		};
		expect(parsed.ids).toEqual([first.id, second.id, third.id]);
		expect(parsed.res.discovered).toBe(3);
		expect(parsed.res.perTab).toEqual({ videos: 2, shorts: 2 });
		expect(parsed.res.listingFailures).toEqual([]);

		// With limit set, concurrentTabs must stay sequential and never spawn shorts when videos fills limit.
		writeFileSync(calls, "");
		const runLimited = await runCommand(
			[
				process.execPath,
				"-e",
				`import {discoverStream} from ${JSON.stringify(source)};
const items=[];
const res=await discoverStream(process.argv[1],["videos","shorts"],undefined,(b)=>{items.push(...b);},{concurrentTabs:true,limit:2});
console.log(JSON.stringify({res,ids:items.map(i=>i.id)}));`,
				channel
			],
			{
				env: {
					...envWithPath(root),
					YTD_CALLS: calls,
					YTD_BARRIER: barrier,
					YTD_WAIT_FOR_SHORTS: "0"
				},
				timeoutMs: 15_000
			}
		);
		expect(runLimited.code).toBe(0);
		const limitedCalls = readFileSync(calls, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as string[]);
		expect(limitedCalls).toHaveLength(1);
		expect(limitedCalls[0].at(-1)).toBe(`${channel}/videos`);

		// Outer cancellation aborts and settles all concurrent tabs cleanly.
		writeFakeExecutable(root, "yt-dlp", `setInterval(()=>{}, 1000); await new Promise(()=>{});`);
		const runCancelled = await runCommand(
			[
				process.execPath,
				"-e",
				`import {discoverStream} from ${JSON.stringify(source)};
const controller=new AbortController();
setTimeout(()=>controller.abort(), 100);
try {
 await discoverStream(process.argv[1],["videos","shorts"],controller.signal,()=>{},{concurrentTabs:true});
} catch(error) { console.error(error.message); process.exitCode=1; }`,
				channel
			],
			{ env: envWithPath(root), timeoutMs: 15_000 }
		);
		expect(runCancelled.code).toBe(1);
		expect(runCancelled.stderr).toContain("Listing cancelled");

		// A failure from a later tab propagates its own root cause and releases every acquired lease.
		const runSiblingError = await runCommand(
			[
				process.execPath,
				"-e",
				`import {discoverStream} from ${JSON.stringify(source)};
let acquired = 0;
let released = 0;
const beginRequest = async () => {
 const index = ++acquired;
 if (index === 2) {
  await Bun.sleep(50);
  throw new Error("Limiter exploded on second tab");
 }
 let done = false;
 return () => { if (!done) { done = true; released++; } };
};
try {
 await discoverStream(process.argv[1],["videos","shorts"],undefined,()=>{},{concurrentTabs:true,beginRequest});
 console.error("Expected error");
 process.exitCode = 2;
} catch(error) {
 console.log(JSON.stringify({ message: error instanceof Error ? error.message : String(error), acquired, released }));
}`,
				channel
			],
			{ env: envWithPath(root), timeoutMs: 15_000 }
		);
		expect(runSiblingError.code).toBe(0);
		const siblingResult = JSON.parse(runSiblingError.stdout) as {
			message: string;
			acquired: number;
			released: number;
		};
		expect(siblingResult.message).toBe("Limiter exploded on second tab");
		expect(siblingResult.acquired).toBe(2);
		expect(siblingResult.released).toBe(1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 60_000);
