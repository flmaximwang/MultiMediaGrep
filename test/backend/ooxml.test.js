// test/backend/ooxml.test.js —— docx2md 与 pptx2md 解析、导出及文档后端集成测试

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { parseDocx } from '../../src/backend/document/ooxml/docx.js';
import { parsePptx } from '../../src/backend/document/ooxml/pptx.js';
import { createDocumentBackend } from '../../src/backend/document/index.js';
import { exportAnalysis } from '../../src/export/index.js';
import { buildTestZip as buildZip } from '../helpers/zip.js';

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489'
    + '0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

function makeSampleDocx() {
  return buildZip({
    'word/styles.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>
        <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>
      </w:styles>`,
    'word/numbering.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:abstractNum w:abstractNumId="1">
          <w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl>
          <w:lvl w:ilvl="1"><w:numFmt w:val="decimal"/></w:lvl>
        </w:abstractNum>
        <w:num w:numId="10"><w:abstractNumId w:val="1"/></w:num>
      </w:numbering>`,
    'word/_rels/document.xml.rels': `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rIdLink" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/spec" TargetMode="External"/>
        <Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/logo.png"/>
        <Relationship Id="rIdFoot" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>
      </Relationships>`,
    'word/footnotes.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:footnote w:id="0"><w:p><w:r><w:t>separator</w:t></w:r></w:p></w:footnote>
        <w:footnote w:id="1"><w:p><w:r><w:t>Footnote detail from docx.</w:t></w:r></w:p></w:footnote>
      </w:footnotes>`,
    'word/media/logo.png': PNG_1X1,
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
                  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
                  xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
                  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
                  xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"
                  xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">
        <w:body>
          <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Architecture Spec</w:t></w:r></w:p>
          <w:p>
            <w:r><w:rPr><w:b/></w:rPr><w:t>Important</w:t></w:r>
            <w:r><w:t xml:space="preserve"> and </w:t></w:r>
            <w:r><w:rPr><w:i/></w:rPr><w:t>italic</w:t></w:r>
            <w:r><w:t xml:space="preserve"> and </w:t></w:r>
            <w:r><w:rPr><w:strike/></w:rPr><w:t>old</w:t></w:r>
            <w:r><w:t xml:space="preserve"> — see </w:t></w:r>
            <w:hyperlink r:id="rIdLink"><w:r><w:t>Spec Link</w:t></w:r></w:hyperlink>
            <w:r><w:footnoteReference w:id="1"/></w:r>
          </w:p>
          <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="10"/></w:numPr></w:pPr><w:r><w:t>Bullet item</w:t></w:r></w:p>
          <w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="10"/></w:numPr></w:pPr><w:r><w:t>Nested ordered item</w:t></w:r></w:p>
          <w:tbl>
            <w:tr>
              <w:tc><w:p><w:r><w:t>Name</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>Role</w:t></w:r></w:p></w:tc>
            </w:tr>
            <w:tr>
              <w:tc><w:p><w:r><w:t>Alice</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>Lead</w:t></w:r></w:p></w:tc>
            </w:tr>
          </w:tbl>
          <w:p>
            <w:r>
              <w:drawing>
                <wp:inline>
                  <wp:docPr id="1" name="Logo" descr="Company Logo"/>
                  <a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rIdImg"/></pic:blipFill></pic:pic></a:graphicData></a:graphic>
                </wp:inline>
              </w:drawing>
            </w:r>
          </w:p>
          <w:p>
            <mc:AlternateContent>
              <mc:Choice Requires="wps">
                <w:drawing><wp:anchor><a:graphic><a:graphicData><wps:txbx xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><w:txbxContent><w:p><w:r><w:t>Callout Box Text</w:t></w:r></w:p></w:txbxContent></wps:txbx></a:graphicData></a:graphic></wp:anchor></w:drawing>
              </mc:Choice>
              <mc:Fallback>
                <w:pict><v:textbox xmlns:v="urn:schemas-microsoft-com:vml"><w:txbxContent><w:p><w:r><w:t>Fallback Duplicate</w:t></w:r></w:p></w:txbxContent></v:textbox></w:pict>
              </mc:Fallback>
            </mc:AlternateContent>
          </w:p>
          <w:p><w:r><w:br w:type="page"/></w:r></w:p>
          <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Merged Table Section</w:t></w:r></w:p>
          <w:tbl>
            <w:tr>
              <w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>Header Span</w:t></w:r></w:p></w:tc>
            </w:tr>
            <w:tr>
              <w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>Group A</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>Item 1</w:t></w:r></w:p></w:tc>
            </w:tr>
            <w:tr>
              <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>
              <w:tc><w:p><w:r><w:t>Item 2</w:t></w:r></w:p></w:tc>
            </w:tr>
          </w:tbl>
        </w:body>
      </w:document>`,
  });
}

function makeSamplePptx() {
  return buildZip({
    'ppt/presentation.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
                      xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <p:sldSz cx="12192000" cy="6858000"/>
        <p:sldIdLst>
          <p:sldId id="256" r:id="rIdS2"/>
          <p:sldId id="257" r:id="rIdS1"/>
        </p:sldIdLst>
      </p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rIdS2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
        <Relationship Id="rIdS1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
      </Relationships>`,
    'ppt/slideLayouts/slideLayout1.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <p:sldLayout xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
        <p:cSld><p:spTree>
          <p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr></p:sp>
          <p:sp><p:nvSpPr><p:cNvPr id="3" name="Sub"/><p:nvPr><p:ph type="subTitle" idx="1"/></p:nvPr></p:nvSpPr></p:sp>
        </p:spTree></p:cSld>
      </p:sldLayout>`,
    'ppt/media/chart_thumb.png': PNG_1X1,
    'ppt/notesSlides/notesSlide1.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
               xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <p:cSld><p:spTree>
          <p:sp><p:nvSpPr><p:cNvPr id="1" name="Slide Image"/><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr></p:sp>
          <p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
            <p:txBody><a:p><a:r><a:t>Mention Q4 growth numbers.</a:t></a:r></a:p></p:txBody>
          </p:sp>
        </p:spTree></p:cSld>
      </p:notes>`,
    'ppt/diagrams/data1.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <dgm:dataModel xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram"
                     xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <dgm:ptLst>
          <dgm:pt modelId="1"><dgm:t><a:p><a:r><a:t>Ingest</a:t></a:r></a:p></dgm:t></dgm:pt>
          <dgm:pt modelId="2"><dgm:t><a:p><a:r><a:t>Index</a:t></a:r></a:p></dgm:t></dgm:pt>
        </dgm:ptLst>
      </dgm:dataModel>`,
    'ppt/slides/_rels/slide2.xml.rels': `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rIdLayout" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
        <Relationship Id="rIdNotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
        <Relationship Id="rIdExt" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/deck" TargetMode="External"/>
      </Relationships>`,
    // slide2 在 sldIdLst 里排第 1 页！包含双栏与分组形状
    'ppt/slides/slide2.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
             xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
             xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <p:cSld><p:spTree>
          <p:sp>
            <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
            <p:spPr><a:xfrm><a:off x="500000" y="200000"/><a:ext cx="10000000" cy="800000"/></a:xfrm></p:spPr>
            <p:txBody><a:p><a:r><a:t>Intro Deck First</a:t></a:r></a:p></p:txBody>
          </p:sp>
          <p:sp>
            <p:nvSpPr><p:cNvPr id="3" name="Left1"/><p:nvPr/></p:nvSpPr>
            <p:spPr><a:xfrm><a:off x="500000" y="1500000"/><a:ext cx="4500000" cy="1000000"/></a:xfrm></p:spPr>
            <p:txBody><a:p><a:r><a:t>Left Column Top</a:t></a:r></a:p></p:txBody>
          </p:sp>
          <p:sp>
            <p:nvSpPr><p:cNvPr id="4" name="Left2"/><p:nvPr/></p:nvSpPr>
            <p:spPr><a:xfrm><a:off x="500000" y="3000000"/><a:ext cx="4500000" cy="1000000"/></a:xfrm></p:spPr>
            <p:txBody><a:p><a:r><a:t>Left Column Bottom</a:t></a:r></a:p></p:txBody>
          </p:sp>
          <p:sp>
            <p:nvSpPr><p:cNvPr id="5" name="Right1"/><p:nvPr/></p:nvSpPr>
            <p:spPr><a:xfrm><a:off x="6500000" y="1500000"/><a:ext cx="4500000" cy="1000000"/></a:xfrm></p:spPr>
            <p:txBody><a:p><a:r><a:rPr b="1"/><a:t>Right Column Top</a:t></a:r></a:p></p:txBody>
          </p:sp>
          <p:grpSp>
            <p:grpSpPr><a:xfrm><a:off x="6500000" y="3000000"/><a:ext cx="4500000" cy="1000000"/><a:chOff x="0" y="0"/><a:chExt cx="4500000" cy="1000000"/></a:xfrm></p:grpSpPr>
            <p:sp>
              <p:nvSpPr><p:cNvPr id="6" name="Grouped"/><p:nvPr/></p:nvSpPr>
              <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="4500000" cy="1000000"/></a:xfrm></p:spPr>
              <p:txBody>
                <a:p><a:pPr lvl="0"><a:buChar char="•"/></a:pPr><a:r><a:rPr><a:hlinkClick r:id="rIdExt"/></a:rPr><a:t>Grouped Hyperlink</a:t></a:r></a:p>
                <a:p><a:pPr lvl="1"><a:buAutoNum type="arabicPeriod"/></a:pPr><a:r><a:t>Sub Step</a:t></a:r></a:p>
              </p:txBody>
            </p:sp>
          </p:grpSp>
        </p:spTree></p:cSld>
      </p:sld>`,
    'ppt/slides/_rels/slide1.xml.rels': `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rIdLayout" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
        <Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/chart_thumb.png"/>
        <Relationship Id="rIdDgm" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/diagramData" Target="../diagrams/data1.xml"/>
      </Relationships>`,
    // slide1 在 sldIdLst 里排第 2 页：含图片、表格、SmartArt
    'ppt/slides/slide1.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
             xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
             xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
             xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram">
        <p:cSld><p:spTree>
          <p:sp>
            <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr>
            <p:spPr><a:xfrm><a:off x="500000" y="200000"/><a:ext cx="10000000" cy="700000"/></a:xfrm></p:spPr>
            <p:txBody><a:p><a:r><a:t>Metrics Slide Second</a:t></a:r></a:p></p:txBody>
          </p:sp>
          <p:pic>
            <p:nvPicPr><p:cNvPr id="3" name="Chart" descr="Quarterly Chart"/><p:nvPr/></p:nvPicPr>
            <p:blipFill><a:blip r:embed="rIdImg"/></p:blipFill>
            <p:spPr><a:xfrm><a:off x="500000" y="1000000"/><a:ext cx="4000000" cy="2000000"/></a:xfrm></p:spPr>
          </p:pic>
          <p:graphicFrame>
            <p:xfrm><a:off x="500000" y="3200000"/><a:ext cx="8000000" cy="1500000"/></p:xfrm>
            <a:graphic><a:graphicData>
              <a:tbl>
                <a:tr><a:tc><a:txBody><a:p><a:r><a:t>Quarter</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>ARR</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
                <a:tr><a:tc><a:txBody><a:p><a:r><a:t>Q4</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>$12M</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
              </a:tbl>
            </a:graphicData></a:graphic>
          </p:graphicFrame>
          <p:graphicFrame>
            <p:xfrm><a:off x="500000" y="5000000"/><a:ext cx="8000000" cy="1000000"/></p:xfrm>
            <a:graphic><a:graphicData>
              <dgm:relIds r:dm="rIdDgm"/>
            </a:graphicData></a:graphic>
          </p:graphicFrame>
        </p:spTree></p:cSld>
      </p:sld>`,
  });
}

test('parseDocx (docx2md)：标题/格式/超链接/嵌套列表/表格/合并单元格/文本框/分页/图片/脚注/AlternateContent', () => {
  const parsed = parseDocx(makeSampleDocx());
  assert.equal(parsed.pageCount, 2);
  assert.equal(parsed.media.length, 1);
  assert.equal(parsed.media[0].relPath, 'media/logo.png');

  const p1 = parsed.pages[0].text;
  assert.match(p1, /^# Architecture Spec/m);
  assert.match(p1, /\*\*Important\*\* and \*italic\* and ~~old~~ — see \[Spec Link\]\(https:\/\/example\.com\/spec\)\[\^fn-1\]/);
  assert.match(p1, /- Bullet item\n {2}1\. Nested ordered item/);
  assert.match(p1, /\| Name \| Role \|\n\| --- \| --- \|\n\| Alice \| Lead \|/);
  assert.match(p1, /!\[Company Logo\]\(media\/logo\.png\)/);
  assert.match(p1, /Callout Box Text/);
  assert.match(p1, /\[\^fn-1\]: Footnote detail from docx\./);
  assert.doesNotMatch(p1, /Fallback Duplicate/);

  const p2 = parsed.pages[1].text;
  assert.match(p2, /^## Merged Table Section/m);
  assert.match(p2, /<table>/);
  assert.match(p2, /colspan="2"/);
  assert.match(p2, /rowspan="2"/);
});

test('parsePptx (pptx2md)：幻灯片顺序/尺寸/多栏/分组打平/列表/表格/SmartArt/图片/演讲者备注', () => {
  const parsed = parsePptx(makeSamplePptx());
  assert.equal(parsed.pageCount, 2);
  assert.equal(parsed.width, 960);
  assert.equal(parsed.height, 540);
  assert.equal(parsed.unit, 'pt');
  assert.equal(parsed.media.length, 1);
  assert.equal(parsed.media[0].relPath, 'media/chart_thumb.png');

  const s1 = parsed.pages[0].text;
  assert.match(s1, /^# Intro Deck First/m);
  // 多栏排序：左栏 Top & Bottom 应在右栏 Top 之前
  assert.ok(s1.indexOf('Left Column Top') < s1.indexOf('Left Column Bottom'));
  assert.ok(s1.indexOf('Left Column Bottom') < s1.indexOf('Right Column Top'));
  assert.match(s1, /- \[Grouped Hyperlink\]\(https:\/\/example\.com\/deck\)\n {2}1\. Sub Step/);
  assert.match(s1, /\*\*Notes:\*\*\nMention Q4 growth numbers\./);

  const s2 = parsed.pages[1].text;
  assert.match(s2, /^## Metrics Slide Second/m);
  assert.match(s2, /!\[Quarterly Chart\]\(media\/chart_thumb\.png\)/);
  assert.match(s2, /\| Quarter \| ARR \|\n\| --- \| --- \|\n\| Q4 \| \$12M \|/);
  assert.match(s2, /- Ingest\n- Index/);
});

test('parseDocx / parsePptx：OLE2 旧格式拒绝、损坏归档报错', () => {
  const ole2 = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]);
  assert.throws(() => parseDocx(ole2), (e) => e.code === 'UNSUPPORTED_MEDIA_TYPE' && /\.doc/.test(e.message));
  assert.throws(() => parsePptx(ole2), (e) => e.code === 'UNSUPPORTED_MEDIA_TYPE' && /\.ppt/.test(e.message));
  assert.throws(() => parseDocx(Buffer.from('not a zip')), (e) => e.code === 'CORRUPT_FILE');
  assert.throws(() => parsePptx(Buffer.from('not a zip')), (e) => e.code === 'CORRUPT_FILE');
});

test('document backend + exportAnalysis：.docx 与 .pptx 全流程（probe / overview / locate / zoom 拒绝 / 媒体导出）', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mmgrep-ooxml-'));
  try {
    const docxPath = path.join(dir, 'design.docx');
    const pptxPath = path.join(dir, 'deck.pptx');
    await writeFile(docxPath, makeSampleDocx());
    await writeFile(pptxPath, makeSamplePptx());

    const backend = createDocumentBackend({ config: {} });

    // 1. probe
    const pDocx = await backend.probe({ path: docxPath });
    assert.equal(pDocx.container, 'docx');
    assert.equal(pDocx.pageCount, 2);
    assert.equal(pDocx.hasTextLayer, true);
    assert.equal(pDocx.capabilities.transcriptSource, 'text');
    assert.equal(pDocx.capabilities.transcriptOrigin, 'file');
    assert.equal(pDocx.recommended.overviewImages, 0);

    const pPptx = await backend.probe({ path: pptxPath });
    assert.equal(pPptx.container, 'pptx');
    assert.equal(pPptx.pageCount, 2);
    assert.equal(pPptx.width, 960);
    assert.equal(pPptx.height, 540);
    assert.equal(pPptx.capabilities.transcriptSource, 'text');
    assert.equal(pPptx.capabilities.transcriptOrigin, 'file');

    // 2. overview + exportAnalysis（包含 media/ 嵌入图片导出）
    const ovDocx = await backend.overview({ path: docxPath, images: 0 });
    assert.equal(ovDocx.images.length, 0);
    assert.equal(ovDocx.segments.length, 2);
    assert.equal(ovDocx.segments[0].source, 'text');
    assert.equal(ovDocx.segments[0].origin, 'file');
    assert.equal(ovDocx.transcript.typesetProvider, 'docx2md');
    assert.equal(ovDocx.assets.length, 1);

    const ovPptx = await backend.overview({ path: pptxPath, images: 2 });
    assert.equal(ovPptx.images.length, 0);
    assert.equal(ovPptx.segments.length, 2);
    assert.equal(ovPptx.transcript.typesetProvider, 'pptx2md');
    assert.ok(ovPptx.warnings.some((w) => /without rendering page thumbnails/.test(w)));

    const outDir = path.join(dir, 'export-pptx');
    const exported = await exportAnalysis({
      outDir,
      source: { path: pptxPath, mediaType: 'document', pageCount: 2, sha256: 'a'.repeat(64) },
      mediaType: 'pptx',
      segments: ovPptx.segments,
      transcript: ovPptx.transcript,
      assets: ovPptx.assets,
    });
    const imgStats = await stat(path.join(outDir, 'media/chart_thumb.png'));
    assert.equal(imgStats.size, PNG_1X1.length);
    const md = await readFile(exported.contentPath, 'utf8');
    assert.match(md, /!\[Quarterly Chart\]\(media\/chart_thumb\.png\)/);

    // 3. locate (incl. includeFrame warning)
    const locDocx = await backend.locate({ path: docxPath, query: 'Header Span', includeFrame: true });
    assert.equal(locDocx.matches[0].page, 2);
    assert.equal(locDocx.frame, null);
    assert.ok(locDocx.warnings.some((w) => /includeFrame is not available/.test(w)));

    const locPptx = await backend.locate({ path: pptxPath, query: 'Mention Q4 growth' });
    assert.equal(locPptx.matches[0].page, 1);

    // 4. zoom & ocr:force rejection
    await assert.rejects(
      () => backend.zoom({ path: docxPath, page: 1 }),
      (e) => e.code === 'UNSUPPORTED_MEDIA_TYPE' && /LibreOffice/.test(e.hint),
    );
    await assert.rejects(
      () => backend.overview({ path: pptxPath, ocrMode: 'force' }),
      (e) => e.code === 'INVALID_ARGUMENT',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
