'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  DEFAULT_AGY_MODEL,
  PROVIDERS,
  detectBackend,
  resolveModel,
  callGeminiApi,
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

function stripSpoilerMarkup(str) {
  return String(str || '')
    .replace(/~![\s\S]*?!~/g, '') // Strip AniList spoiler blocks
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
}

function formatRichAnimeContext({
  title,
  englishTitle,
  nativeTitle,
  format,
  season,
  seasonYear,
  episodes,
  studios = [],
  genres = [],
  tags = [],
  synopsis = '',
  characters = [],
}) {
  const lines = [];
  const altTitles = [englishTitle, nativeTitle].filter((t) => t && t !== title);
  lines.push(`Title: ${title}${altTitles.length ? ` (${altTitles.join(' / ')})` : ''}`);

  const metaParts = [];
  if (format) metaParts.push(format);
  if (season || seasonYear) metaParts.push([season, seasonYear].filter(Boolean).join(' '));
  if (episodes) metaParts.push(`${episodes} ep`);
  if (studios.length) metaParts.push(`Studio: ${studios.join(', ')}`);
  if (metaParts.length) lines.push(`Info: ${metaParts.join(' · ')}`);

  if (genres.length) lines.push(`Genres: ${genres.join(', ')}`);
  if (tags.length) lines.push(`Tags: ${tags.join(', ')}`);
  if (synopsis) lines.push(`\nSynopsis:\n${synopsis}`);

  if (characters.length) {
    lines.push('\nCharacters:');
    for (const c of characters.slice(0, 20)) {
      const meta = [c.role, c.gender, c.age ? `age ${c.age}` : ''].filter(Boolean).join(' · ');
      const header = `${c.name}${c.native ? ` (${c.native})` : ''}${meta ? ` [${meta}]` : ''}`;
      lines.push(c.description ? `- ${header}: ${c.description}` : `- ${header}`);
    }
  }
  return lines.join('\n').trim();
}

/**
 * Fetch rich anime context (full synopsis, genres, tags, studio/format metadata,
 * and character names + role/gender/age/descriptions) using AniList GraphQL
 * (primary) with Jikan/MyAnimeList fallback. Both APIs are free and need no key.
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
          format
          season
          seasonYear
          episodes
          genres
          tags { name isMediaSpoiler isGeneralSpoiler rank }
          studios(isMain: true) { nodes { name } }
          description(asHtml: false)
          characters(perPage: 25, sort: [ROLE, FAVOURITES_DESC]) {
            edges {
              role
              node {
                name { full native alternative }
                gender
                age
                description(asHtml: false)
              }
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
      const characters = (media.characters?.edges || [])
        .map((edge) => {
          const n = edge?.node || {};
          const rawDesc = stripHtmlTags(stripSpoilerMarkup(n.description || ''));
          return {
            name: String(n?.name?.full || '').trim(),
            native: String(n?.name?.native || '').trim(),
            role: String(edge?.role || '').trim(),
            gender: String(n?.gender || '').trim(),
            age: String(n?.age || '').trim(),
            alternatives: Array.isArray(n?.name?.alternative)
              ? n.name.alternative.map((a) => String(a || '').trim()).filter(Boolean).slice(0, 3)
              : [],
            description: rawDesc.length > 260 ? `${rawDesc.slice(0, 257)}...` : rawDesc,
          };
        })
        .filter((c) => c.name);

      const synopsis = stripHtmlTags(stripSpoilerMarkup(media.description || '')).slice(0, 2500);
      const title = media.title?.romaji || media.title?.english || cleanQuery;
      const englishTitle = media.title?.english || '';
      const nativeTitle = media.title?.native || '';
      const genres = Array.isArray(media.genres) ? media.genres.filter(Boolean) : [];
      const tags = (Array.isArray(media.tags) ? media.tags : [])
        .filter((t) => t?.name && !t.isMediaSpoiler && !t.isGeneralSpoiler)
        .slice(0, 15)
        .map((t) => String(t.name).trim());
      const studios = (media.studios?.nodes || [])
        .map((s) => String(s?.name || '').trim())
        .filter(Boolean);
      const format = media.format ? String(media.format) : '';
      const season = media.season ? String(media.season) : '';
      const seasonYear = media.seasonYear ? Number(media.seasonYear) : null;
      const episodes = media.episodes ? Number(media.episodes) : null;
      const richContext = formatRichAnimeContext({
        title,
        englishTitle,
        nativeTitle,
        format,
        season,
        seasonYear,
        episodes,
        studios,
        genres,
        tags,
        synopsis,
        characters,
      });

      result = {
        ok: true,
        source: 'anilist',
        title,
        englishTitle,
        nativeTitle,
        format,
        season,
        seasonYear,
        episodes,
        studios,
        genres,
        tags,
        synopsis,
        richContext,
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
          return {
            name: full,
            native: '',
            role: String(entry?.role || '').trim(),
            gender: '',
            age: '',
            alternatives: [],
            description: '',
          };
        }).filter((c) => c.name);
      }
    } catch {
      // Synopsis is still useful even if characters endpoint rate-limits
    }

    const title = anime.title || cleanQuery;
    const englishTitle = anime.title_english || '';
    const nativeTitle = anime.title_japanese || '';
    const synopsis = stripHtmlTags(anime.synopsis || '').slice(0, 2500);
    const genres = (anime.genres || []).map((g) => String(g?.name || '').trim()).filter(Boolean);
    const tags = [...(anime.themes || []), ...(anime.demographics || [])]
      .map((t) => String(t?.name || '').trim())
      .filter(Boolean)
      .slice(0, 15);
    const studios = (anime.studios || []).map((s) => String(s?.name || '').trim()).filter(Boolean);
    const format = anime.type ? String(anime.type) : '';
    const season = anime.season ? String(anime.season).toUpperCase() : '';
    const seasonYear = anime.year ? Number(anime.year) : null;
    const episodes = anime.episodes ? Number(anime.episodes) : null;
    const richContext = formatRichAnimeContext({
      title,
      englishTitle,
      nativeTitle,
      format,
      season,
      seasonYear,
      episodes,
      studios,
      genres,
      tags,
      synopsis,
      characters,
    });

    result = {
      ok: true,
      source: 'jikan',
      title,
      englishTitle,
      nativeTitle,
      format,
      season,
      seasonYear,
      episodes,
      studios,
      genres,
      tags,
      synopsis,
      richContext,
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
  hasAudio,
  generateVariants,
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
    hasAudio
      ? '- **AUDIO ASLI DISERTAKAN:** dengarkan audio asli untuk **memverifikasi setiap baris** — perbaiki kata/nama yang salah dengar oleh Whisper (mis. kata halusinasi seperti `僕も` yang tidak diucapkan di audio, homofon seperti `殺伝` vs `殺連`/JAA, atau `ステラー` vs `Slur`), lalu terjemahkan/poles ke Bahasa Indonesia yang akurat dan patuh EYD V!'
      : '',
    '- Gunakan **Style Sheet**, **Glosarium**, **Konteks Anime**, dan **Dialog Sebelumnya** agar panggilan nama, kata ganti (`aku/kau` vs `saya/Anda`), dan istilah selalu konsisten.',
    '- **Sambungan kalimat lintas baris (multi-line):** rapikan sambungan sesuai pola EYD V berikut:',
    '  - Sambungan normal/cepat yang terpotong ke baris berikutnya → gunakan ` ...` (`kata ...` di akhir baris 1 dan `... kata` di awal baris 2, atau `kata ... kata` jika dalam satu baris).',
    '  - Ada jeda dramatis / keraguan / berhenti → gunakan ` ....` (spasi + **4 titik**). Contoh: `Yang bisa mengalahkan kejahatan sejati ....`',
    '  - Ada jeda di batas klausa sebelum koma → gunakan ` ...,`. Contoh: `Aku akan ..., memukulnya.`',
    '  - Baris lanjutan diawali `... ` lalu huruf kecil (kecuali awal kalimat baru atau nama diri).',
    '- Jika `source` Jepang ada dan tampak seperti **salah dengar Whisper** (mis. nama karakter meleset seperti `ステラー` -> `Slur` atau `殺伝` -> `JAA` sesuai konteks anime), perbaiki namanya bila yakin dari konteks anime, ATAU beri `"flag": true` + alasan singkat di `"reason"` jika ambigu — JANGAN mengarang fakta baru yang tidak ada di `source`.',
    '- **JANGAN** menambahkan kembali `{source}` ke dalam field `text` (sistem akan memasang ulang secara otomatis).',
    generateVariants
      ? [
          '',
          'MODE VARIASI QC (BERPIKIR MENDALAM — FOKUS NATURAL & KASUAL):',
          '- **LANGKAH 1 — QC & EYD V tetap wajib** untuk SEMUA baris (termasuk elipsis ` ...` / ` ....`, `kau-`/`ku-`, `di-`/`ke-`, `pun`, kata baku, spasi, dan salah dengar Whisper).',
          '- **LANGKAH 2 — Kapan memberi `options`:**',
          '  - **JIKA** baris hanya butuh perbaikan teknis/EYD (mis. hanya elipsis, tanda baca, `di-`/`ke-`, spasi, typo, nama diri, atau seruan 1–2 kata seperti `Ya!`, `Apa?`, `Jinsuke.`) → **JANGAN** isi `options` (kembalikan `"options": []`).',
          '  - **JIKA** baris memiliki ruang untuk variasi diksi, sinonim, idiom, atau nuansa nada bicara → **berpikirlah keras** seperti editor/QC senior fansub dan berikan **5–6 opsi** yang **benar-benar berbeda** (diksi/sinonim/idiom/struktur kalimat berbeda, BUKAN sekadar beda koma/titik), terutama memperdalam variasi **Natural** dan **Santai/Kasual**:',
          '    - **A (`Natural`)**: Paling luwes, seimbang, akurat, dan patuh EYD V (nilai ini juga dipakai sebagai `text` utama).',
          '    - **B (`Natural 2`)**: Alternatif natural lain dengan **sinonim / susunan kalimat berbeda** dari A (tetap halus dan setia pada makna asli).',
          '    - **C (`Natural 3`)**: Alternatif natural ketiga dengan **pilihan diksi / gaya kalimat berbeda** dari A maupun B.',
          '    - **D (`Santai`)**: Kasual, hidup, terasa seperti dialog anime asli sehari-hari.',
          '    - **E (`Santai 2`)**: Lebih ekspresif, *punchy*, atau idiomatis (nuansa emosi/sikap karakter lebih terasa, tetap masuk akal sesuai konteks).',
          '    - **F (`Ringkas` atau `Sastra`)**: Pilih yang paling berguna — versi lebih padat (CPS rendah) **atau** lebih dramatis/puitis/baku bila cocok dengan adegan.',
          '',
          'FORMAT OUTPUT WAJIB: Kembalikan **HANYA JSON array valid** tanpa teks tambahan atau markdown fence di luar JSON:',
          '[{"id": 1, "text": "Opsi A...", "reason": "alasan QC/diksi singkat", "flag": false, "options": [{"label": "A", "style": "Natural", "text": "..."}, {"label": "B", "style": "Natural 2", "text": "..."}, {"label": "C", "style": "Natural 3", "text": "..."}, {"label": "D", "style": "Santai", "text": "..."}, {"label": "E", "style": "Santai 2", "text": "..."}, {"label": "F", "style": "Ringkas", "text": "..."}]}]',
          'Untuk baris yang hanya perbaikan EYD/elipsis/tanda baca (tanpa variasi nada/diksi): `{"id": 2, "text": "...", "reason": "EYD V: elipsis ....", "flag": false, "options": []}`',
        ].join('\n')
      : [
          '- Jika sebuah baris sudah sempurna, kembalikan `text` apa adanya dengan `"reason": ""` dan `"flag": false`.',
          '',
          'FORMAT OUTPUT WAJIB: Kembalikan **HANYA JSON array valid** tanpa teks tambahan atau markdown fence di luar JSON:',
          '[{"id": 1, "text": "...", "reason": "EYD V: kaukatakan", "flag": false}]',
        ].join('\n'),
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
    const rawOptions = Array.isArray(edited.options) ? edited.options : [];
    const options = rawOptions
      .filter((o) => o && typeof o === 'object' && typeof o.text === 'string' && o.text.trim())
      .slice(0, 6)
      .map((o, idx) => ({
        label: String(o.label || ['A', 'B', 'C', 'D', 'E', 'F'][idx] || String.fromCharCode(65 + idx)).trim().slice(0, 2),
        style: String(o.style || '').trim().slice(0, 18),
        text: o.text.replace(/\s*\{[^\\{}][^}]*\}\s*$/, '').trim(),
      }))
      .filter((o) => o.text.length > 0);
    return {
      id: orig.id,
      text: edited.text,
      reason: String(edited.reason || '').trim(),
      flag: Boolean(edited.flag),
      options,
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
    generateVariants = false,
    animeTitle = '',
    animeContext = '',
    glossary = '',
    audioBase64 = '',
    audioMimeType = 'audio/mpeg',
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
  const canUseAudio = Boolean(audioBase64 && process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim());
  if (audioBase64 && !canUseAudio) {
    emit('Audio attached, but GEMINI_API_KEY is not set — falling back to text-only...', { stage: 'audio_skip' });
  }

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
    `Starting ${parsedItems.length} lines (${totalBatches} batch${totalBatches > 1 ? 'es' : ''}) via ${canUseAudio ? 'gemini-api (with audio)' : effectiveProvider} (${canUseAudio ? 'multimodal' : resolvedModel || 'default'})`,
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
      generateVariants,
      animeTitle,
      animeContext,
      glossary,
      styleSheet,
      prevContext,
      lookahead,
      hasAudio: canUseAudio,
    });

    let batchResult = null;
    let lastErr = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        const raw = canUseAudio
          ? await callGeminiApi(prompt, { signal, audioBase64, audioMimeType })
          : await invokeBackend(prompt, { provider: effectiveProvider, model: resolvedModel, signal });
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
      const finalOptions = Array.isArray(ed.options) && ed.options.length > 0
        ? ed.options.map((o) => ({
            label: o.label,
            style: o.style,
            text: reattachAssTagsAndComments(o.text, item),
            visibleText: o.text,
          }))
        : [];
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
        ...(finalOptions.length > 0 ? { options: finalOptions } : {}),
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
    provider: canUseAudio ? 'gemini-api' : (effectiveProvider === 'auto' ? backendInfo.primary : effectiveProvider),
    model: canUseAudio ? 'gemini-2.5-flash (audio)' : (resolvedModel || ''),
  };
}

/**
 * Recheck a single QC'd subtitle line against its short audio clip using the user's
 * selected provider (agy, claude, codex, gemini CLI, or gemini-api).
 */
async function recheckLineWithAudio(options = {}) {
  const {
    audioBase64 = '',
    audioMimeType = 'audio/mpeg',
    text = '',
    source = '',
    animeTitle = '',
    animeContext = '',
    glossary = '',
    provider = 'auto',
    model = DEFAULT_AGY_MODEL,
    stylePreset = 'natural-anime',
    strictEyd = true,
    signal,
  } = options;

  if (!audioBase64) {
    throw new Error('Missing audio clip data for recheck.');
  }

  const meta = splitAssTextAndComments(String(text || ''));
  const currentSource = String(source || meta.source || '').trim();
  const effectiveProvider = PROVIDERS.includes(provider) ? provider : 'auto';
  const resolvedModel = model ? resolveModel(model, effectiveProvider) : resolveModel(DEFAULT_AGY_MODEL, effectiveProvider);
  const ext = audioMimeType.includes('wav') ? 'wav' : 'mp3';

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'takarir-recheck-'));
  const tempAudioPath = path.join(tempDir, `clip.${ext}`);
  const cleanB64 = audioBase64.includes(',') ? audioBase64.split(',')[1] : audioBase64;

  try {
    fs.writeFileSync(tempAudioPath, Buffer.from(cleanB64, 'base64'));

    const prompt = [
      'Kamu adalah Editor & QC (Quality Check) subtitle anime **Bahasa Indonesia (EYD V)**.',
      `Periksa klip audio pendek berikut (file lokal: ${tempAudioPath}) untuk memverifikasi apakah teks Jepang sumber dan terjemahan Bahasa Indonesia sudah benar.`,
      'Tugasmu:',
      '1. Dengarkan audio dan koreksi teks Jepang sumber (`source`) jika ada kata/nama yang salah dengar atau halusinasi Whisper.',
      '2. Tulis ulang terjemahan Bahasa Indonesia yang akurat sesuai audio, alami, dan patuh EYD V (bentuk terikat `kaukatakan`/`kulihat`, `di-`/`ke-`, `apa pun`, elipsis ` ....`/` ... `, kata baku).',
      stylePreset ? getStylePresetInstructions(stylePreset) : '',
      strictEyd ? 'Pastikan EYD V ketat diterapkan.' : '',
      animeTitle ? `\nAnime: ${animeTitle}` : '',
      animeContext ? `Konteks: ${animeContext}` : '',
      glossary ? `Glosarium:\n${glossary}` : '',
      `\nBaris saat ini (Indonesia): ${meta.visible}`,
      currentSource ? `Teks Jepang sumber saat ini: ${currentSource}` : '',
      '\nKembalikan **HANYA JSON array berisi 1 objek valid** tanpa markdown fence:',
      '[{"text": "...", "source": "...", "reason": "penjelasan singkat koreksi audio/EYD", "flag": false}]',
    ]
      .filter(Boolean)
      .join('\n');

    console.log(`[editor:recheck] Running via provider=${effectiveProvider} model=${resolvedModel || 'default'} clip=${tempAudioPath}`);
    let raw;
    if (effectiveProvider === 'gemini-api') {
      raw = await callGeminiApi(prompt, { signal, audioBase64: cleanB64, audioMimeType });
    } else {
      raw = await invokeBackend(prompt, { provider: effectiveProvider, model: resolvedModel, signal });
    }

    const parsed = parseJsonResponse(raw);
    const item = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!item || typeof item.text !== 'string') {
      throw new Error('Model did not return valid recheck JSON.');
    }

    const verifiedVisible = item.text.replace(/\s*\{[^\\{}][^}]*\}\s*$/, '').trim() || meta.visible;
    const verifiedSource = String(item.source || currentSource).replace(/[{}]/g, '').trim();
    const updatedMeta = {
      ...meta,
      trailingComment: verifiedSource ? ` {${verifiedSource}}` : meta.trailingComment,
    };
    const finalText = reattachAssTagsAndComments(verifiedVisible, updatedMeta);

    return {
      ok: true,
      text: finalText,
      editedVisible: verifiedVisible,
      source: verifiedSource,
      reason: String(item.reason || 'Audio rechecked').trim(),
      flag: Boolean(item.flag),
    };
  } finally {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
}

module.exports = {
  fetchAnimeContext,
  splitAssTextAndComments,
  reattachAssTagsAndComments,
  editLines,
  recheckLineWithAudio,
};
