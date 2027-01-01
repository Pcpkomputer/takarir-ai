#!/usr/bin/env node
'use strict';

/**
 * Takarir AI — MCP Server (stdio JSON-RPC 2.0, zero external dependencies)
 *
 * Exposes 27 tools covering the complete fansubbing workflow:
 *  - Read & diagnose ASS scripts (overview, read_lines, find_issues)
 *  - Surgical editing (update_lines, split_line, merge_lines, add_or_delete_lines, manage_styles, shift_timing)
 *  - Timing & audio (generate_keyframes, snap_timing, extract_audio_clip, transcribe_video)
 *  - AI translation, context & QC (get_anime_context, translate_lines, edit_and_qc_lines, recheck_line_with_audio)
 *  - Visuals & motion tracking (extract_frame_image, track_motion)
 *  - VapourSynth, encoding & AI upscaling (generate_vpy_script, encode_video, upscale_realesrgan)
 *  - Fonts & MKV packaging (check_fonts, download_font, inspect_mkv, mux_mkv, demux_mkv)
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { spawnSync } = require('node:child_process');

const { generateKeyframes } = require('./keyframeGenerator');
const { trackMotionRegion } = require('./motionTracker');
const { fetchAnimeContext, editLines, recheckLineWithAudio } = require('./editor');
const { translateAll } = require('./translator');
const { transcribeAudioBuffer } = require('./whisperManager');
const { probeMedia, generateVpyScript, renderFramePreview, runReleaseEncode } = require('./releaseEncoder');
const { runRealEsrganUpscale } = require('./realesrganManager');
const { findSystemFonts, inspectMkv, muxMkv, demuxMkv } = require('./mkvTool');

const SERVER_INFO = { name: 'takarir-ai-mcp', version: '1.1.0' };
const PROTOCOL_VERSION = '2024-11-05';
const BRIDGE_URL = String(process.env.TAKARIR_BRIDGE_URL || 'http://localhost:3456').replace(/\/+$/, '');
const MCP_TOKEN = String(process.env.TAKARIR_MCP_TOKEN || '').trim();
const REQUIRE_AUTH = process.env.TAKARIR_MCP_REQUIRE_AUTH !== '0';

const MUTATING_ASS_TOOLS = new Set([
  'load_script',
  'update_lines',
  'split_line',
  'merge_lines',
  'add_or_delete_lines',
  'manage_styles',
  'shift_timing',
  'snap_timing',
]);

async function requireLiveSession() {
  if (!REQUIRE_AUTH) return;
  if (!MCP_TOKEN) {
    throw new Error(
      'Login required: open AegCanvas, click "Connect MCP", copy your config with TAKARIR_MCP_TOKEN, and restart your MCP client.'
    );
  }
  try {
    const resp = await fetch(`${BRIDGE_URL}/api/mcp/session?token=${encodeURIComponent(MCP_TOKEN)}`);
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data?.active) {
      throw new Error(
        'No logged-in AegCanvas browser tab is connected for this token. Open AegCanvas (/canvas) while takarir-ai is running.'
      );
    }
  } catch (err) {
    if (err.message?.includes('No logged-in AegCanvas') || err.message?.includes('Login required')) {
      throw err;
    }
    throw new Error(
      `Cannot reach takarir-ai (${BRIDGE_URL}). Start Takarir AI and open a logged-in AegCanvas (/canvas) tab.`
    );
  }
}

async function emitLiveEvent(tool, args, result) {
  if (!MCP_TOKEN) return;
  try {
    const body = {
      tool,
      assPath: args?.ass_path || '',
      summary: `${tool} completed`,
    };
    if (tool === 'update_lines' && Array.isArray(args?.edits)) {
      body.edits = args.edits;
    } else if (tool === 'shift_timing') {
      body.op = {
        type: 'shift',
        offsetMs: Number(args?.offset_ms) || 0,
        startIndex: args?.start_index !== undefined ? Number(args.start_index) : undefined,
        endIndex: args?.end_index !== undefined ? Number(args.end_index) : undefined,
      };
    } else if (tool === 'split_line' && result?.split_at) {
      body.op = {
        type: 'split',
        lineIndex: Number(args?.line_index),
        splitAt: String(result.split_at),
        textA: String(args?.text_a ?? ''),
        textB: String(args?.text_b ?? ''),
      };
    } else if (tool === 'merge_lines' && result?.merged_text !== undefined) {
      body.op = {
        type: 'merge',
        lineIndexA: Number(args?.line_index_a),
        lineIndexB: Number(args?.line_index_b),
        mergedText: String(result.merged_text),
      };
    } else if (tool === 'add_or_delete_lines') {
      body.op = args?.action === 'delete'
        ? { type: 'delete', indices: Array.isArray(args?.indices) ? args.indices : [] }
        : { type: 'add', lines: Array.isArray(args?.lines) ? args.lines : [] };
    } else if (tool === 'manage_styles' && args?.action !== 'list') {
      body.op = { type: 'style', action: args?.action, style: args?.style || {} };
    } else if (MUTATING_ASS_TOOLS.has(tool) && args?.ass_path && fs.existsSync(args.ass_path)) {
      const stat = fs.statSync(args.ass_path);
      if (stat.size <= 4 * 1024 * 1024) {
        body.assContent = fs.readFileSync(args.ass_path, 'utf8');
      }
    }
    if (tool === 'load_script' && args?.ass_path) {
      body.summary = `Loaded ${path.basename(args.ass_path)}`;
    } else if (tool === 'load_video' && result?.video_url) {
      body.videoPath = result.path;
      body.videoUrl = result.video_url;
      body.videoName = path.basename(result.path);
      body.summary = `Loaded video ${path.basename(result.path)}`;
    } else if (tool === 'load_keyframes' && (Array.isArray(result?.timestamps_sec) || result?.aegisub_txt)) {
      body.keyframesSec = result.timestamps_sec;
      body.keyframesTxt = result.aegisub_txt;
      body.keyframesFps = result.fps;
      body.summary = `Loaded ${result.count} keyframes`;
    } else if (tool === 'seek_video' && typeof result?.time_sec === 'number') {
      body.seekTimeSec = result.time_sec;
      if (typeof result?.line_index === 'number' && Number.isInteger(result.line_index)) {
        body.selectLineIndex = result.line_index;
      }
      body.summary = typeof result?.line_index === 'number'
        ? `Seeked to line ${result.line_index} (${result.time_sec.toFixed(2)}s)`
        : `Seeked to ${result.time_sec.toFixed(2)}s`;
    } else if (tool === 'update_lines' && result?.updated !== undefined) {
      body.summary = `Updated ${result.updated} line(s)`;
    } else if (tool === 'snap_timing' && result?.snapped_points !== undefined) {
      body.summary = `Snapped ${result.snapped_points} timing point(s)`;
    } else if (tool === 'manage_styles') {
      body.summary = `Updated style (${args?.style?.Name || args?.action})`;
    }
    await fetch(`${BRIDGE_URL}/api/mcp/event`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-mcp-token': MCP_TOKEN },
      body: JSON.stringify(body),
    });
  } catch {
    // non-fatal
  }
}

// ---------- ASS helpers (lossless section preservation) ----------

function parseAssTime(str) {
  const m = String(str || '').trim().match(/^(\d+):(\d{2}):(\d{2})[.,](\d{1,3})$/);
  if (!m) return 0;
  const frac = m[4].length === 2 ? Number(m[4]) / 100 : m[4].length === 3 ? Number(m[4]) / 1000 : Number(m[4]) / 10;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + frac;
}

function formatAssTime(sec) {
  const totalCs = Math.max(0, Math.round((Number(sec) || 0) * 100));
  const cs = totalCs % 100;
  const totalS = Math.floor(totalCs / 100);
  const s = totalS % 60;
  const totalM = Math.floor(totalS / 60);
  const m = totalM % 60;
  const h = Math.floor(totalM / 60);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function stripAssTags(text) {
  return String(text || '')
    .replace(/\{[^}]*\}/g, '')
    .replace(/\\N/gi, ' ')
    .replace(/\\n/g, ' ')
    .replace(/\\h/g, ' ')
    .trim();
}

function calcCps(text, startSec, endSec) {
  const dur = Math.max(0.01, endSec - startSec);
  const clean = stripAssTags(text);
  return Number((clean.length / dur).toFixed(1));
}

function ensureBackup(assPath) {
  const bak = `${assPath}.bak`;
  if (fs.existsSync(assPath) && !fs.existsSync(bak)) {
    fs.copyFileSync(assPath, bak);
  }
}

function loadAssDoc(assPath) {
  const resolved = path.resolve(String(assPath || '').trim());
  if (!resolved || !fs.existsSync(resolved)) {
    throw new Error(`ASS file not found: ${resolved || '(empty path)'}`);
  }
  const raw = fs.readFileSync(resolved, 'utf8').replace(/\r\n/g, '\n');
  const lines = raw.split('\n');
  const events = [];
  const styles = [];
  let section = '';
  let styleFields = [];
  let eventFields = ['Layer', 'Start', 'End', 'Style', 'Name', 'MarginL', 'MarginR', 'MarginV', 'Effect', 'Text'];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (/^\[.+\]$/.test(trimmed)) {
      section = trimmed.toLowerCase();
      continue;
    }
    if (section === '[v4+ styles]' || section === '[v4 styles]') {
      if (trimmed.startsWith('Format:')) {
        styleFields = trimmed.slice(7).split(',').map((s) => s.trim());
      } else if (trimmed.startsWith('Style:')) {
        const vals = trimmed.slice(6).split(',');
        const obj = { _lineIdx: i };
        for (let k = 0; k < styleFields.length; k++) obj[styleFields[k]] = (vals[k] ?? '').trim();
        styles.push(obj);
      }
    } else if (section === '[events]') {
      if (trimmed.startsWith('Format:')) {
        eventFields = trimmed.slice(7).split(',').map((s) => s.trim());
      } else if (trimmed.startsWith('Dialogue:') || trimmed.startsWith('Comment:')) {
        const isComment = trimmed.startsWith('Comment:');
        const body = trimmed.slice(isComment ? 8 : 9).trimStart();
        const parts = body.split(',');
        const fixed = parts.slice(0, eventFields.length - 1);
        const text = parts.slice(eventFields.length - 1).join(',');
        const obj = { _lineIdx: i, _eventIdx: events.length, _isComment: isComment };
        for (let k = 0; k < eventFields.length - 1; k++) obj[eventFields[k]] = (fixed[k] ?? '').trim();
        obj.Text = text;
        obj._startSec = parseAssTime(obj.Start);
        obj._endSec = parseAssTime(obj.End);
        events.push(obj);
      }
    }
  }
  return { resolved, lines, events, styles, styleFields, eventFields };
}

function serializeEvent(ev, eventFields) {
  const prefix = ev._isComment ? 'Comment:' : 'Dialogue:';
  const vals = eventFields.map((f) => (f === 'Text' ? (ev.Text ?? '') : (ev[f] ?? '')));
  return `${prefix} ${vals.join(',')}`;
}

function serializeStyle(st, styleFields) {
  return `Style: ${styleFields.map((f) => st[f] ?? '').join(',')}`;
}

function saveAssLines(resolved, lines) {
  ensureBackup(resolved);
  fs.writeFileSync(resolved, lines.join('\n'), 'utf8');
}

function loadKeyframesMs(keyframesPath) {
  if (!keyframesPath || !fs.existsSync(keyframesPath)) return [];
  const raw = fs.readFileSync(keyframesPath, 'utf8');
  return raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => Number(l))
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => a - b);
}

function findFfmpeg() {
  const isWin = process.platform === 'win32';
  if (!isWin) {
    for (const d of ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']) {
      const p = path.join(d, 'ffmpeg');
      if (fs.existsSync(p)) return p;
    }
  }
  const r = spawnSync(isWin ? 'where' : 'which', ['ffmpeg'], { encoding: 'utf8', timeout: 3000 });
  return r.status === 0 ? r.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean) || null : null;
}

function collectFontsFromDoc(doc) {
  const set = new Map();
  const add = (name) => {
    const clean = String(name || '').trim().replace(/^@/, '');
    if (!clean) return;
    if (!set.has(clean.toLowerCase())) set.set(clean.toLowerCase(), clean);
  };
  for (const st of doc.styles) add(st.Fontname);
  const re = /\\fn([^\\}]+)/gi;
  for (const ev of doc.events) {
    if (ev._isComment) continue;
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(ev.Text || '')) !== null) add(m[1]);
  }
  return Array.from(set.values()).sort();
}

async function fetchGoogleFontTtfUrls(fontName) {
  const family = encodeURIComponent(String(fontName || '').trim()).replace(/%20/g, '+');
  const cssUrl = `https://fonts.googleapis.com/css2?family=${family}:ital,wght@0,400;0,700;1,400&display=swap`;
  // Legacy User-Agent forces Google Fonts to return direct .ttf URLs (ideal for MKV/libass)
  const resp = await fetch(cssUrl, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MSIE 9.0; Windows NT 6.1; Trident/5.0)' },
  });
  if (!resp.ok) return [];
  const css = await resp.text();
  const urls = [];
  const re = /url\((https?:\/\/[^)]+\.(?:ttf|otf)(?:\?[^)]*)?)\)/gi;
  let m;
  while ((m = re.exec(css)) !== null) {
    if (!urls.includes(m[1])) urls.push(m[1]);
  }
  return urls;
}

// ---------- Tool definitions (32 tools) ----------

const TOOLS = [
  // 1. Read & diagnose
  { name: 'load_script', description: 'Load an ASS subtitle file into the connected AegCanvas browser tab (replacing the current script) and return its summary.', inputSchema: { type: 'object', properties: { ass_path: { type: 'string' } }, required: ['ass_path'] } },
  { name: 'load_video', description: 'Load a local video file into the connected AegCanvas browser tab (streamed over the local takarir-ai bridge with HTTP Range seeking).', inputSchema: { type: 'object', properties: { video_path: { type: 'string' } }, required: ['video_path'] } },
  { name: 'load_keyframes', description: 'Load an Aegisub scxvid keyframes .txt file into the connected AegCanvas browser tab so keyframes show on the timeline/waveform.', inputSchema: { type: 'object', properties: { keyframes_path: { type: 'string' }, fps: { type: 'number', default: 23.976 } }, required: ['keyframes_path'] } },
  { name: 'seek_video', description: 'Seek the video player in the connected AegCanvas browser tab to a timestamp (time_sec) or to the start of a 0-indexed subtitle line (requires ass_path + line_index).', inputSchema: { type: 'object', properties: { time_sec: { type: 'number' }, ass_path: { type: 'string' }, line_index: { type: 'number' } } } },
  { name: 'get_script_overview', description: 'Return ASS script summary: line count, styles, fonts, duration, avg/max CPS.', inputSchema: { type: 'object', properties: { ass_path: { type: 'string' } }, required: ['ass_path'] } },
  { name: 'read_lines', description: 'Read a range of dialogue/comment lines (0-indexed) with timing, duration, CPS, style, actor, text, and nearby keyframes.', inputSchema: { type: 'object', properties: { ass_path: { type: 'string' }, start: { type: 'number', default: 0 }, end: { type: 'number', default: 40 }, keyframes_path: { type: 'string' } }, required: ['ass_path'] } },
  { name: 'find_issues', description: 'Scan ASS script for high CPS, stretched low-CPS lines, too-short/too-long lines, overlaps, awkward breaks, and near-keyframe misses.', inputSchema: { type: 'object', properties: { ass_path: { type: 'string' }, keyframes_path: { type: 'string' }, max_cps: { type: 'number', default: 20 }, min_cps: { type: 'number', default: 5 } }, required: ['ass_path'] } },
  // 2. Iterative editing
  { name: 'update_lines', description: 'Surgically update text, start, end, style, actor, effect, or layer on specific 0-indexed line numbers (auto-backup).', inputSchema: { type: 'object', properties: { ass_path: { type: 'string' }, edits: { type: 'array', items: { type: 'object', properties: { index: { type: 'number' }, text: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' }, style: { type: 'string' }, actor: { type: 'string' }, effect: { type: 'string' }, layer: { type: 'string' } }, required: ['index'] } } }, required: ['ass_path', 'edits'] } },
  { name: 'split_line', description: 'Split a single line into two timed lines.', inputSchema: { type: 'object', properties: { ass_path: { type: 'string' }, line_index: { type: 'number' }, split_at_sec: { type: 'number' }, text_a: { type: 'string' }, text_b: { type: 'string' } }, required: ['ass_path', 'line_index', 'text_a', 'text_b'] } },
  { name: 'merge_lines', description: 'Merge two adjacent lines into one.', inputSchema: { type: 'object', properties: { ass_path: { type: 'string' }, line_index_a: { type: 'number' }, line_index_b: { type: 'number' }, new_text: { type: 'string' } }, required: ['ass_path', 'line_index_a', 'line_index_b'] } },
  { name: 'add_or_delete_lines', description: 'Insert new dialogue lines or delete lines by 0-indexed event index.', inputSchema: { type: 'object', properties: { ass_path: { type: 'string' }, action: { type: 'string', enum: ['add', 'delete'] }, lines: { type: 'array', items: { type: 'object' } }, indices: { type: 'array', items: { type: 'number' } } }, required: ['ass_path', 'action'] } },
  { name: 'manage_styles', description: 'List, add, update, or delete [V4+ Styles] entries in an ASS file.', inputSchema: { type: 'object', properties: { ass_path: { type: 'string' }, action: { type: 'string', enum: ['list', 'add', 'update', 'delete'] }, style: { type: 'object' } }, required: ['ass_path', 'action'] } },
  { name: 'shift_timing', description: 'Shift timestamps by offset_ms globally or for an index range.', inputSchema: { type: 'object', properties: { ass_path: { type: 'string' }, offset_ms: { type: 'number' }, start_index: { type: 'number' }, end_index: { type: 'number' } }, required: ['ass_path', 'offset_ms'] } },
  // 3. Timing & audio
  { name: 'generate_keyframes', description: 'Generate exact scxvid scene-change keyframe timestamps (ms) for a video.', inputSchema: { type: 'object', properties: { video_path: { type: 'string' }, output_path: { type: 'string' } }, required: ['video_path'] } },
  { name: 'snap_timing', description: 'Apply TPP timing rules: lead-in/out, gap closing, and exact -10ms end-keyframe snap.', inputSchema: { type: 'object', properties: { ass_path: { type: 'string' }, keyframes_path: { type: 'string' }, lead_in_ms: { type: 'number', default: 50 }, lead_out_ms: { type: 'number', default: 100 }, max_gap_ms: { type: 'number', default: 250 }, snap_window_ms: { type: 'number', default: 250 } }, required: ['ass_path', 'keyframes_path'] } },
  { name: 'extract_audio_clip', description: 'Slice a short audio clip (.mp3) from video between start and end seconds for ambiguous line inspection.', inputSchema: { type: 'object', properties: { video_path: { type: 'string' }, start_sec: { type: 'number' }, end_sec: { type: 'number' }, pad_ms: { type: 'number', default: 300 }, output_path: { type: 'string' } }, required: ['video_path', 'start_sec', 'end_sec'] } },
  { name: 'export_waveform_data', description: 'Export compact waveform timing data (speech/silence intervals in ms + optional RMS amplitude envelope) from a video/audio file so AI agents can combine waveform edges with scxvid keyframes and .ass timing. Set vocal_band=true on noisy anime PVs/BGM to isolate 200Hz-3.4kHz speech.', inputSchema: { type: 'object', properties: { video_path: { type: 'string' }, start_sec: { type: 'number' }, end_sec: { type: 'number' }, noise_db: { type: 'number', default: -35 }, min_silence_ms: { type: 'number', default: 180 }, bucket_ms: { type: 'number', default: 50 }, include_envelope: { type: 'boolean', default: true }, vocal_band: { type: 'boolean', default: false }, output_path: { type: 'string' } }, required: ['video_path'] } },
  { name: 'transcribe_video', description: 'Transcribe video audio using Whisper / WhisperX via takarir-ai. Automatically enables Silero VAD when ggml-silero-v5.1.2.bin is present and returns token/word timestamps for accurate timing. Supports large-v3-turbo, large-v3, medium, small, and anime-whisper-aligned (if WhisperX Python venv is installed).', inputSchema: { type: 'object', properties: { video_path: { type: 'string' }, model: { type: 'string', default: 'large-v3-turbo' }, language: { type: 'string', default: 'ja' }, vad: { type: 'boolean', default: true } }, required: ['video_path'] } },
  // 4. AI translation & context
  { name: 'get_anime_context', description: 'Fetch anime synopsis, characters, and auto glossary from AniList/Jikan.', inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } },
  { name: 'translate_lines', description: 'Batch translate ASS dialogue lines using takarir-ai translator.', inputSchema: { type: 'object', properties: { ass_path: { type: 'string' }, provider: { type: 'string' }, target_lang: { type: 'string', default: 'Indonesian' }, anime_title: { type: 'string' } }, required: ['ass_path'] } },
  { name: 'edit_and_qc_lines', description: 'Run Indonesian naturalness & QC editor over ASS lines.', inputSchema: { type: 'object', properties: { ass_path: { type: 'string' }, anime_title: { type: 'string' }, style_sheet: { type: 'string' } }, required: ['ass_path'] } },
  { name: 'recheck_line_with_audio', description: 'Recheck a single ambiguous line using its extracted audio clip.', inputSchema: { type: 'object', properties: { video_path: { type: 'string' }, start_sec: { type: 'number' }, end_sec: { type: 'number' }, text: { type: 'string' } }, required: ['video_path', 'start_sec', 'end_sec', 'text'] } },
  // 5. Visuals & tracking
  { name: 'extract_frame_image', description: 'Extract a single frame PNG from video (optionally using VapourSynth .vpy) so multimodal AI can inspect signs/placement.', inputSchema: { type: 'object', properties: { video_path: { type: 'string' }, time_sec: { type: 'number' }, output_path: { type: 'string' }, vpy_script: { type: 'string' } }, required: ['video_path', 'time_sec'] } },
  { name: 'track_motion', description: 'Run OpenCV multi-anchor planar motion tracking over a video time range.', inputSchema: { type: 'object', properties: { video_path: { type: 'string' }, start_sec: { type: 'number' }, end_sec: { type: 'number' }, boxes: { type: 'array', items: { type: 'object' } }, normalized: { type: 'boolean', default: true } }, required: ['video_path', 'start_sec', 'end_sec', 'boxes'] } },
  // 6. VapourSynth, encoding & AI upscaling
  { name: 'generate_vpy_script', description: 'Generate a VapourSynth 4 (.vpy) script for a source video and filter preset.', inputSchema: { type: 'object', properties: { source_path: { type: 'string' }, filter_preset: { type: 'string', default: 'none' } }, required: ['source_path'] } },
  { name: 'encode_video', description: 'Encode video via ffmpeg or VapourSynth (supports 8/10-bit, preset, hardsub/softsub).', inputSchema: { type: 'object', properties: { source_path: { type: 'string' }, output_path: { type: 'string' }, ass_path: { type: 'string' }, engine: { type: 'string', default: 'ffmpeg' }, encoder: { type: 'string', default: 'libx264' }, crf: { type: 'number', default: 18 }, preset: { type: 'string', default: 'medium' }, bit_depth: { type: 'number', default: 8 }, mode: { type: 'string', default: 'softsub' }, vpy_script: { type: 'string' } }, required: ['source_path', 'output_path'] } },
  { name: 'upscale_realesrgan', description: 'Upscale anime video using Real-ESRGAN (animevideov3 or x4plus-anime).', inputSchema: { type: 'object', properties: { source_path: { type: 'string' }, output_path: { type: 'string' }, model: { type: 'string', default: 'realesr-animevideov3' }, scale: { type: 'number', default: 2 }, output_size: { type: 'string', default: '1080p' }, encoder: { type: 'string', default: 'libx264' }, crf: { type: 'number', default: 18 }, preset: { type: 'string', default: 'medium' }, bit_depth: { type: 'number', default: 10 }, ass_path: { type: 'string' }, mode: { type: 'string', default: 'softsub' } }, required: ['source_path', 'output_path'] } },
  // 7. Fonts & MKV packaging
  { name: 'check_fonts', description: 'List all fonts used in ASS styles and inline \\fn tags and check which are installed locally.', inputSchema: { type: 'object', properties: { ass_path: { type: 'string' } }, required: ['ass_path'] } },
  { name: 'download_font', description: 'Download a font (.ttf/.otf) from Google Fonts / OpenFont into a local folder.', inputSchema: { type: 'object', properties: { font_name: { type: 'string' }, output_dir: { type: 'string' } }, required: ['font_name'] } },
  { name: 'inspect_mkv', description: 'Inspect video, audio, subtitle, font attachment, and chapter streams inside an MKV.', inputSchema: { type: 'object', properties: { mkv_path: { type: 'string' } }, required: ['mkv_path'] } },
  { name: 'mux_mkv', description: 'Losslessly mux video + ASS subtitle + system/folder fonts + chapters into MKV.', inputSchema: { type: 'object', properties: { source_path: { type: 'string' }, output_path: { type: 'string' }, ass_path: { type: 'string' }, title: { type: 'string' }, lang: { type: 'string', default: 'ind' }, fonts_dir: { type: 'string' }, auto_system_fonts: { type: 'boolean', default: true }, extra_font_paths: { type: 'array', items: { type: 'string' } }, chapters: { type: 'array', items: { type: 'object' } } }, required: ['source_path', 'output_path'] } },
  { name: 'demux_mkv', description: 'Extract subtitles, attached fonts, chapters.xml, or audio from an MKV.', inputSchema: { type: 'object', properties: { source_path: { type: 'string' }, output_dir: { type: 'string' }, action: { type: 'string', enum: ['sub-text', 'sub-file', 'fonts', 'chapters', 'audio'] }, stream_index: { type: 'number', default: 0 } }, required: ['source_path', 'action'] } },
];

// ---------- Tool dispatcher ----------

async function callTool(name, args = {}) {
  switch (name) {
    case 'seek_video': {
      let timeSec = typeof args.time_sec === 'number' && Number.isFinite(args.time_sec) ? args.time_sec : null;
      let lineIndex = typeof args.line_index === 'number' && Number.isInteger(args.line_index) ? args.line_index : null;
      let lineText = undefined;
      if (lineIndex !== null) {
        if (!args.ass_path) throw new Error('ass_path is required when line_index is provided.');
        const doc = loadAssDoc(args.ass_path);
        const ev = doc.events[lineIndex];
        if (!ev) throw new Error(`Line index ${lineIndex} out of range (0..${doc.events.length - 1}).`);
        timeSec = ev._startSec;
        lineText = ev.Text;
      }
      if (timeSec === null || timeSec < 0) {
        throw new Error('Provide either a non-negative time_sec or ass_path + line_index.');
      }
      return {
        ok: true,
        time_sec: Number(timeSec.toFixed(3)),
        line_index: lineIndex,
        text: lineText,
      };
    }

    case 'load_video': {
      const resolved = path.resolve(String(args.video_path || ''));
      if (!resolved || !fs.existsSync(resolved)) throw new Error(`Video not found: ${args.video_path}`);
      const stat = fs.statSync(resolved);
      if (!stat.isFile()) throw new Error(`Not a file: ${resolved}`);
      const videoUrl = `${BRIDGE_URL}/api/mcp/media?token=${encodeURIComponent(MCP_TOKEN)}&path=${encodeURIComponent(resolved)}`;
      return {
        ok: true,
        path: resolved,
        name: path.basename(resolved),
        size_bytes: stat.size,
        video_url: videoUrl,
      };
    }

    case 'load_keyframes': {
      const resolved = path.resolve(String(args.keyframes_path || ''));
      if (!resolved || !fs.existsSync(resolved)) throw new Error(`Keyframes file not found: ${args.keyframes_path}`);
      const raw = fs.readFileSync(resolved, 'utf8');
      const fpsMatch = /^fps\s+([\d.]+)/im.exec(raw);
      const parsedHeaderFps = fpsMatch ? Number(fpsMatch[1]) : 0;
      const fps = Number(args.fps) > 0 ? Number(args.fps) : (parsedHeaderFps > 0 ? parsedHeaderFps : 23.976);
      const frames = raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^\d+$/.test(l)).map(Number);
      const timestampsSec = frames.map((f) => Number((f / fps).toFixed(3)));
      return {
        ok: true,
        path: resolved,
        fps,
        count: timestampsSec.length,
        timestamps_sec: timestampsSec,
        aegisub_txt: raw,
      };
    }

    case 'load_script':
    case 'get_script_overview': {
      const doc = loadAssDoc(args.ass_path);
      const active = doc.events.filter((e) => !e._isComment);
      const cpsList = active.map((e) => calcCps(e.Text, e._startSec, e._endSec));
      const avgCps = cpsList.length ? Number((cpsList.reduce((a, b) => a + b, 0) / cpsList.length).toFixed(1)) : 0;
      const maxCps = cpsList.length ? Math.max(...cpsList) : 0;
      const lastEnd = active.length ? Math.max(...active.map((e) => e._endSec)) : 0;
      return {
        path: doc.resolved,
        total_events: doc.events.length,
        dialogue_lines: active.length,
        comment_lines: doc.events.length - active.length,
        styles: doc.styles.map((s) => ({ name: s.Name, font: s.Fontname, size: s.Fontsize })),
        fonts_used: collectFontsFromDoc(doc),
        duration_sec: Number(lastEnd.toFixed(2)),
        avg_cps: avgCps,
        max_cps: maxCps,
      };
    }

    case 'read_lines': {
      const doc = loadAssDoc(args.ass_path);
      const start = Math.max(0, Number(args.start) || 0);
      const end = Math.min(doc.events.length, Number(args.end) || start + 40);
      const kfs = loadKeyframesMs(args.keyframes_path);
      const slice = doc.events.slice(start, end).map((e) => {
        const sMs = e._startSec * 1000;
        const eMs = e._endSec * 1000;
        return {
          index: e._eventIdx,
          is_comment: e._isComment,
          start: e.Start,
          end: e.End,
          duration_sec: Number((e._endSec - e._startSec).toFixed(2)),
          cps: calcCps(e.Text, e._startSec, e._endSec),
          style: e.Style,
          actor: e.Name,
          effect: e.Effect,
          text: e.Text,
          nearby_keyframes_ms: kfs.length ? kfs.filter((k) => (k >= sMs - 300 && k <= sMs + 300) || (k >= eMs - 300 && k <= eMs + 300)) : undefined,
        };
      });
      return { total_events: doc.events.length, start, end, lines: slice };
    }

    case 'find_issues': {
      const doc = loadAssDoc(args.ass_path);
      const maxCps = Number(args.max_cps) || 20;
      const minCps = args.min_cps !== undefined ? Number(args.min_cps) : 5;
      const kfs = loadKeyframesMs(args.keyframes_path);
      const issues = [];
      const active = doc.events.filter((e) => !e._isComment);
      for (let i = 0; i < active.length; i++) {
        const e = active[i];
        const dur = e._endSec - e._startSec;
        const cps = calcCps(e.Text, e._startSec, e._endSec);
        if (cps > maxCps) issues.push({ index: e._eventIdx, type: 'high_cps', value: cps, text: stripAssTags(e.Text).slice(0, 60) });
        if (minCps > 0 && dur > 2.5 && cps > 0 && cps < minCps) {
          issues.push({ index: e._eventIdx, type: 'stretched_low_cps', value: cps, duration_sec: Number(dur.toFixed(2)), text: stripAssTags(e.Text).slice(0, 60) });
        }
        if (dur < 0.7) issues.push({ index: e._eventIdx, type: 'too_short', duration_sec: Number(dur.toFixed(2)) });
        if (dur > 7.5) issues.push({ index: e._eventIdx, type: 'too_long', duration_sec: Number(dur.toFixed(2)) });
        if (i + 1 < active.length && e.Layer === active[i + 1].Layer && e._endSec > active[i + 1]._startSec + 0.01) {
          issues.push({ index: e._eventIdx, type: 'overlap', with_index: active[i + 1]._eventIdx });
        }
        if (kfs.length) {
          const sMs = e._startSec * 1000;
          const eMs = e._endSec * 1000;
          const nearS = kfs.find((k) => Math.abs(k - sMs) > 5 && Math.abs(k - sMs) <= 180);
          const nearE = kfs.find((k) => Math.abs(k - eMs) > 15 && Math.abs(k - eMs) <= 180);
          if (nearS !== undefined) issues.push({ index: e._eventIdx, type: 'near_start_keyframe', diff_ms: Math.round(nearS - sMs) });
          if (nearE !== undefined) issues.push({ index: e._eventIdx, type: 'near_end_keyframe', diff_ms: Math.round(nearE - eMs) });
        }
      }
      return { issue_count: issues.length, issues: issues.slice(0, 200) };
    }

    case 'update_lines': {
      const doc = loadAssDoc(args.ass_path);
      const map = { text: 'Text', start: 'Start', end: 'End', style: 'Style', actor: 'Name', effect: 'Effect', layer: 'Layer' };
      let updated = 0;
      for (const ed of args.edits || []) {
        const ev = doc.events[ed.index];
        if (!ev) continue;
        for (const [k, f] of Object.entries(map)) {
          if (ed[k] !== undefined) ev[f] = String(ed[k]);
        }
        doc.lines[ev._lineIdx] = serializeEvent(ev, doc.eventFields);
        updated++;
      }
      saveAssLines(doc.resolved, doc.lines);
      return { ok: true, updated, backup: `${doc.resolved}.bak` };
    }

    case 'split_line': {
      const doc = loadAssDoc(args.ass_path);
      const ev = doc.events[args.line_index];
      if (!ev) throw new Error(`Line index ${args.line_index} not found`);
      const mid = args.split_at_sec !== undefined ? Number(args.split_at_sec) : (ev._startSec + ev._endSec) / 2;
      const a = { ...ev, End: formatAssTime(mid), Text: args.text_a };
      const b = { ...ev, Start: formatAssTime(mid), Text: args.text_b };
      doc.lines.splice(ev._lineIdx, 1, serializeEvent(a, doc.eventFields), serializeEvent(b, doc.eventFields));
      saveAssLines(doc.resolved, doc.lines);
      return { ok: true, split_at: formatAssTime(mid) };
    }

    case 'merge_lines': {
      const doc = loadAssDoc(args.ass_path);
      const a = doc.events[args.line_index_a];
      const b = doc.events[args.line_index_b];
      if (!a || !b) throw new Error('Line index not found');
      const merged = {
        ...a,
        Start: formatAssTime(Math.min(a._startSec, b._startSec)),
        End: formatAssTime(Math.max(a._endSec, b._endSec)),
        Text: args.new_text !== undefined ? args.new_text : `${a.Text}\\N${b.Text}`,
      };
      const firstLine = Math.min(a._lineIdx, b._lineIdx);
      const secondLine = Math.max(a._lineIdx, b._lineIdx);
      doc.lines.splice(secondLine, 1);
      doc.lines[firstLine] = serializeEvent(merged, doc.eventFields);
      saveAssLines(doc.resolved, doc.lines);
      return { ok: true, merged_text: merged.Text };
    }

    case 'add_or_delete_lines': {
      const doc = loadAssDoc(args.ass_path);
      if (args.action === 'delete') {
        const toDel = new Set((args.indices || []).map((i) => doc.events[i]?._lineIdx).filter((x) => x !== undefined));
        const filtered = doc.lines.filter((_, i) => !toDel.has(i));
        saveAssLines(doc.resolved, filtered);
        return { ok: true, deleted: toDel.size };
      }
      const newLines = (args.lines || []).map((l) => {
        const ev = {
          _isComment: Boolean(l.is_comment),
          Layer: String(l.layer ?? '0'),
          Start: l.start || '0:00:00.00',
          End: l.end || '0:00:03.00',
          Style: l.style || 'Default',
          Name: l.actor || '',
          MarginL: String(l.margin_l ?? '0'),
          MarginR: String(l.margin_r ?? '0'),
          MarginV: String(l.margin_v ?? '0'),
          Effect: l.effect || '',
          Text: l.text || '',
        };
        return serializeEvent(ev, doc.eventFields);
      });
      doc.lines.push(...newLines);
      saveAssLines(doc.resolved, doc.lines);
      return { ok: true, added: newLines.length };
    }

    case 'manage_styles': {
      const doc = loadAssDoc(args.ass_path);
      if (args.action === 'list') return { styles: doc.styles.map(({ _lineIdx, ...rest }) => rest) };
      const st = args.style || {};
      if (!st.Name) throw new Error('style.Name is required');
      if (args.action === 'delete') {
        const target = doc.styles.find((s) => s.Name === st.Name);
        if (!target) throw new Error(`Style "${st.Name}" not found`);
        doc.lines.splice(target._lineIdx, 1);
        saveAssLines(doc.resolved, doc.lines);
        return { ok: true, deleted: st.Name };
      }
      const existing = doc.styles.find((s) => s.Name === st.Name);
      if (existing) {
        const merged = { ...existing, ...st };
        doc.lines[existing._lineIdx] = serializeStyle(merged, doc.styleFields);
        saveAssLines(doc.resolved, doc.lines);
        return { ok: true, updated: st.Name };
      }
      const defaults = {
        Name: st.Name, Fontname: 'Arial', Fontsize: '48',
        PrimaryColour: '&H00FFFFFF', SecondaryColour: '&H000000FF',
        OutlineColour: '&H00000000', BackColour: '&H00000000',
        Bold: '0', Italic: '0', Underline: '0', StrikeOut: '0',
        ScaleX: '100', ScaleY: '100', Spacing: '0', Angle: '0',
        BorderStyle: '1', Outline: '2', Shadow: '1', Alignment: '2',
        MarginL: '40', MarginR: '40', MarginV: '30', Encoding: '1',
      };
      const merged = { ...defaults, ...st };
      const insertAt = doc.styles.length ? doc.styles[doc.styles.length - 1]._lineIdx + 1 : doc.lines.findIndex((l) => l.trim().startsWith('Format:')) + 1;
      doc.lines.splice(Math.max(0, insertAt), 0, serializeStyle(merged, doc.styleFields));
      saveAssLines(doc.resolved, doc.lines);
      return { ok: true, added: st.Name };
    }

    case 'shift_timing': {
      const doc = loadAssDoc(args.ass_path);
      const offsetSec = (Number(args.offset_ms) || 0) / 1000;
      const start = Math.max(0, Number(args.start_index) || 0);
      const end = args.end_index !== undefined ? Math.min(doc.events.length - 1, Number(args.end_index)) : doc.events.length - 1;
      let count = 0;
      for (let i = start; i <= end; i++) {
        const ev = doc.events[i];
        ev.Start = formatAssTime(Math.max(0, ev._startSec + offsetSec));
        ev.End = formatAssTime(Math.max(0, ev._endSec + offsetSec));
        doc.lines[ev._lineIdx] = serializeEvent(ev, doc.eventFields);
        count++;
      }
      saveAssLines(doc.resolved, doc.lines);
      return { ok: true, shifted: count, offset_ms: args.offset_ms };
    }

    case 'generate_keyframes': {
      const res = await generateKeyframes({ videoPath: args.video_path, outputPath: args.output_path });
      return res;
    }

    case 'snap_timing': {
      const doc = loadAssDoc(args.ass_path);
      const kfs = loadKeyframesMs(args.keyframes_path);
      if (kfs.length === 0) throw new Error('No keyframes found in keyframes_path');
      const leadIn = Number(args.lead_in_ms ?? 50);
      const leadOut = Number(args.lead_out_ms ?? 100);
      const maxGap = Number(args.max_gap_ms ?? 250);
      const snapWin = Number(args.snap_window_ms ?? 250);
      const active = doc.events.filter((e) => !e._isComment);
      let snapped = 0;
      for (let i = 0; i < active.length; i++) {
        const e = active[i];
        let sMs = Math.max(0, e._startSec * 1000 - leadIn);
        let eMs = e._endSec * 1000 + leadOut;
        const nearS = kfs.find((k) => Math.abs(k - sMs) <= snapWin);
        if (nearS !== undefined) { sMs = nearS; snapped++; }
        const nearE = kfs.find((k) => Math.abs(k - eMs) <= snapWin);
        if (nearE !== undefined) { eMs = Math.max(sMs + 50, nearE - 10); snapped++; }
        if (i + 1 < active.length) {
          const nextSMs = active[i + 1]._startSec * 1000;
          if (nextSMs > eMs && nextSMs - eMs <= maxGap) eMs = nextSMs;
        }
        e.Start = formatAssTime(sMs / 1000);
        e.End = formatAssTime(eMs / 1000);
        doc.lines[e._lineIdx] = serializeEvent(e, doc.eventFields);
      }
      saveAssLines(doc.resolved, doc.lines);
      return { ok: true, snapped_points: snapped, total_lines: active.length };
    }

    case 'extract_audio_clip': {
      const ffmpeg = findFfmpeg();
      if (!ffmpeg) throw new Error('ffmpeg not found');
      const pad = (Number(args.pad_ms) || 300) / 1000;
      const start = Math.max(0, Number(args.start_sec) - pad);
      const end = Math.max(start + 0.1, Number(args.end_sec) + pad);
      const out = args.output_path || path.join(os.tmpdir(), `takarir-clip-${Date.now()}.mp3`);
      const r = spawnSync(ffmpeg, ['-y', '-v', 'error', '-ss', String(start), '-to', String(end), '-i', args.video_path, '-vn', '-ac', '1', '-ar', '16000', out], { encoding: 'utf8', timeout: 30000 });
      if (r.status !== 0) throw new Error(r.stderr?.trim() || 'Audio clip extraction failed');
      return { ok: true, output_path: out, start_sec: Number(start.toFixed(3)), end_sec: Number(end.toFixed(3)) };
    }

    case 'export_waveform_data': {
      const ffmpeg = findFfmpeg();
      if (!ffmpeg) throw new Error('ffmpeg not found');
      const videoPath = path.resolve(args.video_path);
      if (!fs.existsSync(videoPath)) throw new Error(`File not found: ${videoPath}`);

      const noiseDb = Number.isFinite(Number(args.noise_db)) ? Number(args.noise_db) : -35;
      const minSilenceMs = Math.max(40, Number(args.min_silence_ms) || 180);
      const bucketMs = Math.max(10, Math.min(500, Number(args.bucket_ms) || 50));
      const includeEnvelope = args.include_envelope !== false;
      const hasRange = Number.isFinite(Number(args.start_sec)) && Number.isFinite(Number(args.end_sec)) && Number(args.end_sec) > Number(args.start_sec);
      const rangeStartSec = hasRange ? Math.max(0, Number(args.start_sec)) : 0;
      const rangeEndSec = hasRange ? Number(args.end_sec) : null;
      const rangeStartMs = Math.round(rangeStartSec * 1000);
      const vocalBand = Boolean(args.vocal_band);
      const vocalFilter = vocalBand ? 'highpass=f=200,lowpass=f=3400,' : '';

      // 1. Speech / silence detection via ffmpeg silencedetect
      const sdArgs = ['-hide_banner', '-nostats'];
      if (hasRange) sdArgs.push('-ss', String(rangeStartSec), '-to', String(rangeEndSec));
      sdArgs.push(
        '-i', videoPath,
        '-vn', '-ac', '1', '-ar', '16000',
        '-af', `${vocalFilter}silencedetect=noise=${noiseDb}dB:d=${(minSilenceMs / 1000).toFixed(3)}`,
        '-f', 'null', '-'
      );
      const sdRes = spawnSync(ffmpeg, sdArgs, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120000 });
      const sdLog = `${sdRes.stderr || ''}\n${sdRes.stdout || ''}`;

      const silences = [];
      let pendingStartMs = null;
      for (const line of sdLog.split(/\r?\n/)) {
        const ms = line.match(/silence_start:\s*([\d.]+)/);
        if (ms) {
          pendingStartMs = rangeStartMs + Math.round(parseFloat(ms[1]) * 1000);
          continue;
        }
        const me = line.match(/silence_end:\s*([\d.]+)/);
        if (me) {
          const endMs = rangeStartMs + Math.round(parseFloat(me[1]) * 1000);
          const startMs = pendingStartMs !== null ? pendingStartMs : rangeStartMs;
          if (endMs > startMs) {
            silences.push({ start_ms: startMs, end_ms: endMs, duration_ms: endMs - startMs });
          }
          pendingStartMs = null;
        }
      }

      // Derive duration from ffmpeg log or range
      let durationMs = rangeEndSec !== null ? Math.round(rangeEndSec * 1000) : 0;
      if (rangeEndSec === null) {
        const dm = sdLog.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
        if (dm) {
          durationMs = Math.round((Number(dm[1]) * 3600 + Number(dm[2]) * 60 + parseFloat(dm[3])) * 1000);
        }
      }
      if (pendingStartMs !== null && durationMs > pendingStartMs) {
        silences.push({ start_ms: pendingStartMs, end_ms: durationMs, duration_ms: durationMs - pendingStartMs });
      }

      // Invert silences into speech intervals
      const speech = [];
      let cursor = rangeStartMs;
      for (const s of silences) {
        if (s.start_ms > cursor) {
          speech.push({ start_ms: cursor, end_ms: s.start_ms, duration_ms: s.start_ms - cursor });
        }
        cursor = Math.max(cursor, s.end_ms);
      }
      if (durationMs > cursor) {
        speech.push({ start_ms: cursor, end_ms: durationMs, duration_ms: durationMs - cursor });
      }

      // 2. Optional compact RMS amplitude envelope ([[t_ms, level_0_100], ...])
      let envelope = null;
      if (includeEnvelope) {
        const sampleRate = 8000;
        const pcmArgs = ['-v', 'error'];
        if (hasRange) pcmArgs.push('-ss', String(rangeStartSec), '-to', String(rangeEndSec));
        pcmArgs.push('-i', videoPath, '-vn', '-ac', '1', '-ar', String(sampleRate));
        if (vocalBand) pcmArgs.push('-af', 'highpass=f=200,lowpass=f=3400');
        pcmArgs.push('-f', 's16le', 'pipe:1');
        const pcmRes = spawnSync(ffmpeg, pcmArgs, { maxBuffer: 64 * 1024 * 1024, timeout: 120000 });
        if (pcmRes.status === 0 && pcmRes.stdout && pcmRes.stdout.length >= 2) {
          const buf = pcmRes.stdout;
          const totalSamples = Math.floor(buf.length / 2);
          const samplesPerBucket = Math.max(1, Math.round((sampleRate * bucketMs) / 1000));
          const rawRms = [];
          let maxRms = 1e-6;
          for (let off = 0; off < totalSamples; off += samplesPerBucket) {
            const end = Math.min(totalSamples, off + samplesPerBucket);
            let sumSq = 0;
            for (let i = off; i < end; i++) {
              const v = buf.readInt16LE(i * 2) / 32768;
              sumSq += v * v;
            }
            const rms = Math.sqrt(sumSq / Math.max(1, end - off));
            rawRms.push(rms);
            if (rms > maxRms) maxRms = rms;
          }
          // Cap full-video envelope resolution to keep JSON compact (~2,000 points max when written inline)
          const maxInlinePoints = args.output_path ? 20000 : 1500;
          const stride = Math.max(1, Math.ceil(rawRms.length / maxInlinePoints));
          envelope = [];
          for (let i = 0; i < rawRms.length; i += stride) {
            const tMs = rangeStartMs + Math.round((i * samplesPerBucket * 1000) / sampleRate);
            let peak = 0;
            for (let k = i; k < Math.min(rawRms.length, i + stride); k++) {
              if (rawRms[k] > peak) peak = rawRms[k];
            }
            envelope.push([tMs, Math.round((peak / maxRms) * 100)]);
          }
        }
      }

      const payload = {
        ok: true,
        video_path: videoPath,
        range_ms: [rangeStartMs, durationMs],
        noise_db: noiseDb,
        min_silence_ms: minSilenceMs,
        bucket_ms: bucketMs,
        speech_count: speech.length,
        silence_count: silences.length,
        speech,
        silences,
        ...(envelope ? { envelope_points: envelope.length, envelope } : {}),
      };

      if (args.output_path) {
        const outPath = path.resolve(args.output_path);
        fs.writeFileSync(outPath, JSON.stringify(payload), 'utf8');
        return {
          ok: true,
          output_path: outPath,
          range_ms: payload.range_ms,
          speech_count: speech.length,
          silence_count: silences.length,
          envelope_points: envelope ? envelope.length : 0,
        };
      }
      return payload;
    }

    case 'transcribe_video': {
      const ffmpeg = findFfmpeg();
      if (!ffmpeg) throw new Error('ffmpeg not found');
      const tmpMp3 = path.join(os.tmpdir(), `takarir-asr-${Date.now()}.mp3`);
      try {
        const ext = spawnSync(ffmpeg, ['-y', '-v', 'error', '-i', args.video_path, '-vn', '-ac', '1', '-ar', '16000', tmpMp3], { encoding: 'utf8', timeout: 120000 });
        if (ext.status !== 0) throw new Error(ext.stderr?.trim() || 'Audio extraction failed');
        const buf = fs.readFileSync(tmpMp3);
        return await transcribeAudioBuffer({
          buffer: buf,
          ext: '.mp3',
          model: args.model || 'large-v3-turbo',
          language: args.language || 'ja',
          vad: args.vad !== false,
        });
      } finally {
        try { fs.rmSync(tmpMp3, { force: true }); } catch {}
      }
    }

    case 'get_anime_context': {
      return await fetchAnimeContext(args.title);
    }

    case 'translate_lines': {
      const doc = loadAssDoc(args.ass_path);
      const items = doc.events.filter((e) => !e._isComment).map((e) => ({ id: e._eventIdx, text: e.Text }));
      const ctx = args.anime_title ? await fetchAnimeContext(args.anime_title).catch(() => null) : null;
      const result = await translateAll(items, {
        provider: args.provider,
        targetLang: args.target_lang || 'Indonesian',
        context: ctx ? `${ctx.richContext || `${ctx.title}: ${ctx.synopsis}`}\nGlossary:\n${ctx.autoGlossary || ''}` : '',
      });
      return result;
    }

    case 'edit_and_qc_lines': {
      const doc = loadAssDoc(args.ass_path);
      const items = doc.events.filter((e) => !e._isComment).map((e) => ({ id: e._eventIdx, speaker: e.Name, text: e.Text }));
      return await editLines(items, { animeTitle: args.anime_title || '', styleSheet: args.style_sheet || '' });
    }

    case 'recheck_line_with_audio': {
      const clip = await callTool('extract_audio_clip', { video_path: args.video_path, start_sec: args.start_sec, end_sec: args.end_sec, pad_ms: 350 });
      try {
        const audioBase64 = fs.readFileSync(clip.output_path).toString('base64');
        return await recheckLineWithAudio({ audioBase64, mimeType: 'audio/mp3', text: args.text });
      } finally {
        try { fs.rmSync(clip.output_path, { force: true }); } catch {}
      }
    }

    case 'extract_frame_image': {
      const res = renderFramePreview({
        sourcePath: args.video_path,
        timeSec: Number(args.time_sec) || 0,
        useVpy: Boolean(args.vpy_script),
        vpyScript: args.vpy_script || '',
      });
      const out = args.output_path || path.join(os.tmpdir(), `takarir-frame-${Date.now()}.png`);
      const b64 = String(res.imageBase64).replace(/^data:image\/png;base64,/, '');
      fs.writeFileSync(out, Buffer.from(b64, 'base64'));
      return { ok: true, output_path: out };
    }

    case 'track_motion': {
      return await trackMotionRegion({
        videoPath: args.video_path,
        startSec: Number(args.start_sec),
        endSec: Number(args.end_sec),
        boxes: args.boxes,
        normalized: args.normalized !== false,
      });
    }

    case 'generate_vpy_script': {
      return { script: generateVpyScript({ sourcePath: args.source_path, filterPreset: args.filter_preset || 'none' }) };
    }

    case 'encode_video': {
      const assContent = args.ass_path && fs.existsSync(args.ass_path) ? fs.readFileSync(args.ass_path, 'utf8') : '';
      return await runReleaseEncode({
        sourcePath: args.source_path,
        outputPath: args.output_path,
        assContent,
        engine: args.engine || 'ffmpeg',
        encoder: args.encoder || 'libx264',
        crf: Number(args.crf ?? 18),
        preset: args.preset || 'medium',
        bitDepth: Number(args.bit_depth ?? 8),
        mode: args.mode || 'softsub',
        vpyScript: args.vpy_script || '',
      });
    }

    case 'upscale_realesrgan': {
      const assContent = args.ass_path && fs.existsSync(args.ass_path) ? fs.readFileSync(args.ass_path, 'utf8') : '';
      return await runRealEsrganUpscale({
        sourcePath: args.source_path,
        outputPath: args.output_path,
        model: args.model || 'realesr-animevideov3',
        scale: Number(args.scale ?? 2),
        outputSize: args.output_size || '1080p',
        encoder: args.encoder || 'libx264',
        crf: Number(args.crf ?? 18),
        preset: args.preset || 'medium',
        bitDepth: Number(args.bit_depth ?? 10),
        mode: args.mode || 'softsub',
        assContent,
      });
    }

    case 'check_fonts': {
      const doc = loadAssDoc(args.ass_path);
      const fonts = collectFontsFromDoc(doc);
      const sys = findSystemFonts(fonts);
      return {
        fonts_used: fonts,
        installed: sys.found,
        missing: fonts.filter((f) => !sys.found[f.toLowerCase()]),
      };
    }

    case 'download_font': {
      const outDir = path.resolve(args.output_dir || path.join(os.homedir(), '.takarir-ai', 'fonts'));
      fs.mkdirSync(outDir, { recursive: true });
      const urls = await fetchGoogleFontTtfUrls(args.font_name);
      if (urls.length === 0) return { ok: false, error: `Font "${args.font_name}" not found on Google Fonts.` };
      const saved = [];
      for (let i = 0; i < urls.length; i++) {
        const resp = await fetch(urls[i]);
        if (!resp.ok) continue;
        const ext = urls[i].toLowerCase().includes('.otf') ? '.otf' : '.ttf';
        const safe = String(args.font_name).replace(/[^\w\-]/g, '_');
        const dest = path.join(outDir, urls.length > 1 ? `${safe}_${i + 1}${ext}` : `${safe}${ext}`);
        fs.writeFileSync(dest, Buffer.from(await resp.arrayBuffer()));
        saved.push(dest);
      }
      return { ok: saved.length > 0, font_name: args.font_name, files: saved };
    }

    case 'inspect_mkv': {
      return inspectMkv(args.mkv_path);
    }

    case 'mux_mkv': {
      const subTracks = [];
      let extraFontPaths = Array.isArray(args.extra_font_paths) ? [...args.extra_font_paths] : [];
      if (args.ass_path && fs.existsSync(args.ass_path)) {
        const assContent = fs.readFileSync(args.ass_path, 'utf8');
        subTracks.push({ content: assContent, lang: args.lang || 'ind', title: args.title || 'Indonesian', isDefault: true, isForced: false });
        if (args.auto_system_fonts !== false) {
          const doc = loadAssDoc(args.ass_path);
          const sys = findSystemFonts(collectFontsFromDoc(doc));
          extraFontPaths.push(...Object.values(sys.found));
        }
      }
      return muxMkv({
        sourcePath: args.source_path,
        outputPath: args.output_path,
        title: args.title || '',
        subTracks,
        fontsDir: args.fonts_dir || '',
        extraFontPaths,
        chapters: args.chapters || [],
      });
    }

    case 'demux_mkv': {
      return demuxMkv({
        sourcePath: args.source_path,
        outputDir: args.output_dir || '',
        action: args.action,
        streamIndex: Number(args.stream_index ?? 0),
      });
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// ---------- Stdio JSON-RPC 2.0 MCP loop ----------

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const { id, method, params } = req;

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    });
    return;
  }
  if (method === 'notifications/initialized') return;
  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }
  if (method === 'tools/call') {
    try {
      await requireLiveSession();
      const result = await callTool(params?.name, params?.arguments || {});
      void emitLiveEvent(params?.name, params?.arguments || {}, result);
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] },
      });
    } catch (err) {
      send({
        jsonrpc: '2.0',
        id,
        result: { isError: true, content: [{ type: 'text', text: err.message || String(err) }] },
      });
    }
    return;
  }
  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
