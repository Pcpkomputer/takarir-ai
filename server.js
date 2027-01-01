const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { parseAss, extractDialogues, applyTranslations } = require('./assParser');
const { translateAll, translateBatch, detectBackend, resolveModel, PROVIDERS, DEFAULT_BATCH_SIZE, DEFAULT_AGY_MODEL } = require('./translator');
const { getWhisperStatus, startModelDownload, transcribeAudioBuffer, cleanupActiveChildren } = require('./whisperManager');
const { fetchAnimeContext, editLines, recheckLineWithAudio } = require('./editor');
const { getKeyframeStatus, generateKeyframes } = require('./keyframeGenerator');
const { getTrackerStatus, trackMotionRegion } = require('./motionTracker');
const {
  getReleaseStatus,
  probeMedia,
  pickLocalFile,
  generateVpyScript,
  renderFramePreview,
  runReleaseEncode,
  runInstallPlugins,
} = require('./releaseEncoder');
const {
  getRealEsrganStatus,
  installRealEsrgan,
  previewRealEsrganFrame,
  runRealEsrganUpscale,
  retryRealEsrganEncode,
} = require('./realesrganManager');
const {
  getMkvStatus,
  pickLocalFolder,
  listFontFilesInDir,
  findSystemFonts,
  inspectMkv,
  muxMkv,
  demuxMkv,
} = require('./mkvTool');

const activeCliChildren = new Set();
const mcpClients = new Map(); // res -> { token, connectedAt }
const allowedMcpMedia = new Map(); // token -> Set<resolvedPath>

function registerAllowedMcpMedia(token, filePath) {
  if (!token || !filePath) return;
  const resolved = path.resolve(String(filePath));
  if (!allowedMcpMedia.has(token)) allowedMcpMedia.set(token, new Set());
  allowedMcpMedia.get(token).add(resolved);
}

function isAllowedMcpMedia(token, filePath) {
  if (!token || !filePath) return false;
  const set = allowedMcpMedia.get(token);
  if (!set) return false;
  return set.has(path.resolve(String(filePath)));
}

function getActiveMcpTabs(token) {
  let count = 0;
  for (const meta of mcpClients.values()) {
    if (!token || meta.token === token) count++;
  }
  return count;
}

function cleanupAllChildren(signal = 'SIGTERM') {
  cleanupActiveChildren(signal);
  for (const child of Array.from(activeCliChildren)) {
    try {
      if (!child.killed && child.exitCode === null) {
        child.kill(signal);
      }
    } catch {
      try { child.kill('SIGKILL'); } catch {}
    }
    activeCliChildren.delete(child);
  }
}

const PORT = Number(process.env.PORT) || 3456;
const MAX_BODY_BYTES = 25 * 1024 * 1024; // ~25MB
const PUBLIC_INDEX_PATH = path.join(process.env.TAKARIR_RESOURCES_DIR || __dirname, 'public', 'index.html');

const EXTRA_ALLOWED_ORIGINS = (process.env.AEGCANVAS_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (origin === 'https://aegcanvas.vercel.app') return true;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  if (EXTRA_ALLOWED_ORIGINS.includes(origin)) return true;
  return false;
}

function applyCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.headers['access-control-request-private-network'] === 'true' || isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
}

function sendJson(res, statusCode, payload) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let totalBytes = 0;
    const chunks = [];
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        settled = true;
        const err = new Error('Request body exceeds 25MB limit');
        err.statusCode = 413;
        req.destroy();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        const parsed = raw ? JSON.parse(raw) : {};
        resolve(parsed);
      } catch {
        const err = new Error('Invalid JSON payload');
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function buildOutputFilename(filename) {
  const base = path.basename(typeof filename === 'string' && filename.trim() ? filename.trim() : 'subtitle.ass');
  if (/\.ass$/i.test(base)) {
    return base.replace(/\.ass$/i, '.id.ass');
  }
  return `${base}.id.ass`;
}

function handleGetIndex(res) {
  fs.readFile(PUBLIC_INDEX_PATH, 'utf8', (err, html) => {
    if (err) {
      sendJson(res, 500, { error: 'Failed to load index.html' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(html),
    });
    res.end(html);
  });
}

function handleGetStatus(res) {
  try {
    const backend = detectBackend();
    sendJson(res, 200, { ok: true, backend, providers: PROVIDERS });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err.message || 'Status check failed' });
  }
}

function parseDataUrlToBuffer(dataUrl) {
  const m = String(dataUrl || '').match(/^data:image\/([a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!m) return null;
  const ext = m[1].toLowerCase().includes('jpeg') ? 'jpg' : 'png';
  return { ext, buffer: Buffer.from(m[2], 'base64') };
}

function parseJsonObjectSafe(raw) {
  let cleaned = String(raw || '').trim();
  const fence = cleaned.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```\s*$/i);
  if (fence) cleaned = fence[1].trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error('Vision CLI did not return valid JSON');
  }
}

function runCliMultimodal(cmd, args, { cwd, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
    });
    activeCliChildren.add(child);
    const untrack = () => activeCliChildren.delete(child);
    child.once('exit', untrack);
    child.once('close', untrack);
    child.once('error', untrack);
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      reject(new Error(`${cmd} timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(stderr.trim() || stdout.trim() || `${cmd} exited with code ${code}`));
        return;
      }
      resolve(stdout);
    });
  });
}

async function handlePostTypeset(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  const crop = parseDataUrlToBuffer(body?.cropDataUrl);
  const full = parseDataUrlToBuffer(body?.fullDataUrl);
  const geom = body?.geom;
  const targetLang = typeof body?.targetLang === 'string' && body.targetLang.trim()
    ? body.targetLang.trim()
    : 'Indonesian';
  const requestedProvider = typeof body?.provider === 'string' && body.provider.trim()
    ? body.provider.trim().toLowerCase()
    : 'auto';
  const model = resolveModel(body?.model || '');

  if (!crop || !full || !geom) {
    sendJson(res, 400, { error: 'Missing cropDataUrl, fullDataUrl, or geom' });
    return;
  }

  const backend = detectBackend();
  let chosen = requestedProvider;
  if (chosen === 'auto') {
    chosen = backend.primary;
  }

  const cliPath = backend.clis && backend.clis[chosen];
  if (!cliPath) {
    sendJson(res, 400, {
      error: `Local CLI "${chosen}" not found on this machine. Available: ${Object.entries(backend.clis || {}).filter(([, p]) => p).map(([k]) => k).join(', ') || 'none'}`,
    });
    return;
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'takarir-typeset-'));
  try {
    const cropFile = `crop.${crop.ext}`;
    const fullFile = `full.${full.ext}`;
    fs.writeFileSync(path.join(tempDir, cropFile), crop.buffer);
    fs.writeFileSync(path.join(tempDir, fullFile), full.buffer);

    const langInstruction =
      targetLang === 'Indonesian'
        ? 'Translate all visible sign text into natural, concise Indonesian.'
        : targetLang === 'English'
        ? 'Translate all visible sign text into natural, concise English.'
        : 'Keep the original sign text verbatim (clean OCR only, no translation).';

    const prompt = [
      'You are an expert anime/media ASS typesetter.',
      `Read and visually inspect the two images in your workspace: "${cropFile}" (exact cropped target region) and "${fullFile}" (full video frame for background/lighting context ONLY).`,
      'IMPORTANT: ONLY OCR/translate/typeset text that is clearly visible INSIDE the cropped region ("' + cropFile + '"). STRICTLY IGNORE any text outside "' + cropFile + '" (such as other signs, watermarks, logos, or bottom dialogue subtitles in "' + fullFile + '").',
      `Quad size W x H: ${Math.round(Number(geom.w) || 0)} x ${Math.round(Number(geom.h) || 0)} px.`,
      langInstruction,
      'Return ONLY a raw JSON object (no markdown fences, no commentary) with shape:',
      '{"mask_color_bgr":"&HBBGGRR&","blocks":[{"text":string,"font_name":string,"font_style":"sans"|"sans_rounded"|"serif"|"condensed"|"heavy_display"|"handwritten"|"mono","bold":boolean,"italic":boolean,"color_bgr":"&HBBGGRR&","border_size":number,"border_color_bgr":"&HBBGGRR&","blur":number,"rel_x":number,"rel_y":number,"height_ratio":number}]}',
      'For "font_name", choose the SINGLE closest-matching real Google Font family name (e.g. "Oswald", "Montserrat", "Playfair Display", "Cinzel", "Bangers", "Caveat", "Quicksand", "Fredoka", "Space Mono", "Bebas Neue", "Anton", "Archivo Black", "Noto Sans", "Merriweather") that matches the sign typography visually — do not limit yourself to only 7 fonts.',
      'Use \\N for multi-line breaks matching the sign layout. Keep rel_x and rel_y in [0..1] for \\an7 top-left anchor.',
    ].join('\n');

    let args;
    let usedModel = model;
    if (chosen === 'agy') {
      usedModel = model || DEFAULT_AGY_MODEL;
      args = ['--model', usedModel, '--add-dir', tempDir, '-p', prompt, '--output-format', 'text', '--disable-slash-commands'];
    } else if (chosen === 'claude') {
      args = [...(model ? ['--model', model] : []), '--add-dir', tempDir, '-p', prompt];
    } else if (chosen === 'codex') {
      args = ['exec', ...(model ? ['-m', model] : []), prompt];
    } else if (chosen === 'gemini') {
      args = [...(model ? ['-m', model] : []), '-p', prompt];
    } else {
      sendJson(res, 400, { error: `Unsupported vision CLI provider: ${chosen}` });
      return;
    }

    const raw = await runCliMultimodal(cliPath, args, { cwd: tempDir, timeoutMs: 120000 });
    const parsed = parseJsonObjectSafe(raw);
    sendJson(res, 200, {
      mask_color_bgr: parsed.mask_color_bgr || null,
      blocks: Array.isArray(parsed.blocks) ? parsed.blocks : [],
      backend: chosen,
      model: usedModel || null,
    });
  } catch (err) {
    sendJson(res, 502, { error: err.message || 'Local vision typeset failed' });
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  }
}

async function handlePostTranslateLines(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  const lines = Array.isArray(body?.lines) ? body.lines : [];
  if (lines.length === 0) {
    sendJson(res, 400, { error: 'Missing or empty "lines" array' });
    return;
  }

  const provider = typeof body.provider === 'string' && body.provider.trim() ? body.provider.trim() : 'auto';
  const model = typeof body.model === 'string' ? body.model.trim() : '';
  const glossary = typeof body.glossary === 'string' ? body.glossary : '';
  const targetLang = typeof body.targetLang === 'string' && body.targetLang.trim() ? body.targetLang.trim() : 'Indonesian';
  const contextLines = Array.isArray(body.contextLines) ? body.contextLines.slice(-8) : [];

  const abortController = new AbortController();
  const onDisconnect = () => {
    if (!res.writableFinished && !abortController.signal.aborted) {
      abortController.abort();
    }
  };
  req.on('aborted', onDisconnect);
  res.on('close', onDisconnect);

  try {
    const normalizedLines = lines.map((l) => ({
      id: l.id,
      speaker: typeof l.speaker === 'string' ? l.speaker : '',
      text: typeof l.text === 'string' ? l.text : '',
    }));

    const translations = await translateBatch(normalizedLines, {
      provider,
      model,
      glossary,
      targetLang,
      context: contextLines,
      signal: abortController.signal,
    });

    if (abortController.signal.aborted) {
      if (!res.writableEnded) res.end();
      return;
    }

    const backend = detectBackend();
    sendJson(res, 200, {
      translations,
      backend: backend.primary,
      provider,
      targetLang,
    });
  } catch (err) {
    if (!abortController.signal.aborted) {
      sendJson(res, 502, { error: err.message || 'Translation failed' });
    }
  }
}

async function handlePostParse(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  if (!body || typeof body.content !== 'string' || !body.content.trim()) {
    sendJson(res, 400, { error: 'Missing or empty "content" field' });
    return;
  }

  try {
    const { ast, styles, styleCounts } = parseAss(body.content);
    const totalDialogues = extractDialogues(ast, []).length;
    sendJson(res, 200, { styles, styleCounts, totalDialogues });
  } catch (err) {
    sendJson(res, 400, { error: err.message || 'Failed to parse .ass content' });
  }
}

async function handleTranslateStream(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  if (!body || typeof body.content !== 'string' || !body.content.trim()) {
    sendJson(res, 400, { error: 'Missing or empty "content" field' });
    return;
  }

  const excludedStyles = Array.isArray(body.excludedStyles) ? body.excludedStyles : [];
  const outputFilename = buildOutputFilename(body.filename);
  const provider = typeof body.provider === 'string' && body.provider.trim() ? body.provider.trim() : 'auto';
  const model = typeof body.model === 'string' ? body.model.trim() : '';
  const glossary = typeof body.glossary === 'string' ? body.glossary : '';

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  const abortController = new AbortController();
  const onDisconnect = () => {
    if (!res.writableFinished && !abortController.signal.aborted) {
      abortController.abort();
    }
  };
  req.on('aborted', onDisconnect);
  res.on('close', onDisconnect);

  const sendEvent = (event, data) => {
    if (abortController.signal.aborted || res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  try {
    const { ast } = parseAss(body.content);
    const extracted = extractDialogues(ast, excludedStyles);
    const batchSize = DEFAULT_BATCH_SIZE || 70;
    const totalLines = extracted.length;
    const totalBatches = totalLines === 0 ? 0 : Math.ceil(totalLines / batchSize);

    sendEvent('start', { totalLines, totalBatches, batchSize });

    if (totalLines === 0) {
      const assContent = applyTranslations(ast, extracted, []);
      sendEvent('complete', { assContent, outputFilename });
      if (!res.writableEnded) res.end();
      return;
    }

    const byId = new Map(extracted.map((item) => [item.id, item]));

    const allTranslated = await translateAll(extracted, {
      batchSize,
      provider,
      model,
      glossary,
      signal: abortController.signal,
      onProgress: ({ batchIndex, totalBatches: tb, completedLines, totalLines: tl, results }) => {
        const items = (results || []).map((r) => {
          const orig = byId.get(r.id);
          return {
            id: r.id,
            speaker: orig ? orig.speaker : '',
            originalText: orig ? orig.text : '',
            translatedText: r.text,
          };
        });
        sendEvent('progress', {
          batchIndex,
          totalBatches: tb,
          completedLines,
          totalLines: tl,
          items,
        });
      },
    });

    if (abortController.signal.aborted) {
      if (!res.writableEnded) res.end();
      return;
    }

    const assContent = applyTranslations(ast, extracted, allTranslated);
    sendEvent('complete', { assContent, outputFilename });
    if (!res.writableEnded) res.end();
  } catch (err) {
    if (!abortController.signal.aborted) {
      sendEvent('error', { message: err.message || 'Translation failed' });
    }
    if (!res.writableEnded) res.end();
  }
}

async function handlePostApply(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message });
    return;
  }

  if (!body || typeof body.content !== 'string' || !body.content.trim()) {
    sendJson(res, 400, { error: 'Missing or empty "content" field' });
    return;
  }

  if (!Array.isArray(body.translations)) {
    sendJson(res, 400, { error: 'Missing or invalid "translations" array' });
    return;
  }

  const excludedStyles = Array.isArray(body.excludedStyles) ? body.excludedStyles : [];

  try {
    const { ast } = parseAss(body.content);
    const extracted = extractDialogues(ast, excludedStyles);
    const assContent = applyTranslations(ast, extracted, body.translations);
    sendJson(res, 200, { assContent });
  } catch (err) {
    sendJson(res, 400, { error: err.message || 'Failed to apply translations' });
  }
}

const server = http.createServer((req, res) => {
  applyCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const urlPath = (req.url || '/').split('?')[0];

  if (req.method === 'GET' && urlPath === '/') {
    handleGetIndex(res);
    return;
  }

  if (req.method === 'GET' && urlPath === '/api/status') {
    handleGetStatus(res);
    return;
  }

  if (req.method === 'GET' && urlPath === '/api/keyframes/status') {
    try {
      sendJson(res, 200, getKeyframeStatus());
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message || 'Failed to check keyframe tools.' });
    }
    return;
  }

  if (req.method === 'GET' && urlPath === '/api/release/status') {
    sendJson(res, 200, getReleaseStatus());
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/release/browse') {
    readJsonBody(req)
      .then((body) => {
        const result = pickLocalFile({
          title: body?.title,
          save: Boolean(body?.save),
          defaultName: body?.defaultName,
        });
        sendJson(res, result.ok ? 200 : 500, result);
      })
      .catch((err) => {
        sendJson(res, 500, { ok: false, error: err.message || 'File picker failed.' });
      });
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/release/probe') {
    readJsonBody(req)
      .then((body) => {
        const info = probeMedia(body?.filePath || '');
        sendJson(res, 200, info);
      })
      .catch((err) => {
        sendJson(res, err.statusCode || 400, { ok: false, error: err.message || 'Probe failed.' });
      });
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/release/vpy') {
    readJsonBody(req)
      .then((body) => {
        const script = generateVpyScript(body || {});
        sendJson(res, 200, { ok: true, script });
      })
      .catch((err) => {
        sendJson(res, 400, { ok: false, error: err.message || 'Failed to generate .vpy script.' });
      });
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/release/frame') {
    readJsonBody(req)
      .then((body) => {
        const result = renderFramePreview({
          sourcePath: body?.sourcePath || '',
          timeSec: Number(body?.timeSec) || 0,
          filterPreset: body?.filterPreset || 'none',
          useVpy: Boolean(body?.useVpy),
          vpyScript: body?.vpyScript || '',
        });
        sendJson(res, 200, result);
      })
      .catch((err) => {
        sendJson(res, 500, { ok: false, error: err.message || 'Frame preview failed.' });
      });
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/release/install-plugins') {
    readJsonBody(req, 1024 * 1024)
      .then(async (body) => {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        const emit = (payload) => {
          if (!res.writableEnded) {
            res.write(`data: ${JSON.stringify(payload)}\n\n`);
          }
        };
        const installChildren = new Set();
        req.on('close', () => {
          for (const ch of Array.from(installChildren)) {
            try { if (!ch.killed && ch.exitCode === null) ch.kill('SIGTERM'); } catch {}
          }
        });
        try {
          const out = await runInstallPlugins(
            body || {},
            emit,
            (child) => {
              activeCliChildren.add(child);
              installChildren.add(child);
              const untrack = () => {
                activeCliChildren.delete(child);
                installChildren.delete(child);
              };
              child.once('exit', untrack);
              child.once('close', untrack);
              child.once('error', untrack);
            }
          );
          emit({ type: 'done', ...out });
        } catch (err) {
          emit({ type: 'error', error: err.message || 'Plugin install failed.' });
        } finally {
          if (!res.writableEnded) res.end();
        }
      })
      .catch((err) => {
        if (!res.writableEnded) {
          sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Install request failed.' });
        }
      });
    return;
  }

  if (req.method === 'GET' && urlPath === '/api/mcp/stream') {
    const reqUrl = new URL(req.url || '/', 'http://localhost');
    const token = String(reqUrl.searchParams.get('token') || '').trim();
    if (!token) {
      sendJson(res, 401, { ok: false, error: 'Missing token query parameter.' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    mcpClients.set(res, { token, connectedAt: Date.now() });
    res.write(`data: ${JSON.stringify({ type: 'connected', ts: Date.now() })}\n\n`);
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n');
    }, 25000);
    req.on('close', () => {
      clearInterval(heartbeat);
      mcpClients.delete(res);
    });
    return;
  }

  if (req.method === 'GET' && urlPath === '/api/mcp/info') {
    const mcpServerPath = path.join(process.env.TAKARIR_RESOURCES_DIR || __dirname, 'mcp-server.js');
    sendJson(res, 200, {
      ok: true,
      mcpServerPath,
      exists: fs.existsSync(mcpServerPath),
      nodeExecPath: process.execPath,
    });
    return;
  }

  if (req.method === 'GET' && urlPath === '/api/mcp/session') {
    const reqUrl = new URL(req.url || '/', 'http://localhost');
    const token = String(reqUrl.searchParams.get('token') || req.headers['x-mcp-token'] || '').trim();
    if (!token) {
      sendJson(res, 200, { ok: true, active: false, tabs: 0 });
      return;
    }
    const tabs = getActiveMcpTabs(token);
    sendJson(res, 200, { ok: true, active: tabs > 0, tabs });
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/mcp/event') {
    readJsonBody(req, 30 * 1024 * 1024)
      .then((body) => {
        const token = String(req.headers['x-mcp-token'] || body?.token || '').trim();
        if (!token) {
          sendJson(res, 401, { ok: false, error: 'Missing x-mcp-token header.' });
          return;
        }
        if (typeof body?.videoPath === 'string' && body.videoPath.trim()) {
          registerAllowedMcpMedia(token, body.videoPath);
        }
        const payload = JSON.stringify({
          type: 'mcp-event',
          tool: body?.tool || '',
          summary: body?.summary || '',
          assPath: body?.assPath || '',
          edits: Array.isArray(body?.edits) ? body.edits : undefined,
          op: body?.op && typeof body.op === 'object' ? body.op : undefined,
          assContent: body?.assContent || undefined,
          videoUrl: typeof body?.videoUrl === 'string' && body.videoUrl.trim() ? body.videoUrl : undefined,
          videoName: typeof body?.videoName === 'string' && body.videoName.trim() ? body.videoName : undefined,
          keyframesSec: Array.isArray(body?.keyframesSec) ? body.keyframesSec : undefined,
          keyframesTxt: typeof body?.keyframesTxt === 'string' ? body.keyframesTxt : undefined,
          keyframesFps: typeof body?.keyframesFps === 'number' && Number.isFinite(body.keyframesFps) ? body.keyframesFps : undefined,
          seekTimeSec: typeof body?.seekTimeSec === 'number' && Number.isFinite(body.seekTimeSec) ? body.seekTimeSec : undefined,
          selectLineIndex: typeof body?.selectLineIndex === 'number' && Number.isInteger(body.selectLineIndex) ? body.selectLineIndex : undefined,
          ts: Date.now(),
        });
        let delivered = 0;
        for (const [clientRes, meta] of mcpClients.entries()) {
          if (meta.token === token && !clientRes.writableEnded) {
            clientRes.write(`data: ${payload}\n\n`);
            delivered++;
          }
        }
        sendJson(res, 200, { ok: true, delivered });
      })
      .catch((err) => sendJson(res, 500, { ok: false, error: err.message || 'MCP event broadcast failed.' }));
    return;
  }

  if (req.method === 'GET' && urlPath === '/api/mcp/media') {
    const reqUrl = new URL(req.url || '/', 'http://localhost');
    const token = String(reqUrl.searchParams.get('token') || '').trim();
    const rawPath = String(reqUrl.searchParams.get('path') || '').trim();
    if (!token || getActiveMcpTabs(token) <= 0) {
      sendJson(res, 401, { ok: false, error: 'Active MCP session required.' });
      return;
    }
    const resolved = path.resolve(rawPath);
    if (!isAllowedMcpMedia(token, resolved) || !fs.existsSync(resolved)) {
      sendJson(res, 403, { ok: false, error: 'Media file not authorized or not found.' });
      return;
    }
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      sendJson(res, 400, { ok: false, error: 'Not a file.' });
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    const mimeMap = {
      '.mp4': 'video/mp4',
      '.m4v': 'video/mp4',
      '.webm': 'video/webm',
      '.mkv': 'video/x-matroska',
      '.mov': 'video/quicktime',
      '.avi': 'video/x-msvideo',
      '.mp3': 'audio/mpeg',
      '.wav': 'audio/wav',
      '.flac': 'audio/flac',
    };
    const contentType = mimeMap[ext] || 'application/octet-stream';
    const total = stat.size;
    const range = req.headers.range;
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', contentType);
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
      if (!m) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        res.end();
        return;
      }
      const start = m[1] ? parseInt(m[1], 10) : 0;
      const end = m[2] ? Math.min(parseInt(m[2], 10), total - 1) : total - 1;
      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': end - start + 1,
      });
      fs.createReadStream(resolved, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { 'Content-Length': total });
      fs.createReadStream(resolved).pipe(res);
    }
    return;
  }

  if (req.method === 'GET' && urlPath === '/api/mkv/status') {
    sendJson(res, 200, getMkvStatus());
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/mkv/browse-folder') {
    readJsonBody(req)
      .then((body) => {
        const result = pickLocalFolder(body?.title || 'Select folder');
        const files = result.path ? listFontFilesInDir(result.path) : [];
        sendJson(res, result.ok ? 200 : 500, { ...result, fontCount: files.length, fontFiles: files.map((f) => path.basename(f)) });
      })
      .catch((err) => sendJson(res, 500, { ok: false, error: err.message || 'Folder picker failed.' }));
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/mkv/inspect') {
    readJsonBody(req)
      .then((body) => {
        sendJson(res, 200, inspectMkv(body?.filePath || ''));
      })
      .catch((err) => sendJson(res, 500, { ok: false, error: err.message || 'MKV inspect failed.' }));
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/mkv/mux') {
    readJsonBody(req, 80 * 1024 * 1024)
      .then((body) => {
        sendJson(res, 200, muxMkv(body || {}));
      })
      .catch((err) => sendJson(res, 500, { ok: false, error: err.message || 'MKV mux failed.' }));
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/mkv/find-system-fonts') {
    readJsonBody(req)
      .then((body) => {
        sendJson(res, 200, findSystemFonts(body?.fontNames || []));
      })
      .catch((err) => sendJson(res, 500, { ok: false, error: err.message || 'System font scan failed.' }));
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/mkv/read-font') {
    readJsonBody(req)
      .then((body) => {
        const filePath = path.resolve(String(body?.filePath || '').trim());
        const ext = path.extname(filePath).toLowerCase();
        if (!['.ttf', '.otf', '.ttc', '.woff', '.woff2'].includes(ext)) {
          throw new Error('Only .ttf, .otf, .ttc, .woff, .woff2 font files are supported.');
        }
        if (!fs.existsSync(filePath)) throw new Error(`Font file not found: ${filePath}`);
        const stat = fs.statSync(filePath);
        if (stat.size > 30 * 1024 * 1024) throw new Error('Font file too large (max 30 MB).');
        const mimeType = ext === '.otf' ? 'font/otf' : ext === '.woff' ? 'font/woff' : ext === '.woff2' ? 'font/woff2' : 'font/ttf';
        const dataBase64 = fs.readFileSync(filePath).toString('base64');
        sendJson(res, 200, { ok: true, filename: path.basename(filePath), mimeType, dataBase64 });
      })
      .catch((err) => sendJson(res, 500, { ok: false, error: err.message || 'Could not read font file.' }));
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/mkv/demux') {
    readJsonBody(req)
      .then((body) => {
        sendJson(res, 200, demuxMkv(body || {}));
      })
      .catch((err) => sendJson(res, 500, { ok: false, error: err.message || 'MKV demux failed.' }));
    return;
  }

  if (req.method === 'GET' && urlPath === '/api/realesrgan/status') {
    sendJson(res, 200, getRealEsrganStatus());
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/realesrgan/install') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    const emit = (payload) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };
    const children = new Set();
    req.on('close', () => {
      for (const ch of Array.from(children)) {
        try { if (!ch.killed && ch.exitCode === null) ch.kill('SIGTERM'); } catch {}
      }
    });
    installRealEsrgan(emit, (child) => {
      activeCliChildren.add(child);
      children.add(child);
      const untrack = () => { activeCliChildren.delete(child); children.delete(child); };
      child.once('exit', untrack);
      child.once('close', untrack);
      child.once('error', untrack);
    })
      .then((status) => emit({ type: 'done', status }))
      .catch((err) => emit({ type: 'error', error: err.message || 'Real-ESRGAN install failed.' }))
      .finally(() => { if (!res.writableEnded) res.end(); });
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/realesrgan/frame') {
    readJsonBody(req)
      .then((body) => {
        const result = previewRealEsrganFrame({
          sourcePath: body?.sourcePath || '',
          timeSec: Number(body?.timeSec) || 0,
          scale: Number(body?.scale) === 4 ? 4 : 2,
          model: body?.model || 'realesr-animevideov3',
        });
        sendJson(res, 200, result);
      })
      .catch((err) => {
        sendJson(res, 500, { ok: false, error: err.message || 'Real-ESRGAN frame preview failed.' });
      });
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/realesrgan/retry-encode') {
    readJsonBody(req, 50 * 1024 * 1024)
      .then(async (body) => {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        const emit = (payload) => {
          if (!res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`);
        };
        const children = new Set();
        req.on('close', () => {
          for (const ch of Array.from(children)) {
            try { if (!ch.killed && ch.exitCode === null) ch.kill('SIGTERM'); } catch {}
          }
        });
        try {
          const done = await retryRealEsrganEncode(body || {}, emit, (child) => {
            activeCliChildren.add(child);
            children.add(child);
            const untrack = () => { activeCliChildren.delete(child); children.delete(child); };
            child.once('exit', untrack);
            child.once('close', untrack);
            child.once('error', untrack);
          });
          emit({ type: 'done', ...done });
        } catch (err) {
          emit({ type: 'error', error: err.message || 'Retry encode failed.' });
        } finally {
          if (!res.writableEnded) res.end();
        }
      })
      .catch((err) => {
        if (!res.writableEnded) {
          sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Retry encode request failed.' });
        }
      });
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/realesrgan/upscale') {
    readJsonBody(req, 50 * 1024 * 1024)
      .then(async (body) => {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        const emit = (payload) => {
          if (!res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`);
        };
        const children = new Set();
        req.on('close', () => {
          for (const ch of Array.from(children)) {
            try { if (!ch.killed && ch.exitCode === null) ch.kill('SIGTERM'); } catch {}
          }
        });
        try {
          const done = await runRealEsrganUpscale(body || {}, emit, (child) => {
            activeCliChildren.add(child);
            children.add(child);
            const untrack = () => { activeCliChildren.delete(child); children.delete(child); };
            child.once('exit', untrack);
            child.once('close', untrack);
            child.once('error', untrack);
          });
          emit({ type: 'done', ...done });
        } catch (err) {
          emit({ type: 'error', error: err.message || 'Real-ESRGAN upscale failed.' });
        } finally {
          if (!res.writableEnded) res.end();
        }
      })
      .catch((err) => {
        if (!res.writableEnded) {
          sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Upscale request failed.' });
        }
      });
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/release/encode') {
    readJsonBody(req, 50 * 1024 * 1024)
      .then(async (body) => {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        const emit = (payload) => {
          if (!res.writableEnded) {
            res.write(`data: ${JSON.stringify(payload)}\n\n`);
          }
        };
        const encodeChildren = new Set();
        req.on('close', () => {
          for (const ch of Array.from(encodeChildren)) {
            try { if (!ch.killed && ch.exitCode === null) ch.kill('SIGTERM'); } catch {}
          }
        });
        try {
          const done = await runReleaseEncode(
            body || {},
            emit,
            (child) => {
              activeCliChildren.add(child);
              encodeChildren.add(child);
              const untrack = () => {
                activeCliChildren.delete(child);
                encodeChildren.delete(child);
              };
              child.once('exit', untrack);
              child.once('close', untrack);
              child.once('error', untrack);
            }
          );
          emit({ type: 'done', ...done });
        } catch (err) {
          emit({ type: 'error', error: err.message || 'Encode failed.' });
        } finally {
          if (!res.writableEnded) res.end();
        }
      })
      .catch((err) => {
        if (!res.writableEnded) {
          sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Encode request failed.' });
        }
      });
    return;
  }

  if (req.method === 'GET' && urlPath === '/api/track/status') {
    sendJson(res, 200, getTrackerStatus());
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/track') {
    readJsonBody(req, 250 * 1024 * 1024)
      .then(async (body) => {
        const videoPath = typeof body?.videoPath === 'string' ? body.videoPath.trim() : '';
        const videoBase64 = typeof body?.videoBase64 === 'string' ? body.videoBase64 : '';
        let buffer = null;
        if (videoBase64) {
          const cleanB64 = videoBase64.includes(',') ? videoBase64.split(',')[1] : videoBase64;
          buffer = Buffer.from(cleanB64, 'base64');
        }
        const filename = typeof body?.filename === 'string' ? body.filename : 'video.mp4';
        const ext = path.extname(filename) || '.mp4';
        const result = await trackMotionRegion({
          videoPath,
          buffer,
          ext,
          startSec: Number(body?.startSec) || 0,
          endSec: Number(body?.endSec) || 0,
          box: body?.box,
          boxes: body?.boxes,
          normalized: body?.normalized !== false,
          onTrackChild: (child) => {
            activeCliChildren.add(child);
            const untrack = () => activeCliChildren.delete(child);
            child.once('exit', untrack);
            child.once('close', untrack);
            child.once('error', untrack);
          },
        });
        sendJson(res, 200, result);
      })
      .catch((err) => {
        if (!res.writableEnded) {
          sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Motion tracking failed.' });
        }
      });
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/keyframes') {
    readJsonBody(req, 250 * 1024 * 1024)
      .then(async (body) => {
        const videoPath = typeof body?.videoPath === 'string' ? body.videoPath.trim() : '';
        const videoBase64 = typeof body?.videoBase64 === 'string' ? body.videoBase64 : '';
        let buffer = null;
        if (videoBase64) {
          const cleanB64 = videoBase64.includes(',') ? videoBase64.split(',')[1] : videoBase64;
          buffer = Buffer.from(cleanB64, 'base64');
        }
        const filename = typeof body?.filename === 'string' ? body.filename : 'video.mp4';
        const ext = path.extname(filename) || '.mp4';
        const result = await generateKeyframes({
          videoPath,
          buffer,
          ext,
          threshold: body?.threshold,
          onTrackChild: (child) => {
            activeCliChildren.add(child);
            const untrack = () => activeCliChildren.delete(child);
            child.once('exit', untrack);
            child.once('close', untrack);
            child.once('error', untrack);
          },
        });
        sendJson(res, 200, result);
      })
      .catch((err) => {
        if (!res.writableEnded) {
          sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Keyframe generation failed.' });
        }
      });
    return;
  }

  if (req.method === 'GET' && urlPath === '/api/whisper/status') {
    try {
      sendJson(res, 200, getWhisperStatus());
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message || 'Failed to check Whisper status' });
    }
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/whisper/download') {
    readJsonBody(req, 1024 * 64)
      .then((body) => {
        const modelId = typeof body?.model === 'string' ? body.model.trim() : '';
        if (!modelId) {
          sendJson(res, 400, { error: 'Missing "model" field.' });
          return;
        }
        const download = startModelDownload(modelId);
        sendJson(res, 202, { ok: true, download });
      })
      .catch((err) => {
        sendJson(res, err.statusCode || 400, { error: err.message || 'Failed to start download' });
      });
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/transcribe') {
    readJsonBody(req, 60 * 1024 * 1024)
      .then(async (body) => {
        const audioBase64 = typeof body?.audioBase64 === 'string' ? body.audioBase64 : '';
        if (!audioBase64) {
          sendJson(res, 400, { error: 'Missing "audioBase64" field.' });
          return;
        }
        const base64Clean = audioBase64.includes(',') ? audioBase64.split(',')[1] : audioBase64;
        const buffer = Buffer.from(base64Clean, 'base64');
        const filename = typeof body?.filename === 'string' ? body.filename : 'audio.mp3';
        const ext = path.extname(filename) || '.mp3';
        const result = await transcribeAudioBuffer({
          buffer,
          ext,
          model: typeof body?.model === 'string' ? body.model : 'large-v3-turbo',
          language: typeof body?.language === 'string' ? body.language : 'auto',
          prompt: typeof body?.prompt === 'string' ? body.prompt : '',
        });
        sendJson(res, 200, result);
      })
      .catch((err) => {
        sendJson(res, err.statusCode || 500, { error: err.message || 'Local transcription failed' });
      });
    return;
  }

  if (req.method === 'GET' && urlPath === '/api/anime-context') {
    const parsedUrl = new URL(req.url || '/', `http://localhost:${PORT}`);
    const q = (parsedUrl.searchParams.get('q') || '').trim();
    if (!q) {
      sendJson(res, 400, { ok: false, error: 'Missing "q" anime title query parameter.' });
      return;
    }
    fetchAnimeContext(q)
      .then((data) => sendJson(res, 200, data))
      .catch((err) => sendJson(res, 502, { ok: false, error: err.message || 'Anime context lookup failed.' }));
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/edit-lines') {
    readJsonBody(req, 60 * 1024 * 1024)
      .then(async (body) => {
        if (!Array.isArray(body?.lines) || body.lines.length === 0) {
          sendJson(res, 400, { ok: false, error: 'Missing or empty "lines" array.' });
          return;
        }
        const abortController = new AbortController();
        const onDisconnect = () => {
          if (!res.writableFinished && !abortController.signal.aborted) {
            abortController.abort();
          }
        };
        req.on('aborted', onDisconnect);
        res.on('close', onDisconnect);

        const result = await editLines(body.lines, {
          provider: typeof body.provider === 'string' && body.provider.trim() ? body.provider.trim() : 'auto',
          model: typeof body.model === 'string' ? body.model.trim() : '',
          stylePreset: typeof body.stylePreset === 'string' ? body.stylePreset.trim() : 'natural-anime',
          strictEyd: body.strictEyd !== false,
          generateVariants: Boolean(body.generateVariants),
          animeTitle: typeof body.animeTitle === 'string' ? body.animeTitle.trim() : '',
          animeContext: typeof body.animeContext === 'string' ? body.animeContext.trim() : '',
          glossary: typeof body.glossary === 'string' ? body.glossary : '',
          audioBase64: typeof body.audioBase64 === 'string' ? body.audioBase64 : '',
          audioMimeType: typeof body.audioMimeType === 'string' ? body.audioMimeType : 'audio/mpeg',
          signal: abortController.signal,
        });
        sendJson(res, 200, result);
      })
      .catch((err) => {
        if (!res.writableEnded) {
          sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Indonesian editor failed.' });
        }
      });
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/edit-lines-stream') {
    readJsonBody(req, 60 * 1024 * 1024)
      .then(async (body) => {
        if (!Array.isArray(body?.lines) || body.lines.length === 0) {
          sendJson(res, 400, { ok: false, error: 'Missing or empty "lines" array.' });
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        if (typeof res.flushHeaders === 'function') res.flushHeaders();

        const abortController = new AbortController();
        const onDisconnect = () => {
          if (!res.writableFinished && !abortController.signal.aborted) {
            abortController.abort();
          }
        };
        req.on('aborted', onDisconnect);
        res.on('close', onDisconnect);

        const sendEvent = (event, data) => {
          if (abortController.signal.aborted || res.writableEnded) return;
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };

        try {
          const result = await editLines(body.lines, {
            provider: typeof body.provider === 'string' && body.provider.trim() ? body.provider.trim() : 'auto',
            model: typeof body.model === 'string' ? body.model.trim() : '',
            stylePreset: typeof body.stylePreset === 'string' ? body.stylePreset.trim() : 'natural-anime',
            strictEyd: body.strictEyd !== false,
            generateVariants: Boolean(body.generateVariants),
            animeTitle: typeof body.animeTitle === 'string' ? body.animeTitle.trim() : '',
            animeContext: typeof body.animeContext === 'string' ? body.animeContext.trim() : '',
            glossary: typeof body.glossary === 'string' ? body.glossary : '',
            audioBase64: typeof body.audioBase64 === 'string' ? body.audioBase64 : '',
            audioMimeType: typeof body.audioMimeType === 'string' ? body.audioMimeType : 'audio/mpeg',
            signal: abortController.signal,
            onProgress: (info) => sendEvent('progress', info),
          });
          sendEvent('complete', result);
        } catch (err) {
          if (!abortController.signal.aborted) {
            sendEvent('error', { message: err.message || 'Indonesian editor failed.' });
          }
        } finally {
          if (!res.writableEnded) res.end();
        }
      })
      .catch((err) => {
        if (!res.writableEnded) {
          sendJson(res, err.statusCode || 400, { ok: false, error: err.message || 'Invalid request body.' });
        }
      });
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/recheck-line-audio') {
    readJsonBody(req, 20 * 1024 * 1024)
      .then(async (body) => {
        if (!body?.audioBase64) {
          sendJson(res, 400, { ok: false, error: 'Missing "audioBase64" clip data.' });
          return;
        }
        const abortController = new AbortController();
        const onDisconnect = () => {
          if (!res.writableFinished && !abortController.signal.aborted) {
            abortController.abort();
          }
        };
        req.on('aborted', onDisconnect);
        res.on('close', onDisconnect);

        const result = await recheckLineWithAudio({
          audioBase64: String(body.audioBase64),
          audioMimeType: typeof body.audioMimeType === 'string' ? body.audioMimeType : 'audio/mpeg',
          text: typeof body.text === 'string' ? body.text : '',
          source: typeof body.source === 'string' ? body.source : '',
          animeTitle: typeof body.animeTitle === 'string' ? body.animeTitle.trim() : '',
          animeContext: typeof body.animeContext === 'string' ? body.animeContext.trim() : '',
          glossary: typeof body.glossary === 'string' ? body.glossary : '',
          provider: typeof body.provider === 'string' && body.provider.trim() ? body.provider.trim() : 'auto',
          model: typeof body.model === 'string' ? body.model.trim() : '',
          stylePreset: typeof body.stylePreset === 'string' ? body.stylePreset.trim() : 'natural-anime',
          strictEyd: body.strictEyd !== false,
          signal: abortController.signal,
        });
        sendJson(res, 200, result);
      })
      .catch((err) => {
        if (!res.writableEnded) {
          sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Audio recheck failed.' });
        }
      });
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/translate-lines') {
    handlePostTranslateLines(req, res);
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/typeset') {
    handlePostTypeset(req, res);
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/parse') {
    handlePostParse(req, res);
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/apply') {
    handlePostApply(req, res);
    return;
  }

  if (req.method === 'POST' && urlPath === '/translate-stream') {
    handleTranslateStream(req, res);
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
});

if (require.main === module) {
  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[takarir-ai] Received ${signal}, stopping active child processes...`);
    cleanupAllChildren('SIGTERM');
    server.close(() => process.exit(0));
    setTimeout(() => {
      cleanupAllChildren('SIGKILL');
      process.exit(0);
    }, 1500).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('exit', () => cleanupAllChildren('SIGKILL'));

  server.listen(PORT, () => {
    console.log(`Takarir AI running at http://localhost:${PORT}`);
  });
}

module.exports = server;
