'use strict';

const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs/promises');
const crypto = require('crypto');

const { detectType, LEGACY_UNSUPPORTED } = require('../lib/fileTypes');
const { parseDocx } = require('../lib/parsers/docx');
const { parseXlsx } = require('../lib/parsers/xlsx');
const { parseCsv, rowsToCsv } = require('../lib/parsers/csv');
const { parsePptx } = require('../lib/parsers/pptx');
const { parsePdf } = require('../lib/parsers/pdf');
const { parseTxt, buildTxt } = require('../lib/builders/txt');

const { buildDocx } = require('../lib/builders/docx');
const { buildXlsx } = require('../lib/builders/xlsx');
const { buildPptx } = require('../lib/builders/pptx');
const { buildPdf } = require('../lib/builders/pdf');

const { editDocumentBlocks, editSpreadsheet, editPresentation } = require('../lib/aiEdit');
const { ClaudeConfigError, ClaudeApiError } = require('../lib/claude');
const { convert, FORMAT_MODEL } = require('../lib/convert');
const { rowsToCsv: rowsToCsvOut } = require('../lib/parsers/csv');

const router = express.Router();

const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB || 25);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 },
});

// In-memory job store. No accounts, no persistence beyond process lifetime -
// jobs are addressed by a random id and cleaned up after download or timeout.
const jobs = new Map();
const JOB_TTL_MS = 30 * 60 * 1000;

function createJob(data) {
  const id = crypto.randomUUID();
  jobs.set(id, { ...data, createdAt: Date.now() });
  setTimeout(() => jobs.delete(id), JOB_TTL_MS).unref?.();
  return id;
}

function cleanFilename(name) {
  const base = path.basename(name, path.extname(name));
  return base.replace(/[^a-z0-9_\- ]/gi, '_').slice(0, 80) || 'document';
}

// Output formats the user may request, with the metadata each download needs.
const OUTPUT_FORMATS = {
  docx: { ext: 'docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  pdf: { ext: 'pdf', mime: 'application/pdf' },
  txt: { ext: 'txt', mime: 'text/plain' },
  xlsx: { ext: 'xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  csv: { ext: 'csv', mime: 'text/csv' },
  pptx: { ext: 'pptx', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
};

/**
 * Turn an edited content model into a downloadable buffer in the requested format.
 * @param {'blocks'|'sheets'|'slides'} sourceModel
 * @param {Array} data - edited content in its native shape
 * @param {string} format - one of OUTPUT_FORMATS keys
 * @param {string} baseName
 * @returns {Promise<{buffer:Buffer, mime:string, ext:string}>}
 */
async function buildOutput(sourceModel, data, format, baseName) {
  const target = FORMAT_MODEL[format];
  if (!target) throw new Error(`Unsupported output format "${format}".`);
  const shaped = convert(sourceModel, data, target);
  const meta = OUTPUT_FORMATS[format];

  let buffer;
  if (format === 'docx') buffer = await buildDocx(shaped, baseName);
  else if (format === 'pdf') buffer = await buildPdf(shaped, baseName);
  else if (format === 'txt') buffer = Buffer.from(buildTxt(shaped), 'utf-8');
  else if (format === 'xlsx') buffer = await buildXlsx(shaped);
  else if (format === 'csv') buffer = Buffer.from(rowsToCsvOut(shaped[0]?.rows || []), 'utf-8');
  else if (format === 'pptx') buffer = await buildPptx(shaped);
  else throw new Error(`Unsupported output format "${format}".`);

  return { buffer, mime: meta.mime, ext: meta.ext };
}

/**
 * POST /api/edit
 * multipart/form-data: file=<the upload>, instruction=<optional custom instruction>
 * Returns { jobId, type, originalName } - actual file content is fetched via /api/download/:jobId
 */
router.post('/edit', upload.single('file'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file was uploaded.' });
  }

  const { originalname, buffer } = req.file;
  const instruction = (req.body.instruction || '').slice(0, 2000);
  const requestedFormat = (req.body.outputFormat || '').toLowerCase().trim();
  const { ext, info } = detectType(originalname);

  if (!info) {
    return res.status(400).json({
      error: `Unsupported file type ".${ext}". Supported: Word (.docx), Excel (.xlsx, .csv), PowerPoint (.pptx), PDF (.pdf), Text (.txt).`,
    });
  }

  if (LEGACY_UNSUPPORTED.has(ext)) {
    return res.status(400).json({
      error: `Legacy ".${ext}" files use an old binary format that this app can't read directly. Please re-save the file as ${ext === 'doc' ? '.docx' : ext === 'xls' ? '.xlsx' : '.pptx'} in Word/Excel/PowerPoint (or Google Docs/Sheets/Slides via "File > Download") and upload that instead.`,
    });
  }

  try {
    const baseName = cleanFilename(originalname);

    if (info.kind === 'document') {
      const { blocks } = await parseDocx(buffer);
      const editedBlocks = await editDocumentBlocks(blocks, instruction);
      const fmt = OUTPUT_FORMATS[requestedFormat] ? requestedFormat : 'docx';
      const { buffer: outBuffer, mime, ext: outExt } = await buildOutput('blocks', editedBlocks, fmt, baseName);
      const filename = `${baseName}-edited.${outExt}`;
      const jobId = createJob({ kind: 'document', buffer: outBuffer, filename, mime });
      return res.json({ jobId, filename, kind: info.kind, format: fmt, blockCount: editedBlocks.length });
    }

    if (info.kind === 'spreadsheet') {
      const { sheets } = await parseXlsx(buffer, false);
      const editedSheets = await editSpreadsheet(sheets, instruction);
      const fmt = OUTPUT_FORMATS[requestedFormat] ? requestedFormat : 'xlsx';
      const { buffer: outBuffer, mime, ext: outExt } = await buildOutput('sheets', editedSheets, fmt, baseName);
      const filename = `${baseName}-edited.${outExt}`;
      const jobId = createJob({ kind: 'spreadsheet', buffer: outBuffer, filename, mime });
      return res.json({ jobId, filename, kind: info.kind, format: fmt, sheetCount: editedSheets.length });
    }

    if (info.kind === 'csv') {
      const text = buffer.toString('utf-8');
      const rows = parseCsv(text);
      const editedSheets = await editSpreadsheet([{ name: 'Sheet1', rows }], instruction);
      const fmt = OUTPUT_FORMATS[requestedFormat] ? requestedFormat : 'csv';
      const { buffer: outBuffer, mime, ext: outExt } = await buildOutput('sheets', editedSheets, fmt, baseName);
      const filename = `${baseName}-edited.${outExt}`;
      const jobId = createJob({ kind: 'csv', buffer: outBuffer, filename, mime });
      return res.json({ jobId, filename, kind: info.kind, format: fmt, rowCount: (editedSheets[0]?.rows || []).length });
    }

    if (info.kind === 'presentation') {
      const { slides } = await parsePptx(buffer);
      const editedSlides = await editPresentation(slides, instruction);
      const fmt = OUTPUT_FORMATS[requestedFormat] ? requestedFormat : 'pptx';
      const { buffer: outBuffer, mime, ext: outExt } = await buildOutput('slides', editedSlides, fmt, baseName);
      const filename = `${baseName}-edited.${outExt}`;
      const jobId = createJob({ kind: 'presentation', buffer: outBuffer, filename, mime });
      return res.json({ jobId, filename, kind: info.kind, format: fmt, slideCount: editedSlides.length });
    }

    if (info.kind === 'pdf') {
      const { blocks } = await parsePdf(buffer);
      const editedBlocks = await editDocumentBlocks(blocks, instruction);
      const fmt = OUTPUT_FORMATS[requestedFormat] ? requestedFormat : 'pdf';
      const { buffer: outBuffer, mime, ext: outExt } = await buildOutput('blocks', editedBlocks, fmt, baseName);
      const filename = `${baseName}-edited.${outExt}`;
      const jobId = createJob({ kind: 'pdf', buffer: outBuffer, filename, mime });
      return res.json({ jobId, filename, kind: info.kind, format: fmt, blockCount: editedBlocks.length });
    }

    if (info.kind === 'text') {
      const text = buffer.toString('utf-8');
      const { blocks } = parseTxt(text);
      const editedBlocks = await editDocumentBlocks(blocks, instruction);
      const fmt = OUTPUT_FORMATS[requestedFormat] ? requestedFormat : 'txt';
      const { buffer: outBuffer, mime, ext: outExt } = await buildOutput('blocks', editedBlocks, fmt, baseName);
      const filename = `${baseName}-edited.${outExt}`;
      const jobId = createJob({ kind: 'text', buffer: outBuffer, filename, mime });
      return res.json({ jobId, filename, kind: info.kind, format: fmt, blockCount: editedBlocks.length });
    }

    return res.status(400).json({ error: 'Unhandled file kind.' });
  } catch (err) {
    return res.status(mapErrorStatus(err)).json({ error: describeError(err) });
  }
});

router.get('/download/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'This file is no longer available. Please re-upload and try again.' });
  }
  res.setHeader('Content-Type', job.mime);
  res.setHeader('Content-Disposition', `attachment; filename="${job.filename}"`);
  res.send(job.buffer);
  jobs.delete(req.params.jobId); // one-time download, nothing lingers
});

function mapErrorStatus(err) {
  if (err instanceof ClaudeConfigError) return 500;
  if (err instanceof ClaudeApiError) return err.status >= 400 && err.status < 500 ? 502 : 502;
  if (err.code === 'CONTENT_TOO_LARGE') return 413;
  return 500;
}

function describeError(err) {
  if (err instanceof ClaudeConfigError) return err.message;
  if (err instanceof ClaudeApiError) return `The AI service couldn't process this request: ${err.body || err.message}`;
  if (err.code === 'CONTENT_TOO_LARGE') return err.message;
  return `Something went wrong while processing this file: ${err.message}`;
}

module.exports = router;
