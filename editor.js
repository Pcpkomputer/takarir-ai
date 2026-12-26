'use strict';

const {
  DEFAULT_AGY_MODEL,
  PROVIDERS,
  detectBackend,
  resolveModel,
  invokeBackend,
  parseJsonResponse,
} = require('./translator');

const ANIME_CACHE_TTL_MS = 15 * 60 * 1000;
const animeContextCache = new Map(); // normalizedQuery -> { ts, data }

const DEFAULT_EDIT_BATCH_SIZE = 50;
const PREV_CONTEXT_SIZE = 12;
const LOOKAHEAD_SIZE = 4;
const MAX_ATTEMPTS = 2;

const JAPANESE_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/;

function stripHtmlTags(str) {
  return String(str || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Fetch anime synopsis + character names (Romaji/English + Japanese native)
 * using AniList GraphQL (primary) with Jikan/MyAnimeList fallback.
 * Both APIs are free and require no API key.
 */
async function fetchAnimeContext(query) {
  const cleanQuery = String(query || '').trim();
  if (!cleanQuery) {
    throw new Error('Missing anime title query');
  }

  const cacheKey = cleanQuery.toLowerCase();
  const cached = animeContextCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < ANIME_CACHE_TTL_MS) {
    return cached.data;
  }

  let result = null;
  let anilistErr = null;

  // 1. Try AniList GraphQL
  try {
    const gqlQuery = `
      query ($search: String) {
        Media(search: $search, type: ANIME, sort: SEARCH_MATCH) {
          title { romaji english native }
          description(asHtml: false)
          characters(perPage: 25, sort: [ROLE, FAVOURITES_DESC]) {
            nodes {
              name { full native }
            }
          }
        }
      }
    `;
    const res = await fetch('https://graphql.anilist.co', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ query: gqlQuery, variables: { search: cleanQuery } }),
      signal: AbortSignal.timeout(10000),
    });

    if (!res.ok) {
      throw new Error(`AniList HTTP ${res.status}`);
    }
    const json = await res.json();
    const media = json?.data?.Media;
    if (media) {
      const characters = (media.characters?.nodes || [])
        .map((n) => ({
          name: String(n?.name?.full || '').trim(),
          native: String(n?.name?.native || '').trim(),
        }))
        .filter((c) => c.name);

      const synopsis = stripHtmlTags(media.description || '').slice(0, 900);
      const title = media.title?.romaji || media.title?.english || cleanQuery;
      result = {
        ok: true,
        source: 'anilist',
        title,
        englishTitle: media.title?.english || '',
        nativeTitle: media.title?.native || '',
        synopsis,
        characters,
        autoGlossary: formatAutoGlossary({ title, synopsis, characters }),
      };
    }
  } catch (err) {
    anilistErr = err;
  }

  // 2. Fallback to Jikan (MyAnimeList)
  if (!result) {
    const searchRes = await fetch(
      `https://api.jikan.moe/v4/anime?q=${encodeURIComponent(cleanQuery)}&limit=1`,
      { signal: AbortSignal.timeout(10000) }
    );
    if (!searchRes.ok) {
      throw new Error(
        `Anime lookup failed (${anilistErr ? `AniList: ${anilistErr.message}; ` : ''}Jikan HTTP ${searchRes.status})`
      );
    }
    const searchJson = await searchRes.json();
    const anime = searchJson?.data?.[0];
    if (!anime) {
      throw new Error(`Anime "${cleanQuery}" not found on AniList or MyAnimeList.`);
    }

    let characters = [];
    try {
      const charRes = await fetch(
        `https://api.jikan.moe/v4/anime/${anime.mal_id}/characters`,
        { signal: AbortSignal.timeout(10000) }
      );
      if (charRes.ok) {
        const charJson = await charRes.json();
        characters = (charJson?.data || []).slice(0, 25).map((entry) => {
          const rawName = String(entry?.character?.name || '').trim();
          // Jikan returns "Last, First" — flip for natural reading
          const parts = rawName.split(',').map((s) => s.trim());
          const full = parts.length === 2 ? `${parts[1]} ${parts[0]}` : rawName;
          return { name: full, native: '' };
        }).filter((c) => c.name);
      }
    } catch {
      // Synopsis is still useful even if characters endpoint rate-limits
    }

    const title = anime.title || cleanQuery;
    const synopsis = stripHtmlTags(anime.synopsis || '').slice(0, 900);
    result = {
      ok: true,
      source: 'jikan',
      title,
      englishTitle: anime.title_english || '',
      nativeTitle: anime.title_japanese || '',
      synopsis,
      characters,
      autoGlossary: formatAutoGlossary({ title, synopsis, characters }),
    };
  }

  animeContextCache.set(cacheKey, { ts: Date.now(), data: result });
  return result;
}

function formatAutoGlossary({ characters = [] }) {
  return characters
    .slice(0, 25)
    .map((c) => (c.native ? `${c.native} = ${c.name}` : c.name))
    .join('\n');
}

/**
 * Separate ASS override tags & trailing {original Japanese} comment from visible dialogue text.
 * Guarantees styling tags and Japanese source comments are never lost or mutated.
 */
function splitAssTextAndComments(rawText) {
  const input = String(rawText ?? '');
  let leadingTags = '';
  let trailingComment = '';
  let source = '';
  let body = input;

  // Preserve leading override tags such as {\pos(x,y)}{\an8}{\fad(...)}
  const leadMatch = body.match(/^(\{[^}]*\})+/);
  if (leadMatch) {
    leadingTags = leadMatch[0];
    body = body.slice(leadingTags.length);
  }

  // Preserve trailing source comment {kanji/hiragana/...} if present
  const trailMatch = body.match(/\s*(\{[^\\{}][^}]*\})\s*$/);
  if (trailMatch) {
    const inner = trailMatch[1].slice(1, -1).trim();
    // Treat as source comment if it doesn't start with backslash (ASS tag)
    if (inner && !inner.startsWith('\\')) {
      trailingComment = ` ${trailMatch[1]}`;
      source = inner;
      body = body.slice(0, body.length - trailMatch[0].length);
    }
  }

  // Temporarily replace any inline ASS override tags inside body
  const inlineTags = [];
  const safeBody = body.replace(/\{[^}]*\}/g, (tag) => {
    const token = `[[TAG_${inlineTags.length}]]`;
    inlineTags.push(tag);
    return token;
  });

  // Fallback: if trailing comment wasn't Japanese but there's a Japanese comment elsewhere, capture it
  if (!source && inlineTags.length > 0) {
    const jpTag = inlineTags.find((t) => JAPANESE_CHAR_RE.test(t));
    if (jpTag) source = jpTag.slice(1, -1).trim();
  }

  return {
    leadingTags,
    trailingComment,
    inlineTags,
    source,
    visible: safeBody.trim(),
  };
}

function reattachAssTagsAndComments(editedVisible, meta) {
  let text = String(editedVisible ?? '').trim();
  for (let i = 0; i < meta.inlineTags.length; i++) {
    const token = `[[TAG_${i}]]`;
    if (text.includes(token)) {
      text = text.replace(token, meta.inlineTags[i]);
    }
  }
  return `${meta.leadingTags}${text}${meta.trailingComment}`;
}

function getStylePresetInstructions(preset) {
  switch (preset) {
    case 'formal-eyd':
      return 'Gaya: Formal & Baku (EYD V ketat). Cocok untuk narasi, dokumenter, atau tokoh berwibawa. Gunakan kalimat efektif dan kosakata baku.';
    case 'casual-fansub':
      return 'Gaya: Santai & Alami khas fansub Indonesia, TETAP patuh EYD V untuk ejaan, bentuk terikat, imbuhan, kata depan, dan elipsis.';
    case 'natural-anime':
    default:
      return 'Gaya: Natural Anime (EYD V). Dialog terdengar hidup, luwes, emosional sesuai karakter & situasi — bukan kaku/terjemahan mesin — namun tetap patuh EYD V.';
  }
}

function buildStyleSheetPrompt(items, { animeTitle, animeContext, glossary }) {
  const sample = items
    .slice(0, 80)
    .map((it) => `#${it.id}: ${it.visible}${it.source ? ` {${it.source}}` : ''}`)
    .join('\n');

  return [
    'Kamu adalah kepala Editor/QC subtitle anime Bahasa Indonesia (EYD V).',
    'Buat ringkasan PANDUAN GAYA (Style Sheet) singkat (maksimal 8 poin ringkas, tanpa basa-basi) dari seluruh naskah berikut agar editor menjaga konsistensi lintas dialog:',
    '- Nada/nuansa umum cerita',
    '- Kata ganti & register konsisten (mis. aku/kau vs saya/Anda)',
    '- Nama tokoh, istilah khusus, organisasi, & jurus yang harus seragam',
    animeTitle ? `\nAnime: ${animeTitle}` : '',
    animeContext ? `Sinopsis/Konteks: ${animeContext}` : '',
    glossary ? `Glosarium:\n${glossary}` : '',
    `\nDialog:\n${sample}`,
  ]
    .filter(Boolean)
    .join('\n');
}

function buildEditorPrompt(batch, {
  stylePreset,
  strictEyd,
  animeTitle,
  animeContext,
  glossary,
  styleSheet,
  prevContext,
  lookahead,
}) {
  const rules = [
    'Kamu adalah Editor & QC (Quality Check) profesional khusus subtitle anime **Bahasa Indonesia**.',
    'Tugasmu: memoles terjemahan Bahasa Indonesia agar lebih hidup, akurat, konsisten secara konteks, dan **patuh EYD V** — TANPA mengubah makna asli dari teks sumber Jepang (jika tersedia di field `source`).',
    '',
    getStylePresetInstructions(stylePreset),
    strictEyd
      ? [
          '',
          'ATURAN EYD V WAJIB:',
          '1. **Bentuk terikat `ku-`, `kau-`, `-ku`, `-mu`, `-nya` WAJIB dirangkai:** `kaukatakan`, `kulihat`, `kubunuh`, `kaulakukan`, `kumakan`, `diriku`, `milikmu` (JANGAN `kau katakan` atau `ku lihat`).',
          '2. **Kata depan `di`, `ke`, `dari` dipisah** untuk tempat/arah (`di sana`, `ke atas`, `di sekolah`); **imbuhan `di-`/`ke-` dirangkai** untuk kata kerja/benda (`dibunuh`, `dicabut`, `ketua`, `keinginan`).',
          '3. **Partikel `-lah`, `-kah`, `-tah` dirangkai** (`katakanlah`, `siapakah`); **partikel `pun` dipisah** (`apa pun`, `siapa pun`, `bagaimana pun`, `kali pun`), KECUALI konjungsi baku (`meskipun`, `walaupun`, `maupun`, `adapun`, `andaipun`, `biarpun`, `kalaupun`, `kendatipun`, `sungguhpun`, `sekalipun`).',
          '4. **Elipsis EYD V resmi (WAJIB IKUTI POLA SPASI & JUMLAH TITIK INI):**\n' +
          '   - **Akhir kalimat** (tanda titik penutup ikut dihitung): spasi + **4 titik** (` ....`). Contoh: `Kenapa juga aku malah bereinkarnasi jadi karakter paling dibenci di cerita ini ....`\n' +
          '   - **Tengah kalimat (jeda/lanjut kalimat yang sama)**: spasi + **3 titik** + spasi (` ... `). Contoh: `Aku akan ... memukulnya.`\n' +
          '   - **Tengah kalimat diikuti koma/tanya/seru**: spasi + **3 titik** lalu tanda baca menempel (` ..., `, ` ...?`, ` ...!`). Contoh: `Aku akan ..., memukulnya.`\n' +
          '   - **Diikuti kalimat baru (huruf kapital)**: spasi + **4 titik** + spasi (` .... `). Contoh: `Aku akan .... Memukulnya.`\n' +
          '   - **Awal kalimat**: **3 titik** + spasi (`... `).',
          '5. **Kata baku & imbuhan akhiran:** `memercayai` (bukan `mempercayai`), `memengaruhi` (bukan `mempengaruhi`), `napas` (bukan `nafas`), `silakan` (bukan `silahkan`), `terima kasih` (dipisah), `mengubah` (bukan `merubah`), imbuhan `-kan`/`-i`/`-an` tepat dan tidak ganda.',
          '6. **Kapitalisasi & tanda baca:** huruf besar di awal kalimat & nama diri; hapus spasi ganda; koma yang tepat sebelum konjungsi bila perlu; pertahankan placeholder seperti `[[TAG_0]]` jika ada.',
        ].join('\n')
      : '',
    '',
    'ATURAN KONTEKS & ANTI-HALUSINASI:',
    '- Gunakan **Style Sheet**, **Glosarium**, **Konteks Anime**, dan **Dialog Sebelumnya** agar panggilan nama, kata ganti (`aku/kau` vs `saya/Anda`), dan istilah selalu konsisten.',
    '- **Sambungan kalimat lintas baris (multi-line):** jika satu kalimat terpotong ke baris berikutnya, rapikan sambungannya secara alami — **jangan pakai ` ...` di semua baris sambungan!** Pilih sesuai jeda, emosi, dan panjang/durasi baris:',
    '  - Jeda normal / cepat tanpa drama → gunakan koma biasa (`,`). Contoh: `Jika kau melanggarnya,` → `akan langsung kujadikan kau istriku.`',
    '  - Ada jeda dramatis / keraguan / tarikan napas → gunakan ` ...` (EYD V). Contoh: `Yang bisa mengalahkan kejahatan sejati ...` → `hanyalah kejahatan sejati itu sendiri, ya.`',
    '  - Ada jeda di batas klausa sebelum koma → gunakan ` ...,`.',
    '  - Baris lanjutan diawali huruf kecil (kecuali awal kalimat baru atau nama diri).',
    '- Jika `source` Jepang ada dan tampak seperti **salah dengar Whisper** (mis. nama karakter meleset seperti `ステラー` -> `Slur` atau `殺伝` -> `JAA` sesuai konteks anime), perbaiki namanya bila yakin dari konteks anime, ATAU beri `"flag": true` + alasan singkat di `"reason"` jika ambigu — JANGAN mengarang fakta baru yang tidak ada di `source`.',
    '- **JANGAN** menambahkan kembali `{source}` ke dalam field `text` (sistem akan memasang ulang secara otomatis).',
    '- Jika sebuah baris sudah sempurna, kembalikan `text` apa adanya dengan `"reason": ""` dan `"flag": false`.',
    '',
    'FORMAT OUTPUT WAJIB: Kembalikan **HANYA JSON array valid** tanpa teks tambahan atau markdown fence di luar JSON:',
    '[{"id": 1, "text": "...", "reason": "EYD V: kaukatakan", "flag": false}]',
  ];

  const sections = [rules.filter((x) => x !== undefined).join('\n')];

  if (animeTitle) sections.push(`\n## ANIME\n${animeTitle}`);
  if (animeContext) sections.push(`\n## KONTEKS / SINOPSIS ANIME\n${animeContext}`);
  if (glossary && glossary.trim()) sections.push(`\n## GLOSARIUM (WAJIB DIPATUHI)\n${glossary.trim()}`);
  if (styleSheet && styleSheet.trim()) sections.push(`\n## PANDUAN GAYA (SELURUH EPISODE)\n${styleSheet.trim()}`);

  if (prevContext && prevContext.length > 0) {
    const prevText = prevContext
      .map((c) => `#${c.id}${c.speaker ? ` [${c.speaker}]` : ''}: ${c.text}${c.source ? ` {${c.source}}` : ''}`)
      .join('\n');
    sections.push(`\n## DIALOG SEBELUMNYA (HANYA KONTEKS, JANGAN DIEDIT)\n${prevText}`);
  }

  const batchJson = JSON.stringify(
    batch.map((item) => {
      const obj = { id: item.id, text: item.visible };
      if (item.speaker) obj.speaker = item.speaker;
      if (item.source) obj.source = item.source;
      return obj;
    }),
    null,
    2
  );
  sections.push(`\n## BARIS YANG HARUS DIEDIT\n${batchJson}`);

  if (lookahead && lookahead.length > 0) {
    const nextText = lookahead
      .map((c) => `#${c.id}: ${c.visible}${c.source ? ` {${c.source}}` : ''}`)
      .join('\n');
    sections.push(`\n## DIALOG BERIKUTNYA (HANYA KONTEKS LANJUTAN)\n${nextText}`);
  }

  return sections.join('\n');
}

function normalizeEdits(parsed, batch) {
  if (!Array.isArray(parsed)) {
    throw new Error('Editor response is not a JSON array');
  }
  const byId = new Map();
  for (const item of parsed) {
    if (item && typeof item === 'object' && item.id !== undefined && typeof item.text === 'string') {
      byId.set(item.id, item);
    }
  }
  return batch.map((orig) => {
    const edited = byId.get(orig.id);
    if (!edited) {
      return {
        id: orig.id,
        text: orig.visible,
        reason: '',
        flag: false,
      };
    }
    return {
      id: orig.id,
      text: edited.text,
      reason: String(edited.reason || '').trim(),
      flag: Boolean(edited.flag),
    };
  });
}

/**
 * Edit & QC a list of Bahasa Indonesia subtitle lines using EYD V rules,
 * whole-script style sheet, sliding conversation context, and optional anime context.
 */
async function editLines(rawLines, options = {}) {
  if (!Array.isArray(rawLines) || rawLines.length === 0) {
    return { ok: true, edits: [], styleSheet: '', provider: 'none', model: '' };
  }

  const {
    provider = 'auto',
    model = DEFAULT_AGY_MODEL,
    stylePreset = 'natural-anime',
    strictEyd = true,
    animeTitle = '',
    animeContext = '',
    glossary = '',
    signal,
    onProgress,
  } = options;

  const emit = (message, extra = {}) => {
    console.log(`[editor] ${message}`);
    if (typeof onProgress === 'function') {
      onProgress({ message, ...extra });
    }
  };

  const backendInfo = detectBackend();
  const effectiveProvider = PROVIDERS.includes(provider) ? provider : 'auto';
  const resolvedModel = model ? resolveModel(model, effectiveProvider) : resolveModel(DEFAULT_AGY_MODEL, effectiveProvider);

  // Parse and protect ASS tags + trailing {original Japanese} comments
  const parsedItems = rawLines.map((line, idx) => {
    const id = line.id ?? idx + 1;
    const speaker = String(line.speaker || '').trim();
    const original = String(line.text ?? '');
    const meta = splitAssTextAndComments(original);
    return {
      id,
      speaker,
      original,
      ...meta,
    };
  });

  // Pass 0: Generate whole-script Style Sheet for consistency on longer scripts
  let styleSheet = '';
  const totalBatches = Math.ceil(parsedItems.length / DEFAULT_EDIT_BATCH_SIZE);
  emit(
    `Starting ${parsedItems.length} lines (${totalBatches} batch${totalBatches > 1 ? 'es' : ''}) via ${effectiveProvider} (${resolvedModel || 'default'})`,
    { stage: 'start', totalBatches }
  );
  if (parsedItems.length >= 20) {
    if (signal && signal.aborted) throw new Error('This operation was aborted');
    try {
      const tSheet = Date.now();
      emit('Pass 0: generating Episode Style Sheet...', { stage: 'stylesheet' });
      const sheetPrompt = buildStyleSheetPrompt(parsedItems, { animeTitle, animeContext, glossary });
      styleSheet = String(await invokeBackend(sheetPrompt, { provider: effectiveProvider, model: resolvedModel, signal })).trim();
      emit(`Pass 0 done in ${((Date.now() - tSheet) / 1000).toFixed(1)}s`, { stage: 'stylesheet_done' });
    } catch (sheetErr) {
      if (sheetErr.name === 'AbortError' || signal?.aborted) throw sheetErr;
      // Non-fatal: continue editing with sliding context even if Pass 0 fails
      emit(`Style sheet skipped: ${sheetErr.message}`, { stage: 'stylesheet_skip' });
    }
  }

  const allEdits = [];
  let prevContext = [];

  for (let start = 0; start < parsedItems.length; start += DEFAULT_EDIT_BATCH_SIZE) {
    if (signal && signal.aborted) throw new Error('This operation was aborted');
    const batchNum = Math.floor(start / DEFAULT_EDIT_BATCH_SIZE) + 1;
    const tBatch = Date.now();
    const batch = parsedItems.slice(start, start + DEFAULT_EDIT_BATCH_SIZE);
    const lookahead = parsedItems.slice(start + DEFAULT_EDIT_BATCH_SIZE, start + DEFAULT_EDIT_BATCH_SIZE + LOOKAHEAD_SIZE);
    emit(`Editing batch ${batchNum}/${totalBatches} (${batch.length} lines)...`, { stage: 'batch', batchNum, totalBatches });

    const prompt = buildEditorPrompt(batch, {
      stylePreset,
      strictEyd,
      animeTitle,
      animeContext,
      glossary,
      styleSheet,
      prevContext,
      lookahead,
    });

    let batchResult = null;
    let lastErr = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        const raw = await invokeBackend(prompt, { provider: effectiveProvider, model: resolvedModel, signal });
        const parsed = parseJsonResponse(raw);
        batchResult = normalizeEdits(parsed, batch);
        break;
      } catch (err) {
        if (err.name === 'AbortError' || signal?.aborted) throw err;
        lastErr = err;
      }
    }

    if (!batchResult) {
      throw new Error(`Editor batch failed: ${lastErr?.message || 'Unknown error'}`);
    }
    emit(`Batch ${batchNum}/${totalBatches} done in ${((Date.now() - tBatch) / 1000).toFixed(1)}s`, { stage: 'batch_done', batchNum, totalBatches });

    for (let i = 0; i < batch.length; i++) {
      const item = batch[i];
      const ed = batchResult[i];
      // Strip accidental {source} duplicate if the LLM ignored the rule
      const cleanedVisible = ed.text.replace(/\s*\{[^\\{}][^}]*\}\s*$/, '').trim() || item.visible;
      const finalText = reattachAssTagsAndComments(cleanedVisible, item);
      allEdits.push({
        id: item.id,
        original: item.original,
        text: finalText,
        originalVisible: item.visible,
        editedVisible: cleanedVisible,
        source: item.source,
        changed: finalText !== item.original,
        reason: ed.reason,
        flag: ed.flag,
      });
    }

    prevContext = batch.map((item, i) => ({
      id: item.id,
      speaker: item.speaker,
      text: batchResult[i].text,
      source: item.source,
    })).slice(-PREV_CONTEXT_SIZE);
  }

  return {
    ok: true,
    edits: allEdits,
    styleSheet,
    provider: effectiveProvider === 'auto' ? backendInfo.primary : effectiveProvider,
    model: resolvedModel || '',
  };
}

module.exports = {
  fetchAnimeContext,
  splitAssTextAndComments,
  reattachAssTagsAndComments,
  editLines,
};
