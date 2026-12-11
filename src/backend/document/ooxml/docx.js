// src/backend/document/ooxml/docx.js —— docx2md 功能：.docx → 结构化 Markdown + 页面 + 嵌入图片
//
// 对齐并扩展 https://pypi.org/project/docx2md/ ：
//   - 标题（Heading1..6 / Title / Subtitle / outlineLvl / styles.xml 继承）
//   - 有序 / 无序多级列表（numbering.xml numPr + pStyle 兜底，含缩进与编号）
//   - 行内格式（**bold** / *italic* / ~~strike~~ / [text](url) 超链接 / 换行）
//   - 表格（无合并单元格输出 Markdown 管道表；含 colspan / rowspan 输出 HTML <table>）
//   - 文本框（w:txbxContent，经 mc:Choice 去重后内联正文）
//   - 嵌入图片（word/media/*，去重导出并生成 ![alt](media/...)）
//   - 分页符（w:br[@type="page"] / w:pageBreakBefore / 非连续 sectPr → 多页切分）
//   - 脚注 / 尾注引用与正文（word/footnotes.xml / word/endnotes.xml）

import path from 'node:path';

import { ToolError } from '../../../media/interface.js';
import { getZipEntry, readZipEntries } from '../../../media/zip.js';
import {
  RASTER_IMAGE_EXT,
  attr,
  elementChildren,
  findAll,
  findFirst,
  firstChild,
  mimeTypeForExt,
  parseRelationships,
  parseXml,
  resolveZipTarget,
  textContent,
} from './xml.js';
import {
  blocksToMarkdown,
  renderTable,
  sanitizeLinkLabel,
  wrapInline,
} from './markdown.js';

const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

function isOle2(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length >= 8 && buffer.subarray(0, 8).equals(OLE2_MAGIC);
}

/** 解析 word/styles.xml → Map<styleId, { name, basedOn, outlineLvl, numId, ilvl }> */
function parseStyles(xmlBuffer) {
  const styles = new Map();
  if (!xmlBuffer) return styles;
  const root = parseXml(xmlBuffer);
  if (!root) return styles;
  for (const st of elementChildren(root, 'style')) {
    const id = attr(st, 'styleId');
    if (!id) continue;
    const nameNode = firstChild(st, 'name');
    const basedOnNode = firstChild(st, 'basedOn');
    const pPr = firstChild(st, 'pPr');
    const outlineNode = pPr ? firstChild(pPr, 'outlineLvl') : null;
    const numPr = pPr ? firstChild(pPr, 'numPr') : null;
    const ilvlNode = numPr ? firstChild(numPr, 'ilvl') : null;
    const numIdNode = numPr ? firstChild(numPr, 'numId') : null;
    styles.set(id, {
      id,
      name: attr(nameNode, 'val', ''),
      basedOn: attr(basedOnNode, 'val', ''),
      outlineLvl: outlineNode ? Number(attr(outlineNode, 'val')) : null,
      numId: numIdNode ? attr(numIdNode, 'val') : null,
      ilvl: ilvlNode ? Number(attr(ilvlNode, 'val', '0')) : null,
    });
  }
  return styles;
}

/** 解析 word/numbering.xml → Map<numId, Map<ilvl, { ordered, numFmt }>> */
function parseNumbering(xmlBuffer) {
  const numMap = new Map();
  if (!xmlBuffer) return numMap;
  const root = parseXml(xmlBuffer);
  if (!root) return numMap;

  const abstractMap = new Map();
  for (const abs of elementChildren(root, 'abstractNum')) {
    const absId = attr(abs, 'abstractNumId');
    if (!absId) continue;
    const lvls = new Map();
    for (const lvl of elementChildren(abs, 'lvl')) {
      const ilvl = Number(attr(lvl, 'ilvl', '0'));
      const fmtNode = firstChild(lvl, 'numFmt');
      const numFmt = attr(fmtNode, 'val', 'bullet');
      lvls.set(ilvl, {
        numFmt,
        ordered: numFmt !== 'bullet' && numFmt !== 'none',
      });
    }
    abstractMap.set(absId, lvls);
  }

  for (const num of elementChildren(root, 'num')) {
    const numId = attr(num, 'numId');
    const absRef = firstChild(num, 'abstractNumId');
    const absId = attr(absRef, 'val');
    if (!numId || !absId) continue;
    const base = abstractMap.get(absId);
    const lvls = new Map(base ? base.entries() : []);
    for (const ovr of elementChildren(num, 'lvlOverride')) {
      const ilvl = Number(attr(ovr, 'ilvl', '0'));
      const lvl = firstChild(ovr, 'lvl');
      if (!lvl) continue;
      const fmtNode = firstChild(lvl, 'numFmt');
      const numFmt = attr(fmtNode, 'val', 'bullet');
      lvls.set(ilvl, {
        numFmt,
        ordered: numFmt !== 'bullet' && numFmt !== 'none',
      });
    }
    numMap.set(numId, lvls);
  }

  return numMap;
}

/** 解析脚注 / 尾注（word/footnotes.xml | word/endnotes.xml） */
function parseNotes(xmlBuffer, tagName) {
  const notes = new Map();
  if (!xmlBuffer) return notes;
  const root = parseXml(xmlBuffer);
  if (!root) return notes;
  for (const note of elementChildren(root, tagName)) {
    const id = attr(note, 'id');
    const type = attr(note, 'type', '');
    if (!id || type === 'separator' || type === 'continuationSeparator') continue;
    const paras = elementChildren(note, 'p')
      .map((p) => textContent(p).replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    if (paras.length > 0) notes.set(id, paras.join(' '));
  }
  return notes;
}

/** 检查 OOXML 布尔属性（如 `<w:b/>` / `<w:b w:val="1"/>` / `<w:b w:val="false"/>`） */
function isRprFlagOn(rPr, tag) {
  const node = firstChild(rPr, tag);
  if (!node) return false;
  const val = attr(node, 'val');
  if (val === null) return true;
  const lower = val.toLowerCase();
  return lower !== '0' && lower !== 'false' && lower !== 'off';
}

/** 根据 pStyle / styles.xml / outlineLvl 判定标题等级（1..6 或 null） */
function resolveHeadingLevel(pPr, styles) {
  if (!pPr) return null;
  const pStyleNode = firstChild(pPr, 'pStyle');
  const styleId = attr(pStyleNode, 'val', '');

  const matchHeadingName = (name) => {
    if (!name) return null;
    const s = name.trim();
    if (/^title$/i.test(s)) return 1;
    if (/^subtitle$/i.test(s)) return 2;
    const m = /^(?:heading|h)\s*([1-9])$/i.exec(s) ?? /^([1-9])$/.exec(s);
    if (m) return Math.min(Number(m[1]), 6);
    return null;
  };

  let curId = styleId;
  const visited = new Set();
  while (curId && !visited.has(curId)) {
    visited.add(curId);
    const direct = matchHeadingName(curId);
    if (direct !== null) return direct;
    const st = styles.get(curId);
    if (!st) break;
    const byName = matchHeadingName(st.name);
    if (byName !== null) return byName;
    if (Number.isInteger(st.outlineLvl) && st.outlineLvl >= 0 && st.outlineLvl <= 8) {
      return Math.min(st.outlineLvl + 1, 6);
    }
    curId = st.basedOn;
  }

  const outlineNode = firstChild(pPr, 'outlineLvl');
  if (outlineNode) {
    const lvl = Number(attr(outlineNode, 'val'));
    if (Number.isInteger(lvl) && lvl >= 0 && lvl <= 8) {
      return Math.min(lvl + 1, 6);
    }
  }
  return null;
}

/** 解析段落列表信息：{ ordered, ilvl, numId } | null */
function resolveListInfo(pPr, styles, numbering) {
  if (!pPr) return null;
  let numId = null;
  let ilvl = 0;

  const numPr = firstChild(pPr, 'numPr');
  if (numPr) {
    const numIdNode = firstChild(numPr, 'numId');
    const ilvlNode = firstChild(numPr, 'ilvl');
    numId = attr(numIdNode, 'val');
    if (ilvlNode) ilvl = Number(attr(ilvlNode, 'val', '0')) || 0;
  }

  const styleId = attr(firstChild(pPr, 'pStyle'), 'val', '');
  if (!numId && styleId) {
    let curId = styleId;
    const visited = new Set();
    while (curId && !visited.has(curId)) {
      visited.add(curId);
      const st = styles.get(curId);
      if (!st) break;
      if (st.numId) {
        numId = st.numId;
        if (st.ilvl !== null) ilvl = st.ilvl;
        break;
      }
      curId = st.basedOn;
    }
  }

  if (numId && numId !== '0') {
    const lvls = numbering.get(numId);
    const fmt = lvls?.get(ilvl) ?? lvls?.get(0);
    if (fmt && fmt.numFmt === 'none') return null;
    return {
      ordered: Boolean(fmt?.ordered),
      ilvl: Math.max(0, Math.min(ilvl, 8)),
      numId,
    };
  }

  // docx2md 启发式兜底：styleId 以 a / ListBullet / ListNumber 命名
  if (styleId && /^(?:a\d*|list\s*bullet.*|list\s*number.*)$/i.test(styleId)) {
    return {
      ordered: /number/i.test(styleId),
      ilvl: 0,
      numId: `style:${styleId}`,
    };
  }
  return null;
}

/** 从 sectPr 读取首页纸张尺寸（twips → pt，1 pt = 20 twips） */
function extractPageSize(root) {
  const pgSz = findFirst(root, 'pgSz');
  if (!pgSz) return { width: null, height: null, unit: null };
  const w = Number(attr(pgSz, 'w'));
  const h = Number(attr(pgSz, 'h'));
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return { width: null, height: null, unit: null };
  }
  return {
    width: Math.round(w / 20),
    height: Math.round(h / 20),
    unit: 'pt',
  };
}

/**
 * 解析 .docx 二进制流。
 *
 * @param {Buffer|Uint8Array} buffer
 * @returns {{
 *   pageCount: number,
 *   width: number|null,
 *   height: number|null,
 *   unit: 'pt'|null,
 *   pages: Array<{ page: number, text: string, blocks: Array<object> }>,
 *   media: Array<{ id: string, relPath: string, buffer: Buffer, ext: string, mimeType: string, isRaster: boolean, page: number, alt: string }>,
 *   warnings: string[],
 * }}
 */
export function parseDocx(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (isOle2(buf)) {
    throw new ToolError(
      'UNSUPPORTED_MEDIA_TYPE',
      'this looks like a legacy binary .doc (OLE2) file rather than an OOXML .docx archive.',
      'Convert it to .docx or PDF first (e.g. soffice --headless --convert-to pdf <file>).',
    );
  }

  let entries;
  try {
    entries = readZipEntries(buf);
  } catch (err) {
    throw new ToolError('CORRUPT_FILE', `cannot open .docx archive: ${err?.message ?? err}`);
  }

  const docBuf = getZipEntry(entries, 'word/document.xml');
  if (!docBuf) {
    throw new ToolError('CORRUPT_FILE', 'invalid .docx archive: word/document.xml is missing.');
  }
  const docRoot = parseXml(docBuf);
  if (!docRoot) {
    throw new ToolError('CORRUPT_FILE', 'invalid .docx archive: word/document.xml could not be parsed.');
  }

  const body = firstChild(docRoot, 'body') ?? docRoot;
  const rels = parseRelationships(getZipEntry(entries, 'word/_rels/document.xml.rels'));
  const styles = parseStyles(getZipEntry(entries, 'word/styles.xml'));
  const numbering = parseNumbering(getZipEntry(entries, 'word/numbering.xml'));
  const footnotes = parseNotes(getZipEntry(entries, 'word/footnotes.xml'), 'footnote');
  const endnotes = parseNotes(getZipEntry(entries, 'word/endnotes.xml'), 'endnote');

  const { width, height, unit } = extractPageSize(docRoot);
  const warnings = [];

  // 媒体去重表：zipPath → mediaObj
  const mediaByZipPath = new Map();
  const usedFilenames = new Set();
  let mediaSeq = 0;

  function registerMedia(rId, alt, pageNum) {
    if (!rId) return null;
    const rel = rels.get(rId);
    if (!rel || rel.targetMode === 'External' || !rel.target) return null;
    const zipPath = resolveZipTarget('word', rel.target);
    if (mediaByZipPath.has(zipPath)) return mediaByZipPath.get(zipPath);
    const data = getZipEntry(entries, zipPath);
    if (!data) return null;

    mediaSeq += 1;
    const rawBase = path.posix.basename(zipPath) || `image${mediaSeq}.bin`;
    const ext = path.posix.extname(rawBase).toLowerCase();
    let name = rawBase.replace(/[^a-zA-Z0-9._-]/g, '_');
    if (usedFilenames.has(name.toLowerCase())) {
      const stem = path.posix.basename(name, ext);
      name = `${stem}_${mediaSeq}${ext}`;
    }
    usedFilenames.add(name.toLowerCase());

    const item = {
      id: `image${mediaSeq}`,
      relPath: `media/${name}`,
      buffer: data,
      ext,
      mimeType: mimeTypeForExt(ext),
      isRaster: RASTER_IMAGE_EXT.has(ext),
      page: pageNum,
      alt: sanitizeLinkLabel(alt || `image${mediaSeq}`),
    };
    mediaByZipPath.set(zipPath, item);
    return item;
  }

  // 分页状态
  const rawPages = [];
  let currentBlocks = [];
  let currentNotes = [];
  let pendingPageBreak = false;
  const listCounters = new Map();

  function currentPageNumber() {
    return rawPages.length + (pendingPageBreak ? 2 : 1);
  }

  function flushPendingBreak() {
    if (!pendingPageBreak) return;
    rawPages.push({ blocks: currentBlocks, notes: currentNotes });
    currentBlocks = [];
    currentNotes = [];
    pendingPageBreak = false;
  }

  function pushBlock(block) {
    flushPendingBreak();
    if (!block) return;
    // 合并相邻 list block，便于 skim 只抽首条并保持干净 Markdown
    if (block.type === 'list') {
      const prev = currentBlocks[currentBlocks.length - 1];
      if (prev && prev.type === 'list') {
        prev.text = `${prev.text}\n${block.text}`;
        return;
      }
    }
    currentBlocks.push(block);
  }

  /**
   * 抽取容器元素（w:p / w:hyperlink / w:ins 等）内的行内文本与内嵌文本框/图片，
   * 遇到硬分页符 `<w:br w:type="page"/>` 时切分段落切片。
   */
  function extractParagraphSlices(pNode, { allowFormat = true, inTable = false } = {}) {
    const slices = [''];
    const embeddedBoxes = [];

    const appendText = (s) => {
      slices[slices.length - 1] += s;
    };

    const handleEmbeddedObject = (objNode) => {
      // 1) 文本框
      for (const txbx of findAll(objNode, 'txbxContent')) {
        embeddedBoxes.push(txbx);
      }
      // 2) 图片（a:blip 或 v:imagedata）
      const docPr = findFirst(objNode, 'docPr');
      const alt = attr(docPr, 'descr') || attr(docPr, 'title') || attr(docPr, 'name') || '';
      const blips = findAll(objNode, 'blip');
      let mediaOut = '';
      for (const blip of blips) {
        const rId = attr(blip, 'r:embed') || attr(blip, 'embed') || attr(blip, 'r:link') || attr(blip, 'link');
        const media = registerMedia(rId, alt, currentPageNumber());
        if (media) mediaOut += `![${media.alt}](${media.relPath})`;
      }
      if (blips.length === 0) {
        for (const imgData of findAll(objNode, 'imagedata')) {
          const rId = attr(imgData, 'r:id') || attr(imgData, 'id');
          const imgAlt = attr(imgData, 'title') || alt;
          const media = registerMedia(rId, imgAlt, currentPageNumber());
          if (media) mediaOut += `![${media.alt}](${media.relPath})`;
        }
      }
      return mediaOut;
    };

    const walkInline = (node) => {
      for (const ch of elementChildren(node)) {
        const tag = ch.tag;
        if (tag === 'pPr' || tag === 'del' || tag === 'instrText' || tag === 'delText' || tag === 'proofErr') {
          continue;
        }
        if (tag === 'hyperlink') {
          const rId = attr(ch, 'r:id') || attr(ch, 'id');
          const anchor = attr(ch, 'anchor');
          let url = '';
          if (rId && rels.has(rId)) url = rels.get(rId).target;
          else if (anchor) url = `#${anchor}`;
          const linkSlices = [''];
          const walkLink = (linkNode) => {
            for (const sub of elementChildren(linkNode)) {
              if (sub.tag === 'r') {
                linkSlices[0] += renderRun(sub, { allowFormat: false });
              } else if (sub.tag === 'ins' || sub.tag === 'smartTag' || sub.tag === 'sdtContent') {
                walkLink(sub);
              }
            }
          };
          walkLink(ch);
          const label = linkSlices[0].trim();
          if (url && label) appendText(`[${sanitizeLinkLabel(label)}](${url})`);
          else appendText(linkSlices[0]);
          continue;
        }
        if (tag === 'r') {
          appendText(renderRun(ch, { allowFormat }));
          continue;
        }
        if (tag === 'drawing' || tag === 'pict' || tag === 'object') {
          appendText(handleEmbeddedObject(ch));
          continue;
        }
        if (tag === 'ins' || tag === 'smartTag' || tag === 'sdtContent' || tag === 'sdt') {
          walkInline(ch);
        }
      }
    };

    const renderRun = (rNode, { allowFormat: fmtOn }) => {
      const rPr = firstChild(rNode, 'rPr');
      const bold = fmtOn && rPr ? isRprFlagOn(rPr, 'b') : false;
      const italic = fmtOn && rPr ? isRprFlagOn(rPr, 'i') : false;
      const strike = fmtOn && rPr ? isRprFlagOn(rPr, 'strike') : false;

      let bufText = '';
      const flushBuf = () => {
        if (!bufText) return '';
        const formatted = wrapInline(bufText, { bold, italic, strike });
        bufText = '';
        return formatted;
      };

      let out = '';
      for (const child of elementChildren(rNode)) {
        const tag = child.tag;
        if (tag === 'rPr' || tag === 'instrText' || tag === 'delText') continue;
        if (tag === 't') {
          bufText += textContent(child).replaceAll('\u00a0', ' ');
        } else if (tag === 'tab') {
          bufText += ' ';
        } else if (tag === 'noBreakHyphen') {
          bufText += '-';
        } else if (tag === 'softHyphen') {
          // 忽略软连字符
        } else if (tag === 'cr') {
          out += flushBuf();
          out += inTable ? '<br>' : '\n';
        } else if (tag === 'br') {
          const brType = attr(child, 'type', '');
          if (brType === 'page' && !inTable) {
            out += flushBuf();
            if (out) {
              appendText(out);
              out = '';
            }
            slices.push('');
          } else {
            out += flushBuf();
            out += inTable ? '<br>' : '\n';
          }
        } else if (tag === 'footnoteReference') {
          const id = attr(child, 'id');
          if (id && footnotes.has(id)) {
            out += flushBuf();
            out += `[^fn-${id}]`;
            currentNotes.push(`[^fn-${id}]: ${footnotes.get(id)}`);
          }
        } else if (tag === 'endnoteReference') {
          const id = attr(child, 'id');
          if (id && endnotes.has(id)) {
            out += flushBuf();
            out += `[^en-${id}]`;
            currentNotes.push(`[^en-${id}]: ${endnotes.get(id)}`);
          }
        } else if (tag === 'drawing' || tag === 'pict' || tag === 'object') {
          out += flushBuf();
          out += handleEmbeddedObject(child);
        }
      }
      out += flushBuf();
      return out;
    };

    walkInline(pNode);
    return { slices, embeddedBoxes };
  }

  function processTable(tblNode) {
    const tblPr = firstChild(tblNode, 'tblPr');
    const captionNode = tblPr ? firstChild(tblPr, 'tblCaption') : null;
    const explicitCaption = attr(captionNode, 'val', '').trim();

    const rows = elementChildren(tblNode, 'tr');
    if (rows.length === 0) return;

    const matrix = [];
    const activeVMerge = []; // 按列位置追踪正在向下合并的起始单元格 { cell, rowIdx }

    for (const tr of rows) {
      const rowCells = [];
      let colIdx = 0;
      for (const tc of elementChildren(tr, 'tc')) {
        const tcPr = firstChild(tc, 'tcPr');
        const spanNode = tcPr ? firstChild(tcPr, 'gridSpan') : null;
        const colspan = Math.max(1, Number(attr(spanNode, 'val', '1')) || 1);
        const vMergeNode = tcPr ? firstChild(tcPr, 'vMerge') : null;
        const vMergeVal = vMergeNode ? attr(vMergeNode, 'val', 'continue') : null;

        // 提取单元格内容（段落 / 嵌套表格转展平文本）
        const cellParts = [];
        for (const sub of elementChildren(tc)) {
          if (sub.tag === 'p') {
            const { slices } = extractParagraphSlices(sub, { allowFormat: true, inTable: true });
            const joined = slices.join(' ').replace(/\s+/g, ' ').trim();
            if (joined) cellParts.push(joined);
          } else if (sub.tag === 'tbl') {
            const nestedText = textContent(sub).replace(/\s+/g, ' ').trim();
            if (nestedText) cellParts.push(nestedText);
          }
        }
        const cellText = cellParts.join('<br>');

        if (vMergeNode && vMergeVal !== 'restart' && activeVMerge[colIdx]) {
          activeVMerge[colIdx].rowspan += 1;
          if (cellText) {
            activeVMerge[colIdx].text = activeVMerge[colIdx].text
              ? `${activeVMerge[colIdx].text}<br>${cellText}`
              : cellText;
          }
          for (let k = 0; k < colspan; k += 1) {
            rowCells.push({ covered: true, colspan: 1, rowspan: 1, text: '' });
          }
        } else {
          const cellObj = { text: cellText, colspan, rowspan: 1, covered: false };
          rowCells.push(cellObj);
          for (let k = 1; k < colspan; k += 1) {
            rowCells.push({ covered: true, colspan: 1, rowspan: 1, text: '' });
          }
          if (vMergeNode && vMergeVal === 'restart') {
            for (let k = 0; k < colspan; k += 1) activeVMerge[colIdx + k] = cellObj;
          } else {
            for (let k = 0; k < colspan; k += 1) activeVMerge[colIdx + k] = null;
          }
        }
        colIdx += colspan;
      }
      matrix.push(rowCells);
    }

    const rendered = renderTable(matrix, { firstRowHeader: true });
    if (!rendered) return;
    pushBlock({
      type: 'table',
      text: rendered,
      ...(explicitCaption ? { caption: explicitCaption } : {}),
    });
  }

  function processParagraph(pNode) {
    const pPr = firstChild(pNode, 'pPr');
    if (pPr && firstChild(pPr, 'pageBreakBefore')) {
      if (currentBlocks.length > 0 || currentNotes.length > 0) {
        pendingPageBreak = true;
      }
    }

    const headingLevel = resolveHeadingLevel(pPr, styles);
    const listInfo = headingLevel === null ? resolveListInfo(pPr, styles, numbering) : null;
    const { slices, embeddedBoxes } = extractParagraphSlices(pNode, {
      allowFormat: headingLevel === null,
      inTable: false,
    });

    slices.forEach((rawSlice, idx) => {
      if (idx > 0) pendingPageBreak = true;
      const cleaned = rawSlice
        .split('\n')
        .map((line) => line.replace(/[ \t]+/g, ' ').trim())
        .join('\n')
        .trim();
      if (!cleaned) return;

      if (headingLevel !== null && idx === 0) {
        pushBlock({
          type: 'heading',
          level: headingLevel,
          text: cleaned.replace(/\n+/g, ' '),
        });
      } else if (listInfo && idx === 0) {
        const indent = '  '.repeat(listInfo.ilvl);
        let prefix = '- ';
        if (listInfo.ordered) {
          const cKey = `${listInfo.numId}:${listInfo.ilvl}`;
          const nextNum = (listCounters.get(cKey) ?? 0) + 1;
          listCounters.set(cKey, nextNum);
          prefix = `${nextNum}. `;
        }
        pushBlock({
          type: 'list',
          text: `${indent}${prefix}${cleaned.replace(/\n+/g, ' ')}`,
        });
      } else {
        pushBlock({
          type: 'paragraph',
          text: cleaned,
        });
      }
    });

    // 处理嵌入文本框
    for (const box of embeddedBoxes) {
      processContainer(box);
    }

    // 段落内非连续分节符 → 后续内容另起一页
    const sectPr = pPr ? firstChild(pPr, 'sectPr') : null;
    if (sectPr) {
      const sectType = attr(firstChild(sectPr, 'type'), 'val', 'nextPage');
      if (sectType !== 'continuous' && (currentBlocks.length > 0 || currentNotes.length > 0)) {
        pendingPageBreak = true;
      }
    }
  }

  function processContainer(container) {
    for (const node of elementChildren(container)) {
      if (node.tag === 'p') {
        processParagraph(node);
      } else if (node.tag === 'tbl') {
        processTable(node);
      } else if (node.tag === 'sdt') {
        const sdtContent = firstChild(node, 'sdtContent');
        if (sdtContent) processContainer(sdtContent);
      } else if (node.tag === 'customXml' || node.tag === 'ins') {
        processContainer(node);
      }
    }
  }

  processContainer(body);
  if (currentBlocks.length > 0 || currentNotes.length > 0 || rawPages.length === 0) {
    rawPages.push({ blocks: currentBlocks, notes: currentNotes });
  }

  const pages = rawPages.map((entry, idx) => {
    const blocks = [...entry.blocks];
    if (entry.notes.length > 0) {
      blocks.push({ type: 'footnote', text: entry.notes.join('\n') });
    }
    return {
      page: idx + 1,
      blocks,
      text: blocksToMarkdown(blocks),
    };
  });

  return {
    pageCount: pages.length,
    width,
    height,
    unit,
    pages,
    media: [...mediaByZipPath.values()],
    warnings,
  };
}

export default { parseDocx };
