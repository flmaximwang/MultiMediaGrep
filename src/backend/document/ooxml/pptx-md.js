// src/backend/document/ooxml/pptx-md.js —— 委托 pptx2md 解析 .pptx 内容，mmgrep 保留幻灯片分页、blocks、备注与图片结构
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { ToolError } from '../../../media/interface.js';
import { getZipEntry, readZipEntries } from '../../../media/zip.js';
import { collectMediaFiles, runPptx2mdAst } from './runners.js';

const EMU_PER_POINT = 12700;

function emuToPt(emu) {
  const num = Number(emu);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.round((num / EMU_PER_POINT) * 100) / 100;
}

/**
 * 轻量读取 ppt/presentation.xml（无需启动 Python），拿到幻灯片数与 pt 尺寸供 media_probe 使用。
 */
export function inspectPptxQuick(buffer) {
  let entries;
  try {
    entries = readZipEntries(buffer);
  } catch (err) {
    throw new ToolError('INVALID_MEDIA', `invalid .pptx zip container: ${err.message}`);
  }
  const presBuf = getZipEntry(entries, 'ppt/presentation.xml');
  if (!presBuf) {
    throw new ToolError('INVALID_MEDIA', 'missing ppt/presentation.xml inside .pptx archive.');
  }
  const xml = presBuf.toString('utf8');
  const sldIds = xml.match(/<(?:[A-Za-z0-9_]+:)?sldId\b/g) ?? [];
  const szMatch = xml.match(/<(?:[A-Za-z0-9_]+:)?sldSz\b([^>]*)/);
  let width = null;
  let height = null;
  if (szMatch) {
    const attrs = szMatch[1];
    const cx = attrs.match(/\bcx\s*=\s*["'](\d+)["']/);
    const cy = attrs.match(/\bcy\s*=\s*["'](\d+)["']/);
    if (cx) width = emuToPt(cx[1]);
    if (cy) height = emuToPt(cy[1]);
  }
  return {
    pageCount: Math.max(1, sldIds.length),
    width,
    height,
    unit: width !== null && height !== null ? 'pt' : null,
  };
}

function sanitizeLinkLabel(text) {
  return String(text ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .trim();
}

function escapeTableCell(text) {
  return String(text ?? '')
    .replace(/\r?\n/g, '<br>')
    .replace(/\|/g, '\\|')
    .replace(/\s+/g, ' ')
    .trim();
}

function renderRuns(runs) {
  if (!Array.isArray(runs)) return '';
  let out = '';
  for (const run of runs) {
    const raw = String(run?.text ?? '').replaceAll('\u00a0', ' ');
    if (!raw) continue;
    const style = run?.style ?? {};
    const lead = raw.match(/^\s*/)?.[0] ?? '';
    const trail = raw.match(/\s*$/)?.[0] ?? '';
    const core = raw.trim();
    if (!core) {
      out += raw;
      continue;
    }

    let formatted = core;
    if (style.is_strong && style.is_accent) {
      formatted = `***${core}***`;
    } else if (style.is_strong) {
      formatted = `**${core}**`;
    } else if (style.is_accent) {
      formatted = `*${core}*`;
    }
    if (style.hyperlink && !style.hyperlink.startsWith('error:')) {
      formatted = `[${sanitizeLinkLabel(formatted)}](${style.hyperlink})`;
    }
    out += `${lead}${formatted}${trail}`;
  }
  return out;
}

function renderTableElement(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return '';
  const colCount = Math.max(...rows.map((r) => (Array.isArray(r) ? r.length : 0)), 0);
  if (colCount === 0) return '';

  const renderedRows = rows.map((row) => {
    const cells = [];
    for (let c = 0; c < colCount; c += 1) {
      cells.push(escapeTableCell(renderRuns(row?.[c] ?? [])));
    }
    return `| ${cells.join(' | ')} |`;
  });
  const sep = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`;
  return [renderedRows[0], sep, ...renderedRows.slice(1)].join('\n');
}

function buildMediaLookup(mediaFiles) {
  const byRel = new Map();
  const byBase = new Map();
  for (const item of mediaFiles ?? []) {
    if (item.relPath) byRel.set(item.relPath, item);
    const base = path.basename(item.relPath || item.absPath || '');
    if (base && !byBase.has(base)) byBase.set(base, item);
  }
  return { byRel, byBase };
}

function matchMediaFile(rawPath, lookup) {
  if (!rawPath || !lookup) return null;
  const norm = String(rawPath).replace(/\\/g, '/');
  if (lookup.byRel.has(norm)) return lookup.byRel.get(norm);
  const base = path.basename(norm);
  if (lookup.byBase.has(base)) return lookup.byBase.get(base);
  return null;
}

/**
 * 纯结构映射：将 pptx2md 输出的 JSON AST（ParsedPresentation）转为 mmgrep 文档结构。
 */
export function pptxAstToDocument(parsed, {
  mediaFiles = [],
  width = null,
  height = null,
} = {}) {
  const rawSlides = Array.isArray(parsed?.slides) ? parsed.slides : [];
  const lookup = buildMediaLookup(mediaFiles);
  const assetPageMap = new Map();

  const pages = rawSlides.map((slide, idx) => {
    const pageNum = idx + 1;
    const elements = slide?.type === 'MultiColumn'
      ? [...(slide.preface ?? []), ...(slide.columns ?? [])]
      : (slide?.elements ?? []);

    const mdChunks = [];
    const blocks = [];
    let listLines = [];

    const flushList = () => {
      if (listLines.length === 0) return;
      const text = listLines.join('\n');
      mdChunks.push(text);
      blocks.push({ type: 'list', text });
      listLines = [];
    };

    for (const el of elements) {
      if (!el || typeof el !== 'object') continue;
      if (el.type === 'ListItem') {
        const level = Math.max(0, Math.min(8, Number(el.level ?? 0)));
        const text = renderRuns(el.content).replace(/\s+/g, ' ').trim();
        if (text) listLines.push(`${'  '.repeat(level)}- ${text}`);
        continue;
      }

      flushList();

      if (el.type === 'Title') {
        const level = Math.max(1, Math.min(6, Number(el.level ?? 1)));
        const titleText = String(el.content ?? '').replace(/\s+/g, ' ').trim();
        if (titleText) {
          mdChunks.push(`${'#'.repeat(level)} ${titleText}`);
          blocks.push({ type: 'heading', level, text: titleText });
        }
      } else if (el.type === 'Paragraph') {
        const paraText = renderRuns(el.content).trim();
        if (paraText) {
          mdChunks.push(paraText);
          blocks.push({ type: 'paragraph', text: paraText });
        }
      } else if (el.type === 'Table') {
        const tableMd = renderTableElement(el.content);
        if (tableMd) {
          mdChunks.push(tableMd);
          blocks.push({ type: 'table', text: tableMd, caption: null });
        }
      } else if (el.type === 'Image') {
        const matched = matchMediaFile(el.path, lookup);
        if (matched) {
          if (!assetPageMap.has(matched.relPath)) assetPageMap.set(matched.relPath, pageNum);
          const alt = String(el.alt_text ?? '').replace(/[\r\n]+/g, ' ').trim();
          mdChunks.push(`![${sanitizeLinkLabel(alt)}](${matched.relPath})`);
        }
      }
    }
    flushList();

    const notesText = (Array.isArray(slide?.notes) ? slide.notes : [])
      .map((n) => String(n ?? '').trim())
      .filter(Boolean)
      .join('\n\n');
    if (notesText) {
      mdChunks.push(`---\n\n### Speaker Notes\n\n${notesText}`);
      blocks.push({ type: 'caption', text: notesText });
    }

    return {
      page: pageNum,
      text: mdChunks.join('\n\n').trim(),
      blocks,
    };
  });

  if (pages.length === 0) {
    pages.push({ page: 1, text: '', blocks: [] });
  }

  const assets = [];
  let imgIdx = 0;
  for (const item of mediaFiles ?? []) {
    imgIdx += 1;
    assets.push({
      id: `image${imgIdx}`,
      relPath: item.relPath,
      buffer: item.buffer,
      mimeType: item.mimeType,
      bytes: item.bytes,
      page: assetPageMap.get(item.relPath) ?? null,
    });
  }

  return {
    pageCount: pages.length,
    width,
    height,
    unit: width !== null && height !== null ? 'pt' : null,
    pages,
    assets,
  };
}

/**
 * 使用 pptx2md 解析 `.pptx` 为 mmgrep 文档结构。
 */
export async function parsePptx(filePath, {
  workDir,
  buffer = null,
  signal,
  runAst = runPptx2mdAst,
  collectMedia = collectMediaFiles,
} = {}) {
  const rawBuffer = buffer ?? await readFile(filePath);
  const quick = inspectPptxQuick(rawBuffer);
  const jsonPath = path.join(workDir, 'slides.json');
  const mediaDir = path.join(workDir, 'media');
  const parsed = await runAst(filePath, { jsonPath, mediaDir, signal });
  const mediaFiles = await collectMedia(mediaDir);

  return pptxAstToDocument(parsed, {
    mediaFiles,
    width: quick.width,
    height: quick.height,
  });
}
