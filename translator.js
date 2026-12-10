'use strict';

const { spawn, spawnSync } = require('node:child_process');

const DEFAULT_BATCH_SIZE = 70;
const MIN_BATCH_SIZE = 60;
const MAX_BATCH_SIZE = 80;
const MAX_ATTEMPTS = 3;
const DEFAULT_AGY_MODEL = process.env.AGY_MODEL || 'gemini-4-neon-low';
const GEMINI_API_URL =
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent';

/**
 * Check synchronously whether a CLI binary exists on PATH.
 * @param {string} cmd
 * @returns {boolean}
 */
function hasCommand(cmd) {
  const res = spawnSync('which', [cmd], { stdio: 'ignore', timeout: 2000 });
  return res.status === 0;
}

/**
 * Detect available translation backends synchronously.
 * @returns {{ primary: 'agy' | 'gemini-api' | 'none', hasAgy: boolean, hasGeminiKey: boolean, model: string | null }}
 */
function detectBackend() {
  const hasAgy = hasCommand('agy');
  const hasGeminiKey = Boolean(
    process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()
  );

  let primary = 'none';
  if (hasAgy) {
    primary = 'agy';
  } else if (hasGeminiKey) {
    primary = 'gemini-api';
  }

  return {
    primary,
    hasAgy,
    hasGeminiKey,
    model: hasAgy ? DEFAULT_AGY_MODEL : null,
  };
}

/**
 * Create an Error representing an aborted operation.
 * @param {AbortSignal} [signal]
 * @returns {Error}
 */
function createAbortError(signal) {
  if (signal && signal.reason instanceof Error) {
    return signal.reason;
  }
  const err = new Error('Translation aborted');
  err.name = 'AbortError';
  return err;
}

/**
 * Build the translation prompt for a batch of subtitle dialogue items.
 * @param {Array<{ id: number, speaker?: string, text: string }>} batch
 * @returns {string}
 */
function buildPrompt(batch) {
  const payload = batch.map((item) => ({
    id: item.id,
    speaker: item.speaker || '',
    text: item.text,
  }));

  return [
    'You are a professional anime and media subtitle translator.',
    'Translate each item\'s "text" field into natural, idiomatic Indonesian suited for anime/media viewers.',
    '',
    'Strict rules:',
    '1. Respect the "speaker" field for pronoun and honorific consistency (e.g. aku/kau or gue/lo for casual/peers vs saya/Anda for formal/strangers, consistent per character).',
    '2. Preserve exact "id" values, exact item order, and exact array length.',
    '3. Preserve ALL ASS override tags (such as {\\i1}, {\\i0}, {\\b1}, {\\pos(...)}, {\\an8}, etc.), inline {comments}, and \\N line breaks exactly as they appear.',
    '4. Do NOT translate speaker names or add explanations.',
    '5. Output ONLY a raw JSON array of objects with the exact shape: [{"id": number, "text": string}].',
    '6. Do NOT wrap the output in markdown code fences (no ```json or ```) and do NOT include any text before or after the JSON array.',
    '',
    'Input JSON:',
    JSON.stringify(payload),
  ].join('\n');
}

/**
 * Run a CLI command and capture stdout as a string, supporting AbortSignal.
 * @param {string} cmd
 * @param {string[]} args
 * @param {{ signal?: AbortSignal, timeoutMs?: number }} [opts]
 * @returns {Promise<string>}
 */
function runCli(cmd, args, opts = {}) {
  const { signal, timeoutMs = 180000 } = opts;

  if (signal && signal.aborted) {
    return Promise.reject(createAbortError(signal));
  }

  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };

    const onAbort = () => {
      child.kill('SIGTERM');
      finishReject(createAbortError(signal));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finishReject(new Error(`${cmd} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    child.on('error', (err) => {
      finishReject(err);
    });

    child.on('close', (code) => {
      if (code === 0) {
        finishResolve(stdout.trim());
      } else {
        const msg = stderr.trim() || stdout.trim() || `exit code ${code}`;
        finishReject(new Error(`${cmd} failed (${code}): ${msg}`));
      }
    });
  });
}

/**
 * Call `agy` CLI in headless print mode.
 * @param {string} prompt
 * @param {AbortSignal} [signal]
 * @param {string} [model]
 * @returns {Promise<string>}
 */
function callAgy(prompt, signal, model = DEFAULT_AGY_MODEL) {
  return runCli(
    'agy',
    ['--model', model, '-p', prompt, '--output-format', 'text', '--disable-slash-commands'],
    { signal }
  );
}

/**
 * Call `gemini` CLI if installed.
 * @param {string} prompt
 * @param {AbortSignal} [signal]
 * @returns {Promise<string>}
 */
function callGeminiCli(prompt, signal) {
  return runCli('gemini', ['-p', prompt], { signal });
}

/**
 * Call Gemini REST API directly via built-in fetch.
 * @param {string} prompt
 * @param {AbortSignal} [signal]
 * @returns {Promise<string>}
 */
async function callGeminiApi(prompt, signal) {
  const apiKey = process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not set');
  }

  const res = await fetch(
    `${GEMINI_API_URL}?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          responseMimeType: 'application/json',
        },
      }),
      signal,
    }
  );

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Gemini API HTTP ${res.status}: ${errText}`);
  }

  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('Gemini API returned an empty response');
  }
  return text.trim();
}

/**
 * Execute prompt against the selected backend with automatic fallback.
 * @param {string} prompt
 * @param {{ backend?: string, signal?: AbortSignal }} [options]
 * @returns {Promise<string>}
 */
async function invokeBackend(prompt, options = {}) {
  const { backend, signal, model } = options;

  if (signal && signal.aborted) {
    throw createAbortError(signal);
  }

  if (backend === 'gemini-api') {
    return callGeminiApi(prompt, signal);
  }

  if (backend === 'gemini-cli') {
    return callGeminiCli(prompt, signal);
  }

  const errors = [];

  // Primary: agy CLI
  if (!backend || backend === 'agy') {
    if (hasCommand('agy')) {
      try {
        return await callAgy(prompt, signal, model);
      } catch (err) {
        if (err.name === 'AbortError' || signal?.aborted) throw err;
        errors.push(`agy: ${err.message}`);
      }
    } else if (backend === 'agy') {
      errors.push('agy: command not found');
    }
  }

  // Fallback 1: gemini CLI
  if (hasCommand('gemini')) {
    try {
      return await callGeminiCli(prompt, signal);
    } catch (err) {
      if (err.name === 'AbortError' || signal?.aborted) throw err;
      errors.push(`gemini-cli: ${err.message}`);
    }
  }

  // Fallback 2: Gemini REST API via GEMINI_API_KEY
  if (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()) {
    try {
      return await callGeminiApi(prompt, signal);
    } catch (err) {
      if (err.name === 'AbortError' || signal?.aborted) throw err;
      errors.push(`gemini-api: ${err.message}`);
    }
  }

  throw new Error(
    errors.length > 0
      ? `All translation backends failed: ${errors.join(' | ')}`
      : 'No translation backend available (install agy CLI or set GEMINI_API_KEY)'
  );
}

/**
 * Strip accidental markdown code fences and parse JSON array.
 * @param {string} rawText
 * @returns {unknown}
 */
function parseJsonResponse(rawText) {
  let cleaned = String(rawText || '').trim();

  // Strip leading/trailing markdown code fences if present
  const fenceMatch = cleaned.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```\s*$/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }

  try {
    return JSON.parse(cleaned);
  } catch {
    // Fallback: extract substring from first '[' to last ']'
    const start = cleaned.indexOf('[');
    const end = cleaned.lastIndexOf(']');
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error('Model response is not valid JSON');
  }
}

/**
 * Validate parsed translation array against the input batch.
 * @param {unknown} parsed
 * @param {Array<{ id: number, speaker?: string, text: string }>} batch
 * @returns {Array<{ id: number, text: string }>}
 */
function validateBatchResult(parsed, batch) {
  if (!Array.isArray(parsed)) {
    throw new Error('Parsed response is not a JSON array');
  }
  if (parsed.length !== batch.length) {
    throw new Error(
      `Batch length mismatch: expected ${batch.length}, got ${parsed.length}`
    );
  }

  return parsed.map((item, idx) => {
    const expectedId = batch[idx].id;
    if (!item || typeof item !== 'object') {
      throw new Error(`Item at index ${idx} is not an object`);
    }
    if (item.id !== expectedId) {
      throw new Error(
        `ID mismatch at index ${idx}: expected ${expectedId}, got ${item.id}`
      );
    }
    if (typeof item.text !== 'string') {
      throw new Error(`Invalid text at index ${idx} (id ${expectedId})`);
    }
    return { id: item.id, text: item.text };
  });
}

/**
 * Translate a single batch of dialogue items, retrying up to 2 times (3 attempts total).
 * @param {Array<{ id: number, speaker?: string, text: string }>} batch
 * @param {{ backend?: string, signal?: AbortSignal }} [options]
 * @returns {Promise<Array<{ id: number, text: string }>>}
 */
async function translateBatch(batch, options = {}) {
  if (!Array.isArray(batch)) {
    throw new TypeError('batch must be an array');
  }
  if (batch.length === 0) {
    return [];
  }

  const { signal } = options;
  const prompt = buildPrompt(batch);
  let lastError;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (signal && signal.aborted) {
      throw createAbortError(signal);
    }

    try {
      const raw = await invokeBackend(prompt, options);
      const parsed = parseJsonResponse(raw);
      return validateBatchResult(parsed, batch);
    } catch (err) {
      if (err.name === 'AbortError' || signal?.aborted) {
        throw err;
      }
      lastError = err;
    }
  }

  throw new Error(
    `translateBatch failed after ${MAX_ATTEMPTS} attempts: ${lastError?.message || 'Unknown error'}`
  );
}

/**
 * Translate all dialogue items sequentially in chunks of 60-80 lines.
 * @param {Array<{ id: number, speaker?: string, text: string }>} dialogues
 * @param {{ batchSize?: number, backend?: string, onProgress?: Function, signal?: AbortSignal }} [options]
 * @returns {Promise<Array<{ id: number, text: string }>>}
 */
async function translateAll(dialogues, options = {}) {
  if (!Array.isArray(dialogues)) {
    throw new TypeError('dialogues must be an array');
  }

  const totalLines = dialogues.length;
  if (totalLines === 0) {
    return [];
  }

  const {
    batchSize = DEFAULT_BATCH_SIZE,
    backend,
    onProgress,
    signal,
  } = options;

  const requested = Number(batchSize) || DEFAULT_BATCH_SIZE;
  const effectiveBatchSize =
    totalLines < MIN_BATCH_SIZE
      ? totalLines
      : Math.min(MAX_BATCH_SIZE, Math.max(MIN_BATCH_SIZE, requested));

  const batches = [];
  for (let i = 0; i < totalLines; i += effectiveBatchSize) {
    batches.push(dialogues.slice(i, i + effectiveBatchSize));
  }

  const totalBatches = batches.length;
  const allResults = [];

  for (let batchIndex = 0; batchIndex < totalBatches; batchIndex++) {
    if (signal && signal.aborted) {
      throw createAbortError(signal);
    }

    const batch = batches[batchIndex];
    const results = await translateBatch(batch, { backend, signal });
    allResults.push(...results);

    if (typeof onProgress === 'function') {
      onProgress({
        batchIndex,
        totalBatches,
        completedLines: allResults.length,
        totalLines,
        results,
      });
    }
  }

  return allResults;
}

module.exports = {
  DEFAULT_BATCH_SIZE,
  DEFAULT_AGY_MODEL,
  detectBackend,
  translateBatch,
  translateAll,
};
