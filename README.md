<div align="center">
  <img src="./src-tauri/icon.svg" alt="Takarir AI Logo" width="96" height="96" />
  <h1>Takarir AI</h1>
  <p><strong>Local companion bridge, desktop tray app, and MCP server for <a href="https://github.com/Pcpkomputer/aegcanvas-new">AegCanvas</a> &amp; AI fansubbing.</strong></p>

  <p>
    <img src="https://img.shields.io/badge/desktop-v1.1.0-black?style=flat-square" alt="Desktop v1.1.0" />
    <img src="https://img.shields.io/badge/Node.js-18%2B-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 18+" />
    <img src="https://img.shields.io/badge/Tauri-v2-24C8DB?style=flat-square&logo=tauri&logoColor=white" alt="Tauri v2" />
    <img src="https://img.shields.io/badge/MCP-27%20Tools-7C3AED?style=flat-square" alt="MCP 27 Tools" />
    <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows-555555?style=flat-square" alt="macOS | Windows" />
  </p>

  <p>
    <a href="#features">Features</a> ·
    <a href="#getting-started">Getting Started</a> ·
    <a href="#desktop-app">Desktop App</a> ·
    <a href="#mcp-server">MCP Server</a> ·
    <a href="#architecture">Architecture</a>
  </p>
</div>

---

## Overview

**Takarir AI** runs locally on your machine (`http://localhost:3456`) to handle everything the browser can't do fast or natively: `.ass` translation to natural Indonesian, WhisperX speech transcription, VapourSynth &amp; Real-ESRGAN video encoding, MKV muxing/demuxing with OS font detection, motion tracking, and a zero-dependency **Model Context Protocol (MCP)** server with 27 tools synced live to AegCanvas.

## Features

- **Natural Indonesian `.ass` Translation:** Preserves `[Script Info]`, `[V4+ Styles]`, `[Fonts]`, `Comment` lines, `{\p1}` vector drawings, and inline override tags (`\pos`, `\an8`, `\i1`, `\N`) with smart style filtering and live SSE streaming.
- **Multi-Backend AI Support:** Uses `agy` CLI (Google AI Pro) by default, with automatic fallback to `gemini` CLI or `GEMINI_API_KEY` REST API.
- **Release Encoder &amp; Filters:** VapourSynth script generation with GLSL shaders (`Anime4K`, `FSRCNNX`), denoise/deband/dehalo, softsub/hardsub encoding, and 8-bit/10-bit output.
- **Real-ESRGAN Upscaling:** On-demand model management (`realesr-animevideov3`, `realesrgan-x4plus-anime`), single-frame preview, and retryable final encode.
- **MKV Muxer / Demuxer &amp; Font Collector:** Inspect, demux, and mux MKVs with chapters and system font auto-detection across macOS and Windows.
- **WhisperX &amp; Keyframes:** Speech-to-text transcription/alignment, audio clip extraction, keyframe generation, and motion tracking workers.
- **Live MCP Server (`mcp-server.js`):** 27 stdio JSON-RPC 2.0 tools allowing AI agents to read, translate, time, snap, split, merge, style, QC, seek, extract audio/frames, download fonts, and mux — synced live to an open AegCanvas tab via SSE.

## Getting Started

### Prerequisites

- **Node.js** 18+ (built-in `fetch`, `http`, `fs`, `path`, `child_process`)
- **Translation backend** (at least one):
  - **Primary:** `agy` CLI — run `agy login` (verify with `agy login --status`, list models with `agy models`)
  - **Fallback:** `gemini` CLI or `GEMINI_API_KEY` environment variable
- *Optional (for media tools):* `ffmpeg`, VapourSynth (`vspipe`), Python 3 for WhisperX / motion tracking

### Run from Source

```bash
npm install
npm start
```

With custom environment variables:

```bash
PORT=3456 AGY_MODEL=gemini-4-neon-low GEMINI_API_KEY=your_key_here node server.js
```

Open [http://localhost:3456](http://localhost:3456) to use the built-in web UI, or keep it running alongside [**AegCanvas**](https://github.com/Pcpkomputer/aegcanvas-new).

## Desktop App

Prefer a one-click background tray app? **Takarir AI** is packaged as a headless **Tauri v2** sidecar app (`src-tauri/`) with bundled `public/`, `shaders/`, `bin/`, and Python workers.

- Download installers from [**GitHub Releases**](https://github.com/Pcpkomputer/takarir-ai/releases) (macOS `.dmg` / Windows installers, built via `.github/workflows/build-desktop.yml`).
- Launch from your menu bar / system tray and click **Open Takarir AI Web UI**.

## MCP Server

`mcp-server.js` exposes **27 fansubbing tools** over standard stdio JSON-RPC 2.0 (MCP) with zero extra npm dependencies. It works with **any MCP-compatible client** — including **Antigravity (AGY)**, **Claude Code**, **Claude Desktop**, **Cursor**, **OpenAI Codex CLI**, Windsurf, Cline, and Zed. It requires a JWT token generated from AegCanvas (`Connect MCP` modal on `/canvas`).

### Standard JSON (Antigravity, Claude Desktop, Cursor, Windsurf, Cline)

```json
{
  "mcpServers": {
    "takarir-ai": {
      "command": "node",
      "args": ["/path/to/takarir-ai/mcp-server.js"],
      "env": {
        "TAKARIR_MCP_TOKEN": "<token-from-aegcanvas>",
        "TAKARIR_BRIDGE_URL": "http://localhost:3456"
      }
    }
  }
}
```

### Claude Code

```bash
claude mcp add takarir-ai \
  -e TAKARIR_MCP_TOKEN="<token-from-aegcanvas>" \
  -e TAKARIR_BRIDGE_URL="http://localhost:3456" \
  -- node /path/to/takarir-ai/mcp-server.js
```

### OpenAI Codex CLI (`~/.codex/config.toml`)

```toml
[mcp_servers.takarir-ai]
command = "node"
args = ["/path/to/takarir-ai/mcp-server.js"]

[mcp_servers.takarir-ai.env]
TAKARIR_MCP_TOKEN = "<token-from-aegcanvas>"
TAKARIR_BRIDGE_URL = "http://localhost:3456"
```

## Architecture

| File / Folder | Purpose |
| --- | --- |
| `server.js` | HTTP &amp; SSE bridge server (`localhost:3456`), MCP live stream (`/api/mcp/*`) |
| `mcp-server.js` | Zero-dependency stdio JSON-RPC 2.0 MCP server (27 tools) |
| `assParser.js` | `.ass` parser &amp; serializer preserving tags, styles, and drawings |
| `translator.js` | Batch translation engine (`agy` / `gemini` / REST API fallback) |
| `editor.js` | AI line editing and QC helpers |
| `mkvTool.js` | MKV inspect/mux/demux &amp; OS system font scanner |
| `releaseEncoder.js` | VapourSynth filter builder, shader pipeline &amp; ffmpeg encoder |
| `realesrganManager.js` | On-demand Real-ESRGAN binary/model manager &amp; encoder |
| `whisperManager.js` / `whisperx_worker.py` | WhisperX transcription &amp; alignment |
| `motionTracker.js` / `tracker_worker.py` | Motion tracking worker |
| `keyframeGenerator.js` | Video keyframe extraction |
| `shaders/` | Bundled `Anime4K` &amp; `FSRCNNX` GLSL shaders |
| `src-tauri/` | Tauri v2 desktop tray app wrapper &amp; app icon |
| `public/` | Built-in standalone dark-mode web UI |

## Example Translation (EN → ID)

```ass
; Before (English)
Dialogue: 0,0:00:05.19,0:00:07.78,Roboto Medium,,0,0,0,,I... I lost.
Dialogue: 0,0:00:09.61,0:00:12.78,Roboto Medium,,0,0,0,,{\an8}One more time!\NLet's have one more match, Nia!
Dialogue: 0,0:00:58.45,0:01:01.55,Roboto Medium,,0,0,0,,Winning in such a way would bring\Nshame upon the Altoire family.

; After (Indonesian)
Dialogue: 0,0:00:05.19,0:00:07.78,Roboto Medium,,0,0,0,,Aku... Aku kalah.
Dialogue: 0,0:00:09.61,0:00:12.78,Roboto Medium,,0,0,0,,{\an8}Sekali lagi!\NAyo tanding sekali lagi, Nia!
Dialogue: 0,0:00:58.45,0:01:01.55,Roboto Medium,,0,0,0,,Menang dengan cara seperti itu akan\Nmempermalukan keluarga Altoire.
```

---

<div align="center">
  <sub>Companion bridge for <a href="https://github.com/Pcpkomputer/aegcanvas-new">AegCanvas</a></sub>
</div>
