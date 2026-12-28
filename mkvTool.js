'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function findBin(names) {
  const isWin = process.platform === 'win32';
  const dirs = isWin ? [] : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];
  for (const d of dirs) {
    for (const n of names) {
      const p = path.join(d, n);
      if (fs.existsSync(p)) return p;
    }
  }
  const cmd = isWin ? 'where' : 'which';
  for (const n of names) {
    try {
      const r = spawnSync(cmd, [n], { encoding: 'utf8', timeout: 3000 });
      if (r.status === 0 && r.stdout) {
        const first = r.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
        if (first) return first;
      }
    } catch {
      // continue
    }
  }
  return null;
}

function getMkvToolNixInstallCmd() {
  if (process.platform === 'darwin') return 'brew install mkvtoolnix';
  if (process.platform === 'win32') return 'winget install MoritzBunkus.MKVToolNix';
  return 'sudo apt install mkvtoolnix';
}

function getMkvStatus() {
  const ffmpegBin = findBin(['ffmpeg']);
  const ffprobeBin = findBin(['ffprobe']);
  const mkvmergeBin = findBin(['mkvmerge']);
  const mkvextractBin = findBin(['mkvextract']);
  return {
    ok: true,
    ffmpegReady: Boolean(ffmpegBin && ffprobeBin),
    mkvtoolnixReady: Boolean(mkvmergeBin && mkvextractBin),
    mkvmergeBin,
    mkvextractBin,
    mkvtoolnixInstall: getMkvToolNixInstallCmd(),
    platform: process.platform,
    platformLabel: process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux',
  };
}

function pickLocalFolder(title = 'Select folder') {
  try {
    if (process.platform === 'darwin') {
      const escaped = String(title).replace(/"/g, '\\"');
      const res = spawnSync('osascript', ['-e', `POSIX path of (choose folder with prompt "${escaped}")`], {
        encoding: 'utf8',
        timeout: 120000,
      });
      if (res.status === 0 && res.stdout?.trim()) {
        return { ok: true, path: res.stdout.trim() };
      }
      return { ok: true, cancelled: true, path: '' };
    }
    if (process.platform === 'win32') {
      const escaped = String(title).replace(/'/g, "''");
      const ps = `Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = '${escaped}'; if ($d.ShowDialog() -eq 'OK') { Write-Output $d.SelectedPath }`;
      const res = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 120000 });
      if (res.status === 0 && res.stdout?.trim()) {
        return { ok: true, path: res.stdout.trim() };
      }
      return { ok: true, cancelled: true, path: '' };
    }
    const res = spawnSync('zenity', ['--file-selection', '--directory', `--title=${title}`], {
      encoding: 'utf8',
      timeout: 120000,
    });
    if (res.status === 0 && res.stdout?.trim()) {
      return { ok: true, path: res.stdout.trim() };
    }
    return { ok: true, cancelled: true, path: '' };
  } catch (err) {
    return { ok: false, error: err.message || 'Folder picker unavailable' };
  }
}

function listFontFilesInDir(dirPath) {
  const resolved = String(dirPath || '').trim();
  if (!resolved || !fs.existsSync(resolved)) return [];
  const exts = new Set(['.ttf', '.otf', '.ttc', '.woff', '.woff2']);
  const out = [];
  for (const entry of fs.readdirSync(resolved, { withFileTypes: true })) {
    if (entry.isFile() && exts.has(path.extname(entry.name).toLowerCase())) {
      out.push(path.join(resolved, entry.name));
    }
  }
  return out.sort();
}

function getFontMimeType(filename) {
  const ext = path.extname(filename).toLowerCase();
  if (ext === '.otf') return 'font/otf';
  if (ext === '.woff') return 'font/woff';
  if (ext === '.woff2') return 'font/woff2';
  return 'application/x-truetype-font';
}

function formatChapterTime(sec) {
  const totalMs = Math.max(0, Math.round((Number(sec) || 0) * 1000));
  const ms = totalMs % 1000;
  const totalS = Math.floor(totalMs / 1000);
  const s = totalS % 60;
  const totalM = Math.floor(totalS / 60);
  const m = totalM % 60;
  const h = Math.floor(totalM / 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildChaptersXml(chapters) {
  const list = Array.isArray(chapters) ? chapters.filter((c) => c && Number.isFinite(Number(c.timeSec))) : [];
  list.sort((a, b) => Number(a.timeSec) - Number(b.timeSec));
  const atoms = list.map((ch, idx) => {
    const startStr = `${formatChapterTime(ch.timeSec)}000000`;
    const uid = 1000 + idx;
    const title = escapeXml(ch.title || `Chapter ${idx + 1}`);
    return [
      '    <ChapterAtom>',
      `      <ChapterUID>${uid}</ChapterUID>`,
      `      <ChapterTimeStart>${startStr}</ChapterTimeStart>`,
      '      <ChapterFlagHidden>0</ChapterFlagHidden>',
      '      <ChapterFlagEnabled>1</ChapterFlagEnabled>',
      '      <ChapterDisplay>',
      `        <ChapterString>${title}</ChapterString>`,
      '        <ChapterLanguage>und</ChapterLanguage>',
      '      </ChapterDisplay>',
      '    </ChapterAtom>',
    ].join('\n');
  });
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Chapters>',
    '  <EditionEntry>',
    '    <EditionFlagHidden>0</EditionFlagHidden>',
    '    <EditionFlagDefault>1</EditionFlagDefault>',
    '    <EditionUID>1</EditionUID>',
    ...atoms,
    '  </EditionEntry>',
    '</Chapters>',
    '',
  ].join('\n');
}

function buildFfmetadataChapters(chapters, durationSec) {
  const list = Array.isArray(chapters) ? [...chapters].filter((c) => c && Number.isFinite(Number(c.timeSec))) : [];
  list.sort((a, b) => Number(a.timeSec) - Number(b.timeSec));
  const lines = [';FFMETADATA1'];
  for (let i = 0; i < list.length; i++) {
    const startMs = Math.max(0, Math.round(Number(list[i].timeSec) * 1000));
    const nextSec = i + 1 < list.length ? Number(list[i + 1].timeSec) : Math.max(Number(durationSec) || 0, Number(list[i].timeSec) + 1);
    const endMs = Math.max(startMs + 1, Math.round(nextSec * 1000));
    const title = String(list[i].title || `Chapter ${i + 1}`).replace(/[\r\n]+/g, ' ');
    lines.push('[CHAPTER]', 'TIMEBASE=1/1000', `START=${startMs}`, `END=${endMs}`, `title=${title}`);
  }
  return `${lines.join('\n')}\n`;
}

function inspectMkv(filePath) {
  const resolved = path.resolve(String(filePath || '').trim());
  if (!resolved || !fs.existsSync(resolved)) {
    throw new Error(`File not found: ${resolved || '(empty path)'}`);
  }
  const ffprobeBin = findBin(['ffprobe']);
  if (!ffprobeBin) throw new Error('ffprobe not found. Install ffmpeg first.');

  const res = spawnSync(
    ffprobeBin,
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '-show_chapters', resolved],
    { encoding: 'utf8', timeout: 15000 }
  );
  if (res.status !== 0) {
    throw new Error(res.stderr?.trim() || 'ffprobe failed to inspect file');
  }
  const data = JSON.parse(res.stdout || '{}');
  const streams = Array.isArray(data.streams) ? data.streams : [];
  const videoStreams = [];
  const audioStreams = [];
  const subtitleStreams = [];
  const attachments = [];

  for (const s of streams) {
    const base = {
      index: Number(s.index),
      codec: s.codec_name || 'unknown',
      lang: s.tags?.language || 'und',
      title: s.tags?.title || '',
      isDefault: Boolean(s.disposition?.default),
      isForced: Boolean(s.disposition?.forced),
    };
    if (s.codec_type === 'video') {
      videoStreams.push({ ...base, width: Number(s.width) || 0, height: Number(s.height) || 0 });
    } else if (s.codec_type === 'audio') {
      audioStreams.push({ ...base, channels: Number(s.channels) || 0, sampleRate: Number(s.sample_rate) || 0 });
    } else if (s.codec_type === 'subtitle') {
      subtitleStreams.push(base);
    } else if (s.codec_type === 'attachment') {
      attachments.push({
        index: Number(s.index),
        filename: s.tags?.filename || `attachment_${s.index}`,
        mimetype: s.tags?.mimetype || 'application/octet-stream',
      });
    }
  }

  const chapters = (Array.isArray(data.chapters) ? data.chapters : []).map((c, i) => ({
    index: i,
    timeSec: Number(c.start_time || 0),
    endSec: Number(c.end_time || 0),
    title: c.tags?.title || `Chapter ${i + 1}`,
  }));

  return {
    ok: true,
    path: resolved,
    filename: path.basename(resolved),
    duration: Number(data.format?.duration || 0),
    sizeBytes: Number(data.format?.size || 0),
    videoStreams,
    audioStreams,
    subtitleStreams,
    attachments,
    chapters,
  };
}

function muxMkv(options) {
  const {
    sourcePath,
    outputPath,
    audioTracks = [],
    subTracks = [],
    fontsDir = '',
    extraFontPaths = [],
    uploadedFonts = [],
    chapters = [],
    title = '',
  } = options || {};

  const resolvedSrc = path.resolve(String(sourcePath || '').trim());
  if (!resolvedSrc || !fs.existsSync(resolvedSrc)) {
    throw new Error(`Source video not found: ${resolvedSrc || '(empty path)'}`);
  }
  const resolvedOut = path.resolve(String(outputPath || '').trim());
  if (!resolvedOut) throw new Error('Output .mkv path is required.');

  const mkvmergeBin = findBin(['mkvmerge']);
  const ffmpegBin = findBin(['ffmpeg']);
  if (!mkvmergeBin && !ffmpegBin) {
    throw new Error('Neither mkvmerge nor ffmpeg found.');
  }

  const info = inspectMkv(resolvedSrc);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'takarir-mkv-'));

  try {
    // Collect font files (local folder + uploaded from browser Font Collector)
    const fontFiles = [];
    if (fontsDir && String(fontsDir).trim()) {
      fontFiles.push(...listFontFilesInDir(fontsDir));
    }
    if (Array.isArray(extraFontPaths) && extraFontPaths.length > 0) {
      const seenPaths = new Set(fontFiles.map((f) => path.basename(f).toLowerCase()));
      for (const rawP of extraFontPaths) {
        const p = String(rawP || '').trim();
        if (!p || !fs.existsSync(p)) continue;
        const base = path.basename(p).toLowerCase();
        if (seenPaths.has(base)) continue;
        fontFiles.push(p);
        seenPaths.add(base);
      }
    }
    if (Array.isArray(uploadedFonts) && uploadedFonts.length > 0) {
      const upDir = path.join(tempDir, 'fonts');
      fs.mkdirSync(upDir, { recursive: true });
      const seen = new Set(fontFiles.map((f) => path.basename(f).toLowerCase()));
      for (const f of uploadedFonts) {
        if (!f?.filename || !f?.dataBase64) continue;
        const safeName = path.basename(String(f.filename)).replace(/[^\w.\- ()]/g, '_');
        if (seen.has(safeName.toLowerCase())) continue;
        const raw = String(f.dataBase64).replace(/^data:[^;]+;base64,/, '');
        const dest = path.join(upDir, safeName);
        fs.writeFileSync(dest, Buffer.from(raw, 'base64'));
        fontFiles.push(dest);
        seen.add(safeName.toLowerCase());
      }
    }

    // Write subtitle tracks that supply inline content (active .ass from aegcanvas)
    const preparedSubs = [];
    for (let i = 0; i < (Array.isArray(subTracks) ? subTracks.length : 0); i++) {
      const st = subTracks[i];
      if (!st) continue;
      let subPath = String(st.path || '').trim();
      if (st.content && String(st.content).trim()) {
        subPath = path.join(tempDir, `sub_${i}.ass`);
        fs.writeFileSync(subPath, String(st.content), 'utf8');
      }
      if (!subPath || !fs.existsSync(subPath)) continue;
      preparedSubs.push({
        path: subPath,
        lang: String(st.lang || 'ind').trim() || 'und',
        title: String(st.title || '').trim(),
        isDefault: Boolean(st.isDefault),
        isForced: Boolean(st.isForced),
      });
    }

    const hasChapters = Array.isArray(chapters) && chapters.length > 0;
    const useMkvmerge = Boolean(mkvmergeBin);

    if (useMkvmerge) {
      const args = ['-o', resolvedOut];
      if (title && String(title).trim()) args.push('--title', String(title).trim());

      if (hasChapters) {
        const chapXml = path.join(tempDir, 'chapters.xml');
        fs.writeFileSync(chapXml, buildChaptersXml(chapters), 'utf8');
        args.push('--chapters', chapXml);
      }

      // Source video + selected audio (drop source subs to avoid duplicates if adding tracks)
      const selectedAudio = Array.isArray(audioTracks) ? audioTracks.filter((a) => a && a.keep !== false) : [];
      if (selectedAudio.length > 0) {
        args.push('--audio-tracks', selectedAudio.map((a) => a.index).join(','));
        for (const a of selectedAudio) {
          if (a.lang) args.push('--language', `${a.index}:${a.lang}`);
          if (a.title) args.push('--track-name', `${a.index}:${a.title}`);
        }
      }
      args.push('--no-subtitles', resolvedSrc);

      // Subtitle tracks
      for (const st of preparedSubs) {
        args.push('--language', `0:${st.lang}`);
        if (st.title) args.push('--track-name', `0:${st.title}`);
        args.push('--default-track-flag', `0:${st.isDefault ? '1' : '0'}`);
        args.push('--forced-display-flag', `0:${st.isForced ? '1' : '0'}`);
        args.push(st.path);
      }

      // Font attachments
      for (const fp of fontFiles) {
        args.push('--attachment-mime-type', getFontMimeType(fp), '--attach-file', fp);
      }

      const res = spawnSync(mkvmergeBin, args, { encoding: 'utf8', timeout: 120000 });
      // mkvmerge exits 0 (ok) or 1 (warnings)
      if ((res.status !== 0 && res.status !== 1) || !fs.existsSync(resolvedOut)) {
        throw new Error((res.stdout || res.stderr || '').trim().split(/\r?\n/).slice(-8).join('\n') || 'mkvmerge failed');
      }
    } else {
      // ffmpeg fallback
      const args = ['-y', '-v', 'error', '-i', resolvedSrc];
      let metaInputIdx = -1;
      if (hasChapters) {
        const metaFile = path.join(tempDir, 'ffmetadata.txt');
        fs.writeFileSync(metaFile, buildFfmetadataChapters(chapters, info.duration), 'utf8');
        metaInputIdx = 1;
        args.push('-i', metaFile);
      }
      const subStartIdx = hasChapters ? 2 : 1;
      for (const st of preparedSubs) {
        args.push('-i', st.path);
      }

      args.push('-map', '0:v:0');
      const selectedAudio = Array.isArray(audioTracks) ? audioTracks.filter((a) => a && a.keep !== false) : [];
      if (selectedAudio.length > 0) {
        for (const a of selectedAudio) {
          args.push('-map', `0:${a.index}`);
        }
      } else {
        args.push('-map', '0:a?');
      }
      if (metaInputIdx !== -1) {
        args.push('-map_chapters', String(metaInputIdx));
      }
      if (title && String(title).trim()) {
        args.push('-metadata', `title=${String(title).trim()}`);
      }

      for (let i = 0; i < preparedSubs.length; i++) {
        const st = preparedSubs[i];
        args.push('-map', `${subStartIdx + i}:0`);
        args.push(`-metadata:s:s:${i}`, `language=${st.lang}`);
        if (st.title) args.push(`-metadata:s:s:${i}`, `title=${st.title}`);
        const disp = [st.isDefault ? 'default' : '', st.isForced ? 'forced' : ''].filter(Boolean).join('+') || '0';
        args.push(`-disposition:s:${i}`, disp);
      }

      args.push('-c:v', 'copy', '-c:a', 'copy');
      if (preparedSubs.length > 0) args.push('-c:s', 'copy');

      for (let i = 0; i < fontFiles.length; i++) {
        const fp = fontFiles[i];
        args.push('-attach', fp, `-metadata:s:t:${i}`, `mimetype=${getFontMimeType(fp)}`);
      }
      args.push(resolvedOut);

      const res = spawnSync(ffmpegBin, args, { encoding: 'utf8', timeout: 120000 });
      if (res.status !== 0 || !fs.existsSync(resolvedOut)) {
        throw new Error((res.stderr || '').trim().split(/\r?\n/).slice(-8).join('\n') || 'ffmpeg mux failed');
      }
    }

    const stat = fs.statSync(resolvedOut);
    return {
      ok: true,
      tool: useMkvmerge ? 'mkvmerge' : 'ffmpeg',
      outputPath: resolvedOut,
      sizeBytes: stat.size,
      attachedFonts: fontFiles.length,
      subtitleTracks: preparedSubs.length,
      chaptersCount: hasChapters ? chapters.length : 0,
    };
  } finally {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
}

function demuxMkv(options) {
  const { sourcePath, outputDir = '', action, streamIndex = 0 } = options || {};
  const resolvedSrc = path.resolve(String(sourcePath || '').trim());
  if (!resolvedSrc || !fs.existsSync(resolvedSrc)) {
    throw new Error(`File not found: ${resolvedSrc || '(empty path)'}`);
  }
  const ffmpegBin = findBin(['ffmpeg']);
  const mkvextractBin = findBin(['mkvextract']);
  if (!ffmpegBin) throw new Error('ffmpeg not found.');

  if (action === 'sub-text') {
    const res = spawnSync(ffmpegBin, ['-v', 'error', '-i', resolvedSrc, '-map', `0:${streamIndex}`, '-f', 'ass', '-'], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      timeout: 30000,
    });
    if (res.status !== 0) {
      // Try SRT fallback for non-ASS subtitle streams
      const res2 = spawnSync(ffmpegBin, ['-v', 'error', '-i', resolvedSrc, '-map', `0:${streamIndex}`, '-f', 'srt', '-'], {
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
        timeout: 30000,
      });
      if (res2.status !== 0) {
        throw new Error(res.stderr?.trim() || 'Could not extract subtitle track');
      }
      return { ok: true, format: 'srt', content: res2.stdout };
    }
    return { ok: true, format: 'ass', content: res.stdout };
  }

  const outDir = path.resolve(String(outputDir || path.dirname(resolvedSrc)).trim());
  fs.mkdirSync(outDir, { recursive: true });
  const baseName = path.basename(resolvedSrc, path.extname(resolvedSrc));

  if (action === 'sub-file') {
    const info = inspectMkv(resolvedSrc);
    const sub = info.subtitleStreams.find((s) => s.index === Number(streamIndex));
    const ext = sub?.codec === 'subrip' || sub?.codec === 'srt' ? '.srt' : '.ass';
    const dest = path.join(outDir, `${baseName}.track${streamIndex}${ext}`);
    const res = spawnSync(ffmpegBin, ['-y', '-v', 'error', '-i', resolvedSrc, '-map', `0:${streamIndex}`, '-c:s', 'copy', dest], {
      encoding: 'utf8',
      timeout: 60000,
    });
    if (res.status !== 0) throw new Error(res.stderr?.trim() || 'Failed to extract subtitle file');
    return { ok: true, outputPath: dest };
  }

  if (action === 'fonts') {
    const info = inspectMkv(resolvedSrc);
    if (info.attachments.length === 0) {
      return { ok: true, extractedCount: 0, outputDir: outDir, files: [] };
    }
    const fontsDir = path.join(outDir, `${baseName}_fonts`);
    fs.mkdirSync(fontsDir, { recursive: true });

    if (mkvextractBin) {
      const specs = info.attachments.map((a, idx) => `${idx + 1}:${path.join(fontsDir, path.basename(a.filename))}`);
      const res = spawnSync(mkvextractBin, ['attachments', resolvedSrc, ...specs], { encoding: 'utf8', timeout: 60000 });
      if (res.status !== 0) throw new Error(res.stdout?.trim() || res.stderr?.trim() || 'mkvextract attachments failed');
    } else {
      const res = spawnSync(ffmpegBin, ['-y', '-v', 'error', '-dump_attachment:t', '', '-i', resolvedSrc], {
        cwd: fontsDir,
        encoding: 'utf8',
        timeout: 60000,
      });
      // ffmpeg returns non-zero when no output file is given — check files actually written
      const written = fs.readdirSync(fontsDir);
      if (written.length === 0 && res.status !== 0) {
        throw new Error(res.stderr?.trim() || 'Failed to extract font attachments');
      }
    }
    const files = fs.readdirSync(fontsDir).sort();
    return { ok: true, extractedCount: files.length, outputDir: fontsDir, files };
  }

  if (action === 'chapters') {
    const info = inspectMkv(resolvedSrc);
    const dest = path.join(outDir, `${baseName}.chapters.xml`);
    fs.writeFileSync(dest, buildChaptersXml(info.chapters), 'utf8');
    return { ok: true, outputPath: dest, count: info.chapters.length };
  }

  if (action === 'audio') {
    const info = inspectMkv(resolvedSrc);
    const aud = info.audioStreams.find((a) => a.index === Number(streamIndex));
    const extMap = { aac: '.m4a', flac: '.flac', opus: '.opus', mp3: '.mp3', ac3: '.ac3', eac3: '.eac3' };
    const ext = extMap[aud?.codec] || '.mka';
    const dest = path.join(outDir, `${baseName}.track${streamIndex}${ext}`);
    const res = spawnSync(ffmpegBin, ['-y', '-v', 'error', '-i', resolvedSrc, '-map', `0:${streamIndex}`, '-c:a', 'copy', dest], {
      encoding: 'utf8',
      timeout: 120000,
    });
    if (res.status !== 0) throw new Error(res.stderr?.trim() || 'Failed to extract audio track');
    return { ok: true, outputPath: dest };
  }

  throw new Error(`Unknown demux action: ${action}`);
}

function getSystemFontDirs() {
  if (process.platform === 'darwin') {
    return [
      path.join(os.homedir(), 'Library', 'Fonts'),
      '/Library/Fonts',
      '/System/Library/Fonts/Supplemental',
    ];
  }
  if (process.platform === 'win32') {
    const dirs = ['C:\\Windows\\Fonts'];
    if (process.env.LOCALAPPDATA) {
      dirs.push(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Windows', 'Fonts'));
    }
    return dirs;
  }
  return [
    path.join(os.homedir(), '.local', 'share', 'fonts'),
    path.join(os.homedir(), '.fonts'),
    '/usr/share/fonts',
  ];
}

function collectFontPathsRecursive(dir, out, depth = 0) {
  if (depth > 3 || !fs.existsSync(dir)) return;
  const exts = new Set(['.ttf', '.otf', '.ttc']);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isFile() && exts.has(path.extname(e.name).toLowerCase())) {
      out.push(full);
    } else if (e.isDirectory()) {
      collectFontPathsRecursive(full, out, depth + 1);
    }
  }
}

function normalizeFontKey(str) {
  return String(str || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function findSystemFonts(fontNames = []) {
  const targets = Array.isArray(fontNames)
    ? fontNames.map((n) => String(n || '').trim()).filter(Boolean)
    : [];
  if (targets.length === 0) return { ok: true, found: {}, count: 0 };

  const allFiles = [];
  for (const d of getSystemFontDirs()) {
    collectFontPathsRecursive(d, allFiles);
  }
  const indexed = allFiles.map((fp) => {
    const base = path.basename(fp, path.extname(fp));
    return { path: fp, norm: normalizeFontKey(base) };
  });

  const found = {};
  for (const name of targets) {
    const norm = normalizeFontKey(name);
    if (!norm) continue;
    const exact = indexed.find((f) => f.norm === norm);
    const partial = exact || indexed.find((f) => f.norm.startsWith(norm) || f.norm.includes(norm));
    if (partial) {
      found[name.toLowerCase()] = partial.path;
    }
  }
  return { ok: true, found, count: Object.keys(found).length };
}

module.exports = {
  getMkvStatus,
  pickLocalFolder,
  listFontFilesInDir,
  findSystemFonts,
  inspectMkv,
  muxMkv,
  demuxMkv,
};
