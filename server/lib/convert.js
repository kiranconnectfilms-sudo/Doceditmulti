'use strict';

/**
 * Cross-format converters.
 *
 * The editors produce three different content models:
 *   - documents/pdf/text → { blocks: [{type:'heading'|'paragraph'|'list'|'table', ...}] }
 *   - spreadsheets/csv   → { sheets: [{ name, rows:[[...]] }] }
 *   - presentations      → { slides: [{ title, bullets:[], notes }] }
 *
 * To let a user download a result in ANY format regardless of what they
 * uploaded, we need to reshape one model into another. These helpers do that
 * with sensible, lossless-where-possible mappings.
 */

/* ---------- blocks <-> slides ---------- */

// A document becomes slides by starting a new slide at each top-level heading.
function blocksToSlides(blocks) {
  const slides = [];
  let current = null;

  const flush = () => { if (current) slides.push(current); };

  for (const b of blocks) {
    if (b.type === 'heading') {
      flush();
      current = { title: b.text || 'Slide', bullets: [], notes: '' };
    } else {
      if (!current) current = { title: 'Overview', bullets: [], notes: '' };
      if (b.type === 'paragraph') current.bullets.push(b.text);
      else if (b.type === 'list') current.bullets.push(...(b.items || []));
      else if (b.type === 'table') {
        // flatten a table into "col: col | col" bullet lines
        (b.rows || []).slice(1).forEach((r) => current.bullets.push(r.join(' | ')));
      }
    }
  }
  flush();
  return slides.length ? slides : [{ title: 'Document', bullets: ['(no content)'], notes: '' }];
}

// Slides become blocks: title → heading, each bullet → its own list, notes → paragraph.
function slidesToBlocks(slides) {
  const blocks = [];
  for (const s of slides) {
    blocks.push({ type: 'heading', level: 1, text: s.title || 'Slide' });
    if (s.bullets && s.bullets.length) blocks.push({ type: 'list', ordered: false, items: s.bullets });
    if (s.notes && s.notes.trim()) blocks.push({ type: 'paragraph', text: s.notes });
  }
  return blocks.length ? blocks : [{ type: 'paragraph', text: '(no content)' }];
}

/* ---------- blocks <-> sheets ---------- */

// Blocks become a single sheet. Real tables map directly to rows; other blocks
// become a two-column [Type, Content] log so nothing is silently dropped.
function blocksToSheets(blocks) {
  const table = blocks.find((b) => b.type === 'table' && Array.isArray(b.rows) && b.rows.length);
  if (table) {
    return [{ name: 'Sheet1', rows: table.rows }];
  }
  const rows = [['Section', 'Content']];
  for (const b of blocks) {
    if (b.type === 'heading') rows.push(['Heading', b.text || '']);
    else if (b.type === 'paragraph') rows.push(['Text', b.text || '']);
    else if (b.type === 'list') (b.items || []).forEach((i) => rows.push(['Item', i]));
  }
  return [{ name: 'Sheet1', rows }];
}

// A sheet becomes blocks: sheet name → heading, rows → one table block.
function sheetsToBlocks(sheets) {
  const blocks = [];
  for (const sheet of sheets) {
    blocks.push({ type: 'heading', level: 1, text: sheet.name || 'Sheet' });
    if (sheet.rows && sheet.rows.length) {
      blocks.push({ type: 'table', rows: sheet.rows.map((r) => r.map((c) => String(c ?? ''))) });
    }
  }
  return blocks.length ? blocks : [{ type: 'paragraph', text: '(empty)' }];
}

/* ---------- slides <-> sheets (via blocks) ---------- */

function slidesToSheets(slides) { return blocksToSheets(slidesToBlocks(slides)); }
function sheetsToSlides(sheets) { return blocksToSlides(sheetsToBlocks(sheets)); }

/**
 * Normalize whatever the editor produced into a requested target model.
 * @param {'blocks'|'sheets'|'slides'} sourceModel - shape of `data`
 * @param {Array} data - the edited content (blocks | sheets | slides array)
 * @param {'blocks'|'sheets'|'slides'} target
 * @returns {Array} content in the target shape
 */
function convert(sourceModel, data, target) {
  if (sourceModel === target) return data;
  const key = `${sourceModel}->${target}`;
  switch (key) {
    case 'blocks->slides': return blocksToSlides(data);
    case 'blocks->sheets': return blocksToSheets(data);
    case 'slides->blocks': return slidesToBlocks(data);
    case 'slides->sheets': return slidesToSheets(data);
    case 'sheets->blocks': return sheetsToBlocks(data);
    case 'sheets->slides': return sheetsToSlides(data);
    default: return data;
  }
}

// Which content model each output format consumes.
const FORMAT_MODEL = {
  docx: 'blocks', pdf: 'blocks', txt: 'blocks',
  xlsx: 'sheets', csv: 'sheets',
  pptx: 'slides',
};

module.exports = {
  blocksToSlides, slidesToBlocks,
  blocksToSheets, sheetsToBlocks,
  slidesToSheets, sheetsToSlides,
  convert, FORMAT_MODEL,
};
