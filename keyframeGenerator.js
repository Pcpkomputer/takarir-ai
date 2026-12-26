'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const BIN_DIR = path.join(__dirname, 'bin');

function findExecutable(names, extraDirs = []) {
  const isWin = process.platform === 'win32';
  const searchDirs = [
    ...extraDirs,
    BIN_DIR,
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

function detectKeyframeTools() {
  const archDir = path.join(BIN_DIR, `${process.platform}-${process.arch}`);
  const scxvidBin = findExecutable(['scxvid'], [archDir]);
  const ffmpegBin = findExecutable(['ffmpeg']);
  const ffprobeBin = findExecutable(['ffprobe']);
  return { scxvidBin, ffmpegBin, ffprobeBin };
}

function getKeyframeStatus() {
  const { scxvidBin, ffmpegBin, ffprobeBin } = detectKeyframeTools();
  return {
    ok: true,
    platform: process.platform,
    arch: process.arch,
    scxvidBin,
    ffmpegBin,
    ffprobeBin,
    engine: scxvidBin ? 'scxvid' : (ffmpegBin ? 'ffmpeg' : 'none'),
    ready: Boolean(ffmpegBin),
  };
}

function parseFraction(str) {
  const m = String(str || '').trim().match(/^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/);
  if (m) {
    const den = Number(m[2]);
    if (den > 0) return Number(m[1]) / den;
  }
  const n = Number(str);
  return Number.isFinite(n) && n > 0 ? n : 23.976;
}

function probeFps(ffprobeBin, videoPath) {
  if (!ffprobeBin) return 23.976;
  try {
    const res = spawnSync(
      ffprobeBin,
      [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=avg_frame_rate,r_frame_rate',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        videoPath,
      ],
      { encoding: 'utf8', timeout: 5000 }
    );
    if (res.status === 0 && res.stdout) {
      const lines = res.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      for (const line of lines) {
        const val = parseFraction(line);
        if (val > 1 && val < 240) return val;
      }
    }
  } catch {
    // fallback default
  }
  return 23.976;
}

function parseScxvidLog(logText) {
  const frames = [];
  const lines = String(logText || '').split(/\r?\n/);
  let frameIndex = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    // Xvid 2-pass log format: "i ..." marks I-frame / scene change
    if (trimmed[0] === 'i' || trimmed[0] === 'I') {
      frames.push(frameIndex);
    }
    frameIndex++;
  }
  return frames;
}

function formatAegisubKeyframes(frames) {
  return ['# keyframe format v1', 'fps 0', ...frames.map((f) => String(f))].join('\n');
}

function runScxvid(ffmpegBin, scxvidBin, videoPath, logPath, onTrackChild) {
  return new Promise((resolve, reject) => {
    const ffArgs = [
      '-v', 'error',
      '-i', videoPath,
      '-f', 'yuv4mpegpipe',
      '-pix_fmt', 'yuv420p',
      '-vsync', 'drop',
      '-',
    ];
    const ff = spawn(ffmpegBin, ffArgs, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const sc = spawn(scxvidBin, [logPath], { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
    if (typeof onTrackChild === 'function') {
      onTrackChild(ff);
      onTrackChild(sc);
    }

    let ffErr = '';
    let scErr = '';
    ff.stderr.on('data', (d) => { ffErr += d.toString('utf8'); });
    sc.stderr.on('data', (d) => { scErr += d.toString('utf8'); });

    ff.stdout.pipe(sc.stdin);

    sc.stdin.on('error', () => {
      // ignore EPIPE if scxvid exits early
    });

    let settled = false;
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      try { ff.kill('SIGTERM'); } catch {}
      try { sc.kill('SIGTERM'); } catch {}
      reject(err);
    };

    ff.on('error', finishErr);
    sc.on('error', finishErr);

    sc.on('close', (code) => {
      if (settled) return;
      if (code === 0) {
        settled = true;
        resolve();
      } else {
        finishErr(new Error(scErr.trim() || ffErr.trim() || `scxvid exited with code ${code}`));
      }
    });
  });
}

function runFfmpegSceneDetect(ffmpegBin, videoPath, threshold, fps, onTrackChild) {
  return new Promise((resolve, reject) => {
    const safeThresh = Math.max(0.05, Math.min(0.95, Number(threshold) || 0.35));
    const args = [
      '-v', 'info',
      '-i', videoPath,
      '-vf', `select='gt(scene,${safeThresh})',showinfo`,
      '-f', 'null',
      '-',
    ];
    const ff = spawn(ffmpegBin, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    if (typeof onTrackChild === 'function') onTrackChild(ff);

    let stderr = '';
    ff.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    ff.on('error', reject);
    ff.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`ffmpeg scene-detect exited with code ${code}`));
        return;
      }
      const timestamps = [];
      const re = /pts_time:\s*(\d+(?:\.\d+)?)/g;
      let m;
      while ((m = re.exec(stderr)) !== null) {
        const ts = Number(m[1]);
        if (Number.isFinite(ts)) timestamps.push(Number(ts.toFixed(3)));
      }
      const frames = Array.from(new Set([0, ...timestamps.map((t) => Math.round(t * fps))])).sort((a, b) => a - b);
      resolve(frames);
    });
  });
}

/**
 * Generate scene-change keyframes for a video file (path or Buffer).
 * Uses bundled/PATH SCXvid when available; falls back automatically to ffmpeg scene-detect.
 */
async function generateKeyframes({ videoPath, buffer, ext = '.mp4', threshold = 0.35, onTrackChild } = {}) {
  const { scxvidBin, ffmpegBin, ffprobeBin } = detectKeyframeTools();
  if (!ffmpegBin) {
    throw new Error('ffmpeg not found. Install via "brew install ffmpeg" (macOS) or "winget install Gyan.FFmpeg" (Windows).');
  }

  let tempDir = null;
  let targetVideo = videoPath ? path.resolve(String(videoPath)) : '';

  try {
    if (!targetVideo) {
      if (!buffer) {
        throw new Error('Provide either "videoPath" or "videoBase64".');
      }
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'takarir-kf-'));
      const safeExt = ext && ext.startsWith('.') ? ext : '.mp4';
      targetVideo = path.join(tempDir, `input${safeExt}`);
      fs.writeFileSync(targetVideo, buffer);
    } else if (!fs.existsSync(targetVideo)) {
      throw new Error(`Video file not found: ${targetVideo}`);
    }

    const t0 = Date.now();
    const fps = probeFps(ffprobeBin, targetVideo);
    let frames = [];
    let engineUsed = 'ffmpeg';

    if (scxvidBin) {
      const logDir = tempDir || fs.mkdtempSync(path.join(os.tmpdir(), 'takarir-kf-log-'));
      if (!tempDir) tempDir = logDir;
      const logPath = path.join(logDir, 'scxvid.log');
      console.log(`[keyframes] Running SCXvid (${scxvidBin}) on ${path.basename(targetVideo)}...`);
      await runScxvid(ffmpegBin, scxvidBin, targetVideo, logPath, onTrackChild);
      if (fs.existsSync(logPath)) {
        frames = parseScxvidLog(fs.readFileSync(logPath, 'utf8'));
      }
      engineUsed = 'scxvid';
    } else {
      console.log(`[keyframes] SCXvid not found, running ffmpeg scene-detect on ${path.basename(targetVideo)}...`);
      frames = await runFfmpegSceneDetect(ffmpegBin, targetVideo, threshold, fps, onTrackChild);
      engineUsed = 'ffmpeg';
    }

    const timestampsSec = frames.map((f) => Number((f / fps).toFixed(3)));
    const aegisubTxt = formatAegisubKeyframes(frames);
    console.log(`[keyframes] Done via ${engineUsed} in ${((Date.now() - t0) / 1000).toFixed(1)}s (${frames.length} keyframes @ ${fps.toFixed(3)} fps)`);

    return {
      ok: true,
      engine: engineUsed,
      fps: Number(fps.toFixed(4)),
      count: frames.length,
      frames,
      timestampsSec,
      aegisubTxt,
    };
  } finally {
    if (tempDir) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    }
  }
}

module.exports = {
  getKeyframeStatus,
  generateKeyframes,
};
