// src/backend/document/ooxml/xml.js —— 零依赖 OOXML 轻量 XML 解析器与通用工具
//
// 专门服务于 .docx / .pptx 解析：
//   - 解析 UTF-8 XML 成轻量 AST：{ type: 'element', tag, rawTag, attrs, rawAttrs, children } / { type: 'text', text }
//   - 自动剥离命名空间前缀到 tag / attrs（同时保留 rawTag / rawAttrs 供需要区分命名空间时使用）
//   - 正确处理 <?...?>、<!--...-->、<!DOCTYPE ...>、<![CDATA[...]]> 与数字/命名字符实体
//   - 遍历助手内置 mc:AlternateContent 选择逻辑：有 mc:Choice 时绝不重复走 mc:Fallback

import path from 'node:path';

/** 剥离命名空间前缀：`w:p` → `p`，`r:embed` → `embed` */
export function localName(name) {
  const s = String(name ?? '');
  const idx = s.indexOf(':');
  return idx >= 0 ? s.slice(idx + 1) : s;
}

/** 解码 XML 实体（命名实体 + 十进制/十六进制数字字符引用） */
export function decodeXmlEntities(text) {
  const s = String(text ?? '');
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (full, entity) => {
    switch (entity) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return '\'';
      default: {
        const isHex = entity.startsWith('#x');
        const code = Number.parseInt(entity.slice(isHex ? 2 : 1), isHex ? 16 : 10);
        if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return full;
        if (code >= 0xd800 && code <= 0xdfff) return full;
        try {
          return String.fromCodePoint(code);
        } catch {
          return full;
        }
      }
    }
  });
}

/** 解析属性串，返回 { attrs, rawAttrs } */
function parseAttrs(attrText) {
  const attrs = {};
  const rawAttrs = {};
  const re = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match;
  while ((match = re.exec(attrText)) !== null) {
    const rawKey = match[1];
    const value = decodeXmlEntities(match[2] ?? match[3] ?? '');
    rawAttrs[rawKey] = value;
    const key = localName(rawKey);
    if (!(key in attrs)) attrs[key] = value;
  }
  return { attrs, rawAttrs };
}

/**
 * 将 XML 字符串或 Buffer 解析为根节点（返回第一个根元素，找不到时返回 null）。
 */
export function parseXml(input) {
  if (!input) return null;
  let xml = Buffer.isBuffer(input) ? input.toString('utf8') : String(input);
  if (xml.charCodeAt(0) === 0xfeff) xml = xml.slice(1); // strip UTF-8 BOM

  const root = { type: 'element', tag: '#root', rawTag: '#root', attrs: {}, rawAttrs: {}, children: [] };
  const stack = [root];
  const len = xml.length;
  let pos = 0;

  while (pos < len) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0) {
      const tail = xml.slice(pos);
      if (tail) stack[stack.length - 1].children.push({ type: 'text', text: decodeXmlEntities(tail) });
      break;
    }
    if (lt > pos) {
      const txt = xml.slice(pos, lt);
      stack[stack.length - 1].children.push({ type: 'text', text: decodeXmlEntities(txt) });
    }

    // 注释 <!-- ... -->
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      pos = end >= 0 ? end + 3 : len;
      continue;
    }

    // CDATA <![CDATA[ ... ]]>
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      if (end >= 0) {
        stack[stack.length - 1].children.push({ type: 'text', text: xml.slice(lt + 9, end) });
        pos = end + 3;
      } else {
        stack[stack.length - 1].children.push({ type: 'text', text: xml.slice(lt + 9) });
        pos = len;
      }
      continue;
    }

    // 处理指令 <?...?>
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      pos = end >= 0 ? end + 2 : len;
      continue;
    }

    // DOCTYPE / 声明 <!...>
    if (xml.startsWith('<!', lt)) {
      let end = lt + 2;
      let depth = 1;
      let quote = null;
      while (end < len && depth > 0) {
        const ch = xml[end];
        if (quote) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === '\'') {
          quote = ch;
        } else if (ch === '<') {
          depth += 1;
        } else if (ch === '>') {
          depth -= 1;
        }
        end += 1;
      }
      pos = end;
      continue;
    }

    // 扫描标签结束的 '>'（跳过引号内的 '>'）
    let gt = lt + 1;
    let quote = null;
    while (gt < len) {
      const ch = xml[gt];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === '\'') {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      gt += 1;
    }
    if (gt >= len) break;

    const inside = xml.slice(lt + 1, gt).trim();
    pos = gt + 1;
    if (!inside) continue;

    // 结束标签 </tag>
    if (inside.startsWith('/')) {
      const closeRaw = inside.slice(1).trim();
      const closeLocal = localName(closeRaw);
      for (let i = stack.length - 1; i >= 1; i -= 1) {
        if (stack[i].rawTag === closeRaw || stack[i].tag === closeLocal) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    // 开始 / 自闭合标签
    const selfClosing = inside.endsWith('/');
    const body = selfClosing ? inside.slice(0, -1).trim() : inside;
    const spaceMatch = /\s/.exec(body);
    const rawTag = spaceMatch ? body.slice(0, spaceMatch.index) : body;
    const attrPart = spaceMatch ? body.slice(spaceMatch.index + 1) : '';
    const { attrs, rawAttrs } = attrPart ? parseAttrs(attrPart) : { attrs: {}, rawAttrs: {} };

    const el = {
      type: 'element',
      tag: localName(rawTag),
      rawTag,
      attrs,
      rawAttrs,
      children: [],
    };
    stack[stack.length - 1].children.push(el);
    if (!selfClosing) stack.push(el);
  }

  return root.children.find((node) => node.type === 'element') ?? null;
}

/**
 * 展开元素的直接子节点，并将 mc:AlternateContent 自动折叠为 mc:Choice（若无 Choice 则用 mc:Fallback）。
 */
export function effectiveChildren(node) {
  if (!node || !Array.isArray(node.children)) return [];
  const out = [];
  for (const ch of node.children) {
    if (ch.type === 'element' && ch.tag === 'AlternateContent') {
      const choice = ch.children.find((sub) => sub.type === 'element' && sub.tag === 'Choice');
      const branch = choice ?? ch.children.find((sub) => sub.type === 'element' && sub.tag === 'Fallback');
      if (branch) out.push(...effectiveChildren(branch));
    } else {
      out.push(ch);
    }
  }
  return out;
}

export function elementChildren(node, tag = null) {
  const list = effectiveChildren(node).filter((ch) => ch.type === 'element');
  return tag === null ? list : list.filter((ch) => ch.tag === tag);
}

export function firstChild(node, tag) {
  return elementChildren(node, tag)[0] ?? null;
}

export function attr(node, name, fallback = null) {
  if (!node) return fallback;
  if (node.rawAttrs && Object.prototype.hasOwnProperty.call(node.rawAttrs, name)) {
    return node.rawAttrs[name];
  }
  if (node.attrs && Object.prototype.hasOwnProperty.call(node.attrs, name)) {
    return node.attrs[name];
  }
  return fallback;
}

export function findAll(node, tag, out = []) {
  for (const ch of elementChildren(node)) {
    if (ch.tag === tag) out.push(ch);
    findAll(ch, tag, out);
  }
  return out;
}

export function findFirst(node, tag) {
  for (const ch of elementChildren(node)) {
    if (ch.tag === tag) return ch;
    const hit = findFirst(ch, tag);
    if (hit) return hit;
  }
  return null;
}

export function textContent(node) {
  if (!node) return '';
  if (node.type === 'text') return node.text;
  let out = '';
  for (const ch of effectiveChildren(node)) {
    out += textContent(ch);
  }
  return out;
}

/**
 * 解析 OOXML 的 `.rels` 文件，返回 Map<id, { id, type, target, targetMode }>
 */
export function parseRelationships(xmlBuffer) {
  const map = new Map();
  if (!xmlBuffer) return map;
  const root = parseXml(xmlBuffer);
  if (!root) return map;
  for (const rel of elementChildren(root, 'Relationship')) {
    const id = attr(rel, 'Id');
    if (!id) continue;
    map.set(id, {
      id,
      type: attr(rel, 'Type', ''),
      target: attr(rel, 'Target', ''),
      targetMode: attr(rel, 'TargetMode', 'Internal'),
    });
  }
  return map;
}

/**
 * 将 `.rels` 里的 Target 解析为 zip 内的规范 POSIX 路径。
 * 例如 baseDir = 'word', target = '../customXml/item1.xml' → 'customXml/item1.xml'
 */
export function resolveZipTarget(baseDir, target) {
  const raw = String(target ?? '').replaceAll('\\', '/');
  if (!raw) return '';
  if (raw.startsWith('/')) return raw.replace(/^\/+/, '');
  const joined = baseDir ? path.posix.join(baseDir, raw) : raw;
  return path.posix.normalize(joined).replace(/^(\.\.\/)+/, '').replace(/^\/+/, '');
}

/** 根据文件扩展名猜 MIME 类型 */
export function mimeTypeForExt(ext) {
  switch (String(ext ?? '').toLowerCase()) {
    case '.png': return 'image/png';
    case '.jpg':
    case '.jpeg': return 'image/jpeg';
    case '.gif': return 'image/gif';
    case '.webp': return 'image/webp';
    case '.bmp': return 'image/bmp';
    case '.tif':
    case '.tiff': return 'image/tiff';
    case '.svg': return 'image/svg+xml';
    case '.emf': return 'image/x-emf';
    case '.wmf': return 'image/x-wmf';
    default: return 'application/octet-stream';
  }
}

export const RASTER_IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tif', '.tiff']);

export default {
  localName,
  decodeXmlEntities,
  parseXml,
  effectiveChildren,
  elementChildren,
  firstChild,
  attr,
  findAll,
  findFirst,
  textContent,
  parseRelationships,
  resolveZipTarget,
  mimeTypeForExt,
  RASTER_IMAGE_EXT,
};
