// src/backend/document/ooxml/pptx.js —— pptx2md 功能：.pptx → 逐页结构化 Markdown + 演讲者备注 + 嵌入图片
//
// 对齐并扩展 https://github.com/ssine/pptx2md ：
//   - 按 presentation.xml sldIdLst 精确幻灯片顺序（不按文件名字典序）
//   - 递归打平分组形状（p:grpSp），传播分组坐标变换
//   - 从上到下、从左到右阅读序 + 多栏自动检测（multi-column）
//   - 标题 / 副标题识别（含 slideLayout 占位符继承）
//   - 嵌套无序 / 有序列表（a:pPr lvl / buChar / buAutoNum / buNone）
//   - 行内格式（**bold** / *italic* / ~~strike~~ / [text](url) 超链接 / 换行）
//   - 表格（a:tbl，支持 gridSpan / rowSpan / hMerge / vMerge）
//   - 嵌入图片（p:pic → ppt/media/*，去重导出并生成 ![alt](media/...)）
//   - SmartArt（diagrams/data*.xml）与图表（charts/chart*.xml）文本抽取
//   - 演讲者备注（notesSlides/notesSlide*.xml）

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
const EMU_PER_PT = 12700;

function isOle2(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length >= 8 && buffer.subarray(0, 8).equals(OLE2_MAGIC);
}

function isAttrTrue(val) {
  if (val === null || val === undefined) return false;
  const s = String(val).toLowerCase();
  return s === '1' || s === 'true' || s === 'on';
}

/** 读取 2D xfrm 坐标框：{ left, top, width, height }（EMU） */
function readXfrm(xfrmNode) {
  if (!xfrmNode) return null;
  const off = firstChild(xfrmNode, 'off');
  const ext = firstChild(xfrmNode, 'ext');
  const chOff = firstChild(xfrmNode, 'chOff');
  const chExt = firstChild(xfrmNode, 'chExt');
  if (!off || !ext) return null;
  const left = Number(attr(off, 'x', '0')) || 0;
  const top = Number(attr(off, 'y', '0')) || 0;
  const width = Number(attr(ext, 'cx', '0')) || 0;
  const height = Number(attr(ext, 'cy', '0')) || 0;
  return {
    left,
    top,
    width,
    height,
    chLeft: chOff ? (Number(attr(chOff, 'x', '0')) || 0) : left,
    chTop: chOff ? (Number(attr(chOff, 'y', '0')) || 0) : top,
    chWidth: chExt ? (Number(attr(chExt, 'cx', '0')) || 0) : width,
    chHeight: chExt ? (Number(attr(chExt, 'cy', '0')) || 0) : height,
  };
}

/** 把子坐标从 group 内部坐标系映射到父坐标系 */
function mapBoxIntoGroup(childBox, groupXfrm) {
  if (!groupXfrm) return childBox;
  if (!childBox) {
    return {
      left: groupXfrm.left,
      top: groupXfrm.top,
      width: groupXfrm.width,
      height: groupXfrm.height,
    };
  }
  const scaleX = groupXfrm.chWidth > 0 ? groupXfrm.width / groupXfrm.chWidth : 1;
  const scaleY = groupXfrm.chHeight > 0 ? groupXfrm.height / groupXfrm.chHeight : 1;
  return {
    left: groupXfrm.left + (childBox.left - groupXfrm.chLeft) * scaleX,
    top: groupXfrm.top + (childBox.top - groupXfrm.chTop) * scaleY,
    width: childBox.width * scaleX,
    height: childBox.height * scaleY,
  };
}

/** 从 slideLayout 读取占位符类型与默认坐标框（idx → { type, box }） */
function parseSlideLayout(entries, slideRels) {
  const byIdx = new Map();
  const byType = new Map();
  let layoutTarget = null;
  for (const rel of slideRels.values()) {
    if (rel.type.endsWith('/slideLayout')) {
      layoutTarget = resolveZipTarget('ppt/slides', rel.target);
      break;
    }
  }
  if (!layoutTarget) return { byIdx, byType };
  const layoutBuf = getZipEntry(entries, layoutTarget);
  if (!layoutBuf) return { byIdx, byType };
  const root = parseXml(layoutBuf);
  const spTree = root ? findFirst(root, 'spTree') : null;
  if (!spTree) return { byIdx, byType };

  for (const sp of elementChildren(spTree, 'sp')) {
    const nvPr = findFirst(sp, 'nvPr');
    const ph = nvPr ? firstChild(nvPr, 'ph') : null;
    if (!ph) continue;
    const type = attr(ph, 'type', '');
    const idx = attr(ph, 'idx', '');
    const spPr = firstChild(sp, 'spPr');
    const xfrm = spPr ? firstChild(spPr, 'xfrm') : null;
    const box = readXfrm(xfrm);
    const info = { type, idx, box };
    if (idx) byIdx.set(idx, info);
    if (type) byType.set(type, info);
  }
  return { byIdx, byType };
}

/** 从 presentation.xml 读取幻灯片尺寸与路径列表 */
function resolveSlideOrder(entries) {
  const presBuf = getZipEntry(entries, 'ppt/presentation.xml');
  if (!presBuf) {
    // 兜底：若没有 presentation.xml，按 slideN.xml 自然序扫
    const slides = [];
    for (const key of entries.keys()) {
      const m = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(key);
      if (m) slides.push({ num: Number(m[1]), path: key });
    }
    slides.sort((a, b) => a.num - b.num);
    return {
      width: null,
      height: null,
      unit: null,
      slidePaths: slides.map((s) => s.path),
    };
  }

  const root = parseXml(presBuf);
  if (!root) {
    throw new ToolError('CORRUPT_FILE', 'invalid .pptx archive: ppt/presentation.xml could not be parsed.');
  }

  const sldSz = firstChild(root, 'sldSz');
  let width = null;
  let height = null;
  let unit = null;
  if (sldSz) {
    const cx = Number(attr(sldSz, 'cx'));
    const cy = Number(attr(sldSz, 'cy'));
    if (Number.isFinite(cx) && Number.isFinite(cy) && cx > 0 && cy > 0) {
      width = Math.round(cx / EMU_PER_PT);
      height = Math.round(cy / EMU_PER_PT);
      unit = 'pt';
    }
  }

  const rels = parseRelationships(getZipEntry(entries, 'ppt/_rels/presentation.xml.rels'));
  const sldIdLst = firstChild(root, 'sldIdLst');
  const slidePaths = [];
  if (sldIdLst) {
    for (const sldId of elementChildren(sldIdLst, 'sldId')) {
      const rId = attr(sldId, 'r:id') || attr(sldId, 'id');
      const rel = rId ? rels.get(rId) : null;
      if (!rel || !rel.target) continue;
      slidePaths.push(resolveZipTarget('ppt', rel.target));
    }
  }
  if (slidePaths.length === 0) {
    for (const key of entries.keys()) {
      const m = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(key);
      if (m) slidePaths.push(key);
    }
    slidePaths.sort((a, b) => {
      const na = Number(/slide(\d+)\.xml/i.exec(a)?.[1] ?? 0);
      const nb = Number(/slide(\d+)\.xml/i.exec(b)?.[1] ?? 0);
      return na - nb;
    });
  }

  return { width, height, unit, slidePaths };
}

/**
 * 多栏阅读序排序（pptx2md multi_column.py 思路）：
 * 若非标题形状按水平 X 区间可以清晰划分成 >= 2 个互不重叠（或极少重叠）的纵列，
 * 则按列从左到右，每列内部从上到下排列；否则全局从上到下、从左到右排列。
 */
function sortShapesWithMultiColumn(items, slideWidth) {
  if (items.length <= 1) return [...items];

  const byTopLeft = (a, b) => {
    const dt = a.box.top - b.box.top;
    if (Math.abs(dt) > 50_000) return dt; // ~4pt 容差内视作同一水平线
    return a.box.left - b.box.left;
  };

  // 将明显位于顶部的标题占位符先拎出来，防止跨栏宽标题把两栏粘在一起
  const titles = [];
  const body = [];
  for (const item of items) {
    if (item.isTitle) titles.push(item);
    else body.push(item);
  }
  titles.sort(byTopLeft);

  if (body.length < 3 || !slideWidth) {
    return [...titles, ...body.sort(byTopLeft)];
  }

  // 根据 X 区间做 1D 聚类分栏
  const withValidX = body.filter((item) => item.box.width > 0);
  if (withValidX.length < 3) {
    return [...titles, ...body.sort(byTopLeft)];
  }

  const sortedByLeft = [...withValidX].sort((a, b) => a.box.left - b.box.left);
  const columns = [];
  const tol = slideWidth * 0.03; // 3% 宽度容差

  for (const item of sortedByLeft) {
    const itemStart = item.box.left;
    const itemEnd = item.box.left + item.box.width;
    let placed = false;
    for (const col of columns) {
      const overlap = Math.min(col.end, itemEnd) - Math.max(col.start, itemStart);
      if (overlap > -tol && overlap > Math.min(col.end - col.start, item.box.width) * 0.15) {
        col.start = Math.min(col.start, itemStart);
        col.end = Math.max(col.end, itemEnd);
        col.items.push(item);
        placed = true;
        break;
      }
    }
    if (!placed) {
      columns.push({ start: itemStart, end: itemEnd, items: [item] });
    }
  }

  // 只有分出 >= 2 列、每列至少 2 个元素、且不是单元素横跨整页时，按列排才有意义
  const validMultiColumn = columns.length >= 2
    && columns.every((col) => col.items.length >= 2)
    && columns.every((col) => (col.end - col.start) < slideWidth * 0.72);

  if (!validMultiColumn) {
    return [...titles, ...body.sort(byTopLeft)];
  }

  columns.sort((a, b) => a.start - b.start);
  const orderedBody = [];
  for (const col of columns) {
    col.items.sort(byTopLeft);
    orderedBody.push(...col.items);
  }
  // 把没有有效宽度的孤立元素按 top/left 接回
  const noWidth = body.filter((item) => item.box.width <= 0).sort(byTopLeft);
  return [...titles, ...orderedBody, ...noWidth];
}

/** 解析 a:p 段落行内文本（run / fld / br / hlinkClick） */
function extractDrawingParagraphText(pNode, rels, { allowFormat = true } = {}) {
  let out = '';
  for (const ch of elementChildren(pNode)) {
    const tag = ch.tag;
    if (tag === 'pPr' || tag === 'endParaRPr') continue;
    if (tag === 'br') {
      out += '\n';
      continue;
    }
    if (tag === 'r' || tag === 'fld') {
      const fldType = tag === 'fld' ? attr(ch, 'type', '') : '';
      if (fldType === 'slidenum') continue;
      const rPr = firstChild(ch, 'rPr');
      const bold = allowFormat && rPr ? isAttrTrue(attr(rPr, 'b')) : false;
      const italic = allowFormat && rPr ? isAttrTrue(attr(rPr, 'i')) : false;
      const strikeAttr = rPr ? attr(rPr, 'strike') : null;
      const strike = allowFormat && strikeAttr && strikeAttr !== 'noStrike';
      const hlink = rPr ? firstChild(rPr, 'hlinkClick') : null;
      const rId = hlink ? (attr(hlink, 'r:id') || attr(hlink, 'id')) : null;
      const rel = rId && rels ? rels.get(rId) : null;

      const tNode = firstChild(ch, 't');
      const rawText = (tNode ? textContent(tNode) : textContent(ch)).replaceAll('\u00a0', ' ');
      if (!rawText) continue;

      if (rel?.target && rawText.trim()) {
        out += `[${sanitizeLinkLabel(rawText)}](${rel.target})`;
      } else {
        out += wrapInline(rawText, { bold, italic, strike });
      }
    }
  }
  return out;
}

/** 提取图表 XML（ppt/charts/chart*.xml）里的可读文字与数值标签 */
function extractChartBlock(chartBuf) {
  const root = parseXml(chartBuf);
  if (!root) return null;
  const titleNode = findFirst(root, 'title');
  const title = titleNode
    ? findAll(titleNode, 't').map((t) => textContent(t).trim()).filter(Boolean).join(' ')
    : '';
  const seriesNames = [];
  for (const ser of findAll(root, 'ser')) {
    const tx = firstChild(ser, 'tx');
    const name = tx ? findAll(tx, 'v').map((v) => textContent(v).trim()).filter(Boolean).join(' ') : '';
    if (name) seriesNames.push(name);
  }
  const parts = [];
  if (title) parts.push(`**Chart: ${title}**`);
  else parts.push('**Chart**');
  if (seriesNames.length > 0) parts.push(`Series: ${seriesNames.join(', ')}`);
  return { type: 'paragraph', text: parts.join(' — ') };
}

/** 提取 SmartArt 数据 XML（ppt/diagrams/data*.xml）里的节点文本 */
function extractDiagramBlocks(diagramBuf) {
  const root = parseXml(diagramBuf);
  if (!root) return [];
  const items = [];
  for (const pt of findAll(root, 'pt')) {
    const dgmT = firstChild(pt, 't');
    if (!dgmT) continue;
    const paras = elementChildren(dgmT, 'p');
    const line = paras.length > 0
      ? paras
        .map((p) => findAll(p, 't').filter((t) => elementChildren(t).length === 0).map((t) => textContent(t)).join(''))
        .map((s) => s.replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .join(' ')
      : findAll(dgmT, 't')
        .filter((t) => elementChildren(t).length === 0)
        .map((t) => textContent(t).replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .join(' ');
    if (line) items.push(`- ${line}`);
  }
  if (items.length === 0) return [];
  return [{ type: 'list', text: items.join('\n') }];
}

/**
 * 解析 .pptx 二进制流。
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
export function parsePptx(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (isOle2(buf)) {
    throw new ToolError(
      'UNSUPPORTED_MEDIA_TYPE',
      'this looks like a legacy binary .ppt (OLE2) file rather than an OOXML .pptx archive.',
      'Convert it to .pptx or PDF first (e.g. soffice --headless --convert-to pdf <file>).',
    );
  }

  let entries;
  try {
    entries = readZipEntries(buf);
  } catch (err) {
    throw new ToolError('CORRUPT_FILE', `cannot open .pptx archive: ${err?.message ?? err}`);
  }

  const { width, height, unit, slidePaths } = resolveSlideOrder(entries);
  if (slidePaths.length === 0) {
    throw new ToolError('CORRUPT_FILE', 'invalid .pptx archive: no slides found.');
  }
  const slideWidthEmu = width ? width * EMU_PER_PT : null;
  const warnings = [];

  // 媒体去重表：zipPath → mediaObj
  const mediaByZipPath = new Map();
  const usedFilenames = new Set();
  let mediaSeq = 0;

  function registerMedia(rId, rels, baseDir, alt, slideNum) {
    if (!rId || !rels) return null;
    const rel = rels.get(rId);
    if (!rel || rel.targetMode === 'External' || !rel.target) return null;
    const zipPath = resolveZipTarget(baseDir, rel.target);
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
      page: slideNum,
      alt: sanitizeLinkLabel(alt || `image${mediaSeq}`),
    };
    mediaByZipPath.set(zipPath, item);
    return item;
  }

  const pages = [];

  for (let i = 0; i < slidePaths.length; i += 1) {
    const slideNum = i + 1;
    const slidePath = slidePaths[i];
    const slideBuf = getZipEntry(entries, slidePath);
    if (!slideBuf) {
      pages.push({ page: slideNum, blocks: [], text: '' });
      continue;
    }
    const slideRoot = parseXml(slideBuf);
    const slideDir = path.posix.dirname(slidePath);
    const slideBase = path.posix.basename(slidePath);
    const relsPath = path.posix.join(slideDir, '_rels', `${slideBase}.rels`);
    const slideRels = parseRelationships(getZipEntry(entries, relsPath));
    const layout = parseSlideLayout(entries, slideRels);

    const spTree = slideRoot ? findFirst(slideRoot, 'spTree') : null;
    const rawShapes = [];

    function collectTree(container, parentGroupXfrm = null) {
      if (!container) return;
      for (const ch of elementChildren(container)) {
        if (ch.tag === 'grpSp') {
          const grpSpPr = firstChild(ch, 'grpSpPr');
          const grpXfrm = readXfrm(grpSpPr ? firstChild(grpSpPr, 'xfrm') : null);
          const merged = grpXfrm
            ? { ...mapBoxIntoGroup(grpXfrm, parentGroupXfrm), chLeft: grpXfrm.chLeft, chTop: grpXfrm.chTop, chWidth: grpXfrm.chWidth, chHeight: grpXfrm.chHeight }
            : parentGroupXfrm;
          collectTree(ch, merged);
        } else if (ch.tag === 'sp' || ch.tag === 'pic' || ch.tag === 'graphicFrame') {
          const spPr = firstChild(ch, 'spPr');
          const xfrmNode = spPr ? firstChild(spPr, 'xfrm') : firstChild(ch, 'xfrm');
          let box = readXfrm(xfrmNode);

          let phType = '';
          if (ch.tag === 'sp') {
            const nvPr = findFirst(ch, 'nvPr');
            const ph = nvPr ? firstChild(nvPr, 'ph') : null;
            if (ph) {
              phType = attr(ph, 'type', '');
              const phIdx = attr(ph, 'idx', '');
              const inherited = (phIdx && layout.byIdx.get(phIdx)) || (phType && layout.byType.get(phType)) || null;
              if (!phType && inherited?.type) phType = inherited.type;
              if (!box && inherited?.box) box = inherited.box;
            }
          }

          const finalBox = mapBoxIntoGroup(box, parentGroupXfrm) ?? { left: 0, top: 0, width: 0, height: 0 };
          const isTitle = phType === 'title' || phType === 'ctrTitle' || phType === 'subTitle';
          rawShapes.push({ node: ch, kind: ch.tag, phType, isTitle, box: finalBox });
        }
      }
    }

    collectTree(spTree);
    const orderedShapes = sortShapesWithMultiColumn(rawShapes, slideWidthEmu);

    const blocks = [];
    const pushBlock = (block) => {
      if (!block) return;
      if (block.type === 'list') {
        const prev = blocks[blocks.length - 1];
        if (prev && prev.type === 'list') {
          prev.text = `${prev.text}\n${block.text}`;
          return;
        }
      }
      blocks.push(block);
    };

    for (const shape of orderedShapes) {
      if (shape.kind === 'sp') {
        // 跳过纯页脚/幻灯片编号占位符
        if (shape.phType === 'sldNum' || shape.phType === 'dt' || shape.phType === 'ftr' || shape.phType === 'hdr') {
          continue;
        }
        const txBody = firstChild(shape.node, 'txBody');
        if (!txBody) continue;
        const paras = elementChildren(txBody, 'p');

        if (shape.phType === 'title' || shape.phType === 'ctrTitle') {
          const lines = paras
            .map((p) => extractDrawingParagraphText(p, slideRels, { allowFormat: false }).replace(/\s+/g, ' ').trim())
            .filter(Boolean);
          if (lines.length > 0) {
            pushBlock({ type: 'heading', level: 1, text: lines.join(' ') });
          }
          continue;
        }
        if (shape.phType === 'subTitle') {
          const lines = paras
            .map((p) => extractDrawingParagraphText(p, slideRels, { allowFormat: false }).replace(/\s+/g, ' ').trim())
            .filter(Boolean);
          if (lines.length > 0) {
            pushBlock({ type: 'heading', level: 2, text: lines.join(' ') });
          }
          continue;
        }

        const autoCounters = new Map();
        const isBodyPlaceholder = shape.phType === 'body' || shape.phType === 'obj' || shape.phType === 'half';

        for (const p of paras) {
          const pPr = firstChild(p, 'pPr');
          const lvl = Math.max(0, Math.min(8, Number(attr(pPr, 'lvl', '0')) || 0));
          const hasBuNone = Boolean(pPr && firstChild(pPr, 'buNone'));
          const hasBuAuto = Boolean(pPr && firstChild(pPr, 'buAutoNum'));
          const hasBuChar = Boolean(pPr && firstChild(pPr, 'buChar'));
          const isList = hasBuAuto || hasBuChar || (!hasBuNone && (lvl > 0 || (isBodyPlaceholder && paras.length > 1)));

          const rawText = extractDrawingParagraphText(p, slideRels, { allowFormat: true });
          const cleaned = rawText
            .split('\n')
            .map((line) => line.replace(/[ \t]+/g, ' ').trim())
            .join('\n')
            .trim();
          if (!cleaned) continue;

          if (hasBuAuto) {
            const nextNum = (autoCounters.get(lvl) ?? 0) + 1;
            autoCounters.set(lvl, nextNum);
            pushBlock({ type: 'list', text: `${'  '.repeat(lvl)}${nextNum}. ${cleaned.replace(/\n+/g, ' ')}` });
          } else if (isList) {
            pushBlock({ type: 'list', text: `${'  '.repeat(lvl)}- ${cleaned.replace(/\n+/g, ' ')}` });
          } else {
            pushBlock({ type: 'paragraph', text: cleaned });
          }
        }
      } else if (shape.kind === 'pic') {
        const nvPicPr = firstChild(shape.node, 'nvPicPr');
        const cNvPr = nvPicPr ? firstChild(nvPicPr, 'cNvPr') : null;
        const alt = attr(cNvPr, 'descr') || attr(cNvPr, 'title') || attr(cNvPr, 'name') || '';
        const blip = findFirst(shape.node, 'blip');
        const rId = blip ? (attr(blip, 'r:embed') || attr(blip, 'embed') || attr(blip, 'r:link') || attr(blip, 'link')) : null;
        const media = registerMedia(rId, slideRels, slideDir, alt, slideNum);
        if (media) {
          pushBlock({ type: 'paragraph', text: `![${media.alt}](${media.relPath})` });
        }
      } else if (shape.kind === 'graphicFrame') {
        // 1) 表格 a:tbl
        const tbl = findFirst(shape.node, 'tbl');
        if (tbl) {
          const rows = elementChildren(tbl, 'tr');
          const matrix = [];
          const activeVMerge = [];
          for (const tr of rows) {
            const rowCells = [];
            let colIdx = 0;
            for (const tc of elementChildren(tr, 'tc')) {
              const colspan = Math.max(1, Number(attr(tc, 'gridSpan', '1')) || 1);
              const rowspan = Math.max(1, Number(attr(tc, 'rowSpan', '1')) || 1);
              const hMerge = isAttrTrue(attr(tc, 'hMerge'));
              const vMerge = isAttrTrue(attr(tc, 'vMerge'));

              const txBody = firstChild(tc, 'txBody');
              const cellText = txBody
                ? elementChildren(txBody, 'p')
                  .map((p) => extractDrawingParagraphText(p, slideRels, { allowFormat: true }).replace(/\s+/g, ' ').trim())
                  .filter(Boolean)
                  .join('<br>')
                : '';

              if (hMerge || vMerge || (activeVMerge[colIdx] && activeVMerge[colIdx].remaining > 0)) {
                if (activeVMerge[colIdx] && activeVMerge[colIdx].remaining > 0) {
                  activeVMerge[colIdx].remaining -= 1;
                }
                rowCells.push({ covered: true, colspan: 1, rowspan: 1, text: '' });
              } else {
                const cellObj = { text: cellText, colspan, rowspan, covered: false };
                rowCells.push(cellObj);
                for (let k = 1; k < colspan; k += 1) {
                  rowCells.push({ covered: true, colspan: 1, rowspan: 1, text: '' });
                }
                if (rowspan > 1) {
                  for (let k = 0; k < colspan; k += 1) {
                    activeVMerge[colIdx + k] = { cell: cellObj, remaining: rowspan - 1 };
                  }
                } else {
                  for (let k = 0; k < colspan; k += 1) activeVMerge[colIdx + k] = null;
                }
              }
              colIdx += colspan;
            }
            matrix.push(rowCells);
          }
          const rendered = renderTable(matrix, { firstRowHeader: true });
          if (rendered) pushBlock({ type: 'table', text: rendered });
          continue;
        }

        // 2) 图表 c:chart / SmartArt dgm:relIds
        const chartRef = findFirst(shape.node, 'chart');
        if (chartRef) {
          const rId = attr(chartRef, 'r:id') || attr(chartRef, 'id');
          const rel = rId ? slideRels.get(rId) : null;
          if (rel?.target) {
            const chartBuf = getZipEntry(entries, resolveZipTarget(slideDir, rel.target));
            if (chartBuf) {
              const block = extractChartBlock(chartBuf);
              if (block) pushBlock(block);
            }
          }
          continue;
        }

        const dgmRef = findFirst(shape.node, 'relIds');
        if (dgmRef) {
          const dmId = attr(dgmRef, 'r:dm') || attr(dgmRef, 'dm');
          const rel = dmId ? slideRels.get(dmId) : null;
          if (rel?.target) {
            const dgmBuf = getZipEntry(entries, resolveZipTarget(slideDir, rel.target));
            if (dgmBuf) {
              for (const b of extractDiagramBlocks(dgmBuf)) pushBlock(b);
            }
          }
        }
      }
    }

    // 演讲者备注 notesSlide
    for (const rel of slideRels.values()) {
      if (!rel.type.endsWith('/notesSlide') || !rel.target) continue;
      const notesPath = resolveZipTarget(slideDir, rel.target);
      const notesBuf = getZipEntry(entries, notesPath);
      if (!notesBuf) continue;
      const notesRoot = parseXml(notesBuf);
      const notesSpTree = notesRoot ? findFirst(notesRoot, 'spTree') : null;
      if (!notesSpTree) continue;
      const notesDir = path.posix.dirname(notesPath);
      const notesRels = parseRelationships(
        getZipEntry(entries, path.posix.join(notesDir, '_rels', `${path.posix.basename(notesPath)}.rels`)),
      );
      const noteLines = [];
      for (const sp of elementChildren(notesSpTree, 'sp')) {
        const nvPr = findFirst(sp, 'nvPr');
        const ph = nvPr ? firstChild(nvPr, 'ph') : null;
        const phType = ph ? attr(ph, 'type', '') : '';
        if (phType === 'sldImg' || phType === 'sldNum' || phType === 'hdr' || phType === 'ftr') continue;
        const txBody = firstChild(sp, 'txBody');
        if (!txBody) continue;
        for (const p of elementChildren(txBody, 'p')) {
          const txt = extractDrawingParagraphText(p, notesRels, { allowFormat: true })
            .replace(/[ \t]+/g, ' ')
            .trim();
          if (txt) noteLines.push(txt);
        }
      }
      if (noteLines.length > 0) {
        pushBlock({ type: 'paragraph', text: `---\n\n**Notes:**\n${noteLines.join('\n')}` });
      }
      break;
    }

    pages.push({
      page: slideNum,
      blocks,
      text: blocksToMarkdown(blocks),
    });
  }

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

export default { parsePptx };
