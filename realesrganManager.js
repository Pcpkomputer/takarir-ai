'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { probeMedia } = require('./releaseEncoder');

const INSTALL_ROOT = path.join(os.homedir(), '.takarir-ai', 'realesrgan');
const RELEASE_URLS = {
  darwin: 'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-macos.zip',
  win32: 'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-windows.zip',
  linux: 'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-ubuntu.zip',
};

function findBinRecursive(dir, targetName, depth = 0) {
  if (!fs.existsSync(dir) || depth > 3) return null;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isFile() && e.name.toLowerCase() === targetName.toLowerCase()) {
      return full;
    }
    if (e.isDirectory()) {
      const found = findBinRecursive(full, targetName, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function getExecutablePath() {
  const name = process.platform === 'win32' ? 'realesrgan-ncnn-vulkan.exe' : 'realesrgan-ncnn-vulkan';
  return findBinRecursive(INSTALL_ROOT, name);
}

function getModelsDir(binPath) {
  if (!binPath) return null;
  const candidate = path.join(path.dirname(binPath), 'models');
  return fs.existsSync(candidate) ? candidate : null;
}

function getRealEsrganStatus() {
  const binPath = getExecutablePath();
  const modelsDir = getModelsDir(binPath);
  const hasAnimeV3 = Boolean(
    modelsDir && fs.existsSync(path.join(modelsDir, 'realesr-animevideov3-x2.bin'))
  );
  return {
    ok: true,
    installed: Boolean(binPath && hasAnimeV3),
    installDir: INSTALL_ROOT,
    binPath: binPath || null,
    modelsDir: modelsDir || null,
    platform: process.platform,
    downloadUrl: RELEASE_URLS[process.platform] || RELEASE_URLS.linux,
  };
}

function findSysBin(name) {
  const isWin = process.platform === 'win32';
  if (!isWin) {
    for (const d of ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']) {
      const p = path.join(d, name);
      if (fs.existsSync(p)) return p;
    }
  }
  try {
    const r = spawnSync(isWin ? 'where' : 'which', [name], { encoding: 'utf8', timeout: 3000 });
    if (r.status === 0 && r.stdout) {
      return r.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean) || null;
    }
  } catch {
    // ignore
  }
  return null;
}

function runProcess(cmd, args, onLog, onTrackChild) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    if (typeof onTrackChild === 'function') onTrackChild(child);
    let stderr = '';
    const onData = (d) => {
      const text = d.toString('utf8');
      stderr += text;
      for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (line) onLog?.(line);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim().split(/\r?\n/).slice(-5).join(' ') || `${cmd} exited ${code}`));
    });
  });
}

async function installRealEsrgan(onEvent, onTrackChild) {
  const url = RELEASE_URLS[process.platform] || RELEASE_URLS.linux;
  fs.mkdirSync(INSTALL_ROOT, { recursive: true });
  const zipPath = path.join(os.tmpdir(), `realesrgan-${Date.now()}.zip`);

  const emitLog = (message) => onEvent?.({ type: 'log', message });
  try {
    emitLog(`Downloading official Real-ESRGAN release (${process.platform})...`);
    onEvent?.({ type: 'progress', stage: 'download', percent: 15, message: 'Downloading binary & anime models...' });
    await runProcess('curl', ['-fsSL', '-L', url, '-o', zipPath], emitLog, onTrackChild);

    emitLog('Extracting archive into ~/.takarir-ai/realesrgan/...');
    onEvent?.({ type: 'progress', stage: 'extract', percent: 70, message: 'Extracting files...' });
    if (process.platform === 'win32') {
      await runProcess(
        'powershell',
        ['-NoProfile', '-Command', `Expand-Archive -Path '${zipPath.replace(/'/g, "''")}' -DestinationPath '${INSTALL_ROOT.replace(/'/g, "''")}' -Force`],
        emitLog,
        onTrackChild
      );
    } else {
      await runProcess('unzip', ['-o', '-q', zipPath, '-d', INSTALL_ROOT], emitLog, onTrackChild);
      const binPath = getExecutablePath();
      if (binPath) {
        try { fs.chmodSync(binPath, 0o755); } catch {}
      }
    }

    const status = getRealEsrganStatus();
    if (!status.installed) {
      throw new Error('Archive extracted, but realesrgan-ncnn-vulkan binary or animevideov3 model was not found.');
    }
    onEvent?.({ type: 'progress', stage: 'done', percent: 100, message: 'Ready!' });
    return status;
  } finally {
    try { fs.rmSync(zipPath, { force: true }); } catch {}
  }
}

function escapeFilterPath(filePath) {
  return String(filePath).replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

async function runRealEsrganUpscale(options, onEvent, onTrackChild) {
  const {
    sourcePath,
    outputPath,
    scale = 2,
    encoder = 'libx264',
    crf = 18,
    preset = 'medium',
    mode = 'softsub',
    assContent = '',
  } = options || {};

  const status = getRealEsrganStatus();
  if (!status.installed || !status.binPath) {
    throw new Error('Real-ESRGAN is not installed yet. Click Download Real-ESRGAN first.');
  }
  const ffmpegBin = findSysBin('ffmpeg');
  if (!ffmpegBin) throw new Error('ffmpeg not found.');
  if (!outputPath || !String(outputPath).trim()) {
    throw new Error('Output file path is required.');
  }
  if (mode === 'softsub' && assContent && String(assContent).trim() && !/\.mkv$/i.test(outputPath)) {
    throw new Error('Softsub with ASS subtitles requires an .mkv output file.');
  }

  const info = probeMedia(sourcePath);
  const validScale = Number(scale) === 4 ? 4 : 2;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'takarir-esrgan-'));
  const inDir = path.join(tempDir, 'in');
  const outDir = path.join(tempDir, 'out');
  fs.mkdirSync(inDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  let assPath = '';
  if (assContent && String(assContent).trim()) {
    assPath = path.join(tempDir, 'subtitles.ass');
    fs.writeFileSync(assPath, assContent, 'utf8');
  }

  const emitLog = (message) => onEvent?.({ type: 'log', message });
  try {
    // 1. Extract frames
    onEvent?.({ type: 'progress', stage: 'extract', percent: 5, message: 'Extracting video frames...' });
    emitLog(`Extracting frames from ${info.filename}...`);
    await runProcess(
      ffmpegBin,
      ['-y', '-v', 'error', '-i', sourcePath, '-vsync', '0', path.join(inDir, '%06d.png')],
      emitLog,
      onTrackChild
    );
    const frameFiles = fs.readdirSync(inDir).filter((f) => f.endsWith('.png'));
    const totalFrames = Math.max(1, frameFiles.length);

    // 2. Run Real-ESRGAN animevideov3 with progress polling
    onEvent?.({ type: 'progress', stage: 'upscale', percent: 15, message: `AI upscaling ${totalFrames} frames (${validScale}×)...` });
    emitLog(`Running realesrgan-ncnn-vulkan (realesr-animevideov3, ${validScale}×) on ${totalFrames} frames...`);

    const poll = setInterval(() => {
      try {
        const doneCount = fs.readdirSync(outDir).filter((f) => f.endsWith('.png')).length;
        const pct = 15 + Math.round((doneCount / totalFrames) * 70);
        onEvent?.({
          type: 'progress',
          stage: 'upscale',
          percent: Math.min(85, pct),
          frame: doneCount,
          totalFrames,
          message: `AI upscaling frame ${doneCount}/${totalFrames} (${validScale}×)...`,
        });
      } catch {
        // ignore
      }
    }, 1000);

    try {
      const esrArgs = [
        '-i', inDir,
        '-o', outDir,
        '-n', 'realesr-animevideov3',
        '-s', String(validScale),
        '-f', 'png',
      ];
      if (status.modelsDir) esrArgs.push('-m', status.modelsDir);
      await runProcess(status.binPath, esrArgs, emitLog, onTrackChild);
    } finally {
      clearInterval(poll);
    }

    // 3. Re-encode upscaled frames + original audio + subtitles
    onEvent?.({ type: 'progress', stage: 'encode', percent: 88, message: `Encoding final video (${encoder})...` });
    emitLog(`Encoding upscaled frames with ${encoder}...`);

    const ffArgs = [
      '-y',
      '-framerate', info.fpsStr || String(info.fps || 23.976),
      '-i', path.join(outDir, '%06d.png'),
      '-i', sourcePath,
    ];
    if (mode === 'softsub' && assPath) {
      ffArgs.push('-i', assPath);
    }
    if (mode === 'hardsub' && assPath) {
      ffArgs.push('-vf', `ass='${escapeFilterPath(assPath)}'`);
    }
    ffArgs.push('-map', '0:v:0', '-map', '1:a?');
    if (mode === 'softsub' && assPath) {
      ffArgs.push('-map', '2:s:0', '-c:s', 'ass', '-disposition:s:0', 'default');
    }
    ffArgs.push('-c:v', encoder);
    if (encoder === 'libx264' || encoder === 'libx265') {
      ffArgs.push('-crf', String(crf), '-preset', preset);
    } else if (encoder.includes('nvenc')) {
      ffArgs.push('-cq', String(crf), '-preset', 'p4');
    } else if (encoder.includes('videotoolbox')) {
      ffArgs.push('-q:v', String(Math.max(1, Math.min(100, 100 - crf * 2))));
    }
    ffArgs.push('-pix_fmt', 'yuv420p', '-c:a', 'copy', outputPath);

    await runProcess(ffmpegBin, ffArgs, emitLog, onTrackChild);
    const stat = fs.statSync(outputPath);
    onEvent?.({ type: 'progress', stage: 'done', percent: 100, message: 'Complete!' });
    return { ok: true, outputPath, sizeBytes: stat.size };
  } finally {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
}

module.exports = {
  getRealEsrganStatus,
  installRealEsrgan,
  runRealEsrganUpscale,
};
