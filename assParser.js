const assParser = require('ass-parser');
const assStringify = require('ass-stringify');

/**
 * Locate the [Events] section in an ASS AST.
 * @param {Array} ast
 * @returns {object|undefined}
 */
function findEventsSection(ast) {
  if (!Array.isArray(ast)) {
    return undefined;
  }
  return ast.find((section) => section && section.section === 'Events');
}

/**
 * Parse raw .ass subtitle text and collect unique dialogue styles and counts.
 * @param {string} rawText
 * @returns {{ ast: Array, styles: string[], styleCounts: Record<string, number> }}
 */
function parseAss(rawText) {
  if (typeof rawText !== 'string') {
    throw new TypeError('rawText must be a string');
  }

  const ast = assParser(rawText);
  const eventsSection = findEventsSection(ast);
  const styleCounts = {};

  if (eventsSection && Array.isArray(eventsSection.body)) {
    for (const entry of eventsSection.body) {
      if (!entry || entry.key !== 'Dialogue' || !entry.value) {
        continue;
      }
      const style = entry.value.Style || '';
      styleCounts[style] = (styleCounts[style] || 0) + 1;
    }
  }

  return {
    ast,
    styles: Object.keys(styleCounts),
    styleCounts,
  };
}

/**
 * Extract translatable dialogue lines from an ASS AST, skipping vector drawings
 * and entries whose Style is in excludedStyles.
 * @param {Array} ast
 * @param {string[]} [excludedStyles=[]]
 * @returns {Array<{ id: number, index: number, style: string, speaker: string, text: string }>}
 */
function extractDialogues(ast, excludedStyles = []) {
  const eventsSection = findEventsSection(ast);
  if (!eventsSection || !Array.isArray(eventsSection.body)) {
    return [];
  }

  const excludedSet = new Set(Array.isArray(excludedStyles) ? excludedStyles : []);
  const extracted = [];
  let nextId = 1;

  for (let index = 0; index < eventsSection.body.length; index++) {
    const entry = eventsSection.body[index];
    if (!entry || entry.key !== 'Dialogue' || !entry.value) {
      continue;
    }

    const text = entry.value.Text || '';
    const style = entry.value.Style || '';

    // Skip vector drawing lines and excluded styles without mutating the AST.
    if (text.includes('{\\p1}') || excludedSet.has(style)) {
      continue;
    }

    extracted.push({
      id: nextId++,
      index,
      style,
      speaker: entry.value.Name || '',
      text,
    });
  }

  return extracted;
}

/**
 * Apply translated dialogue texts back onto the ASS AST and stringify to .ass format.
 * @param {Array} ast
 * @param {Array<{ id: number, index: number }>} extractedDialogues
 * @param {Array<{ id: number, text: string }>} translatedItems
 * @returns {string}
 */
function applyTranslations(ast, extractedDialogues, translatedItems) {
  const eventsSection = findEventsSection(ast);
  if (!eventsSection || !Array.isArray(eventsSection.body)) {
    throw new Error('Events section not found in ASS AST');
  }

  const dialogueById = new Map();
  if (Array.isArray(extractedDialogues)) {
    for (const item of extractedDialogues) {
      if (item && item.id != null) {
        dialogueById.set(item.id, item);
      }
    }
  }

  if (Array.isArray(translatedItems)) {
    for (const translated of translatedItems) {
      if (!translated || translated.id == null || typeof translated.text !== 'string') {
        continue;
      }
      const source = dialogueById.get(translated.id);
      if (!source) {
        continue;
      }
      const entry = eventsSection.body[source.index];
      if (entry && entry.key === 'Dialogue' && entry.value) {
        entry.value.Text = translated.text;
      }
    }
  }

  return assStringify(ast);
}

module.exports = {
  parseAss,
  extractDialogues,
  applyTranslations,
};
