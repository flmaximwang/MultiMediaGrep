// test/backend/ooxml.test.js —— Office 外部工具适配层（pandoc / pptx2md）单元测试与端到端测试
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { createDocumentBackend } from '../../src/backend/document/index.js';
import { exportAnalysis } from '../../src/export/index.js';
import { pandocAstToPlan, parseDocx } from '../../src/backend/document/ooxml/docx-pandoc.js';
import { inspectPptxQuick, parsePptx, pptxAstToDocument } from '../../src/backend/document/ooxml/pptx-md.js';
import { isExternalToolAvailable } from '../../src/backend/document/ooxml/runners.js';
import { buildTestZip } from '../helpers/zip.js';

const execFileAsync = promisify(execFile);

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489'
    + '0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

const HAS_PANDOC = await isExternalToolAvailable('pandoc');
const HAS_PPTX2MD = await isExternalToolAvailable('pptx2md');

async function buildSampleDocx(dir, filename = 'sample.docx') {
  const imgPath = path.join(dir, 'logo.png');
  await writeFile(imgPath, PNG_1X1);
  const mdPath = path.join(dir, 'source.md');
  await writeFile(mdPath, [
    '# Architecture Spec',
    '',
    'This is **Important** and *italic* and ~~old~~ — see [Spec Link](https://example.com/spec)[^1].',
    '',
    `![Company Logo](${imgPath})`,
    '',
    '- Bullet item',
    '  1. Nested ordered item',
    '',
    '| Name | Role |',
    '| --- | --- |',
    '| Alice | Lead |',
    '',
    '# Second Section',
    '',
    'Second section content body.',
    '',
    '[^1]: Footnote detail from docx.',
    '',
  ].join('\n'), 'utf8');

  const outPath = path.join(dir, filename);
  await execFileAsync('pandoc', ['-f', 'markdown', '-t', 'docx', '-o', outPath, mdPath]);
  return outPath;
}

async function buildSamplePptx(dir, filename = 'sample.pptx') {
  const imgPath = path.join(dir, 'chart.png');
  await writeFile(imgPath, PNG_1X1);
  const outPath = path.join(dir, filename);
  const pyScript = `
import sys
from pptx import Presentation
from pptx.util import Inches
prs = Presentation()
s1 = prs.slides.add_slide(prs.slide_layouts[1])
s1.shapes.title.text = "Quarterly Review"
tf = s1.placeholders[1].text_frame
tf.text = "Top Bullet"
p2 = tf.add_paragraph()
p2.text = "Nested Bullet"
p2.level = 1
s1.shapes.add_picture(sys.argv[1], Inches(1), Inches(4), Inches(1), Inches(1))
s1.notes_slide.notes_text_frame.text = "Remember to mention Q4 target."

s2 = prs.slides.add_slide(prs.slide_layouts[5])
s2.shapes.title.text = "Metrics Table"
tbl = s2.shapes.add_table(2, 2, Inches(1), Inches(2), Inches(4), Inches(1)).table
tbl.cell(0, 0).text = "Metric"
tbl.cell(0, 1).text = "Value"
tbl.cell(1, 0).text = "Uptime"
tbl.cell(1, 1).text = "99.9%"
prs.save(sys.argv[2])
`;
  const uvx = process.env.MMGREP_UVX_PATH?.trim() || 'uvx';
  await execFileAsync(uvx, ['--from', 'pptx2md', 'python', '-c', pyScript, imgPath, outPath]);
  return outPath;
}

test('pandocAstToPlan：逻辑分页、Figure 展开、Div 透传与 blocks/assets 结构抽取', () => {
  const ast = {
    'pandoc-api-version': [1, 23, 1],
    meta: {},
    blocks: [
      { t: 'Header', c: [1, ['intro', [], []], [{ t: 'Str', c: 'Introduction' }]] },
      {
        t: 'Div',
        c: [['box', [], []], [
          {
            t: 'Para',
            c: [
              { t: 'Str', c: 'Body' },
              { t: 'Space' },
              { t: 'Str', c: 'text' },
              { t: 'Note', c: [{ t: 'Para', c: [{ t: 'Str', c: 'Footnote' }, { t: 'Space' }, { t: 'Str', c: 'one' }] }] },
            ],
          },
        ]],
      },
      {
        t: 'Figure',
        c: [
          ['', [], []],
          [null, [{ t: 'Para', c: [{ t: 'Str', c: 'Architecture' }, { t: 'Space' }, { t: 'Str', c: 'Figure' }] }]],
          [{
            t: 'Plain',
            c: [{
              t: 'Image',
              c: [
                ['', [], [['width', '2in']]],
                [{ t: 'Str', c: 'Diagram' }],
                ['/tmp/extract/media/rId1.png', ''],
              ],
            }],
          }],
        ],
      },
      { t: 'Header', c: [1, ['part-2', [], []], [{ t: 'Str', c: 'Second' }, { t: 'Space' }, { t: 'Str', c: 'Section' }]] },
      {
        t: 'BulletList',
        c: [
          [{ t: 'Plain', c: [{ t: 'Str', c: 'Alpha' }] }],
          [{ t: 'Plain', c: [{ t: 'Str', c: 'Beta' }] }],
        ],
      },
      {
        t: 'Table',
        c: [
          ['', [], []],
          [null, [{ t: 'Plain', c: [{ t: 'Str', c: 'Metrics' }] }]],
          [[{ t: 'AlignDefault' }, { t: 'ColWidthDefault' }]],
          [['', [], []], [[['', [], []], [[['', [], []], { t: 'AlignDefault' }, 1, 1, [{ t: 'Plain', c: [{ t: 'Str', c: 'KPI' }] }]]]]]],
          [[['', [], []], 0, [], [[['', [], []], [[['', [], []], { t: 'AlignDefault' }, 1, 1, [{ t: 'Plain', c: [{ t: 'Str', c: '99%' }] }]]]]]]],
          [['', [], []], []],
        ],
      },
    ],
  };

  const plan = pandocAstToPlan(ast, {
    mediaFiles: [{
      absPath: '/tmp/extract/media/rId1.png',
      relPath: 'media/rId1.png',
      buffer: PNG_1X1,
      mimeType: 'image/png',
      bytes: PNG_1X1.length,
    }],
  });

  assert.equal(plan.pageCount, 2);
  assert.equal(plan.anyHasNotes, true);
  assert.equal(plan.assets.length, 1);
  assert.equal(plan.assets[0].relPath, 'media/rId1.png');
  assert.equal(plan.assets[0].page, 1);

  const p1Blocks = plan.pagePlans[0].blocks;
  assert.equal(p1Blocks[0].type, 'heading');
  assert.equal(p1Blocks[0].level, 1);
  assert.equal(p1Blocks[0].text, 'Introduction');
  assert.ok(p1Blocks.some((b) => b.type === 'paragraph' && /Body text/.test(b.text)));
  assert.ok(p1Blocks.some((b) => b.type === 'footnote' && b.text === 'Footnote one'));
  assert.ok(p1Blocks.some((b) => b.type === 'paragraph' && b.text === 'Architecture Figure'));

  const imgPara = plan.pagePlans[0].astBlocks.find((b) => b.t === 'Para' && b.c?.[0]?.t === 'Image');
  assert.ok(imgPara);
  assert.deepEqual(imgPara.c[0].c[0][2], []);
  assert.equal(imgPara.c[0].c[2][0], 'media/rId1.png');

  const p2Blocks = plan.pagePlans[1].blocks;
  assert.equal(p2Blocks[0].type, 'heading');
  assert.equal(p2Blocks[0].text, 'Second Section');
  assert.equal(p2Blocks[1].type, 'list');
  assert.match(p2Blocks[1].text, /- Alpha\n- Beta/);
  assert.equal(p2Blocks[2].type, 'table');
  assert.equal(p2Blocks[2].caption, 'Metrics');
});

test('pptxAstToDocument & inspectPptxQuick：幻灯片映射、MultiColumn、表格转义、备注与容器探测', () => {
  const zipBuf = buildTestZip({
    'ppt/presentation.xml': '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldSz cx="12192000" cy="6858000"/><p:sldIdLst><p:sldId id="256"/><p:sldId id="257"/></p:sldIdLst></p:presentation>',
  });
  const quick = inspectPptxQuick(zipBuf);
  assert.equal(quick.pageCount, 2);
  assert.equal(quick.width, 960);
  assert.equal(quick.height, 540);
  assert.equal(quick.unit, 'pt');

  const parsed = {
    slides: [
      {
        type: 'General',
        elements: [
          { type: 'Title', content: 'Roadmap\nQ4', level: 1 },
          {
            type: 'ListItem',
            level: 0,
            content: [{ text: 'Ship ', style: { is_strong: true } }, { text: 'v1', style: { hyperlink: 'https://example.com' } }],
          },
          {
            type: 'ListItem',
            level: 1,
            content: [{ text: 'Sub item', style: { is_accent: true } }],
          },
          { type: 'Image', path: 'media/deck_0.png', alt_text: 'Hero' },
        ],
        notes: ['Keep it concise.'],
      },
      {
        type: 'MultiColumn',
        preface: [{ type: 'Title', content: 'Comparison', level: 1 }],
        columns: [
          {
            type: 'Table',
            content: [
              [[{ text: 'Key|1', style: {} }], [{ text: 'Val', style: {} }]],
              [[{ text: 'Line1\nLine2', style: {} }], [{ text: 'OK', style: { is_strong: true } }]],
            ],
          },
          { type: 'Image', path: 'media/missing.png', alt_text: 'Missing' },
        ],
        notes: [],
      },
    ],
  };

  const doc = pptxAstToDocument(parsed, {
    mediaFiles: [{
      absPath: '/tmp/media/deck_0.png',
      relPath: 'media/deck_0.png',
      buffer: PNG_1X1,
      mimeType: 'image/png',
      bytes: PNG_1X1.length,
    }],
    width: quick.width,
    height: quick.height,
  });

  assert.equal(doc.pageCount, 2);
  assert.equal(doc.width, 960);
  assert.equal(doc.height, 540);
  assert.equal(doc.unit, 'pt');
  assert.equal(doc.assets.length, 1);
  assert.equal(doc.assets[0].page, 1);

  assert.match(doc.pages[0].text, /^# Roadmap Q4/m);
  assert.match(doc.pages[0].text, /- \*\*Ship\*\* \[v1\]\(https:\/\/example\.com\)\n  - \*Sub item\*/);
  assert.match(doc.pages[0].text, /!\[Hero\]\(media\/deck_0\.png\)/);
  assert.match(doc.pages[0].text, /### Speaker Notes\n\nKeep it concise\./);
  assert.ok(doc.pages[0].blocks.some((b) => b.type === 'heading' && b.text === 'Roadmap Q4'));
  assert.ok(doc.pages[0].blocks.some((b) => b.type === 'list'));
  assert.ok(doc.pages[0].blocks.some((b) => b.type === 'caption' && b.text === 'Keep it concise.'));

  assert.match(doc.pages[1].text, /\| Key\\\|1 \| Val \|\n\| --- \| --- \|\n\| Line1<br>Line2 \| \*\*OK\*\* \|/);
  assert.doesNotMatch(doc.pages[1].text, /missing\.png/);
});

test('parseDocx（真实 pandoc）：标题、样式、链接、列表、表格、脚注与嵌入图片提取', { skip: !HAS_PANDOC }, async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'mmgrep-pandoc-docx-'));
  try {
    const docxPath = await buildSampleDocx(tmp);
    const workDir = path.join(tmp, 'work');
    await mkdir(workDir, { recursive: true });

    const parsed = await parseDocx(docxPath, { workDir });
    assert.equal(parsed.pageCount, 2);
    assert.equal(parsed.assets.length, 1);
    assert.equal(parsed.assets[0].page, 1);
    assert.match(parsed.assets[0].relPath, /^media\/.+\.png$/);

    const p1 = parsed.pages[0].text;
    assert.match(p1, /^# Architecture Spec/m);
    assert.match(p1, /\*\*Important\*\* and \*italic\* and ~~old~~ — see \[Spec Link\]\(https:\/\/example\.com\/spec\)/);
    assert.match(p1, /- Bullet item/);
    assert.match(p1, /1\.\s+Nested ordered item/);
    assert.match(p1, /\|\s*Name\s*\|\s*Role\s*\|/);
    assert.match(p1, /\|\s*Alice\s*\|\s*Lead\s*\|/);
    assert.match(p1, /!\[Company Logo\]\(media\/.+\.png\)/);
    assert.match(p1, /\[\^1\]: Footnote detail from docx\./);

    const p2 = parsed.pages[1].text;
    assert.match(p2, /^# Second Section/m);
    assert.match(p2, /Second section content body\./);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('parsePptx（真实 pptx2md）：幻灯片分页、标题、嵌套列表、表格、演讲者备注与图片提取', { skip: !HAS_PPTX2MD }, async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'mmgrep-pptx2md-'));
  try {
    const pptxPath = await buildSamplePptx(tmp);
    const workDir = path.join(tmp, 'work');
    await mkdir(workDir, { recursive: true });

    const parsed = await parsePptx(pptxPath, { workDir });
    assert.equal(parsed.pageCount, 2);
    assert.equal(parsed.unit, 'pt');
    assert.ok(parsed.width > 0 && parsed.height > 0);
    assert.equal(parsed.assets.length, 1);
    assert.equal(parsed.assets[0].page, 1);

    const s1 = parsed.pages[0].text;
    assert.match(s1, /^# Quarterly Review/m);
    assert.match(s1, /- Top Bullet/);
    assert.match(s1, / {2}- Nested Bullet/);
    assert.match(s1, /!\[\]\(media\/.+\.png\)/);
    assert.match(s1, /### Speaker Notes\n\nRemember to mention Q4 target\./);

    const s2 = parsed.pages[1].text;
    assert.match(s2, /^# Metrics Table/m);
    assert.match(s2, /\| Metric \| Value \|/);
    assert.match(s2, /\| Uptime \| 99\.9% \|/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('document backend + exportAnalysis：.docx 与 .pptx 全流程（probe / overview / locate / zoom 拒绝 / 媒体导出）', {
  skip: !HAS_PANDOC || !HAS_PPTX2MD,
}, async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'mmgrep-doc-office-'));
  const prevCache = process.env.MMGREP_CACHE_DIR;
  process.env.MMGREP_CACHE_DIR = path.join(tmp, 'cache');

  try {
    const docxPath = await buildSampleDocx(tmp, 'spec.docx');
    const pptxPath = await buildSamplePptx(tmp, 'deck.pptx');

    const doc = createDocumentBackend();

    const docxProbe = await doc.probe({ path: docxPath });
    assert.equal(docxProbe.mediaType, 'document');
    assert.equal(docxProbe.container, 'docx');
    assert.equal(docxProbe.pageCount, 2);
    assert.equal(docxProbe.hasTextLayer, true);
    assert.equal(docxProbe.capabilities.transcriptSource, 'text');
    assert.equal(docxProbe.capabilities.transcriptOrigin, 'file');
    assert.equal(docxProbe.recommended.overviewImages, 0);

    const docxOv = await doc.overview({ path: docxPath, images: 0 });
    assert.equal(docxOv.pageCount, 2);
    assert.equal(docxOv.images.length, 0);
    assert.equal(docxOv.transcript.source, 'text');
    assert.equal(docxOv.transcript.origin, 'file');
    assert.equal(docxOv.assets.length, 1);
    assert.equal(docxOv.segments[0].blocks[0].type, 'heading');

    const exportedDocx = await exportAnalysis({
      outDir: path.join(tmp, 'exports-docx'),
      segments: docxOv.segments,
      source: { path: docxPath, mediaType: 'docx', bytes: 100 },
      mediaType: 'docx',
      transcript: docxOv.transcript,
      pages: [1, 2],
      assets: docxOv.assets,
    });
    const contentMd = await readFile(exportedDocx.contentPath, 'utf8');
    assert.match(contentMd, /Architecture Spec/);
    const exportedAsset = await readFile(path.join(path.dirname(exportedDocx.contentPath), docxOv.assets[0].relPath));
    assert.equal(exportedAsset.length, PNG_1X1.length);

    const docxLocate = await doc.locate({ path: docxPath, query: 'Second section content' });
    assert.equal(docxLocate.matches.length, 1);
    assert.equal(docxLocate.matches[0].page, 2);

    await assert.rejects(
      () => doc.zoom({ path: docxPath, page: 1 }),
      (err) => err.code === 'UNSUPPORTED_MEDIA_TYPE' && /have no rendered page image to zoom/i.test(err.message),
    );

    const pptxProbe = await doc.probe({ path: pptxPath });
    assert.equal(pptxProbe.container, 'pptx');
    assert.equal(pptxProbe.pageCount, 2);
    assert.equal(pptxProbe.capabilities.transcriptSource, 'text');

    const pptxOv = await doc.overview({ path: pptxPath, pages: [1, 2], images: 0 });
    assert.equal(pptxOv.segments.length, 2);
    assert.equal(pptxOv.assets.length, 1);
    assert.match(pptxOv.segments[0].text, /Remember to mention Q4 target/);
    assert.match(pptxOv.segments[1].text, /99\.9%/);

    const pptxLocate = await doc.locate({ path: pptxPath, query: '99.9%' });
    assert.equal(pptxLocate.matches[0].page, 2);
  } finally {
    if (prevCache === undefined) delete process.env.MMGREP_CACHE_DIR;
    else process.env.MMGREP_CACHE_DIR = prevCache;
    await rm(tmp, { recursive: true, force: true });
  }
});
