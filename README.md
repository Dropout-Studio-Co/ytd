# ytd

Turn any YouTube channel into clear notes with sources and no repeated points.

ytd is a local terminal tool. Give it a channel, playlist, video or Short and it reads the
captions, description and pinned comment, pulls out the useful ideas, and writes them into your
own Markdown notes repository — each point next to the video it came from. It runs a coding-agent
CLI you already have (Claude, Codex, Pi or OpenCode) with a model you pick, so it needs no API keys
of its own and sends nothing to a service of its own.

## What you can do

- Turn a whole channel, a playlist, a single video or a Short into notes.
- Keep only new ideas: points already in your notes are skipped.
- Cite every point with its source video.
- See what was rejected and why, plus a halal review section for every batch.
- Stop and resume: re-run the same command and finished work is reused.

## Requirements

- [Bun](https://bun.sh) 1.4 or newer.
- [`yt-dlp`](https://github.com/yt-dlp/yt-dlp) on your `PATH`.
- Node.js or Deno, which `yt-dlp` uses to read YouTube.
- One coding-agent CLI installed and already signed in: Claude, Codex, Pi or OpenCode.
- A Git notes repository at `~/Desktop/projects/mind-palace` that has a `scripts/mind-palace-sync`
  script supporting `--require-unchanged-base` — or any local directory passed via `--output` /
  `-o`, `YTD_OUTPUT_DIR`, or `ytd settings --output`.
- FFmpeg on your `PATH`, only if you use `--transcribe`.

## Install

```sh
git clone https://github.com/Dropout-Studio-Co/ytd.git
cd ytd
bun install --frozen-lockfile
bun link
```

## Usage

```sh
ytd                                  # asks for a URL, then the agent and model
ytd 'https://www.youtube.com/@creator'
ytd 'https://www.youtube.com/playlist?list=PLxxxxxxxx'
ytd 'https://youtu.be/VIDEO_ID'
```

Save your choice so later runs skip the picker, or add your own wrapper script as an agent:

```sh
ytd settings                                 # interactive agent, model, effort and output picker
ytd settings --show                          # show saved agent and resolved output (no TTY needed)
ytd settings --output ~/notes                # save a default output directory (no TTY needed)
ytd settings --reset-output                  # revert to default Mind Palace (no TTY needed)
ytd agents add                               # register a trusted command as an agent
ytd --help
```

Skip the picker with explicit arguments:

```sh
ytd 'https://youtu.be/VIDEO_ID' --agent claude --model opus --effort high
ytd 'https://youtu.be/VIDEO_ID' --agent codex --model YOUR_MODEL_ID
ytd 'https://www.youtube.com/@creator' --output ~/notes --limit 10 --no-shorts --lang es,en
ytd 'https://www.youtube.com/@creator' --dry-run
```

Changing agent requires `--model`. For videos with no usable captions, opt in to local
transcription — nothing is downloaded, so both files must already exist:

```sh
ytd 'https://youtu.be/VIDEO_ID' --transcribe \
  --whisper-command /path/to/whisper-cli --whisper-model /path/to/model.bin
```

Discovery, language, and preview flags:

- `--output PATH` / `-o PATH` — write notes to a custom directory or Mind Palace repo.
  Precedence: `--output`/`-o` > `YTD_OUTPUT_DIR` > saved `outputDir` > default Mind Palace.
  Non-Palace directories receive append-only `<outputDir>/<room>/field-notes.md` files with global
  `[Mn]` IDs, `## ⚠️ Halal gate`, and idempotent recovery markers; directories containing `.git`
  and `scripts/mind-palace-sync` use transactional Mind Palace publication.
- `--limit N` — stop discovery cleanly after at most `N` distinct videos (`1..100000`) without
  marking the run partial or overwriting a full channel `.list.jsonl` inventory.
- `--no-shorts` — exclude the `shorts` tab when enumerating a channel (no-op for playlists and
  single videos).
- `--lang CODES` — subtitle language selector passed to `yt-dlp --sub-langs` (safe characters
  only, cannot start with `-`). Non-default values use isolated per-language cache files and
  re-check previously `no_captions` rows.
- `--dry-run` — preview source, resolved output destination/mode, agent/model (works even when no
  agent is configured), tabs, lang, limit, and discovered vs already-distilled counts read-only,
  without creating output directories, fetching transcripts, calling any AI agent, or mutating
  `manifest.sqlite` / run state or notes (`limits.sqlite` is still used for cross-process YouTube
  request pacing).

Optional limits and reports: `--fetch-concurrency N`, `--extract-concurrency N`,
`--fetch-pacing-ms N`, `--max-attempts N`, `--context-tokens N`, `--timeout-ms N`, `--perf`,
`--verbose`.

## Configuration

ytd has no API keys of its own; model credentials stay in your agent CLI.

- `YTD_OUTPUT_DIR` overrides saved `outputDir` (and is overridden by `--output` / `-o`).
- `YTD_UI=plain` or `YTD_UI=styled` forces plain or styled output.
- `NO_COLOR=1` turns colour off. Plain output is automatic when output is not a terminal, in CI,
  or with `TERM=dumb`.
- `YTD_WHISPER_COMMAND` and `YTD_WHISPER_MODEL` replace the transcription flags.
- Saved settings are in `~/.ytd/config.json`; run state, video cache and the SQLite library are in
  `~/.ytd/`.

Keep secrets out of `ytd settings` and custom-agent arguments: that file is plain JSON.

## Troubleshooting

- **`yt-dlp` not found** — install it and make sure it is on `PATH`; the run stops before fetching.
- **Model unavailable or changed** — sign in again with your agent (for OpenCode,
  `opencode auth login`) and re-run with `--model` naming a model your account can use. ytd never
  substitutes another model.
- **Notes not published** — publication needs the palace repository above, a clean
  `mind-palace-sync` base and the `--require-unchanged-base` it supports. Progress is kept; fix the
  palace and re-run the same command.

## License

MIT — see [LICENSE](./LICENSE).
