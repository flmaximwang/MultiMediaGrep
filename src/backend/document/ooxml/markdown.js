// src/backend/document/ooxml/markdown.js —— docx / pptx 共用的 Markdown 渲染与表格拼装

/** 转义 HTML 文本节点内容 */
export function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/**
 * 为行内格式（**bold** / *italic* / ~~strike~~）包装非空文本，
 * 保留首尾空白在标记之外，避免 `**foo **bar`。
 */
export function wrapInline(text, { bold = false, italic = false, strike = false } = {}) {
  const raw = String(text ?? '');
  if (!raw.trim()) return raw;
  const leadMatch = /^\s*/.exec(raw);
  const trailMatch = /\s*$/.exec(raw);
  const lead = leadMatch ? leadMatch[0] : '';
  const trail = trailMatch ? trailMatch[0] : '';
  let core = raw.slice(lead.length, raw.length - trail.length);
  if (!core) return raw;
  // 若文本自身含未闭合的 *，避免破坏 Markdown；简单做对称标记
  if (bold) core = `**${core}**`;
  if (italic) core = `*${core}*`;
  if (strike) core = `~~${core}~~`;
  return `${lead}${core}${trail}`;
}

/**
 * 把二维表格矩阵渲染成 Markdown 管道表或（存在合并单元格时）HTML <table>。
 *
 * matrix: Array<Array<{ text: string, colspan?: number, rowspan?: number, covered?: boolean }>>
 * opts.firstRowHeader: 默认 true（首行作表头）
 */
export function renderTable(matrix, { firstRowHeader = true } = {}) {
  if (!Array.isArray(matrix) || matrix.length === 0) return '';
  const hasMerge = matrix.some((row) => row.some((cell) => (
    cell && !cell.covered && ((cell.colspan ?? 1) > 1 || (cell.rowspan ?? 1) > 1)
  )));

  if (!hasMerge) {
    const colCount = Math.max(...matrix.map((row) => row.length), 1);
    const padRow = (row) => {
      const cells = [];
      for (let c = 0; c < colCount; c += 1) {
        const raw = String(row[c]?.text ?? '').trim();
        const cleaned = raw
          .replace(/\r?\n+/g, '<br>')
          .replace(/\|/g, '\\|');
        cells.push(cleaned);
      }
      return `| ${cells.join(' | ')} |`;
    };
    const headerRow = firstRowHeader
      ? matrix[0]
      : Array.from({ length: colCount }, () => ({ text: '' }));
    const bodyRows = firstRowHeader ? matrix.slice(1) : matrix;
    const sep = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`;
    const lines = [padRow(headerRow), sep, ...bodyRows.map(padRow)];
    return lines.join('\n');
  }

  // 有合并单元格：输出标准 HTML <table>，保留 colspan / rowspan（与 docx2md / pptx2md 一致）
  const lines = ['<table>'];
  matrix.forEach((row, rIdx) => {
    lines.push('  <tr>');
    for (const cell of row) {
      if (!cell || cell.covered) continue;
      const tag = firstRowHeader && rIdx === 0 ? 'th' : 'td';
      const attrs = [];
      if ((cell.colspan ?? 1) > 1) attrs.push(` colspan="${cell.colspan}"`);
      if ((cell.rowspan ?? 1) > 1) attrs.push(` rowspan="${cell.rowspan}"`);
      const body = escapeHtml(String(cell.text ?? '').trim()).replace(/\r?\n+/g, '<br>');
      lines.push(`    <${tag}${attrs.join('')}>${body}</${tag}>`);
    }
    lines.push('  </tr>');
  });
  lines.push('</table>');
  return lines.join('\n');
}

/**
 * 将结构化 blocks 合并成整页 Markdown 文本。
 */
export function blocksToMarkdown(blocks) {
  const parts = [];
  for (const block of blocks) {
    const text = String(block?.text ?? '').trim();
    if (!text) continue;
    if (block.type === 'heading') {
      const level = Math.min(Math.max(Number(block.level) || 1, 1), 6);
      parts.push(`${'#'.repeat(level)} ${text}`);
    } else {
      parts.push(text);
    }
  }
  return parts.join('\n\n');
}

/** 转义 Markdown 链接/图片里的方括号，防止破坏 `[alt](url)` */
export function sanitizeLinkLabel(text) {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .replaceAll('[', '\\[')
    .replaceAll(']', '\\]')
    .trim();
}

export default {
  escapeHtml,
  wrapInline,
  renderTable,
  blocksToMarkdown,
  sanitizeLinkLabel,
};
