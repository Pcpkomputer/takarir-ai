'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

function findExecutable(names) {
  const isWin = process.platform === 'win32';
  const searchDirs = isWin
    ? []
    : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];

  for (const dir of searchDirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) return candidate;
    }
  }

  const cmd = isWin ? 'where' : 'which';
  for (const name of names) {
    try {
      const res = spawnSync(cmd, [name], { encoding: 'utf8', timeout: 3000 });
      if (res.status === 0 && res.stdout) {
        const first = res.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
        if (first) return first;
      }
    } catch {
      // continue
    }
  }
  return null;
}

function getVapourSynthInstallInfo() {
  if (process.platform === 'darwin') {
    return {
      platform: 'macOS',
      command: 'brew install vapoursynth',
      url: 'https://www.vapoursynth.com/',
    };
  }
  if (process.platform === 'win32') {
    return {
      platform: 'Windows',
      command: 'winget install VapourSynth.VapourSynth',
      url: 'https://github.com/vapoursynth/vapoursynth/releases',
    };
  }
  return {
    platform: 'Linux',
    command: 'pip install vapoursynth  # or install via your package manager',
    url: 'https://www.vapoursynth.com/',
  };
}

function detectEncoders(ffmpegBin) {
  const list = ['libx264', 'libx265'];
  if (!ffmpegBin) return list;
  try {
    const res = spawnSync(ffmpegBin, ['-hide_banner', '-encoders'], { encoding: 'utf8', timeout: 4000 });
    const out = res.stdout || '';
    const extra = [];
    if (out.includes('h264_videotoolbox')) extra.push('h264_videotoolbox');
    if (out.includes('h264_nvenc')) extra.push('h264_nvenc');
    if (out.includes('hevc_videotoolbox')) extra.push('hevc_videotoolbox');
    if (out.includes('hevc_nvenc')) extra.push('hevc_nvenc');
    return [...extra, ...list];
  } catch {
    return list;
  }
}

function detectLibass(ffmpegBin) {
  if (!ffmpegBin) return false;
  try {
    const res = spawnSync(ffmpegBin, ['-hide_banner', '-filters'], { encoding: 'utf8', timeout: 8000 });
    const out = res.stdout || '';
    return /\s(ass|subtitles)\s+V->V/.test(out);
  } catch {
    return false;
  }
}

function detectVsPlugins() {
  const empty = { ffms2: false, cas: false, neo_f3kdb: false, placebo: false, bm3d: false, descale: false, eedi3m: false, havsfunc: false };
  const pyBin = findExecutable(['python3', 'python']);
  if (!pyBin) return empty;
  try {
    const code = [
      'import json, vapoursynth as vs',
      'c = vs.core',
      'd = {k: hasattr(c, k) for k in ["ffms2", "cas", "neo_f3kdb", "placebo", "bm3d", "descale", "eedi3m"]}',
      'try:',
      '    import havsfunc',
      '    d["havsfunc"] = True',
      'except Exception:',
      '    d["havsfunc"] = False',
      'print(json.dumps(d))',
    ].join('\n');
    const res = spawnSync(pyBin, ['-c', code], { encoding: 'utf8', timeout: 5000 });
    if (res.status === 0 && res.stdout) {
      return { ...empty, ...JSON.parse(res.stdout.trim()) };
    }
    return empty;
  } catch {
    return empty;
  }
}

function getInstallCommands() {
  if (process.platform === 'darwin') {
    return {
      platform: 'macOS',
      ffmpeg: 'brew install ffmpeg',
      libass: 'brew tap homebrew-ffmpeg/ffmpeg && brew unlink ffmpeg && brew install homebrew-ffmpeg/ffmpeg/ffmpeg --with-libass',
      vspipe: 'brew install vapoursynth',
      ffms2: 'brew install ffms2',
      bm3d: 'brew install vapoursynth-bm3d',
      descale: 'brew install vapoursynth-descale',
      cas: 'Build from github.com/HomeOfVapourSynthEvolution/VapourSynth-CAS (or use ffmpeg preset)',
      neo_f3kdb: 'Requires legacy VapourSynth v3 (use vs-placebo or ffmpeg gradfun on R82+)',
      placebo: 'brew install libplacebo && build github.com/sgt0/vs-placebo',
      eedi3m: 'Build from github.com/HomeOfVapourSynthEvolution/VapourSynth-EEDI3',
      havsfunc: 'pip3 install --break-system-packages havsfunc',
    };
  }
  if (process.platform === 'win32') {
    return {
      platform: 'Windows',
      ffmpeg: 'winget install Gyan.FFmpeg',
      libass: 'winget install Gyan.FFmpeg',
      vspipe: 'winget install VapourSynth.VapourSynth',
      ffms2: 'vsrepo install ffms2',
      bm3d: 'vsrepo install bm3d',
      descale: 'vsrepo install descale',
      cas: 'vsrepo install cas',
      neo_f3kdb: 'vsrepo install neo_f3kdb',
      placebo: 'vsrepo install placebo',
      eedi3m: 'vsrepo install eedi3m',
      havsfunc: 'vsrepo install havsfunc',
    };
  }
  return {
    platform: 'Linux',
    ffmpeg: 'sudo apt install ffmpeg',
    libass: 'sudo apt install ffmpeg',
    vspipe: 'pip install vapoursynth',
    ffms2: 'sudo apt install ffms2  # or build ffms2 plugin',
    bm3d: 'Build from github.com/HomeOfVapourSynthEvolution/VapourSynth-BM3D',
    descale: 'Build from github.com/Irrational-Encoding-Wizardry/descale',
    cas: 'Build from github.com/HomeOfVapourSynthEvolution/VapourSynth-CAS',
    neo_f3kdb: 'Build from github.com/HomeOfAviSynthPlusEvolution/neo_f3kdb',
    placebo: 'Install libplacebo + build github.com/sgt0/vs-placebo',
    eedi3m: 'Build from github.com/HomeOfVapourSynthEvolution/VapourSynth-EEDI3',
    havsfunc: 'pip3 install havsfunc',
  };
}

function getReleaseStatus() {
  const ffmpegBin = findExecutable(['ffmpeg']);
  const ffprobeBin = findExecutable(['ffprobe']);
  const vspipeBin = findExecutable(['vspipe']);
  let vspipeVersion = null;
  if (vspipeBin) {
    try {
      const res = spawnSync(vspipeBin, ['--version'], { encoding: 'utf8', timeout: 3000 });
      vspipeVersion = (res.stdout || res.stderr || '').split(/\r?\n/)[0]?.trim() || 'installed';
    } catch {
      vspipeVersion = 'installed';
    }
  }
  const ffmpegReady = Boolean(ffmpegBin && ffprobeBin);
  const libassReady = ffmpegReady ? detectLibass(ffmpegBin) : false;
  const vspipeReady = Boolean(vspipeBin);
  const plugins = vspipeReady
    ? detectVsPlugins()
    : { ffms2: false, cas: false, neo_f3kdb: false, placebo: false, bm3d: false, descale: false, eedi3m: false, havsfunc: false };
  const ffms2Ready = Boolean(plugins.ffms2);

  const installInfo = getVapourSynthInstallInfo();
  const cmds = getInstallCommands();
  const encoders = detectEncoders(ffmpegBin);

  const deps = [
    {
      id: 'ffmpeg',
      label: 'ffmpeg + ffprobe',
      requiredFor: 'all',
      ready: ffmpegReady,
      command: cmds.ffmpeg,
    },
    {
      id: 'libass',
      label: 'libass (burn-in filter)',
      requiredFor: 'hardsub',
      ready: libassReady,
      command: cmds.libass,
    },
    {
      id: 'vspipe',
      label: 'VapourSynth (vspipe)',
      requiredFor: 'vapoursynth',
      ready: vspipeReady,
      command: cmds.vspipe,
    },
    {
      id: 'ffms2',
      label: 'ffms2 plugin',
      requiredFor: 'vapoursynth',
      ready: ffms2Ready,
      command: cmds.ffms2,
    },
  ];

  const filterPlugins = [
    { id: 'cas', label: 'Sharpen (CAS)', desc: 'Clean anime line sharpening', ready: Boolean(plugins.cas), command: cmds.cas },
    { id: 'placebo', label: 'Deband (vs-placebo)', desc: 'Modern GPU deband for VapourSynth 4', ready: Boolean(plugins.placebo), command: cmds.placebo },
    { id: 'neo_f3kdb', label: 'Deband (neo_f3kdb)', desc: 'Classic CPU deband (VS v3/Windows)', ready: Boolean(plugins.neo_f3kdb), command: cmds.neo_f3kdb },
    { id: 'bm3d', label: 'Denoise (BM3D)', desc: 'High-quality anime denoiser', ready: Boolean(plugins.bm3d), command: cmds.bm3d },
    { id: 'descale', label: 'Descale (720p)', desc: 'Undo 1080p anime upscale', ready: Boolean(plugins.descale), command: cmds.descale },
    { id: 'eedi3m', label: 'AA (eedi3m)', desc: 'Smooth jaggy diagonal lines', ready: Boolean(plugins.eedi3m), command: cmds.eedi3m },
    { id: 'havsfunc', label: 'Dehalo (fine_dehalo)', desc: 'Built-in VapourSynth 4 dehalo (no extra plugins)', ready: true, command: 'Built-in (no install needed)' },
  ];

  const resRoot = process.env.TAKARIR_RESOURCES_DIR || __dirname;
  const shadersDir = path.join(resRoot, 'shaders');
  const shaderMap = {
    anime4k_restore: path.join(shadersDir, 'Anime4K_Restore_CNN_M.glsl'),
    anime4k_upscale: path.join(shadersDir, 'Anime4K_Upscale_CNN_x2_M.glsl'),
    fsrcnnx: path.join(shadersDir, 'FSRCNNX_x2_16-0-4-1.glsl'),
  };
  const shaders = {};
  for (const [k, p] of Object.entries(shaderMap)) {
    if (fs.existsSync(p)) shaders[k] = p;
  }

  return {
    ok: true,
    ffmpegReady,
    ffmpegBin,
    ffprobeBin,
    libassReady,
    vspipeReady,
    vspipeBin,
    vspipeVersion,
    ffms2Ready,
    plugins,
    filterPlugins,
    shaders,
    vspipeInstall: vspipeBin ? null : installInfo,
    deps,
    encoders,
    platform: process.platform,
    platformLabel: cmds.platform,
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

function probeMedia(filePath) {
  const resolved = path.resolve(String(filePath || '').trim());
  if (!resolved || !fs.existsSync(resolved)) {
    throw new Error(`File not found: ${resolved || '(empty path)'}`);
  }
  const ffprobeBin = findExecutable(['ffprobe']);
  if (!ffprobeBin) {
    throw new Error('ffprobe not found. Install ffmpeg first.');
  }

  const res = spawnSync(
    ffprobeBin,
    [
      '-v', 'error',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      resolved,
    ],
    { encoding: 'utf8', timeout: 10000 }
  );
  if (res.status !== 0) {
    throw new Error(res.stderr?.trim() || 'ffprobe failed to inspect file');
  }
  const info = JSON.parse(res.stdout || '{}');
  const streams = Array.isArray(info.streams) ? info.streams : [];
  const vStream = streams.find((s) => s.codec_type === 'video');
  const aStreams = streams.filter((s) => s.codec_type === 'audio');
  if (!vStream) {
    throw new Error('No video stream found in file');
  }

  const fpsStr = vStream.avg_frame_rate && vStream.avg_frame_rate !== '0/0'
    ? vStream.avg_frame_rate
    : (vStream.r_frame_rate || '24000/1001');
  const fps = parseFraction(fpsStr);
  const duration = Number(info.format?.duration || vStream.duration || 0);
  const nbFrames = Number(vStream.nb_frames || 0);
  const totalFrames = nbFrames > 0 ? nbFrames : Math.max(0, Math.round(duration * fps));

  return {
    ok: true,
    path: resolved,
    filename: path.basename(resolved),
    width: Number(vStream.width) || 1280,
    height: Number(vStream.height) || 720,
    fps: Number(fps.toFixed(4)),
    fpsStr,
    pixFmt: vStream.pix_fmt || 'yuv420p',
    colorRange: vStream.color_range || 'tv',
    colorSpace: vStream.color_space || 'bt709',
    codec: vStream.codec_name || 'unknown',
    duration: Number(duration.toFixed(3)),
    totalFrames,
    audioCount: aStreams.length,
    sizeBytes: Number(info.format?.size || 0),
  };
}

function buildAnimeFilterString(filterPreset) {
  if (filterPreset === 'sharpen') {
    return 'cas=strength=0.45';
  }
  if (filterPreset === 'deband-sharpen') {
    return 'gradfun=strength=1.5:radius=16,cas=strength=0.45';
  }
  return '';
}

function generateVpyScript({ sourcePath, filterPreset = 'none' }) {
  const safeSrc = JSON.stringify(sourcePath || '/path/to/episode.mkv');
  const lines = [
    'import vapoursynth as vs',
    'core = vs.core',
    '',
    `clip = core.ffms2.Source(source=${safeSrc})`,
    '',
  ];

  if (filterPreset === 'sharpen') {
    lines.push('# Anime crisp line sharpening (uncomment if plugin is installed)');
    lines.push('# clip = core.cas.CAS(clip, sharpness=0.45)');
  } else if (filterPreset === 'deband-sharpen') {
    lines.push('# Anime deband + sharpen (uncomment if neo_f3kdb / cas plugins are installed)');
    lines.push('# clip = core.neo_f3kdb.Deband(clip, y=32, cb=32, cr=32, grainy=16, grainc=16)');
    lines.push('# clip = core.cas.CAS(clip, sharpness=0.45)');
  } else {
    lines.push('# Add your anime filters below (e.g., deband, line darken, sharpen, descale)');
    lines.push('# clip = core.cas.CAS(clip, sharpness=0.45)');
  }

  lines.push('clip.set_output()');
  return lines.join('\n');
}

function escapeFilterPath(filePath) {
  return String(filePath)
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'");
}

function mapColorMatrix(colorSpace) {
  const cs = String(colorSpace || '').toLowerCase();
  if (cs.includes('2020')) return 'bt2020';
  if (cs.includes('601') || cs.includes('smpte170m') || cs.includes('bt470')) return 'bt601';
  return 'bt709';
}

function renderFramePreview({ sourcePath, timeSec = 0, filterPreset = 'none', useVpy = false, vpyScript = '' }) {
  const ffmpegBin = findExecutable(['ffmpeg']);
  if (!ffmpegBin) throw new Error('ffmpeg not found.');
  const resolved = path.resolve(String(sourcePath || '').trim());
  if (!fs.existsSync(resolved)) throw new Error(`File not found: ${resolved}`);

  const info = probeMedia(resolved);
  const inMatrix = mapColorMatrix(info.colorSpace);
  const inRange = info.colorRange === 'pc' ? 'pc' : 'tv';
  const colorFixVf = `scale=in_color_matrix=${inMatrix}:in_range=${inRange}:out_range=pc,format=rgb24,setparams=colorspace=unknown:color_primaries=unknown:color_trc=unknown:range=unknown`;

  if (useVpy && String(vpyScript || '').trim()) {
    const vspipeBin = findExecutable(['vspipe']);
    if (!vspipeBin) {
      throw new Error('vspipe (VapourSynth) is not installed.');
    }
    const fps = info.fps || 23.976;
    const totalFrames = Math.max(1, info.totalFrames || 1);
    const frameIdx = Math.max(0, Math.min(totalFrames - 1, Math.round(Math.max(0, Number(timeSec) || 0) * fps)));

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'takarir-preview-'));
    try {
      const vpyPath = path.join(tempDir, 'preview.vpy');
      fs.writeFileSync(vpyPath, String(vpyScript), 'utf8');

      const vsRes = spawnSync(
        vspipeBin,
        ['-c', 'y4m', '-s', String(frameIdx), '-e', String(frameIdx), vpyPath, '-'],
        { maxBuffer: 64 * 1024 * 1024, timeout: 25000 }
      );
      if (vsRes.status !== 0 || !vsRes.stdout || vsRes.stdout.length === 0) {
        const vsErr = (vsRes.stderr || Buffer.alloc(0)).toString('utf8').trim();
        throw new Error(vsErr ? `VapourSynth preview error:\n${vsErr.split(/\r?\n/).slice(-8).join('\n')}` : 'VapourSynth produced no frame output');
      }

      const ffRes = spawnSync(
        ffmpegBin,
        [
          '-v', 'error', '-i', '-', '-vf', colorFixVf,
          '-map_metadata', '-1', '-color_primaries', 'unspecified', '-color_trc', 'unspecified',
          '-colorspace', 'unspecified', '-color_range', 'unspecified',
          '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', '-',
        ],
        { input: vsRes.stdout, maxBuffer: 32 * 1024 * 1024, timeout: 15000 }
      );
      if (ffRes.status !== 0 || !ffRes.stdout || ffRes.stdout.length === 0) {
        throw new Error((ffRes.stderr || Buffer.alloc(0)).toString('utf8').trim() || 'Could not encode VapourSynth preview frame');
      }
      return {
        ok: true,
        frameIndex: frameIdx,
        imageBase64: `data:image/png;base64,${ffRes.stdout.toString('base64')}`,
      };
    } finally {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    }
  }

  const args = [
    '-v', 'error',
    '-ss', String(Math.max(0, Number(timeSec) || 0)),
    '-i', resolved,
  ];
  const vfParts = [];
  const vf = buildAnimeFilterString(filterPreset);
  if (vf) vfParts.push(vf);
  vfParts.push(colorFixVf);
  args.push('-vf', vfParts.join(','));
  args.push(
    '-map_metadata', '-1', '-color_primaries', 'unspecified', '-color_trc', 'unspecified',
    '-colorspace', 'unspecified', '-color_range', 'unspecified',
    '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', '-'
  );

  const res = spawnSync(ffmpegBin, args, { maxBuffer: 32 * 1024 * 1024, timeout: 15000 });
  if (res.status !== 0 || !res.stdout || res.stdout.length === 0) {
    throw new Error(res.stderr?.toString('utf8')?.trim() || 'Could not render frame preview');
  }

  return {
    ok: true,
    imageBase64: `data:image/png;base64,${res.stdout.toString('base64')}`,
  };
}

function runReleaseEncode(options, onEvent, onTrackChild) {
  return new Promise((resolve, reject) => {
    const {
      sourcePath,
      outputPath,
      mode = 'hardsub',
      encoder = 'libx264',
      crf = 18,
      preset = 'medium',
      bitDepth = 8,
      filterPreset = 'none',
      assContent = '',
      engine = 'ffmpeg',
      vpyScript = '',
    } = options;

    const ffmpegBin = findExecutable(['ffmpeg']);
    if (!ffmpegBin) return reject(new Error('ffmpeg not found.'));

    const srcInfo = probeMedia(sourcePath);
    if (!outputPath || !String(outputPath).trim()) {
      return reject(new Error('Output file path is required.'));
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'takarir-enc-'));
    let assPath = '';
    if (assContent && String(assContent).trim()) {
      assPath = path.join(tempDir, 'subtitles.ass');
      fs.writeFileSync(assPath, assContent, 'utf8');
    }

    if (mode === 'softsub' && assPath && !/\.mkv$/i.test(outputPath)) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
      return reject(new Error('Softsub with ASS subtitles requires an .mkv output file (MP4 does not support embedded ASS tracks).'));
    }

    const useVapourSynth = engine === 'vapoursynth';
    let vsChild = null;
    let ffArgs = [];

    if (useVapourSynth) {
      const vspipeBin = findExecutable(['vspipe']);
      if (!vspipeBin) {
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
        const info = getVapourSynthInstallInfo();
        return reject(new Error(`vspipe (VapourSynth) is not installed. Install via: ${info.command}`));
      }
      const vpyPath = path.join(tempDir, 'script.vpy');
      const finalVpy = (vpyScript && String(vpyScript).trim())
        ? vpyScript
        : generateVpyScript({ sourcePath, filterPreset });
      fs.writeFileSync(vpyPath, finalVpy, 'utf8');

      onEvent?.({ type: 'log', message: `Starting VapourSynth (${vspipeBin}) -> ffmpeg (${encoder})...` });
      vsChild = spawn(vspipeBin, ['-c', 'y4m', vpyPath, '-'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      if (typeof onTrackChild === 'function') onTrackChild(vsChild);

      ffArgs = ['-y', '-i', '-', '-i', sourcePath];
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
    } else {
      const vfParts = [];
      const animeFilter = buildAnimeFilterString(filterPreset);
      if (animeFilter) vfParts.push(animeFilter);
      if (mode === 'hardsub' && assPath) vfParts.push(`ass='${escapeFilterPath(assPath)}'`);

      onEvent?.({ type: 'log', message: `Starting ffmpeg encode (${encoder})...` });
      ffArgs = ['-y', '-i', sourcePath];
      if (mode === 'softsub' && assPath) {
        ffArgs.push('-i', assPath);
      }
      if (vfParts.length > 0) {
        ffArgs.push('-vf', vfParts.join(','));
      }
      ffArgs.push('-map', '0:v:0', '-map', '0:a?');
      if (mode === 'softsub' && assPath) {
        ffArgs.push('-map', '1:s:0', '-c:s', 'ass', '-disposition:s:0', 'default');
      }
    }

    // Encoder flags
    ffArgs.push('-c:v', encoder);
    const ALLOWED_PRESETS = new Set(['veryfast', 'medium', 'slow']);
    const safePreset = ALLOWED_PRESETS.has(preset) ? preset : 'medium';
    if (encoder === 'libx264' || encoder === 'libx265') {
      ffArgs.push('-crf', String(crf), '-preset', safePreset);
    } else if (encoder.includes('nvenc')) {
      ffArgs.push('-cq', String(crf), '-preset', 'p4');
    } else if (encoder.includes('videotoolbox')) {
      ffArgs.push('-q:v', String(Math.max(1, Math.min(100, 100 - crf * 2))));
    }
    const pixFmt = Number(bitDepth) === 10 && !encoder.startsWith('h264_')
      ? 'yuv420p10le'
      : 'yuv420p';
    ffArgs.push('-pix_fmt', pixFmt, '-c:a', 'copy', '-progress', 'pipe:1', '-nostats', outputPath);

    const ffChild = spawn(ffmpegBin, ffArgs, {
      windowsHide: true,
      stdio: [vsChild ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    if (typeof onTrackChild === 'function') onTrackChild(ffChild);

    let vsStderr = '';
    if (vsChild) {
      vsChild.stdout.pipe(ffChild.stdin);
      ffChild.stdin.on('error', () => {});
      vsChild.stderr.on('data', (d) => {
        const text = d.toString('utf8');
        vsStderr += text;
        const msg = text.trim();
        if (msg) onEvent?.({ type: 'log', message: `[vs] ${msg}` });
      });
    }

    let stderr = '';
    const totalFrames = Math.max(1, srcInfo.totalFrames || 1);
    const t0 = Date.now();

    ffChild.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      const m = text.match(/frame=\s*(\d+)/);
      const fpsM = text.match(/fps=\s*([\d.]+)/);
      if (m) {
        const curFrame = Number(m[1]);
        const pct = Math.min(99, Math.round((curFrame / totalFrames) * 100));
        const encFps = fpsM ? Number(fpsM[1]) : 0;
        const elapsed = Math.max(0.1, (Date.now() - t0) / 1000);
        const speed = encFps > 0 ? encFps : curFrame / elapsed;
        const etaSec = speed > 0 ? Math.max(0, Math.round((totalFrames - curFrame) / speed)) : 0;
        onEvent?.({ type: 'progress', percent: pct, frame: curFrame, totalFrames, fps: encFps, etaSec });
      }
    });

    ffChild.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });

    let settled = false;
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      try { vsChild?.kill('SIGTERM'); } catch {}
      try { ffChild.kill('SIGTERM'); } catch {}
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
      reject(err);
    };

    vsChild?.on('error', finishErr);
    ffChild.on('error', finishErr);
    ffChild.on('close', (code) => {
      if (settled) return;
      settled = true;
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
      if (code === 0 && fs.existsSync(outputPath)) {
        const stat = fs.statSync(outputPath);
        resolve({ ok: true, outputPath, sizeBytes: stat.size });
      } else {
        const vsTail = vsStderr.trim().split(/\r?\n/).slice(-8).join('\n');
        const ffTail = stderr.trim().split(/\r?\n/).slice(-10).join(' ');
        const msg = vsTail
          ? `VapourSynth error:\n${vsTail}`
          : (ffTail || `Encode exited with code ${code}`);
        reject(new Error(msg));
      }
    });
  });
}

function pickLocalFile({ title = 'Select video file', save = false, defaultName = 'release.mp4' } = {}) {
  try {
    if (process.platform === 'darwin') {
      const escapedTitle = String(title).replace(/"/g, '\\"');
      const escapedDefault = String(defaultName).replace(/"/g, '\\"');
      const script = save
        ? `POSIX path of (choose file name with prompt "${escapedTitle}" default name "${escapedDefault}")`
        : `POSIX path of (choose file with prompt "${escapedTitle}")`;
      const res = spawnSync('osascript', ['-e', script], { encoding: 'utf8', timeout: 120000 });
      if (res.status === 0 && res.stdout) {
        return { ok: true, path: res.stdout.trim() };
      }
      return { ok: true, cancelled: true, path: '' };
    }

    if (process.platform === 'win32') {
      const psScript = save
        ? `Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.SaveFileDialog; $d.Title = '${title.replace(/'/g, "''")}'; $d.FileName = '${defaultName.replace(/'/g, "''")}'; if ($d.ShowDialog() -eq 'OK') { Write-Output $d.FileName }`
        : `Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.OpenFileDialog; $d.Title = '${title.replace(/'/g, "''")}'; $d.Filter = 'Video Files|*.mkv;*.mp4;*.webm;*.mov;*.avi;*.m4v|All Files|*.*'; if ($d.ShowDialog() -eq 'OK') { Write-Output $d.FileName }`;
      const res = spawnSync('powershell', ['-NoProfile', '-Command', psScript], { encoding: 'utf8', timeout: 120000 });
      if (res.status === 0 && res.stdout && res.stdout.trim()) {
        return { ok: true, path: res.stdout.trim() };
      }
      return { ok: true, cancelled: true, path: '' };
    }

    const zArgs = save
      ? ['--file-selection', '--save', '--confirm-overwrite', `--title=${title}`, `--filename=${defaultName}`]
      : ['--file-selection', `--title=${title}`];
    const res = spawnSync('zenity', zArgs, { encoding: 'utf8', timeout: 120000 });
    if (res.status === 0 && res.stdout && res.stdout.trim()) {
      return { ok: true, path: res.stdout.trim() };
    }
    return { ok: true, cancelled: true, path: '' };
  } catch (err) {
    return { ok: false, error: err.message || 'Native file picker unavailable on this system' };
  }
}

function getMacVsIncludeDir() {
  try {
    const pkg = findExecutable(['pkg-config']);
    if (pkg) {
      const res = spawnSync(pkg, ['--cflags-only-I', 'vapoursynth'], { encoding: 'utf8', timeout: 3000 });
      const m = (res.stdout || '').match(/-I(\S+)/);
      if (m && fs.existsSync(m[1])) return m[1];
    }
  } catch {
    // ignore
  }
  const fallback = '/opt/homebrew/include/vapoursynth';
  return fs.existsSync(fallback) ? fallback : '';
}

function runStepCmd(cmd, args, cwd, onLog, onTrackChild) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: cwd || undefined,
      windowsHide: true,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        PATH: process.platform === 'win32'
          ? process.env.PATH
          : `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ''}`,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (typeof onTrackChild === 'function') onTrackChild(child);

    let lastLine = '';
    const handle = (chunk) => {
      const text = chunk.toString('utf8');
      for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (line) {
          lastLine = line;
          onLog?.(line);
        }
      }
    };
    child.stdout.on('data', handle);
    child.stderr.on('data', handle);
    child.on('error', (err) => {
      onLog?.(`ERROR: ${err.message}`);
      resolve({ ok: false, code: -1, lastLine: err.message });
    });
    child.on('close', (code) => {
      resolve({ ok: code === 0, code, lastLine });
    });
  });
}

function getMacVsPluginDir() {
  const pyBin = findExecutable(['python3', 'python']);
  if (pyBin) {
    try {
      const res = spawnSync(
        pyBin,
        ['-c', 'import os, vapoursynth; print(os.path.join(os.path.dirname(vapoursynth.__file__), "plugins"))'],
        { encoding: 'utf8', timeout: 3000 }
      );
      const dir = (res.stdout || '').trim();
      if (res.status === 0 && dir && dir.includes('site-packages')) {
        return dir;
      }
    } catch {
      // ignore
    }
  }
  const baseLib = fs.existsSync('/opt/homebrew/lib') ? '/opt/homebrew/lib' : '/usr/local/lib';
  try {
    const pyDirs = fs.readdirSync(baseLib).filter((d) => /^python3\./.test(d)).sort().reverse();
    for (const d of pyDirs) {
      const candidate = path.join(baseLib, d, 'site-packages', 'vapoursynth', 'plugins');
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    // ignore
  }
  return path.join(baseLib, 'vapoursynth');
}

async function runInstallPlugins({ plugins = [] } = {}, onEvent, onTrackChild) {
  const valid = ['ffms2', 'bm3d', 'descale', 'cas', 'neo_f3kdb', 'placebo', 'eedi3m', 'havsfunc'];
  const requested = Array.isArray(plugins) && plugins.length > 0
    ? plugins.filter((p) => valid.includes(p))
    : ['bm3d', 'descale', 'cas', 'placebo', 'eedi3m', 'havsfunc'];

  const results = {};
  const emitLog = (msg) => onEvent?.({ type: 'log', message: msg });

  if (process.platform === 'win32') {
    const vsrepo = findExecutable(['vsrepo', 'vsrepo.py']);
    if (!vsrepo) {
      throw new Error('vsrepo not found. Install VapourSynth (winget install VapourSynth.VapourSynth) first.');
    }
    for (const id of requested) {
      onEvent?.({ type: 'step', id, status: 'installing', message: `Installing ${id} via vsrepo...` });
      emitLog(`> vsrepo install ${id}`);
      const r = await runStepCmd(vsrepo, ['install', id], null, emitLog, onTrackChild);
      results[id] = { ok: r.ok, message: r.ok ? 'Installed' : (r.lastLine || `Exited ${r.code}`) };
      onEvent?.({ type: 'step', id, status: r.ok ? 'done' : 'error', message: results[id].message });
    }
    return { results, status: getReleaseStatus() };
  }

  if (process.platform === 'darwin') {
    const brewBin = findExecutable(['brew']);
    const pyBin = findExecutable(['python3', 'python']);
    const pipBin = findExecutable(['pip3', 'pip']);
    const pluginDir = getMacVsPluginDir();

    const needsBuild = requested.some((id) => ['cas', 'neo_f3kdb', 'placebo', 'eedi3m'].includes(id));
    if (needsBuild && brewBin) {
      const missingBuildTools = ['meson', 'ninja', 'cmake', 'pkg-config'].filter((t) => !findExecutable([t]));
      if (missingBuildTools.length > 0) {
        emitLog(`> brew install ${missingBuildTools.join(' ')} (needed to build plugins not in Homebrew)`);
        await runStepCmd(brewBin, ['install', ...missingBuildTools], null, emitLog, onTrackChild);
      }
      if (requested.includes('placebo')) {
        emitLog(`> brew install libplacebo molten-vk`);
        await runStepCmd(brewBin, ['install', 'libplacebo', 'molten-vk'], null, emitLog, onTrackChild);
      }
    }

    const brewMap = {
      ffms2: 'ffms2',
      bm3d: 'vapoursynth-bm3d',
      descale: 'vapoursynth-descale',
    };
    const buildSpecs = {
      cas: {
        repo: 'https://github.com/HomeOfVapourSynthEvolution/VapourSynth-CAS.git',
        type: 'meson',
        dylib: 'libcas.dylib',
      },
      eedi3m: {
        repo: 'https://github.com/HomeOfVapourSynthEvolution/VapourSynth-EEDI3.git',
        type: 'meson',
        dylib: 'libeedi3m.dylib',
      },
      placebo: {
        repo: 'https://github.com/sgt0/vs-placebo.git',
        type: 'meson',
        dylib: 'libvs_placebo.dylib',
        extraClones: [
          { repo: 'https://github.com/sekrit-twc/libp2p.git', dest: 'libp2p' },
        ],
      },
      neo_f3kdb: {
        repo: 'https://github.com/HomeOfAviSynthPlusEvolution/neo_f3kdb.git',
        type: 'cmake',
        dylib: 'libneo-f3kdb.dylib',
      },
    };

    for (const id of requested) {
      onEvent?.({ type: 'step', id, status: 'installing', message: `Installing ${id}...` });

      if (brewMap[id]) {
        if (!brewBin) {
          results[id] = { ok: false, message: 'Homebrew not found' };
          onEvent?.({ type: 'step', id, status: 'error', message: results[id].message });
          continue;
        }
        emitLog(`> brew install ${brewMap[id]}`);
        const r = await runStepCmd(brewBin, ['install', brewMap[id]], null, emitLog, onTrackChild);
        results[id] = { ok: r.ok, message: r.ok ? 'Installed via Homebrew' : (r.lastLine || `Exited ${r.code}`) };
        onEvent?.({ type: 'step', id, status: r.ok ? 'done' : 'error', message: results[id].message });
        continue;
      }

      if (id === 'havsfunc') {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'takarir-vs-havsfunc-'));
        try {
          const sitePackages = path.dirname(path.dirname(pluginDir));
          fs.mkdirSync(sitePackages, { recursive: true });
          const srcDir = path.join(tmp, 'havsfunc');
          emitLog('> git clone --depth 1 https://github.com/HomeOfVapourSynthEvolution/havsfunc.git');
          const clone = await runStepCmd(
            'git',
            ['clone', '--depth', '1', 'https://github.com/HomeOfVapourSynthEvolution/havsfunc.git', srcDir],
            tmp,
            emitLog,
            onTrackChild
          );
          if (!clone.ok) {
            results[id] = { ok: false, message: clone.lastLine || 'git clone failed' };
            onEvent?.({ type: 'step', id, status: 'error', message: results[id].message });
            continue;
          }
          const candidates = [
            path.join(srcDir, 'havsfunc', 'havsfunc.py'),
            path.join(srcDir, 'havsfunc.py'),
          ];
          const pyFile = candidates.find((p) => fs.existsSync(p));
          if (!pyFile) {
            results[id] = { ok: false, message: 'havsfunc.py not found in repository' };
            onEvent?.({ type: 'step', id, status: 'error', message: results[id].message });
            continue;
          }
          const dest = path.join(sitePackages, 'havsfunc.py');
          fs.copyFileSync(pyFile, dest);
          emitLog(`Installed ${dest}`);
          results[id] = { ok: true, message: 'Installed havsfunc.py' };
          onEvent?.({ type: 'step', id, status: 'done', message: results[id].message });
        } catch (err) {
          results[id] = { ok: false, message: err.message || 'Install error' };
          onEvent?.({ type: 'step', id, status: 'error', message: results[id].message });
        } finally {
          try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
        }
        continue;
      }

      const spec = buildSpecs[id];
      if (spec) {
        const vsInc = getMacVsIncludeDir();
        if (id === 'neo_f3kdb' && vsInc && !fs.existsSync(path.join(vsInc, 'VapourSynth.h'))) {
          const msg = 'Skipped: neo_f3kdb requires legacy VapourSynth.h (API v3), but Homebrew installed VapourSynth v4 only. Use ffmpeg gradfun (Deband + Sharpen preset) or vszip/placebo deband instead.';
          emitLog(msg);
          results[id] = { ok: false, message: msg };
          onEvent?.({ type: 'step', id, status: 'error', message: msg });
          continue;
        }
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `takarir-vs-${id}-`));
        try {
          fs.mkdirSync(pluginDir, { recursive: true });
          const srcDir = path.join(tmp, id);
          emitLog(`> git clone --depth 1 ${spec.repo}`);
          const clone = await runStepCmd(
            'git',
            ['clone', '--depth', '1', spec.repo, srcDir],
            tmp,
            emitLog,
            onTrackChild
          );
          if (!clone.ok) {
            results[id] = { ok: false, message: clone.lastLine || 'git clone failed' };
            onEvent?.({ type: 'step', id, status: 'error', message: results[id].message });
            continue;
          }
          if (Array.isArray(spec.extraClones)) {
            let subOk = true;
            let subMsg = '';
            for (const sub of spec.extraClones) {
              const destDir = path.join(srcDir, sub.dest);
              try { fs.rmSync(destDir, { recursive: true, force: true }); } catch {}
              emitLog(`> git clone --depth 1 ${sub.repo} ${sub.dest}`);
              const sr = await runStepCmd('git', ['clone', '--depth', '1', sub.repo, destDir], srcDir, emitLog, onTrackChild);
              if (!sr.ok) {
                subOk = false;
                subMsg = sr.lastLine || `Failed cloning ${sub.dest}`;
                break;
              }
            }
            if (!subOk) {
              results[id] = { ok: false, message: subMsg };
              onEvent?.({ type: 'step', id, status: 'error', message: subMsg });
              continue;
            }
          }

          if (id === 'placebo') {
            const mb = path.join(srcDir, 'meson.build');
            if (fs.existsSync(mb)) {
              const patched = fs.readFileSync(mb, 'utf8').replace(
                /[\w.]+\.get_(?:pkgconfig_)?variable\([^)]*['"]libdir['"][^)]*\)/g,
                `'${path.dirname(pluginDir)}'`
              );
              fs.writeFileSync(mb, patched, 'utf8');
            }
            const rc = path.join(srcDir, 'src', 'resample.c');
            if (fs.existsSync(rc)) {
              const txt = fs.readFileSync(rc, 'utf8');
              if (!txt.includes('<math.h>')) {
                fs.writeFileSync(rc, `#include <math.h>\n${txt}`, 'utf8');
              }
            }
          }

          if (id === 'eedi3m') {
            const ec = path.join(srcDir, 'EEDI3', 'EEDI3.cpp');
            if (fs.existsSync(ec)) {
              const txt = fs.readFileSync(ec, 'utf8');
              if (!txt.includes('<cfloat>') && !txt.includes('<float.h>')) {
                fs.writeFileSync(ec, `#include <cfloat>\n${txt}`, 'utf8');
              }
            }
          }

          let buildOk = false;
          let lastMsg = '';
          if (spec.type === 'meson') {
            emitLog(`> meson setup build && ninja -C build`);
            const m1 = await runStepCmd('meson', ['setup', 'build'], srcDir, emitLog, onTrackChild);
            const m2 = m1.ok ? await runStepCmd('ninja', ['-C', 'build'], srcDir, emitLog, onTrackChild) : m1;
            buildOk = m2.ok;
            lastMsg = m2.lastLine;
          } else {
            const cmakeArgs = ['-S', '.', '-B', 'build'];
            if (vsInc) cmakeArgs.push(`-DCMAKE_CXX_FLAGS=-I${vsInc}`);
            emitLog(`> cmake ${cmakeArgs.join(' ')} && cmake --build build -j`);
            const c1 = await runStepCmd('cmake', cmakeArgs, srcDir, emitLog, onTrackChild);
            const c2 = c1.ok ? await runStepCmd('cmake', ['--build', 'build', '-j'], srcDir, emitLog, onTrackChild) : c1;
            buildOk = c2.ok;
            lastMsg = c2.lastLine;
          }

          if (!buildOk) {
            results[id] = { ok: false, message: lastMsg || 'Build failed' };
            onEvent?.({ type: 'step', id, status: 'error', message: results[id].message });
            continue;
          }

          const buildDir = path.join(srcDir, 'build');
          const dylibs = fs.existsSync(buildDir)
            ? fs.readdirSync(buildDir).filter((f) => f.endsWith('.dylib'))
            : [];
          const picked = dylibs.find((f) => f === spec.dylib) || dylibs[0];
          if (!picked) {
            results[id] = { ok: false, message: 'Built, but no .dylib found in build/' };
            onEvent?.({ type: 'step', id, status: 'error', message: results[id].message });
            continue;
          }
          const dest = path.join(pluginDir, picked);
          fs.copyFileSync(path.join(buildDir, picked), dest);
          emitLog(`Installed ${dest}`);
          results[id] = { ok: true, message: `Built & installed (${picked})` };
          onEvent?.({ type: 'step', id, status: 'done', message: results[id].message });
        } catch (err) {
          results[id] = { ok: false, message: err.message || 'Install error' };
          onEvent?.({ type: 'step', id, status: 'error', message: results[id].message });
        } finally {
          try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
        }
      }
    }
    return { results, status: getReleaseStatus() };
  }

  for (const id of requested) {
    if (id === 'havsfunc') {
      const pipBin = findExecutable(['pip3', 'pip']);
      if (pipBin) {
        emitLog(`> ${path.basename(pipBin)} install havsfunc`);
        const r = await runStepCmd(pipBin, ['install', 'havsfunc'], null, emitLog, onTrackChild);
        results[id] = { ok: r.ok, message: r.ok ? 'Installed' : (r.lastLine || `Exited ${r.code}`) };
        onEvent?.({ type: 'step', id, status: r.ok ? 'done' : 'error', message: results[id].message });
        continue;
      }
    }
    results[id] = { ok: false, message: 'Install manually on Linux' };
    onEvent?.({ type: 'step', id, status: 'error', message: results[id].message });
  }
  return { results, status: getReleaseStatus() };
}

module.exports = {
  getReleaseStatus,
  probeMedia,
  pickLocalFile,
  generateVpyScript,
  renderFramePreview,
  runReleaseEncode,
  runInstallPlugins,
};
