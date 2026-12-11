// src/backend/document/ooxml/docx-pandoc.js —— 委托 pandoc 解析 .docx 内容，mmgrep 保留逻辑分页、blocks 与图片结构
import path from 'node:path';

import { renderPandocGfm, runPandocAst } from './runners.js';

const SOFT_SECTION_CHARS = 800;
const HARD_PAGE_CHARS = 6000;

function inlinesToPlainText(inlines, footnotesOut = null) {
  if (!Array.isArray(inlines)) return '';
  let out = '';
  for (const node of inlines) {
    if (!node || typeof node !== 'object') continue;
    const t = node.t;
    const c = node.c;
    switch (t) {
      case 'Str':
        out += c ?? '';
        break;
      case 'Space':
      case 'SoftBreak':
        out += ' ';
        break;
      case 'LineBreak':
        out += '\n';
        break;
      case 'Code':
        out += Array.isArray(c) ? (c[1] ?? '') : '';
        break;
      case 'Math':
        out += Array.isArray(c) ? (c[1] ?? '') : '';
        break;
      case 'RawInline':
        break;
      case 'Emph':
      case 'Underline':
      case 'Strong':
      case 'Strikeout':
      case 'Superscript':
      case 'Subscript':
      case 'SmallCaps':
        out += inlinesToPlainText(c, footnotesOut);
        break;
      case 'Quoted':
        out += Array.isArray(c) ? inlinesToPlainText(c[1], footnotesOut) : '';
        break;
      case 'Cite':
      case 'Span':
      case 'Link':
        out += Array.isArray(c) ? inlinesToPlainText(c[1], footnotesOut) : '';
        break;
      case 'Image':
        if (Array.isArray(c)) {
          const alt = inlinesToPlainText(c[1]).trim();
          if (alt) out += alt;
        }
        break;
      case 'Note':
        if (footnotesOut && Array.isArray(c)) {
          const fnText = blocksToPlainText(c).trim();
          if (fnText) footnotesOut.push(fnText);
        }
        break;
      default:
        break;
    }
  }
  return out;
}

function tableRowsToText(rows) {
  if (!Array.isArray(rows)) return [];
  const lines = [];
  for (const row of rows) {
    const cells = Array.isArray(row?.[1]) ? row[1] : [];
    const cellTexts = cells.map((cell) => {
      const blocks = Array.isArray(cell?.[4]) ? cell[4] : [];
      return blocksToPlainText(blocks).replace(/\s+/g, ' ').trim();
    });
    if (cellTexts.some(Boolean)) lines.push(cellTexts.join(' | '));
  }
  return lines;
}

function listItemsToText(items, ordered = false, startNum = 1, depth = 0) {
  if (!Array.isArray(items)) return '';
  const pad = '  '.repeat(depth);
  const lines = [];
  items.forEach((itemBlocks, idx) => {
    const prefix = ordered ? `${startNum + idx}. ` : '- ';
    const parts = [];
    for (const blk of itemBlocks ?? []) {
      if (blk?.t === 'BulletList') {
        const sub = listItemsToText(blk.c, false, 1, depth + 1);
        if (sub) parts.push(`\n${sub}`);
      } else if (blk?.t === 'OrderedList') {
        const subStart = Number(blk.c?.[0]?.[0] ?? 1);
        const sub = listItemsToText(blk.c?.[1], true, subStart, depth + 1);
        if (sub) parts.push(`\n${sub}`);
      } else {
        const txt = blockToPlainText(blk).trim();
        if (txt) parts.push(txt);
      }
    }
    const body = parts.join(' ').replace(/\s+\n/g, '\n').trim();
    if (body) lines.push(`${pad}${prefix}${body}`);
  });
  return lines.join('\n');
}

function blockToPlainText(block, footnotesOut = null) {
  if (!block || typeof block !== 'object') return '';
  const { t, c } = block;
  switch (t) {
    case 'Header':
      return inlinesToPlainText(c?.[2], footnotesOut);
    case 'Para':
    case 'Plain':
      return inlinesToPlainText(c, footnotesOut);
    case 'CodeBlock':
      return Array.isArray(c) ? (c[1] ?? '') : '';
    case 'BlockQuote':
      return blocksToPlainText(c, footnotesOut);
    case 'Div':
      return blocksToPlainText(c?.[1], footnotesOut);
    case 'LineBlock':
      return Array.isArray(c)
        ? c.map((line) => inlinesToPlainText(line, footnotesOut)).join('\n')
        : '';
    case 'BulletList':
      return listItemsToText(c, false, 1, 0);
    case 'OrderedList':
      return listItemsToText(c?.[1], true, Number(c?.[0]?.[0] ?? 1), 0);
    case 'DefinitionList':
      return Array.isArray(c)
        ? c.map(([term, defs]) => {
          const tText = inlinesToPlainText(term, footnotesOut).trim();
          const dText = (defs ?? []).map((d) => blocksToPlainText(d, footnotesOut).trim()).filter(Boolean).join('; ');
          return dText ? `${tText}: ${dText}` : tText;
        }).filter(Boolean).join('\n')
        : '';
    case 'Table': {
      const capBlocks = c?.[1]?.[1];
      const cap = Array.isArray(capBlocks) ? blocksToPlainText(capBlocks).trim() : '';
      const headRows = tableRowsToText(c?.[3]?.[1]);
      const bodyLines = [];
      for (const tbody of c?.[4] ?? []) {
        bodyLines.push(...tableRowsToText(tbody?.[2]));
        bodyLines.push(...tableRowsToText(tbody?.[3]));
      }
      const footRows = tableRowsToText(c?.[5]?.[1]);
      return [cap, ...headRows, ...bodyLines, ...footRows].filter(Boolean).join('\n');
    }
    case 'Figure':
      return blocksToPlainText(c?.[2], footnotesOut);
    default:
      return '';
  }
}

function blocksToPlainText(blocks, footnotesOut = null) {
  if (!Array.isArray(blocks)) return '';
  return blocks
    .map((b) => blockToPlainText(b, footnotesOut).trim())
    .filter(Boolean)
    .join('\n\n');
}

function isDisplayMathOnly(inlines) {
  if (!Array.isArray(inlines) || inlines.length === 0) return false;
  let hasDisplay = false;
  for (const n of inlines) {
    if (n?.t === 'Math' && n?.c?.[0]?.t === 'DisplayMath') {
      hasDisplay = true;
    } else if (n?.t !== 'Space' && n?.t !== 'SoftBreak') {
      return false;
    }
  }
  return hasDisplay;
}

/** 展平 Div、展开 Figure 并重写 Image 目标路径到 `media/<name>`。 */
function normalizeAstBlocks(blocks, mediaLookup, onAssetRef) {
  if (!Array.isArray(blocks)) return [];

  function rewriteInlines(inlines) {
    if (!Array.isArray(inlines)) return [];
    return inlines.map((node) => {
      if (!node || typeof node !== 'object') return node;
      if (node.t === 'Image' && Array.isArray(node.c)) {
        const [attrTuple, altInlines, targetTuple] = node.c;
        const rawUrl = String(targetTuple?.[0] ?? '');
        const title = String(targetTuple?.[1] ?? '');
        const matched = resolveMediaMatch(rawUrl, mediaLookup);
        const cleanUrl = matched ? matched.relPath : rawUrl;
        if (matched && onAssetRef) onAssetRef(matched);
        // 清除 width/height 属性，确保 GFM 输出干净的 ![](media/...)
        const cleanAttr = [attrTuple?.[0] ?? '', attrTuple?.[1] ?? [], []];
        return {
          t: 'Image',
          c: [cleanAttr, rewriteInlines(altInlines), [cleanUrl, title]],
        };
      }
      if (node.t === 'Note' && Array.isArray(node.c)) {
        return { t: 'Note', c: normalizeAstBlocks(node.c, mediaLookup, onAssetRef) };
      }
      if ((node.t === 'Emph' || node.t === 'Underline' || node.t === 'Strong'
        || node.t === 'Strikeout' || node.t === 'Superscript' || node.t === 'Subscript'
        || node.t === 'SmallCaps') && Array.isArray(node.c)) {
        return { t: node.t, c: rewriteInlines(node.c) };
      }
      if ((node.t === 'Link' || node.t === 'Span' || node.t === 'Cite') && Array.isArray(node.c)) {
        return { t: node.t, c: [node.c[0], rewriteInlines(node.c[1]), ...node.c.slice(2)] };
      }
      if (node.t === 'Quoted' && Array.isArray(node.c)) {
        return { t: 'Quoted', c: [node.c[0], rewriteInlines(node.c[1])] };
      }
      return node;
    });
  }

  const out = [];
  for (const blk of blocks) {
    if (!blk || typeof blk !== 'object') continue;
    if (blk.t === 'Div' && Array.isArray(blk.c?.[1])) {
      out.push(...normalizeAstBlocks(blk.c[1], mediaLookup, onAssetRef));
      continue;
    }
    if (blk.t === 'Figure' && Array.isArray(blk.c)) {
      const capBlocks = blk.c[1]?.[1];
      const inner = normalizeAstBlocks(blk.c[2] ?? [], mediaLookup, onAssetRef);
      for (const sub of inner) {
        if (sub.t === 'Plain') out.push({ t: 'Para', c: sub.c });
        else out.push(sub);
      }
      if (Array.isArray(capBlocks) && capBlocks.length > 0) {
        const capText = blocksToPlainText(capBlocks).trim();
        const innerText = blocksToPlainText(inner).trim();
        if (capText && capText !== innerText) {
          out.push(...normalizeAstBlocks(capBlocks, mediaLookup, onAssetRef));
        }
      }
      continue;
    }
    if (blk.t === 'Header' && Array.isArray(blk.c)) {
      out.push({ t: 'Header', c: [blk.c[0], blk.c[1], rewriteInlines(blk.c[2])] });
      continue;
    }
    if ((blk.t === 'Para' || blk.t === 'Plain') && Array.isArray(blk.c)) {
      out.push({ t: blk.t, c: rewriteInlines(blk.c) });
      continue;
    }
    if (blk.t === 'BlockQuote' && Array.isArray(blk.c)) {
      out.push({ t: 'BlockQuote', c: normalizeAstBlocks(blk.c, mediaLookup, onAssetRef) });
      continue;
    }
    if (blk.t === 'BulletList' && Array.isArray(blk.c)) {
      out.push({
        t: 'BulletList',
        c: blk.c.map((item) => normalizeAstBlocks(item, mediaLookup, onAssetRef)),
      });
      continue;
    }
    if (blk.t === 'OrderedList' && Array.isArray(blk.c)) {
      out.push({
        t: 'OrderedList',
        c: [blk.c[0], (blk.c[1] ?? []).map((item) => normalizeAstBlocks(item, mediaLookup, onAssetRef))],
      });
      continue;
    }
    if (blk.t === 'Table' && Array.isArray(blk.c)) {
      const rewriteCell = (cell) => [
        cell[0], cell[1], cell[2], cell[3],
        normalizeAstBlocks(cell[4] ?? [], mediaLookup, onAssetRef),
      ];
      const rewriteRows = (rows) => (rows ?? []).map((row) => [row[0], (row[1] ?? []).map(rewriteCell)]);
      const thead = [blk.c[3]?.[0] ?? ['', [], []], rewriteRows(blk.c[3]?.[1])];
      const tbodies = (blk.c[4] ?? []).map((tb) => [
        tb[0], tb[1], rewriteRows(tb[2]), rewriteRows(tb[3]),
      ]);
      const tfoot = [blk.c[5]?.[0] ?? ['', [], []], rewriteRows(blk.c[5]?.[1])];
      out.push({ t: 'Table', c: [blk.c[0], blk.c[1], blk.c[2], thead, tbodies, tfoot] });
      continue;
    }
    out.push(blk);
  }
  return out;
}

function buildMediaLookup(mediaFiles) {
  const byAbs = new Map();
  const byRel = new Map();
  const byBase = new Map();
  for (const item of mediaFiles ?? []) {
    if (item.absPath) byAbs.set(path.resolve(item.absPath), item);
    if (item.relPath) byRel.set(item.relPath, item);
    const base = path.basename(item.relPath || item.absPath || '');
    if (base && !byBase.has(base)) byBase.set(base, item);
  }
  return { byAbs, byRel, byBase };
}

function resolveMediaMatch(rawUrl, lookup) {
  if (!rawUrl || !lookup) return null;
  if (lookup.byRel.has(rawUrl)) return lookup.byRel.get(rawUrl);
  const resolved = path.resolve(rawUrl);
  if (lookup.byAbs.has(resolved)) return lookup.byAbs.get(resolved);
  const base = path.basename(rawUrl);
  if (lookup.byBase.has(base)) return lookup.byBase.get(base);
  return null;
}

function extractMmgrepBlocksFromAst(astBlocks) {
  const blocks = [];
  let hasNotes = false;

  for (const blk of astBlocks) {
    if (!blk || typeof blk !== 'object') continue;
    const footnotes = [];
    if (blk.t === 'Header') {
      const level = Math.max(1, Math.min(6, Number(blk.c?.[0] ?? 1)));
      const text = inlinesToPlainText(blk.c?.[2], footnotes).replace(/\s+/g, ' ').trim();
      if (text) blocks.push({ type: 'heading', level, text });
    } else if (blk.t === 'Table') {
      const capBlocks = blk.c?.[1]?.[1];
      const caption = Array.isArray(capBlocks) ? blocksToPlainText(capBlocks).trim() : '';
      const text = blockToPlainText(blk).trim();
      if (text) blocks.push({ type: 'table', text, caption: caption || null });
    } else if (blk.t === 'BulletList' || blk.t === 'OrderedList') {
      const text = blockToPlainText(blk).trim();
      if (text) blocks.push({ type: 'list', text });
    } else if (blk.t === 'Para' || blk.t === 'Plain') {
      const text = inlinesToPlainText(blk.c, footnotes).trim();
      if (text) {
        blocks.push({
          type: isDisplayMathOnly(blk.c) ? 'equation' : 'paragraph',
          text,
        });
      }
    } else if (blk.t !== 'HorizontalRule' && blk.t !== 'RawBlock') {
      const text = blockToPlainText(blk, footnotes).trim();
      if (text) blocks.push({ type: 'paragraph', text });
    }

    for (const fn of footnotes) {
      hasNotes = true;
      blocks.push({ type: 'footnote', text: fn });
    }
  }

  return { blocks, hasNotes };
}

/**
 * 纯结构规划：将 Pandoc AST 切分为逻辑页、mmgrep `blocks` 并记录每张图片的归属页。
 */
export function pandocAstToPlan(ast, { mediaFiles = [] } = {}) {
  const apiVersion = ast?.['pandoc-api-version'] ?? [1, 23, 1];
  const meta = ast?.meta ?? {};
  const rawBlocks = Array.isArray(ast?.blocks) ? ast.blocks : [];
  const lookup = buildMediaLookup(mediaFiles);

  const assetPageMap = new Map();
  const normalized = normalizeAstBlocks(rawBlocks, lookup, null);

  // 决定逻辑分页用的顶层标题级别（优先 H1，其次 H2）
  let hasH1 = false;
  let hasH2 = false;
  for (const blk of normalized) {
    if (blk.t === 'Header') {
      const lvl = Number(blk.c?.[0] ?? 1);
      if (lvl === 1) hasH1 = true;
      else if (lvl === 2) hasH2 = true;
    }
  }
  const splitLevel = hasH1 ? 1 : (hasH2 ? 2 : null);

  const pageAstBuckets = [];
  let current = { astBlocks: [], charCount: 0, hasSplitHeading: false };
  const flushBucket = () => {
    if (current.astBlocks.length > 0) {
      pageAstBuckets.push(current);
      current = { astBlocks: [], charCount: 0, hasSplitHeading: false };
    }
  };

  for (const blk of normalized) {
    if (blk.t === 'HorizontalRule') {
      if (current.charCount >= SOFT_SECTION_CHARS) {
        flushBucket();
        continue;
      }
    }
    const textLen = blockToPlainText(blk).length;
    if (blk.t === 'Header' && splitLevel !== null) {
      const lvl = Number(blk.c?.[0] ?? 1);
      if (lvl <= splitLevel && current.astBlocks.length > 0
        && (current.hasSplitHeading || current.charCount >= SOFT_SECTION_CHARS)) {
        flushBucket();
      }
      if (lvl <= splitLevel) current.hasSplitHeading = true;
    } else if (current.astBlocks.length > 0 && current.charCount >= HARD_PAGE_CHARS) {
      flushBucket();
    }

    current.astBlocks.push(blk);
    current.charCount += textLen;
  }
  flushBucket();

  if (pageAstBuckets.length === 0) {
    pageAstBuckets.push({ astBlocks: [], charCount: 0, hasSplitHeading: false });
  }

  let anyHasNotes = false;
  const pagePlans = pageAstBuckets.map((bucket, idx) => {
    const pageNum = idx + 1;
    // 记录本页首次引用到的图片资产页码
    normalizeAstBlocks(bucket.astBlocks, lookup, (asset) => {
      if (!assetPageMap.has(asset.relPath)) assetPageMap.set(asset.relPath, pageNum);
    });
    const { blocks, hasNotes } = extractMmgrepBlocksFromAst(bucket.astBlocks);
    if (hasNotes) anyHasNotes = true;
    return {
      page: pageNum,
      astBlocks: bucket.astBlocks,
      blocks,
      hasNotes,
    };
  });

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
    apiVersion,
    meta,
    pageCount: pagePlans.length,
    anyHasNotes,
    pagePlans,
    assets,
  };
}

/**
 * 使用 pandoc 解析 `.docx` 为 mmgrep 文档结构。
 */
export async function parseDocx(filePath, {
  workDir,
  signal,
  runAst = runPandocAst,
  renderGfm = renderPandocGfm,
  collectMedia = null,
} = {}) {
  const { collectMediaFiles } = collectMedia
    ? { collectMediaFiles: collectMedia }
    : await import('./runners.js');

  const mediaWorkDir = path.join(workDir, 'pandoc-media');
  const ast = await runAst(filePath, { mediaDir: mediaWorkDir, signal });
  const mediaFiles = await collectMediaFiles(mediaWorkDir);
  const plan = pandocAstToPlan(ast, { mediaFiles });

  let pageTexts;
  if (plan.pagePlans.length === 1 || !plan.anyHasNotes) {
    // 合并成一次 pandoc json -> gfm 调用，用 HTML 注释标出逻辑页边界
    const combinedBlocks = [];
    plan.pagePlans.forEach((p, idx) => {
      if (idx > 0) {
        combinedBlocks.push({ t: 'RawBlock', c: ['html', `<!--MMGREP_PAGE_BREAK_${idx}-->`] });
      }
      combinedBlocks.push(...p.astBlocks);
    });
    const gfm = combinedBlocks.length > 0
      ? await renderGfm({
        'pandoc-api-version': plan.apiVersion,
        meta: {},
        blocks: combinedBlocks,
      }, { signal })
      : '';
    pageTexts = gfm.split(/\n?<!--MMGREP_PAGE_BREAK_\d+-->\n?/).map((s) => s.trim());
    while (pageTexts.length < plan.pagePlans.length) pageTexts.push('');
  } else {
    // 有跨页脚注时逐页渲染，确保 `[^1]: ...` 定义落在引用该脚注的那一页上
    pageTexts = await Promise.all(
      plan.pagePlans.map(async (p) => {
        if (p.astBlocks.length === 0) return '';
        const gfm = await renderGfm({
          'pandoc-api-version': plan.apiVersion,
          meta: {},
          blocks: p.astBlocks,
        }, { signal });
        return gfm.trim();
      }),
    );
  }

  const pages = plan.pagePlans.map((p, idx) => ({
    page: p.page,
    text: pageTexts[idx] ?? '',
    blocks: p.blocks,
  }));

  return {
    pageCount: pages.length,
    width: null,
    height: null,
    unit: null,
    pages,
    assets: plan.assets,
  };
}
