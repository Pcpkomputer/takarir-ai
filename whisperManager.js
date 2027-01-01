const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');

const MODELS_DIR = path.join(os.homedir(), '.takarir-ai', 'models');
const VAD_MODEL_PATH = path.join(MODELS_DIR, 'ggml-silero-v5.1.2.bin');
const HF_CACHE_DIR = path.join(MODELS_DIR, 'hf-cache');
const RES_ROOT = process.env.TAKARIR_RESOURCES_DIR || __dirname;
const VENV_DIR = path.join(RES_ROOT, '.venv');
const LOCAL_BIN_DIR = path.join(RES_ROOT, 'bin');
const WHISPERX_WORKER = path.join(RES_ROOT, 'whisperx_worker.py');
const WHISPERX_PACKAGES = ['torch', 'transformers', 'huggingface_hub', 'whisperx'];
const VENV_HINT_BYTES = 2200 * 1024 * 1024; // ~2.2 GB estimate for torch + whisperx + deps

const WHISPER_MODELS = [
  {
    id: 'large-v3-turbo',
    label: 'Large v3 Turbo (Recommended)',
    filename: 'ggml-large-v3-turbo.bin',
    sizeHintMB: 1620,
    engine: 'whisper-cpp',
    requiresPython: false,
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin',
    description: 'Near-identical accuracy to Groq whisper-large-v3-turbo, ~4× faster.',
  },
  {
    id: 'large-v3',
    label: 'Large v3 (Max Accuracy)',
    filename: 'ggml-large-v3.bin',
    sizeHintMB: 3095,
    engine: 'whisper-cpp',
    requiresPython: false,
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3.bin',
    description: 'Exact OpenAI whisper-large-v3 weights (same as Groq).',
  },
  {
    id: 'medium',
    label: 'Medium',
    filename: 'ggml-medium.bin',
    sizeHintMB: 1533,
    engine: 'whisper-cpp',
    requiresPython: false,
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-medium.bin',
    description: 'Good balance for older hardware.',
  },
  {
    id: 'small',
    label: 'Small (Fast)',
    filename: 'ggml-small.bin',
    sizeHintMB: 466,
    engine: 'whisper-cpp',
    requiresPython: false,
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin',
    description: 'Lightweight download for quick tests.',
  },
  {
    id: 'anime-whisper-aligned',
    label: 'Anime Whisper + WhisperX (JP)',
    filename: 'anime-whisper-aligned.ready.json',
    sizeHintMB: 4200,
    engine: 'whisperx',
    requiresPython: true,
    asrRepo: 'litagin/anime-whisper',
    alignRepo: 'jonatasgrosman/wav2vec2-large-xlsr-53-japanese',
    description: 'Stage 1 anime-whisper (Japanese) + Stage 2 Wav2Vec2 forced alignment via WhisperX.',
  },
];

let activeDownload = null;
// activeDownload = { modelId, status: 'downloading'|'done'|'error', downloadedBytes, totalBytes, percent, stage?, error }
let pythonCheckCache = { checkedAt: 0, pythonBin: null, whisperxReady: false };

const activeChildren = new Set();

function trackChild(child) {
  if (!child) return child;
  activeChildren.add(child);
  const remove = () => activeChildren.delete(child);
  child.once('exit', remove);
  child.once('close', remove);
  child.once('error', remove);
  return child;
}

function cleanupActiveChildren(signal = 'SIGTERM') {
  if (activeChildren.size === 0) return;
  for (const child of Array.from(activeChildren)) {
    try {
      if (!child.killed && child.exitCode === null) {
        child.kill(signal);
      }
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore already-exited process
      }
    }
    activeChildren.delete(child);
  }
}

function findExecutable(names) {
  const isWin = process.platform === 'win32';
  const searchDirs = [
    LOCAL_BIN_DIR,
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
  ];

  for (const dir of searchDirs) {
    for (const name of names) {
      const candidate = path.join(dir, isWin && !name.endsWith('.exe') ? `${name}.exe` : name);
      if (fs.existsSync(candidate)) return candidate;
    }
  }

  const cmd = isWin ? 'where' : 'which';
  for (const name of names) {
    try {
      const res = spawnSync(cmd, [name], { encoding: 'utf8', timeout: 2500 });
      if (res.status === 0 && res.stdout) {
        const firstLine = res.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
        if (firstLine) return firstLine;
      }
    } catch {
      // continue
    }
  }
  return null;
}

function findPythonExecutable() {
  const isWin = process.platform === 'win32';
  const venvCandidates = isWin
    ? [path.join(RES_ROOT, '.venv', 'Scripts', 'python.exe')]
    : [path.join(RES_ROOT, '.venv', 'bin', 'python3'), path.join(RES_ROOT, '.venv', 'bin', 'python')];

  for (const candidate of venvCandidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return findExecutable(['python3', 'python']);
}

function detectPythonTools() {
  const now = Date.now();
  if (now - pythonCheckCache.checkedAt < 30_000) {
    return { pythonBin: pythonCheckCache.pythonBin, whisperxReady: pythonCheckCache.whisperxReady };
  }
  const pythonBin = findPythonExecutable();
  let whisperxReady = false;
  if (pythonBin && fs.existsSync(WHISPERX_WORKER)) {
    try {
      const check = spawnSync(
        pythonBin,
        ['-c', 'import whisperx, transformers, huggingface_hub, torch'],
        { encoding: 'utf8', timeout: 8000 }
      );
      whisperxReady = check.status === 0;
    } catch {
      whisperxReady = false;
    }
  }
  pythonCheckCache = { checkedAt: now, pythonBin, whisperxReady };
  return { pythonBin, whisperxReady };
}

function detectWhisperTools() {
  const whisperBin = findExecutable(['whisper-cli', 'whisper-cpp', 'main']);
  const ffmpegBin = findExecutable(['ffmpeg']);
  const { pythonBin, whisperxReady } = detectPythonTools();
  return { whisperBin, ffmpegBin, pythonBin, whisperxReady };
}

function ensureModelsDir() {
  fs.mkdirSync(MODELS_DIR, { recursive: true });
}

function getModelDef(modelId) {
  return WHISPER_MODELS.find((m) => m.id === modelId) || null;
}

function getModelPath(modelDef) {
  return path.join(MODELS_DIR, modelDef.filename);
}

function getWhisperStatus() {
  ensureModelsDir();
  const { whisperBin, ffmpegBin, pythonBin, whisperxReady } = detectWhisperTools();
  const models = WHISPER_MODELS.map((m) => {
    const filePath = getModelPath(m);
    let installed = false;
    let sizeBytes = 0;
    try {
      if (fs.existsSync(filePath)) {
        if (m.engine === 'whisperx') {
          const meta = JSON.parse(fs.readFileSync(filePath, 'utf8'));
          installed = true;
          sizeBytes = Number(meta.sizeBytes || 0);
        } else {
          const stat = fs.statSync(filePath);
          if (stat.size > 10 * 1024 * 1024) {
            installed = true;
            sizeBytes = stat.size;
          }
        }
      }
    } catch {
      // ignore
    }
    return {
      id: m.id,
      label: m.label,
      filename: m.filename,
      sizeHintMB: m.sizeHintMB,
      description: m.description,
      engine: m.engine || 'whisper-cpp',
      requiresPython: Boolean(m.requiresPython),
      installed,
      sizeBytes,
    };
  });

  return {
    ok: true,
    platform: process.platform,
    modelsDir: MODELS_DIR,
    whisperBin,
    pythonBin,
    whisperxReady,
    ffmpegBin,
    ready: Boolean((whisperBin || whisperxReady) && ffmpegBin),
    models,
    download: activeDownload,
  };
}

function followDownload(url, destPath, modelId, redirectCount = 0) {
  if (redirectCount > 8) {
    activeDownload = {
      modelId,
      status: 'error',
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 0,
      error: 'Too many redirects while downloading model.',
    };
    return;
  }

  const client = url.startsWith('https:') ? https : http;
  const req = client.get(url, { headers: { 'User-Agent': 'takarir-ai/1.0' } }, (res) => {
    if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
      res.resume();
      const nextUrl = new URL(res.headers.location, url).toString();
      followDownload(nextUrl, destPath, modelId, redirectCount + 1);
      return;
    }

    if (res.statusCode !== 200) {
      res.resume();
      activeDownload = {
        modelId,
        status: 'error',
        downloadedBytes: 0,
        totalBytes: 0,
        percent: 0,
        error: `Download failed with HTTP ${res.statusCode}`,
      };
      return;
    }

    const totalBytes = Number(res.headers['content-length'] || 0);
    const tmpPath = `${destPath}.part`;
    let downloadedBytes = 0;
    const startTs = Date.now();
    let lastLogTs = 0;

    const formatMB = (b) => `${(b / (1024 * 1024)).toFixed(1)} MB`;

    const out = fs.createWriteStream(tmpPath);
    activeDownload = {
      modelId,
      status: 'downloading',
      downloadedBytes: 0,
      totalBytes,
      percent: 0,
      stage: 'whisper.cpp',
      log: totalBytes > 0 ? `0.0 MB / ${formatMB(totalBytes)}` : 'Starting download...',
      error: null,
    };

    res.on('data', (chunk) => {
      downloadedBytes += chunk.length;
      const now = Date.now();
      const elapsedS = Math.max(0.2, (now - startTs) / 1000);
      const speedMbS = (downloadedBytes / (1024 * 1024)) / elapsedS;
      const percent = totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
      const logLine = totalBytes > 0
        ? `${formatMB(downloadedBytes)} / ${formatMB(totalBytes)} · ${speedMbS.toFixed(2)} MB/s · ${Math.floor(elapsedS)}s`
        : `${formatMB(downloadedBytes)} · ${speedMbS.toFixed(2)} MB/s · ${Math.floor(elapsedS)}s`;
      activeDownload = {
        modelId,
        status: 'downloading',
        downloadedBytes,
        totalBytes,
        percent,
        stage: 'whisper.cpp',
        log: logLine,
        error: null,
      };
      if (now - lastLogTs >= 1000) {
        lastLogTs = now;
        console.log(`[${modelId}] ${percent}% (whisper.cpp) — ${logLine}`);
      }
    });

    res.pipe(out);

    out.on('finish', () => {
      out.close(() => {
        try {
          fs.renameSync(tmpPath, destPath);
          const finalTotal = totalBytes || downloadedBytes;
          const doneLog = `Complete (${formatMB(finalTotal)})`;
          activeDownload = {
            modelId,
            status: 'done',
            downloadedBytes,
            totalBytes: finalTotal,
            percent: 100,
            stage: null,
            log: doneLog,
            error: null,
          };
          console.log(`[${modelId}] 100% — ${doneLog}`);
        } catch (err) {
          activeDownload = {
            modelId,
            status: 'error',
            downloadedBytes,
            totalBytes,
            percent: 0,
            stage: null,
            log: null,
            error: err.message || 'Failed to finalize downloaded model file.',
          };
        }
      });
    });

    out.on('error', (err) => {
      try { fs.unlinkSync(tmpPath); } catch {}
      activeDownload = {
        modelId,
        status: 'error',
        downloadedBytes,
        totalBytes,
        percent: 0,
        error: err.message || 'Disk write error while downloading model.',
      };
    });
  });

  req.on('error', (err) => {
    activeDownload = {
      modelId,
      status: 'error',
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 0,
      error: err.message || 'Network error while downloading model.',
    };
  });
}

function getDirSizeBytes(dirPath) {
  let total = 0;
  if (!fs.existsSync(dirPath)) return 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      try {
        if (ent.isSymbolicLink()) continue;
        if (ent.isDirectory()) stack.push(full);
        else if (ent.isFile()) total += fs.statSync(full).size;
      } catch {
        // ignore transient pip/cache files
      }
    }
  }
  return total;
}

function getVenvPythonPath() {
  return process.platform === 'win32'
    ? path.join(VENV_DIR, 'Scripts', 'python.exe')
    : path.join(VENV_DIR, 'bin', 'python');
}

function runWhisperXModelDownload(pythonBin, def, percentMin, percentMax) {
  const markerPath = getModelPath(def);
  const child = trackChild(spawn(
    pythonBin,
    [
      WHISPERX_WORKER,
      'download',
      '--cache-dir', HF_CACHE_DIR,
      '--asr-repo', def.asrRepo,
      '--align-repo', def.alignRepo,
      '--marker', markerPath,
      '--percent-min', String(percentMin),
      '--percent-max', String(percentMax),
    ],
    { windowsHide: true }
  ));

  let stdoutBuf = '';
  let stderrBuf = '';
  let lastLoggedLine = '';

  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() || '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      try {
        const msg = JSON.parse(trimmed);
        if (msg.type === 'progress') {
          const logText = msg.log ? String(msg.log) : null;
          activeDownload = {
            modelId: def.id,
            status: msg.status || 'downloading',
            downloadedBytes: Number(msg.downloadedBytes || 0),
            totalBytes: Number(msg.totalBytes || def.sizeHintMB * 1024 * 1024),
            percent: Number(msg.percent || percentMin),
            stage: msg.stage || null,
            log: logText,
            error: msg.error || null,
          };
          const verboseLine = `[${def.id}] ${activeDownload.percent}% (${activeDownload.stage || 'download'})${logText ? ` — ${logText}` : ''}`;
          if (verboseLine !== lastLoggedLine) {
            lastLoggedLine = verboseLine;
            console.log(verboseLine);
          }
        }
      } catch {
        // ignore non-JSON log lines
      }
    }
  });

  child.stderr.on('data', (chunk) => {
    const s = chunk.toString('utf8');
    stderrBuf += s;
    if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000);
    const trimmed = s.trim();
    if (trimmed) {
      console.log(`[whisperx] ${trimmed.split(/\r?\n/).pop()}`);
    }
  });

  child.on('error', (err) => {
    activeDownload = {
      modelId: def.id,
      status: 'error',
      downloadedBytes: 0,
      totalBytes: def.sizeHintMB * 1024 * 1024,
      percent: 0,
      stage: null,
      error: err.message || 'Failed to launch Python downloader.',
    };
  });

  child.on('close', (code) => {
    if (code === 0) {
      activeDownload = {
        ...activeDownload,
        modelId: def.id,
        status: 'done',
        percent: 100,
        stage: null,
        error: null,
      };
    } else if (!activeDownload || activeDownload.status !== 'error') {
      activeDownload = {
        modelId: def.id,
        status: 'error',
        downloadedBytes: 0,
        totalBytes: def.sizeHintMB * 1024 * 1024,
        percent: 0,
        stage: null,
        error: stderrBuf.trim().split(/\r?\n/).pop() || `Python downloader exited with code ${code}`,
      };
    }
  });
}

function installPythonEnvThenDownload(def, basePythonBin) {
  const uvBin = findExecutable(['uv']);
  const venvPython = getVenvPythonPath();
  const baseVenvBytes = getDirSizeBytes(VENV_DIR);
  const modelHintBytes = def.sizeHintMB * 1024 * 1024;
  const combinedTotalBytes = VENV_HINT_BYTES + modelHintBytes;

  activeDownload = {
    modelId: def.id,
    status: 'downloading',
    downloadedBytes: 0,
    totalBytes: combinedTotalBytes,
    percent: 1,
    stage: '0/2 Setting up Python',
    error: null,
  };

  let sizePollTimer = null;
  let stopped = false;
  let currentPkgLabel = '';
  let lastLogLine = '';

  const startVenvPoll = () => {
    if (sizePollTimer) return;
    sizePollTimer = setInterval(() => {
      if (stopped) return;
      const curBytes = getDirSizeBytes(VENV_DIR);
      const delta = Math.max(0, curBytes - baseVenvBytes);
      // Map venv growth smoothly into 2%..44% of the overall bar
      const frac = Math.min(1, delta / VENV_HINT_BYTES);
      const pct = Math.min(44, Math.max(2, Math.round(2 + frac * 42)));
      const mbDone = (delta / (1024 * 1024)).toFixed(0);
      const mbTotal = (VENV_HINT_BYTES / (1024 * 1024)).toFixed(0);
      const logLine = `${mbDone} / ${mbTotal} MB${currentPkgLabel ? ` · ${currentPkgLabel}` : ''}`;
      activeDownload = {
        modelId: def.id,
        status: 'downloading',
        downloadedBytes: delta,
        totalBytes: combinedTotalBytes,
        percent: pct,
        stage: currentPkgLabel ? `0/2 Installing ${currentPkgLabel}` : '0/2 Installing WhisperX',
        log: logLine,
        error: null,
      };
      const verboseLine = `[${def.id}] ${pct}% (${activeDownload.stage}) — ${logLine}`;
      if (verboseLine !== lastLogLine) {
        lastLogLine = verboseLine;
        console.log(verboseLine);
      }
    }, 1000);
  };

  const stopVenvPoll = () => {
    stopped = true;
    if (sizePollTimer) {
      clearInterval(sizePollTimer);
      sizePollTimer = null;
    }
  };

  const fail = (message) => {
    stopVenvPoll();
    activeDownload = {
      modelId: def.id,
      status: 'error',
      downloadedBytes: 0,
      totalBytes: combinedTotalBytes,
      percent: 0,
      stage: null,
      error: message,
    };
  };

  const runInstallStep = () => {
    startVenvPoll();
    const targetPython = fs.existsSync(venvPython) ? venvPython : basePythonBin;
    const cmd = uvBin || targetPython;
    const args = uvBin
      ? ['pip', 'install', '--python', venvPython, ...WHISPERX_PACKAGES]
      : ['-m', 'pip', 'install', '--progress-bar', 'off', ...WHISPERX_PACKAGES];

    const child = trackChild(spawn(cmd, args, { windowsHide: true }));
    let stderrBuf = '';

    const parsePkgHint = (text) => {
      const m = text.match(/(?:Downloading|Collecting|Installing)\s+([A-Za-z0-9_.-]+)/);
      if (m && m[1]) currentPkgLabel = m[1].slice(0, 24);
    };

    child.stdout.on('data', (d) => parsePkgHint(d.toString('utf8')));
    child.stderr.on('data', (d) => {
      const s = d.toString('utf8');
      parsePkgHint(s);
      stderrBuf += s;
      if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000);
    });

    child.on('error', (err) => fail(err.message || 'Failed to install Python packages.'));
    child.on('close', (code) => {
      stopVenvPoll();
      if (code !== 0) {
        fail(stderrBuf.trim().split(/\r?\n/).pop() || `Package install exited with code ${code}`);
        return;
      }
      // Refresh Python readiness cache so status endpoint sees whisperxReady: true
      pythonCheckCache = { checkedAt: 0, pythonBin: null, whisperxReady: false };
      activeDownload = {
        modelId: def.id,
        status: 'downloading',
        downloadedBytes: VENV_HINT_BYTES,
        totalBytes: combinedTotalBytes,
        percent: 45,
        stage: '1/2 anime-whisper',
        error: null,
      };
      runWhisperXModelDownload(venvPython, def, 45, 100);
    });
  };

  if (fs.existsSync(venvPython)) {
    runInstallStep();
    return;
  }

  const venvCmd = uvBin || basePythonBin;
  const venvArgs = uvBin ? ['venv', VENV_DIR, '--python', '3.11'] : ['-m', 'venv', VENV_DIR];
  const venvChild = trackChild(spawn(venvCmd, venvArgs, { windowsHide: true }));
  let venvErr = '';
  venvChild.stderr.on('data', (d) => {
    venvErr += d.toString('utf8');
    if (venvErr.length > 2000) venvErr = venvErr.slice(-2000);
  });
  venvChild.on('error', (err) => fail(err.message || 'Failed to create Python virtual environment.'));
  venvChild.on('close', (code) => {
    if (code !== 0) {
      fail(venvErr.trim().split(/\r?\n/).pop() || `Failed to create .venv (exit ${code})`);
      return;
    }
    runInstallStep();
  });
}

function startWhisperXDownload(def) {
  const { pythonBin, whisperxReady } = detectPythonTools();
  const uvBin = findExecutable(['uv']);

  if (!whisperxReady) {
    if (!pythonBin && !uvBin) {
      throw new Error('Neither Python 3 nor uv found. Install Python 3.10+ (python.org) or uv (astral.sh/uv), then click Download again.');
    }
    activeDownload = {
      modelId: def.id,
      status: 'downloading',
      downloadedBytes: 0,
      totalBytes: VENV_HINT_BYTES + def.sizeHintMB * 1024 * 1024,
      percent: 1,
      stage: '0/2 Setting up Python',
      error: null,
    };
    installPythonEnvThenDownload(def, pythonBin);
    return activeDownload;
  }

  activeDownload = {
    modelId: def.id,
    status: 'downloading',
    downloadedBytes: 0,
    totalBytes: def.sizeHintMB * 1024 * 1024,
    percent: 0,
    stage: '1/2 anime-whisper',
    error: null,
  };
  runWhisperXModelDownload(pythonBin, def, 0, 100);
  return activeDownload;
}

function startModelDownload(modelId) {
  const def = getModelDef(modelId);
  if (!def) {
    throw new Error(`Unknown Whisper model: ${modelId}`);
  }
  if (activeDownload && activeDownload.status === 'downloading') {
    throw new Error(`Already downloading "${activeDownload.modelId}".`);
  }
  ensureModelsDir();
  if (def.engine === 'whisperx') {
    return startWhisperXDownload(def);
  }
  const destPath = getModelPath(def);
  activeDownload = {
    modelId: def.id,
    status: 'downloading',
    downloadedBytes: 0,
    totalBytes: def.sizeHintMB * 1024 * 1024,
    percent: 0,
    stage: null,
    error: null,
  };
  followDownload(def.url, destPath, def.id);
  return activeDownload;
}

function runCommand(bin, args, timeoutMs = 15 * 60 * 1000, hooks = {}) {
  return new Promise((resolve, reject) => {
    const child = trackChild(spawn(bin, args, { windowsHide: true }));
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Command timed out: ${path.basename(bin)}`));
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      const s = d.toString('utf8');
      stdout += s;
      if (typeof hooks.onStdout === 'function') hooks.onStdout(s);
    });
    child.stderr.on('data', (d) => {
      const s = d.toString('utf8');
      stderr += s;
      if (typeof hooks.onStderr === 'function') hooks.onStderr(s);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(stderr.trim() || `${path.basename(bin)} exited with code ${code}`));
    });
  });
}

/**
 * Transcribe an audio Buffer locally with whisper.cpp, returning Groq-compatible JSON:
 * { text, segments: [{ start, end, text }] }
 */
async function transcribeAudioBuffer({ buffer, ext = '.mp3', model = 'large-v3-turbo', language = '', prompt = '', vad = false }) {
  const def = getModelDef(model);
  if (!def) {
    throw new Error(`Unknown Whisper model: ${model}`);
  }

  const { whisperBin, ffmpegBin, pythonBin, whisperxReady } = detectWhisperTools();
  if (!ffmpegBin) {
    throw new Error('ffmpeg not found. Install via "brew install ffmpeg" (macOS) or "winget install Gyan.FFmpeg" (Windows).');
  }

  const modelPath = getModelPath(def);
  if (!fs.existsSync(modelPath)) {
    throw new Error(`Model "${model}" is not downloaded yet. Click Download first.`);
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'takarir-whisper-'));
  const safeExt = ext && ext.startsWith('.') ? ext : '.mp3';
  const inputPath = path.join(tempDir, `input${safeExt}`);
  const wavPath = path.join(tempDir, 'audio16k.wav');
  const outPrefix = path.join(tempDir, 'result');
  const jsonPath = `${outPrefix}.json`;

  try {
    fs.writeFileSync(inputPath, buffer);
    console.log(`[transcribe] Starting model=${def.id} lang=${language || 'auto'} bytes=${buffer.length}`);

    // Convert to 16 kHz mono PCM WAV with gentle speech-band + noise reduction (avoids pumping BGM)
    await runCommand(ffmpegBin, [
      '-y', '-i', inputPath,
      '-af', 'highpass=f=100,lowpass=f=7600,afftdn=nf=-25',
      '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wavPath,
    ]);

    if (def.engine === 'whisperx') {
      if (!pythonBin || !whisperxReady) {
        throw new Error('Python + whisperx not ready. Run: pip install whisperx transformers huggingface_hub torch');
      }
      const t0 = Date.now();
      let stderrBuf = '';
      await runCommand(
        pythonBin,
        [
          WHISPERX_WORKER,
          'transcribe',
          '--input', wavPath,
          '--cache-dir', HF_CACHE_DIR,
          '--asr-repo', def.asrRepo,
          '--align-repo', def.alignRepo,
          '--language', String(language || 'ja').trim() || 'ja',
          '--output', jsonPath,
        ],
        15 * 60 * 1000,
        {
          onStderr: (chunk) => {
            stderrBuf += chunk;
            const lines = stderrBuf.split(/\r?\n/);
            stderrBuf = lines.pop() || '';
            for (const line of lines) {
              if (line.trim()) console.log(line);
            }
          },
          onStdout: (chunk) => {
            const trimmed = chunk.trim();
            if (trimmed) console.log(`[whisperx:out] ${trimmed}`);
          },
        }
      );
      if (stderrBuf.trim()) console.log(stderrBuf.trim());
      if (!fs.existsSync(jsonPath)) {
        throw new Error('whisperx_worker.py completed without producing JSON output.');
      }
      const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      console.log(`[transcribe] Finished model=${def.id} in ${((Date.now() - t0) / 1000).toFixed(1)}s (${(parsed.segments || []).length} segments)`);
      return parsed;
    }

    if (!whisperBin) {
      throw new Error('whisper-cli not found. Install via "brew install whisper-cpp" (macOS) or place whisper-cli.exe in takarir-ai/bin (Windows).');
    }

    const whisperArgs = [
      '-m', modelPath,
      '-f', wavPath,
      '-ojf',
      '-of', outPrefix,
      '--beam-size', '5',
      '--best-of', '5',
      '-mc', '0',
      '--entropy-thold', '2.4',
      '--logprob-thold', '-1.0',
    ];
    const useVad = Boolean(vad) && fs.existsSync(VAD_MODEL_PATH);
    if (useVad) {
      whisperArgs.push(
        '--vad',
        '--vad-model', VAD_MODEL_PATH,
        '-vt', '0.45',
        '-vspd', '200',
        '-vsd', '150',
        '-vp', '80',
      );
    }
    const cleanLang = String(language || '').trim().toLowerCase();
    if (cleanLang && cleanLang !== 'auto') {
      whisperArgs.push('-l', cleanLang);
    } else {
      whisperArgs.push('-l', 'auto');
    }
    const customPrompt = prompt && String(prompt).trim() ? String(prompt).trim().slice(0, 500) : '';
    if (customPrompt) {
      whisperArgs.push('--prompt', customPrompt);
    } else if (cleanLang === 'ja') {
      whisperArgs.push('--prompt', '日本語のアニメのセリフです。句読点を付けて正確に文字起こししてください。');
    }

    await runCommand(whisperBin, whisperArgs);

    if (!fs.existsSync(jsonPath)) {
      throw new Error('whisper-cli completed without producing JSON output.');
    }

    const raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    const entries = Array.isArray(raw.transcription) ? raw.transcription : [];
    const segments = entries
      .map((item) => {
        let startMs = Number(item?.offsets?.from ?? 0);
        let endMs = Number(item?.offsets?.to ?? startMs);
        // Refine coarse segment offsets using token-level timestamps from -ojf when available
        const tokens = Array.isArray(item?.tokens) ? item.tokens : [];
        const speechTokens = tokens.filter((tk) => {
          const t = String(tk?.text || '').trim();
          return t.length > 0 && !t.startsWith('[_');
        });
        if (speechTokens.length > 0) {
          const firstFrom = Number(speechTokens[0]?.offsets?.from);
          const lastTo = Number(speechTokens[speechTokens.length - 1]?.offsets?.to);
          if (Number.isFinite(firstFrom) && Number.isFinite(lastTo) && lastTo > firstFrom) {
            startMs = firstFrom;
            endMs = lastTo;
          }
        }
        const words = speechTokens.map((tk) => ({
          start: Math.round(Number(tk?.offsets?.from ?? startMs)) / 1000,
          end: Math.round(Number(tk?.offsets?.to ?? tk?.offsets?.from ?? endMs)) / 1000,
          text: String(tk?.text || '').trim(),
        })).filter((w) => w.text.length > 0);
        const text = String(item?.text || '').trim();
        return {
          start: Math.round(startMs) / 1000,
          end: Math.round(Math.max(startMs, endMs)) / 1000,
          text,
          ...(words.length > 0 ? { words } : {}),
        };
      })
      .filter((s) => s.text.length > 0);

    return {
      text: segments.map((s) => s.text).join(' '),
      segments,
      vad_used: useVad,
      model: def.id,
      engine: 'whisper.cpp',
    };
  } finally {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
}

module.exports = {
  MODELS_DIR,
  WHISPER_MODELS,
  getWhisperStatus,
  startModelDownload,
  transcribeAudioBuffer,
  cleanupActiveChildren,
};
