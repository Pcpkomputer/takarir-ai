const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');

const MODELS_DIR = path.join(os.homedir(), '.takarir-ai', 'models');
const LOCAL_BIN_DIR = path.join(__dirname, 'bin');

const WHISPER_MODELS = [
  {
    id: 'large-v3-turbo',
    label: 'Large v3 Turbo (Recommended)',
    filename: 'ggml-large-v3-turbo.bin',
    sizeHintMB: 1620,
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin',
    description: 'Near-identical accuracy to Groq whisper-large-v3-turbo, ~4× faster.',
  },
  {
    id: 'large-v3',
    label: 'Large v3 (Max Accuracy)',
    filename: 'ggml-large-v3.bin',
    sizeHintMB: 3095,
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3.bin',
    description: 'Exact OpenAI whisper-large-v3 weights (same as Groq).',
  },
  {
    id: 'medium',
    label: 'Medium',
    filename: 'ggml-medium.bin',
    sizeHintMB: 1533,
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-medium.bin',
    description: 'Good balance for older hardware.',
  },
  {
    id: 'small',
    label: 'Small (Fast)',
    filename: 'ggml-small.bin',
    sizeHintMB: 466,
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin',
    description: 'Lightweight download for quick tests.',
  },
];

let activeDownload = null;
// activeDownload = { modelId, status: 'downloading'|'done'|'error', downloadedBytes, totalBytes, percent, error }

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

function detectWhisperTools() {
  const whisperBin = findExecutable(['whisper-cli', 'whisper-cpp', 'main']);
  const ffmpegBin = findExecutable(['ffmpeg']);
  return { whisperBin, ffmpegBin };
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
  const { whisperBin, ffmpegBin } = detectWhisperTools();
  const models = WHISPER_MODELS.map((m) => {
    const filePath = getModelPath(m);
    let installed = false;
    let sizeBytes = 0;
    try {
      if (fs.existsSync(filePath)) {
        const stat = fs.statSync(filePath);
        if (stat.size > 10 * 1024 * 1024) {
          installed = true;
          sizeBytes = stat.size;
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
      installed,
      sizeBytes,
    };
  });

  return {
    ok: true,
    platform: process.platform,
    modelsDir: MODELS_DIR,
    whisperBin,
    ffmpegBin,
    ready: Boolean(whisperBin && ffmpegBin),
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

    const out = fs.createWriteStream(tmpPath);
    activeDownload = {
      modelId,
      status: 'downloading',
      downloadedBytes: 0,
      totalBytes,
      percent: 0,
      error: null,
    };

    res.on('data', (chunk) => {
      downloadedBytes += chunk.length;
      const percent = totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
      activeDownload = {
        modelId,
        status: 'downloading',
        downloadedBytes,
        totalBytes,
        percent,
        error: null,
      };
    });

    res.pipe(out);

    out.on('finish', () => {
      out.close(() => {
        try {
          fs.renameSync(tmpPath, destPath);
          activeDownload = {
            modelId,
            status: 'done',
            downloadedBytes,
            totalBytes: totalBytes || downloadedBytes,
            percent: 100,
            error: null,
          };
        } catch (err) {
          activeDownload = {
            modelId,
            status: 'error',
            downloadedBytes,
            totalBytes,
            percent: 0,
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

function startModelDownload(modelId) {
  const def = getModelDef(modelId);
  if (!def) {
    throw new Error(`Unknown Whisper model: ${modelId}`);
  }
  if (activeDownload && activeDownload.status === 'downloading') {
    throw new Error(`Already downloading "${activeDownload.modelId}".`);
  }
  ensureModelsDir();
  const destPath = getModelPath(def);
  activeDownload = {
    modelId: def.id,
    status: 'downloading',
    downloadedBytes: 0,
    totalBytes: def.sizeHintMB * 1024 * 1024,
    percent: 0,
    error: null,
  };
  followDownload(def.url, destPath, def.id);
  return activeDownload;
}

function runCommand(bin, args, timeoutMs = 15 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Command timed out: ${path.basename(bin)}`));
    }, timeoutMs);

    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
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
async function transcribeAudioBuffer({ buffer, ext = '.mp3', model = 'large-v3-turbo', language = '', prompt = '' }) {
  const { whisperBin, ffmpegBin } = detectWhisperTools();
  if (!whisperBin) {
    throw new Error('whisper-cli not found. Install via "brew install whisper-cpp" (macOS) or place whisper-cli.exe in takarir-ai/bin (Windows).');
  }
  if (!ffmpegBin) {
    throw new Error('ffmpeg not found. Install via "brew install ffmpeg" (macOS) or "winget install Gyan.FFmpeg" (Windows).');
  }

  const def = getModelDef(model);
  if (!def) {
    throw new Error(`Unknown Whisper model: ${model}`);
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

    // Convert to 16 kHz mono PCM WAV for whisper.cpp
    await runCommand(ffmpegBin, ['-y', '-i', inputPath, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wavPath]);

    const whisperArgs = ['-m', modelPath, '-f', wavPath, '-oj', '-of', outPrefix];
    const cleanLang = String(language || '').trim().toLowerCase();
    if (cleanLang && cleanLang !== 'auto') {
      whisperArgs.push('-l', cleanLang);
    } else {
      whisperArgs.push('-l', 'auto');
    }
    if (prompt && String(prompt).trim()) {
      whisperArgs.push('--prompt', String(prompt).trim().slice(0, 500));
    }

    await runCommand(whisperBin, whisperArgs);

    if (!fs.existsSync(jsonPath)) {
      throw new Error('whisper-cli completed without producing JSON output.');
    }

    const raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    const entries = Array.isArray(raw.transcription) ? raw.transcription : [];
    const segments = entries
      .map((item) => {
        const startMs = Number(item?.offsets?.from ?? 0);
        const endMs = Number(item?.offsets?.to ?? startMs);
        const text = String(item?.text || '').trim();
        return {
          start: startMs / 1000,
          end: Math.max(startMs / 1000, endMs / 1000),
          text,
        };
      })
      .filter((s) => s.text.length > 0);

    return {
      text: segments.map((s) => s.text).join(' '),
      segments,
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
};
