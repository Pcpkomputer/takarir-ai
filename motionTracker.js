'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const WORKER_PATH = path.join(process.env.TAKARIR_RESOURCES_DIR || __dirname, 'tracker_worker.py');

function findPythonWithOpenCv() {
  const candidates = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'];
  for (const cmd of candidates) {
    try {
      const res = spawnSync(cmd, ['-c', 'import cv2, numpy; print(cv2.__version__)'], {
        encoding: 'utf8',
        timeout: 4000,
      });
      if (res.status === 0 && res.stdout) {
        return { pythonBin: cmd, cvVersion: res.stdout.trim() };
      }
    } catch {
      // try next
    }
  }
  return { pythonBin: null, cvVersion: null };
}

function getTrackerStatus() {
  const { pythonBin, cvVersion } = findPythonWithOpenCv();
  return {
    ok: true,
    engine: 'opencv',
    pythonBin,
    cvVersion,
    ready: Boolean(pythonBin && fs.existsSync(WORKER_PATH)),
    installHint: pythonBin ? null : 'pip install opencv-python-headless numpy',
  };
}

async function trackMotionRegion({
  videoPath,
  buffer,
  ext = '.mp4',
  startSec = 0,
  endSec = 0,
  box,
  boxes,
  normalized = true,
  onTrackChild,
} = {}) {
  const { pythonBin } = findPythonWithOpenCv();
  if (!pythonBin) {
    throw new Error('OpenCV not found. Install via: pip install opencv-python-headless numpy');
  }
  if (!fs.existsSync(WORKER_PATH)) {
    throw new Error('tracker_worker.py not found in takarir-ai');
  }
  const hasBoxes = Array.isArray(boxes) && boxes.length > 0;
  if (!hasBoxes && (!box || typeof box !== 'object')) {
    throw new Error('Missing tracking box or boxes array');
  }

  let tempDir = null;
  let targetVideo = videoPath ? path.resolve(String(videoPath)) : '';

  try {
    if (!targetVideo) {
      if (!buffer) {
        throw new Error('Provide either "videoPath" or "videoBase64".');
      }
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'takarir-track-'));
      const safeExt = ext && ext.startsWith('.') ? ext : '.mp4';
      targetVideo = path.join(tempDir, `input${safeExt}`);
      fs.writeFileSync(targetVideo, buffer);
    } else if (!fs.existsSync(targetVideo)) {
      throw new Error(`Video file not found: ${targetVideo}`);
    }

    const args = [
      WORKER_PATH,
      '--video', targetVideo,
      '--start', String(Math.max(0, Number(startSec) || 0)),
      '--end', String(Math.max(0.05, Number(endSec) || 0)),
    ];
    if (hasBoxes) {
      args.push('--boxes', JSON.stringify(boxes));
    } else {
      const bx = Number(box.x) || 0;
      const by = Number(box.y) || 0;
      const bw = Math.max(0.01, Number(box.width) || 0);
      const bh = Math.max(0.01, Number(box.height) || 0);
      args.push('--box', `${bx},${by},${bw},${bh}`);
    }
    if (normalized) args.push('--normalized');

    const t0 = Date.now();
    console.log(`[track] OpenCV tracking ${path.basename(targetVideo)} (${Number(startSec).toFixed(2)}s -> ${Number(endSec).toFixed(2)}s)...`);

    const output = await new Promise((resolve, reject) => {
      const child = spawn(pythonBin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      if (typeof onTrackChild === 'function') onTrackChild(child);

      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) {
          let errMsg = stderr.trim() || `Tracker exited with code ${code}`;
          try {
            const parsed = JSON.parse(stdout.trim());
            if (parsed?.error) errMsg = parsed.error;
          } catch {}
          reject(new Error(errMsg));
          return;
        }
        try {
          resolve(JSON.parse(stdout.trim()));
        } catch {
          reject(new Error('Invalid JSON from tracker_worker.py'));
        }
      });
    });

    if (!output?.ok) {
      throw new Error(output?.error || 'Motion tracking failed.');
    }

    console.log(`[track] Done in ${((Date.now() - t0) / 1000).toFixed(1)}s (${output.frameCount} frames @ ${output.fps} fps)`);
    return output;
  } finally {
    if (tempDir) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    }
  }
}

module.exports = {
  getTrackerStatus,
  trackMotionRegion,
};
