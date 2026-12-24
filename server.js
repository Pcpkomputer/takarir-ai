const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const { parseAss, extractDialogues, applyTranslations } = require('./assParser');
const { translateAll, translateBatch, detectBackend, PROVIDERS, DEFAULT_BATCH_SIZE } = require('./translator');

const PORT = Number(process.env.PORT) || 3456;
const MAX_BODY_BYTES = 25 * 1024 * 1024; // ~25MB
const PUBLIC_INDEX_PATH = path.join(__dirname, 'public', 'index.html');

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

  if (req.method === 'POST' && urlPath === '/api/translate-lines') {
    handlePostTranslateLines(req, res);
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
  server.listen(PORT, () => {
    console.log(`Takarir AI running at http://localhost:${PORT}`);
  });
}

module.exports = server;
