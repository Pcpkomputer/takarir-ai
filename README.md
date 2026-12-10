# Takarir AI

Lightweight local Node.js `.ass` (Advanced SubStation Alpha) subtitle translator to natural Indonesian.

## Features

- **Minimal Dependencies:** Uses only `ass-parser` and `ass-stringify` (plus Node.js built-ins).
- **Format & Style Preservation:** Keeps `[Script Info]`, `[V4+ Styles]`, `[Fonts]`, `Comment` lines, `{\p1}` vector drawings, inline ASS override tags (`{\pos(...)}`, `{\an8}`, `{\i1}`, etc.), and `\N` line breaks intact.
- **Smart Style Filtering:** Detects all `Dialogue` styles with line counts and pre-unchecks common non-dialogue styles (`Signs`, `Sign`, `Romaji`, `Kanji`, `OP`, `ED`, etc.) while allowing any style to be toggled.
- **Batch Translation with Speaker Context:** Translates in batches (default 70 lines) to preserve pronoun/honorific consistency and streams live progress via Server-Sent Events (SSE).

## Requirements & Backend Setup

- **Node.js** v18+ (uses built-in `fetch`, `node:http`, `node:fs`, `node:path`, `node:child_process`).
- **Translation Backend** (at least one):

### Primary: `agy` CLI (Google AI Pro)

1. Sign in with your Google email / Google AI Pro account:
   ```bash
   agy login
   ```
   *(If running in a headless environment, use `agy login --no-browser` to print the sign-in URL and paste the auth code.)*
2. Verify your login status:
   ```bash
   agy login --status
   ```
3. List available models (defaults to `gemini-4-neon-low`, overridable via `AGY_MODEL`):
   ```bash
   agy models
   ```

### Fallback: `gemini` CLI or `GEMINI_API_KEY`

If `agy` is unavailable or fails, `translator.js` automatically falls back to the `gemini` CLI or direct Gemini REST API (`gemini-2.5-flash`) using `process.env.GEMINI_API_KEY`.

## Installation & Usage

```bash
npm install
npm start
```

Or run with custom environment variables:

```bash
PORT=3456 AGY_MODEL=gemini-4-neon-low GEMINI_API_KEY=your_key_here node server.js
```

Open [http://localhost:3456](http://localhost:3456) in your browser:

1. Drag and drop a `.ass` subtitle file (or click **Choose .ass File**).
2. Review detected `Dialogue` styles and toggle which styles to include or exclude.
3. Click **Translate to Indonesian** to stream batch translations and view the live side-by-side preview.
4. Click **Download `.id.ass`** once translation completes.

## Architecture

- `server.js` — Zero-dependency Node.js HTTP server (`GET /`, `GET /api/status`, `POST /api/parse`, `POST /translate-stream` over SSE with `AbortController` disconnect handling).
- `assParser.js` — Parses `.ass` files with `ass-parser`, extracts eligible `Dialogue` lines (skipping `{\p1}` vector drawings and excluded styles), and re-serializes translated lines via `ass-stringify`.
- `translator.js` — Detects `agy` / `gemini` / `GEMINI_API_KEY` backends and translates dialogue batches with speaker context, ASS tag preservation, strict JSON validation, and retries.
- `public/index.html` — Vanilla HTML/CSS/JS dark-mode UI with live SSE progress and side-by-side preview.

## Example Translation (English → Indonesian)

### Before (English)

```ass
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:03.69,Roboto Medium (Signs),,0,0,0,,{\pos(960,181.4)}Kyouran Reijou Nia Liston Mini Anime
Dialogue: 0,0:00:00.00,0:00:03.69,Roboto Medium (Signs),,0,0,0,,{\pos(960,973.4)}My Dog is Even Faster Memorandum
Dialogue: 0,0:00:05.19,0:00:07.78,Roboto Medium,,0,0,0,,I... I lost.
Dialogue: 0,0:00:08.21,0:00:10.19,Roboto Medium,,0,0,0,,Well then, off to strike the set...
Dialogue: 0,0:00:09.61,0:00:12.78,Roboto Medium,,0,0,0,,{\an8}One more time!\NLet's have one more match, Nia!
Dialogue: 0,0:00:13.71,0:00:15.15,Roboto Medium,,0,0,0,,But...
Dialogue: 0,0:00:15.15,0:00:16.69,Roboto Medium,,0,0,0,,To tell you the truth...
Dialogue: 0,0:00:16.79,0:00:20.58,Roboto Medium,,0,0,0,,I was running while\Nwearing weighted wristbands.
Dialogue: 0,0:00:21.02,0:00:22.89,Roboto Medium,,0,0,0,,Now then, once more!
Dialogue: 0,0:00:24.31,0:00:25.79,Roboto Medium,,0,0,0,,Okay...
Dialogue: 0,0:00:27.26,0:00:30.05,Roboto Medium,,0,0,0,,I... I lost.
Dialogue: 0,0:00:32.94,0:00:34.24,Roboto Medium,,0,0,0,,Well then, now...
Dialogue: 0,0:00:33.67,0:00:34.99,Roboto Medium,,0,0,0,,{\an8}I'm not done yet!
Dialogue: 0,0:00:35.21,0:00:40.11,Roboto Medium,,0,0,0,,It looks like it's finally time to use the\NAltoire family's secret running style.
Dialogue: 0,0:00:40.48,0:00:42.91,Roboto Medium,,0,0,0,,Why didn't you use it a moment ago...?
Dialogue: 0,0:00:42.91,0:00:44.69,Roboto Medium,,0,0,0,,Now then, once more!
Dialogue: 0,0:00:49.37,0:00:51.64,Roboto Medium,,0,0,0,,I lost again!
Dialogue: 0,0:00:54.87,0:00:57.43,Roboto Medium,,0,0,0,,Do you want me to give you a handicap?
Dialogue: 0,0:00:58.45,0:01:01.55,Roboto Medium,,0,0,0,,Winning in such a way would bring\Nshame upon the Altoire family.
Dialogue: 0,0:01:02.53,0:01:05.90,Roboto Medium,,0,0,0,,But... if you're willing to go that far...
Dialogue: 0,0:01:10.30,0:01:10.98,Roboto Medium,,0,0,0,,Nia...
Dialogue: 0,0:01:11.65,0:01:13.85,Roboto Medium,,0,0,0,,After resting for a bit...
Dialogue: 0,0:01:14.49,0:01:16.65,Roboto Medium,,0,0,0,,One last match...
Dialogue: 0,0:01:18.18,0:01:20.23,Roboto Medium,,0,0,0,,She hates losing more than I expected.
```

### After (Indonesian)

```ass
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:03.69,Roboto Medium (Signs),,0,0,0,,{\pos(960,181.4)}Anime Mini Kyouran Reijou Nia Liston
Dialogue: 0,0:00:00.00,0:00:03.69,Roboto Medium (Signs),,0,0,0,,{\pos(960,973.4)}Catatan Anjingku Bahkan Lebih Cepat
Dialogue: 0,0:00:05.19,0:00:07.78,Roboto Medium,,0,0,0,,Aku... Aku kalah.
Dialogue: 0,0:00:08.21,0:00:10.19,Roboto Medium,,0,0,0,,Kalau begitu, saatnya membereskan set...
Dialogue: 0,0:00:09.61,0:00:12.78,Roboto Medium,,0,0,0,,{\an8}Sekali lagi!\NAyo tanding sekali lagi, Nia!
Dialogue: 0,0:00:13.71,0:00:15.15,Roboto Medium,,0,0,0,,Tapi...
Dialogue: 0,0:00:15.15,0:00:16.69,Roboto Medium,,0,0,0,,Sejujurnya...
Dialogue: 0,0:00:16.79,0:00:20.58,Roboto Medium,,0,0,0,,Aku berlari sambil\Nmemakai gelang pemberat.
Dialogue: 0,0:00:21.02,0:00:22.89,Roboto Medium,,0,0,0,,Nah, sekali lagi!
Dialogue: 0,0:00:24.31,0:00:25.79,Roboto Medium,,0,0,0,,Baiklah...
Dialogue: 0,0:00:27.26,0:00:30.05,Roboto Medium,,0,0,0,,Aku... Aku kalah.
Dialogue: 0,0:00:32.94,0:00:34.24,Roboto Medium,,0,0,0,,Kalau begitu, sekarang...
Dialogue: 0,0:00:33.67,0:00:34.99,Roboto Medium,,0,0,0,,{\an8}Aku belum selesai!
Dialogue: 0,0:00:35.21,0:00:40.11,Roboto Medium,,0,0,0,,Sepertinya akhirnya tiba saatnya menggunakan\Ngaya lari rahasia keluarga Altoire.
Dialogue: 0,0:00:40.48,0:00:42.91,Roboto Medium,,0,0,0,,Kenapa tidak kau pakai tadi...?
Dialogue: 0,0:00:42.91,0:00:44.69,Roboto Medium,,0,0,0,,Nah, sekali lagi!
Dialogue: 0,0:00:49.37,0:00:51.64,Roboto Medium,,0,0,0,,Aku kalah lagi!
Dialogue: 0,0:00:54.87,0:00:57.43,Roboto Medium,,0,0,0,,Mau aku beri keringanan?
Dialogue: 0,0:00:58.45,0:01:01.55,Roboto Medium,,0,0,0,,Menang dengan cara seperti itu akan\Nmempermalukan keluarga Altoire.
Dialogue: 0,0:01:02.53,0:01:05.90,Roboto Medium,,0,0,0,,Tapi... kalau kau sampai sebegitunya...
Dialogue: 0,0:01:10.30,0:01:10.98,Roboto Medium,,0,0,0,,Nia...
Dialogue: 0,0:01:11.65,0:01:13.85,Roboto Medium,,0,0,0,,Setelah istirahat sebentar...
Dialogue: 0,0:01:14.49,0:01:16.65,Roboto Medium,,0,0,0,,Satu pertandingan terakhir...
Dialogue: 0,0:01:18.18,0:01:20.23,Roboto Medium,,0,0,0,,Dia ternyata lebih tidak mau kalah dari dugaanku.
```
