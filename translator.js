'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const IS_WINDOWS = process.platform === 'win32';
const DEFAULT_BATCH_SIZE = 70;
const MIN_BATCH_SIZE = 60;
const MAX_BATCH_SIZE = 80;
const MAX_ATTEMPTS = 3;
const CONTEXT_WINDOW_SIZE = 8;
const DEFAULT_AGY_MODEL = process.env.AGY_MODEL || 'gemini-4-neon-low';
const PROVIDERS = ['auto', 'agy', 'claude', 'codex', 'gemini', 'gemini-api'];
const GEMINI_API_URL =
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent';

/**
 * Check if a file path exists and is executable (or a regular file on Windows).
 * @param {string} filePath
 * @returns {boolean}
 */
function isExecutable(filePath) {
  try {
    if (IS_WINDOWS) {
      return fs.statSync(filePath).isFile();
    }
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Locate a CLI binary on PATH or in common OS install directories.
 * @param {string} name
 * @returns {string | null}
 */
function findCli(name) {
  const home = os.homedir();

  if (IS_WINDOWS) {
    const res = spawnSync('where', [name], { encoding: 'utf8', timeout: 2000 });
    if (res.status === 0 && res.stdout) {
      const lines = res.stdout
        .trim()
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && isExecutable(l));
      const preferred = lines.find((l) => /\.(exe|cmd)$/i.test(l));
      if (preferred) return preferred;
      if (lines[0]) return lines[0];
    }

    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const winCandidates = [
      path.join(localAppData, 'Programs', name, `${name}.exe`),
      path.join(localAppData, name, `${name}.exe`),
      path.join(appData, 'npm', `${name}.cmd`),
      path.join(home, '.local', 'bin', `${name}.exe`),
      path.join(home, '.local', 'bin', `${name}.cmd`),
    ];

    for (const candidate of winCandidates) {
      if (isExecutable(candidate)) {
        return candidate;
      }
    }

    return null;
  }

  const res = spawnSync('which', [name], { encoding: 'utf8', timeout: 2000 });
  if (res.status === 0 && res.stdout) {
    const first = res.stdout.trim().split(/\r?\n/)[0];
    if (first && isExecutable(first)) {
      return first;
    }
  }

  const candidates = [
    path.join('/opt/homebrew/bin', name),
    path.join('/usr/local/bin', name),
    path.join(home, '.local/bin', name),
    path.join(home, '.npm-global/bin', name),
  ];

  for (const candidate of candidates) {
    if (isExecutable(candidate)) {
      return candidate;
    }
  }

  return null;
}

/**
 * Detect available translation backends synchronously.
 * @returns {{
 *   primary: 'agy' | 'claude' | 'codex' | 'gemini' | 'gemini-api' | 'none',
 *   hasAgy: boolean,
 *   hasClaude: boolean,
 *   hasCodex: boolean,
 *   hasGeminiCli: boolean,
 *   hasGeminiKey: boolean,
 *   clis: { agy: string | null, claude: string | null, codex: string | null, gemini: string | null },
 *   model: string | null
 * }}
 */
function detectBackend() {
  const clis = {
    agy: findCli('agy'),
    claude: findCli('claude'),
    codex: findCli('codex'),
    gemini: findCli('gemini'),
  };

  const hasAgy = Boolean(clis.agy);
  const hasClaude = Boolean(clis.claude);
  const hasCodex = Boolean(clis.codex);
  const hasGeminiCli = Boolean(clis.gemini);
  const hasGeminiKey = Boolean(
    process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()
  );

  let primary = 'none';
  if (hasAgy) {
    primary = 'agy';
  } else if (hasClaude) {
    primary = 'claude';
  } else if (hasCodex) {
    primary = 'codex';
  } else if (hasGeminiCli) {
    primary = 'gemini';
  } else if (hasGeminiKey) {
    primary = 'gemini-api';
  }

  return {
    primary,
    hasAgy,
    hasClaude,
    hasCodex,
    hasGeminiCli,
    hasGeminiKey,
    clis,
    model: hasAgy ? DEFAULT_AGY_MODEL : null,
  };
}

/**
 * Model compatibility helpers (matching aegisub-plugin/takarir-ai.lua).
 */
function isAgyModel(model) {
  const m = String(model || '').trim().toLowerCase();
  return (
    m.startsWith('gemini-4-') ||
    m.startsWith('claude-sonnet-5-') ||
    m.startsWith('claude-opus-5-')
  );
}

function isClaudeModel(model) {
  const m = String(model || '').trim().toLowerCase();
  if (!m || isAgyModel(m)) return false;
  return m === 'haiku' || m === 'sonnet' || m === 'opus' || m.startsWith('claude-');
}

function isCodexModel(model) {
  const m = String(model || '').trim().toLowerCase();
  return /^gpt-/.test(m) || /^o[134]-/.test(m) || m === 'codex-mini-latest';
}

function isGeminiCliModel(model) {
  const m = String(model || '').trim().toLowerCase();
  return (
    m === 'flash' ||
    m === 'flash-lite' ||
    m === 'pro' ||
    m === 'auto' ||
    (m.startsWith('gemini-') && !m.startsWith('gemini-4-'))
  );
}

/**
 * Normalize a model string or preset label (e.g. "agy: gemini-4-neon-low" -> "gemini-4-neon-low").
 * @param {string} [model]
 * @returns {string}
 */
function resolveModel(model) {
  const trimmed = String(model || '').trim();
  if (!trimmed || trimmed === 'Auto (Provider Default)' || trimmed === 'Custom (use box below)') {
    return '';
  }
  const colonIdx = trimmed.indexOf(': ');
  if (colonIdx !== -1) {
    return trimmed.slice(colonIdx + 2).trim();
  }
  return trimmed;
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
 * @param {{ context?: Array<{ speaker?: string, original: string, translated: string }>, glossary?: string }} [options]
 * @returns {string}
 */
function buildPrompt(batch, options = {}) {
  const { context = [], glossary = '', targetLang = 'Indonesian' } = options;
  const lang = String(targetLang || 'Indonesian').trim() || 'Indonesian';
  const isIndonesian = lang.toLowerCase() === 'indonesian';

  const payload = batch.map((item) => ({
    id: item.id,
    speaker: item.speaker || '',
    text: item.text,
  }));

  const parts = [
    'You are a professional anime and media subtitle translator.',
    `Translate each item's "text" field into natural, idiomatic ${lang} suited for anime/media viewers.`,
    '',
    'Strict rules:',
    isIndonesian
      ? '1. Respect the "speaker" field for pronoun and honorific consistency (e.g. aku/kau or gue/lo for casual/peers vs saya/Anda for formal/strangers, consistent per character).'
      : '1. Respect the "speaker" field for tone, register, and pronoun consistency per character.',
    '2. Preserve exact "id" values, exact item order, and exact array length.',
    '3. Preserve ALL ASS override tags (such as {\\i1}, {\\i0}, {\\b1}, {\\pos(...)}, {\\an8}, etc.), inline {comments}, and \\N line breaks exactly as they appear.',
    '4. Do NOT translate speaker names or add explanations.',
    '5. Output ONLY a raw JSON array of objects with the exact shape: [{"id": number, "text": string}].',
    '6. Do NOT wrap the output in markdown code fences (no ```json or ```) and do NOT include any text before or after the JSON array.',
  ];

  const cleanGlossary = String(glossary || '').trim();
  if (cleanGlossary) {
    parts.push(
      '',
      'Glossary / Character Notes (follow these terms, pronouns, and character notes consistently):',
      cleanGlossary
    );
  }

  if (Array.isArray(context) && context.length > 0) {
    parts.push(
      '',
      'Previous Context (READ-ONLY reference from the preceding lines for pronoun/honorific/term consistency — do NOT include these context items in your output JSON array):',
      JSON.stringify(context)
    );
  }

  parts.push('', 'Input JSON:', JSON.stringify(payload));

  return parts.join('\n');
}

/**
 * Run a CLI command and capture stdout as a string, supporting AbortSignal and optional stdin.
 * @param {string} cmd
 * @param {string[]} args
 * @param {{ signal?: AbortSignal, timeoutMs?: number, stdin?: string }} [opts]
 * @returns {Promise<string>}
 */
function runCli(cmd, args, opts = {}) {
  const { signal, timeoutMs = 180000, stdin } = opts;

  if (signal && signal.aborted) {
    return Promise.reject(createAbortError(signal));
  }

  return new Promise((resolve, reject) => {
    const useStdin = typeof stdin === 'string';
    const child = spawn(cmd, args, {
      stdio: [useStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      shell: IS_WINDOWS && /\.(cmd|bat)$/i.test(cmd),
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

    if (useStdin) {
      child.stdin.end(stdin);
    }
  });
}

/**
 * Single-quote a string for PowerShell.
 * @param {string} str
 * @returns {string}
 */
function psSingleQuote(str) {
  return `'${String(str).replace(/'/g, "''")}'`;
}

/**
 * On Windows, write prompt to a temp UTF-8 file and invoke CLI via PowerShell
 * to avoid cmd.exe's 8,191-char limit and quoting issues.
 * @param {string} cliPath
 * @param {string} prompt
 * @param {Array<string | symbol>} argTemplate - Use PROMPT_PLACEHOLDER for $prompt
 * @param {AbortSignal} [signal]
 * @returns {Promise<string>}
 */
const PROMPT_PLACEHOLDER = Symbol('prompt');

async function runWindowsPsWithPrompt(cliPath, prompt, argTemplate, signal) {
  const tmpFile = path.join(
    os.tmpdir(),
    `takarir-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`
  );
  fs.writeFileSync(tmpFile, prompt, 'utf8');

  try {
    const psArgs = argTemplate.map((a) =>
      a === PROMPT_PLACEHOLDER ? '$prompt' : psSingleQuote(a)
    );
    const psCmd = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      `$prompt = [System.IO.File]::ReadAllText(${psSingleQuote(tmpFile)}, [System.Text.Encoding]::UTF8)`,
      `& ${psSingleQuote(cliPath)} ${psArgs.join(' ')}`,
    ].join('; ');

    return await runCli(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCmd],
      { signal }
    );
  } finally {
    try {
      fs.rmSync(tmpFile, { force: true });
    } catch {
      // Ignore cleanup failure
    }
  }
}

/**
 * Call `agy` CLI in headless print mode.
 * @param {string} prompt
 * @param {{ model?: string, signal?: AbortSignal }} [options]
 * @returns {Promise<string>}
 */
function callAgy(prompt, options = {}) {
  const { model, signal } = options;
  const m = resolveModel(model);
  const effectiveModel =
    m && !isClaudeModel(m) && !isCodexModel(m) && !isGeminiCliModel(m)
      ? m
      : DEFAULT_AGY_MODEL;
  const bin = findCli('agy') || 'agy';

  if (IS_WINDOWS) {
    return runWindowsPsWithPrompt(
      bin,
      prompt,
      ['--model', effectiveModel, '-p', PROMPT_PLACEHOLDER, '--output-format', 'text', '--disable-slash-commands'],
      signal
    );
  }

  return runCli(
    bin,
    ['--model', effectiveModel, '-p', prompt, '--output-format', 'text', '--disable-slash-commands'],
    { signal }
  );
}

/**
 * Call `claude` CLI in headless print mode.
 * @param {string} prompt
 * @param {{ model?: string, signal?: AbortSignal }} [options]
 * @returns {Promise<string>}
 */
function callClaude(prompt, options = {}) {
  const { model, signal } = options;
  const m = resolveModel(model);
  const bin = findCli('claude') || 'claude';

  if (IS_WINDOWS) {
    const template = ['-p', PROMPT_PLACEHOLDER, '--output-format', 'text', '--tools', '', '--no-session-persistence'];
    if (m && isClaudeModel(m)) {
      template.push('--model', m);
    }
    return runWindowsPsWithPrompt(bin, prompt, template, signal);
  }

  const args = ['-p', prompt, '--output-format', 'text', '--tools', '', '--no-session-persistence'];
  if (m && isClaudeModel(m)) {
    args.push('--model', m);
  }

  return runCli(bin, args, { signal });
}

/**
 * Call `codex` CLI in non-interactive exec mode via stdin.
 * @param {string} prompt
 * @param {{ model?: string, signal?: AbortSignal }} [options]
 * @returns {Promise<string>}
 */
function callCodex(prompt, options = {}) {
  const { model, signal } = options;
  const m = resolveModel(model);
  const bin = findCli('codex') || 'codex';
  const args = ['exec', '--sandbox', 'read-only', '--skip-git-repo-check'];

  if (m && isCodexModel(m)) {
    args.push('-m', m);
  }
  args.push('-');

  return runCli(bin, args, { signal, stdin: prompt });
}

/**
 * Call `gemini` CLI if installed.
 * @param {string} prompt
 * @param {{ model?: string, signal?: AbortSignal }} [options]
 * @returns {Promise<string>}
 */
function callGeminiCli(prompt, options = {}) {
  const { model, signal } = options;
  const m = resolveModel(model);
  const bin = findCli('gemini') || 'gemini';

  if (IS_WINDOWS) {
    const template = ['-p', PROMPT_PLACEHOLDER];
    if (m && isGeminiCliModel(m)) {
      template.push('-m', m);
    }
    return runWindowsPsWithPrompt(bin, prompt, template, signal);
  }

  const args = ['-p', prompt];
  if (m && isGeminiCliModel(m)) {
    args.push('-m', m);
  }

  return runCli(bin, args, { signal });
}

/**
 * Call Gemini REST API directly via built-in fetch.
 * @param {string} prompt
 * @param {{ signal?: AbortSignal } | AbortSignal} [options]
 * @returns {Promise<string>}
 */
async function callGeminiApi(prompt, options = {}) {
  const signal = options && 'aborted' in options ? options : options?.signal;
  const audioBase64 = typeof options?.audioBase64 === 'string' ? options.audioBase64 : '';
  const audioMimeType = typeof options?.audioMimeType === 'string' && options.audioMimeType ? options.audioMimeType : 'audio/mpeg';
  const apiKey = process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not set');
  }

  const parts = [{ text: prompt }];
  if (audioBase64) {
    const cleanB64 = audioBase64.includes(',') ? audioBase64.split(',')[1] : audioBase64;
    parts.push({
      inline_data: {
        mime_type: audioMimeType,
        data: cleanB64,
      },
    });
  }

  const res = await fetch(
    `${GEMINI_API_URL}?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts }],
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
 * Execute prompt against the selected provider with automatic fallback when provider is 'auto'.
 * @param {string} prompt
 * @param {{ provider?: string, backend?: string, model?: string, signal?: AbortSignal }} [options]
 * @returns {Promise<string>}
 */
async function invokeBackend(prompt, options = {}) {
  const { provider: rawProvider, backend, model = DEFAULT_AGY_MODEL, signal } = options;
  const provider = rawProvider || backend || 'auto';

  if (signal && signal.aborted) {
    throw createAbortError(signal);
  }

  if (provider === 'agy') {
    return callAgy(prompt, { model, signal });
  }
  if (provider === 'claude') {
    return callClaude(prompt, { model, signal });
  }
  if (provider === 'codex') {
    return callCodex(prompt, { model, signal });
  }
  if (provider === 'gemini' || provider === 'gemini-cli') {
    return callGeminiCli(prompt, { model, signal });
  }
  if (provider === 'gemini-api') {
    return callGeminiApi(prompt, { signal });
  }

  // Auto mode: try agy -> claude -> codex -> gemini -> gemini-api
  const errors = [];
  const attempts = [
    { name: 'agy', available: () => Boolean(findCli('agy')), fn: () => callAgy(prompt, { model, signal }) },
    { name: 'claude', available: () => Boolean(findCli('claude')), fn: () => callClaude(prompt, { model, signal }) },
    { name: 'codex', available: () => Boolean(findCli('codex')), fn: () => callCodex(prompt, { model, signal }) },
    { name: 'gemini', available: () => Boolean(findCli('gemini')), fn: () => callGeminiCli(prompt, { model, signal }) },
    {
      name: 'gemini-api',
      available: () => Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()),
      fn: () => callGeminiApi(prompt, { signal }),
    },
  ];

  for (const step of attempts) {
    if (!step.available()) continue;
    try {
      return await step.fn();
    } catch (err) {
      if (err.name === 'AbortError' || signal?.aborted) throw err;
      errors.push(`${step.name}: ${err.message}`);
    }
  }

  throw new Error(
    errors.length > 0
      ? `All translation backends failed: ${errors.join(' | ')}`
      : 'No translation backend available (install agy/claude/codex/gemini CLI or set GEMINI_API_KEY)'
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
 * @param {{ provider?: string, backend?: string, model?: string, glossary?: string, context?: Array, signal?: AbortSignal }} [options]
 * @returns {Promise<Array<{ id: number, text: string }>>}
 */
async function translateBatch(batch, options = {}) {
  if (!Array.isArray(batch)) {
    throw new TypeError('batch must be an array');
  }
  if (batch.length === 0) {
    return [];
  }

  const { glossary = '', context = [], targetLang = 'Indonesian', signal } = options;
  const prompt = buildPrompt(batch, { context, glossary, targetLang });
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
 * Translate all dialogue items sequentially in chunks of 60-80 lines,
 * passing a sliding window of the last 8 translated lines as context.
 * @param {Array<{ id: number, speaker?: string, text: string }>} dialogues
 * @param {{ batchSize?: number, provider?: string, backend?: string, model?: string, glossary?: string, onProgress?: Function, signal?: AbortSignal }} [options]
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
    provider = 'auto',
    backend,
    model = DEFAULT_AGY_MODEL,
    glossary = '',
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
  let slidingContext = [];

  for (let batchIndex = 0; batchIndex < totalBatches; batchIndex++) {
    if (signal && signal.aborted) {
      throw createAbortError(signal);
    }

    const batch = batches[batchIndex];
    const results = await translateBatch(batch, {
      provider: provider || backend || 'auto',
      model,
      glossary,
      context: slidingContext,
      signal,
    });
    allResults.push(...results);

    // Keep last 8 translated lines as read-only context for the next batch
    const tailStart = Math.max(0, batch.length - CONTEXT_WINDOW_SIZE);
    slidingContext = batch.slice(tailStart).map((item, idx) => ({
      speaker: item.speaker || '',
      original: item.text,
      translated: results[tailStart + idx].text,
    }));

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
  PROVIDERS,
  detectBackend,
  buildPrompt,
  resolveModel,
  isAgyModel,
  isClaudeModel,
  isCodexModel,
  isGeminiCliModel,
  callAgy,
  callClaude,
  callCodex,
  callGeminiCli,
  callGeminiApi,
  invokeBackend,
  parseJsonResponse,
  translateBatch,
  translateAll,
};
