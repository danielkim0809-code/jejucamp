import { deflateRawSync, deflateSync } from 'node:zlib';

// ============================================================================
// CRC-32 및 표준 ZIP 빌더 (.xlsx / .hwpx 생성용)
// ============================================================================
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function buildZipBuffer(entries, { forceEncryptFlag = false } = {}) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawData = Buffer.isBuffer(entry.data)
      ? entry.data
      : Buffer.from(String(entry.data ?? ''), 'utf8');
    const storeUncompressed = entry.store === true;
    const compData = storeUncompressed ? rawData : deflateRawSync(rawData);
    const method = storeUncompressed ? 0 : 8;
    const gpFlag = forceEncryptFlag ? 0x0001 : 0x0000;
    const crc = crc32(rawData);

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(gpFlag, 6);
    localHdr.writeUInt16LE(method, 8);
    localHdr.writeUInt16LE(0, 10);
    localHdr.writeUInt16LE(0, 12);
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(compData.length, 18);
    localHdr.writeUInt32LE(rawData.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);

    const localChunk = Buffer.concat([localHdr, nameBuf, compData]);
    localParts.push(localChunk);

    const cdHdr = Buffer.alloc(46);
    cdHdr.writeUInt32LE(0x02014b50, 0);
    cdHdr.writeUInt16LE(20, 4);
    cdHdr.writeUInt16LE(20, 6);
    cdHdr.writeUInt16LE(gpFlag, 8);
    cdHdr.writeUInt16LE(method, 10);
    cdHdr.writeUInt16LE(0, 12);
    cdHdr.writeUInt16LE(0, 14);
    cdHdr.writeUInt32LE(crc, 16);
    cdHdr.writeUInt32LE(compData.length, 20);
    cdHdr.writeUInt32LE(rawData.length, 24);
    cdHdr.writeUInt16LE(nameBuf.length, 28);
    cdHdr.writeUInt16LE(0, 30);
    cdHdr.writeUInt16LE(0, 32);
    cdHdr.writeUInt16LE(0, 34);
    cdHdr.writeUInt16LE(0, 36);
    cdHdr.writeUInt32LE(0, 38);
    cdHdr.writeUInt32LE(offset, 42);

    cdParts.push(Buffer.concat([cdHdr, nameBuf]));
    offset += localChunk.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

// ============================================================================
// 1. 표준 Excel (.xlsx · OOXML) 생성기
// ============================================================================
function indexToColLetters(colIndex1Based) {
  let n = colIndex1Based;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

const TINY_1X1_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

export function buildSyntheticXlsxBuffer({
  sheetName = '거래문서',
  rows = [],
  embedImage = false,
  includeVbaMacroStub = false,
  externalHyperlinkUrl = null,
  encryptedZip = false
} = {}) {
  const sharedStrings = [];
  const ssIndex = new Map();
  function internString(s) {
    const key = String(s);
    if (!ssIndex.has(key)) {
      ssIndex.set(key, sharedStrings.length);
      sharedStrings.push(key);
    }
    return ssIndex.get(key);
  }

  const rowXmlParts = [];
  for (let rIdx = 0; rIdx < rows.length; rIdx += 1) {
    const rNum = rIdx + 1;
    const rowArr = rows[rIdx] || [];
    const cellXmlParts = [];
    for (let cIdx = 0; cIdx < rowArr.length; cIdx += 1) {
      const val = rowArr[cIdx];
      if (val === null || val === undefined || val === '') continue;
      const cellRef = `${indexToColLetters(cIdx + 1)}${rNum}`;
      if (typeof val === 'number' && Number.isFinite(val)) {
        cellXmlParts.push(`<c r="${cellRef}"><v>${val}</v></c>`);
      } else {
        const sId = internString(String(val));
        cellXmlParts.push(`<c r="${cellRef}" t="s"><v>${sId}</v></c>`);
      }
    }
    if (cellXmlParts.length > 0) {
      rowXmlParts.push(`<row r="${rNum}">${cellXmlParts.join('')}</row>`);
    }
  }

  const hyperlinkXml = externalHyperlinkUrl
    ? `<hyperlinks><hyperlink ref="A1" r:id="rExtLink1"/></hyperlinks>`
    : '';

  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheetData>${rowXmlParts.join('')}</sheetData>
  ${hyperlinkXml}
</worksheet>`;

  const ssXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sharedStrings.length}" uniqueCount="${sharedStrings.length}">
  ${sharedStrings.map(s => `<si><t>${escapeXml(s)}</t></si>`).join('')}
</sst>`;

  const wbXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="${escapeXml(sheetName)}" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>`;

  const wbRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>
</Relationships>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
</Types>`;

  const entries = [
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: '_rels/.rels', data: rootRelsXml },
    { name: 'xl/workbook.xml', data: wbXml },
    { name: 'xl/_rels/workbook.xml.rels', data: wbRelsXml },
    { name: 'xl/sharedStrings.xml', data: ssXml },
    { name: 'xl/worksheets/sheet1.xml', data: sheetXml }
  ];

  if (externalHyperlinkUrl) {
    entries.push({
      name: 'xl/worksheets/_rels/sheet1.xml.rels',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rExtLink1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${escapeXml(externalHyperlinkUrl)}" TargetMode="External"/>
</Relationships>`
    });
  }

  if (embedImage) {
    entries.push({ name: 'xl/media/image1.png', data: TINY_1X1_PNG, store: true });
  }
  if (includeVbaMacroStub) {
    entries.push({
      name: 'xl/vbaProject.bin',
      data: Buffer.from('SYNTHETIC_INERT_VBA_STUB_DO_NOT_EXECUTE', 'utf8')
    });
  }

  return buildZipBuffer(entries, { forceEncryptFlag: encryptedZip });
}

// ============================================================================
// 2. 표준 텍스트 PDF (.pdf · PDF 1.4 + ToUnicode CMap + FlateDecode) 생성기
// ============================================================================
export function buildSyntheticPdfBuffer({
  pages = [],
  encrypted = false,
  scannedImageOnly = false,
  includeJsAction = false
} = {}) {
  // 페이지에 등장하는 모든 유니코드 문자에 대해 결정론적 CID <-> UTF-16BE ToUnicode CMap 생성
  const uniqueChars = [];
  const charToCid = new Map();
  for (const pageLines of pages) {
    for (const line of pageLines || []) {
      for (const ch of String(line)) {
        if (!charToCid.has(ch)) {
          const cid = uniqueChars.length + 1;
          charToCid.set(ch, cid);
          uniqueChars.push(ch);
        }
      }
    }
  }

  function encodeLineToCidHex(line) {
    let hex = '';
    for (const ch of String(line)) {
      const cid = charToCid.get(ch) || 0x0020;
      hex += cid.toString(16).toUpperCase().padStart(4, '0');
    }
    return `<${hex}>`;
  }

  const bfcharLines = uniqueChars.map((ch, i) => {
    const cidHex = (i + 1).toString(16).toUpperCase().padStart(4, '0');
    const uBuf = Buffer.alloc(2);
    uBuf.writeUInt16BE(ch.charCodeAt(0), 0);
    return `<${cidHex}> <${uBuf.toString('hex').toUpperCase()}>`;
  });

  const cmapStreamStr = `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Adobe-Identity-UCS def
/CMapType 2 def
1 begincodespacerange
<0000> <FFFF>
endcodespacerange
${bfcharLines.length} beginbfchar
${bfcharLines.join('\n')}
endbfchar
endcmap
CMapName currentdict /CMap defineresource pop
end
end`;

  const objs = [];
  function addObj(bodyBufOrStr) {
    const id = objs.length + 1;
    const buf = Buffer.isBuffer(bodyBufOrStr)
      ? bodyBufOrStr
      : Buffer.from(String(bodyBufOrStr), 'latin1');
    objs.push({ id, buf });
    return id;
  }

  function makeFlateStreamObj(dictExtras, rawBuf) {
    const comp = deflateSync(rawBuf);
    const header = Buffer.from(
      `<< /Length ${comp.length} /Filter /FlateDecode ${dictExtras} >>\nstream\n`,
      'latin1'
    );
    const footer = Buffer.from('\nendstream', 'latin1');
    return addObj(Buffer.concat([header, comp, footer]));
  }

  const cmapObjId = makeFlateStreamObj('', Buffer.from(cmapStreamStr, 'latin1'));
  const fontObjId = addObj(
    `<< /Type /Font /Subtype /Type0 /BaseFont /SyntheticKoreanGothic /Encoding /Identity-H /ToUnicode ${cmapObjId} 0 R >>`
  );

  let imageXObjId = null;
  if (scannedImageOnly) {
    imageXObjId = makeFlateStreamObj(
      '/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8',
      Buffer.from([0xff])
    );
  }

  const pageObjIds = [];
  const effectivePages = scannedImageOnly ? [[]] : pages;

  for (const pageLines of effectivePages) {
    let streamBody;
    if (scannedImageOnly) {
      streamBody = 'q 200 0 0 200 50 500 cm /Im1 Do Q';
    } else {
      const ops = ['BT', '/F1 11 Tf', '50 760 Td'];
      for (let i = 0; i < pageLines.length; i += 1) {
        if (i > 0) ops.push('0 -18 Td');
        ops.push(`${encodeLineToCidHex(pageLines[i])} Tj`);
      }
      ops.push('ET');
      streamBody = ops.join('\n');
    }
    const contentId = makeFlateStreamObj('', Buffer.from(streamBody, 'latin1'));
    const xobjPart = imageXObjId ? `/XObject << /Im1 ${imageXObjId} 0 R >>` : '';
    const pageId = addObj(
      `<< /Type /Page /Parent 9999 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${fontObjId} 0 R >> ${xobjPart} >> /Contents ${contentId} 0 R >>`
    );
    pageObjIds.push(pageId);
  }

  const pagesId = addObj(
    `<< /Type /Pages /Kids [${pageObjIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pageObjIds.length} >>`
  );
  // Parent 참조 교정
  for (const pid of pageObjIds) {
    const s = objs[pid - 1].buf.toString('latin1').replace('9999 0 R', `${pagesId} 0 R`);
    objs[pid - 1].buf = Buffer.from(s, 'latin1');
  }

  const jsPart = includeJsAction
    ? ' /OpenAction << /S /JavaScript /JS (app.alert("inert")) >>'
    : '';
  const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesId} 0 R${jsPart} >>`);

  let encryptId = null;
  if (encrypted) {
    encryptId = addObj('<< /Filter /Standard /V 2 /R 3 /Length 128 >>');
  }

  const chunks = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
  let byteOffset = chunks[0].length;
  const offsets = [0];

  for (const o of objs) {
    offsets.push(byteOffset);
    const prefix = Buffer.from(`${o.id} 0 obj\n`, 'latin1');
    const suffix = Buffer.from('\nendobj\n', 'latin1');
    chunks.push(prefix, o.buf, suffix);
    byteOffset += prefix.length + o.buf.length + suffix.length;
  }

  const xrefOffset = byteOffset;
  const xrefLines = [`xref`, `0 ${objs.length + 1}`, `0000000000 65535 f `];
  for (let i = 1; i <= objs.length; i += 1) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n `);
  }
  const encryptTrailer = encryptId ? ` /Encrypt ${encryptId} 0 R` : '';
  const trailerStr = `${xrefLines.join('\n')}\ntrailer\n<< /Size ${objs.length + 1} /Root ${catalogId} 0 R${encryptTrailer} >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  chunks.push(Buffer.from(trailerStr, 'latin1'));

  return Buffer.concat(chunks);
}

// ============================================================================
// 3. 표준 한글 개방형 문서 (.hwpx · OWPML ZIP/XML) 생성기
// ============================================================================
export function buildSyntheticHwpxBuffer({
  paragraphs = [],
  tableRows = [],
  encrypted = false,
  embedImage = false
} = {}) {
  const pXml = paragraphs
    .map(
      (p, idx) =>
        `<hp:p id="${idx + 1}"><hp:run><hp:t>${escapeXml(p)}</hp:t></hp:run></hp:p>`
    )
    .join('\n  ');

  let tblXml = '';
  if (Array.isArray(tableRows) && tableRows.length > 0) {
    const rowCnt = tableRows.length;
    const colCnt = Math.max(...tableRows.map(r => r.length));
    const trParts = tableRows.map((row, rIdx) => {
      const tcParts = row.map(
        (cellTxt, cIdx) => `<hp:tc>
          <hp:cellAddr colAddr="${cIdx}" rowAddr="${rIdx}"/>
          <hp:subList>
            <hp:p><hp:run><hp:t>${escapeXml(cellTxt)}</hp:t></hp:run></hp:p>
          </hp:subList>
        </hp:tc>`
      );
      return `<hp:tr>${tcParts.join('')}</hp:tr>`;
    });
    tblXml = `<hp:p id="900"><hp:run><hp:tbl rowCnt="${rowCnt}" colCnt="${colCnt}">${trParts.join('')}</hp:tbl></hp:run></hp:p>`;
  }

  const picXml = embedImage ? `<hp:p id="999"><hp:run><hp:pic id="pic1"/></hp:run></hp:p>` : '';

  const section0Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<hs:sec xmlns:hs="http://www.hancom.co.kr/hwpml/2011/section" xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph">
  ${pXml}
  ${tblXml}
  ${picXml}
</hs:sec>`;

  const contentHpf = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<opf:package xmlns:opf="http://www.idpf.org/2007/opf" version="1.2">
  <opf:manifest>
    <opf:item id="header" href="Contents/header.xml" media-type="application/xml"/>
    <opf:item id="section0" href="Contents/section0.xml" media-type="application/xml"/>
  </opf:manifest>
</opf:package>`;

  const headerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<hh:head xmlns:hh="http://www.hancom.co.kr/hwpml/2011/head" secCnt="1"/>`;

  const manifestXml = encrypted
    ? `<?xml version="1.0" encoding="UTF-8"?>
<odf:manifest xmlns:odf="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">
  <odf:file-entry odf:full-path="Contents/section0.xml"><odf:encryption-data/></odf:file-entry>
</odf:manifest>`
    : `<?xml version="1.0" encoding="UTF-8"?>
<odf:manifest xmlns:odf="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"/>`;

  const entries = [
    { name: 'mimetype', data: 'application/hwp+zip', store: true },
    { name: 'META-INF/manifest.xml', data: manifestXml },
    { name: 'Contents/content.hpf', data: contentHpf },
    { name: 'Contents/header.xml', data: headerXml },
    { name: 'Contents/section0.xml', data: encrypted ? '' : section0Xml }
  ];

  if (embedImage) {
    entries.push({ name: 'BinData/image1.png', data: TINY_1X1_PNG, store: true });
  }

  return buildZipBuffer(entries, { forceEncryptFlag: encrypted });
}

// ============================================================================
// 4. 기존 한글 5.x (.hwp · OLE2 Compound File Binary + HWP Tag Stream) 생성기
// ============================================================================
function makeHwpRecord(tagId, level, dataBuf) {
  const size = dataBuf.length;
  if (size < 0xfff) {
    const hdr = Buffer.alloc(4);
    const val = ((tagId & 0x3ff) | ((level & 0x3ff) << 10) | ((size & 0xfff) << 20)) >>> 0;
    hdr.writeUInt32LE(val, 0);
    return Buffer.concat([hdr, dataBuf]);
  }
  const hdr = Buffer.alloc(8);
  const val = ((tagId & 0x3ff) | ((level & 0x3ff) << 10) | (0xfff << 20)) >>> 0;
  hdr.writeUInt32LE(val, 0);
  hdr.writeUInt32LE(size, 4);
  return Buffer.concat([hdr, dataBuf]);
}

function makeHwpParaRecords(text, level = 0) {
  const utf16Body = Buffer.from(`${text}\r`, 'utf16le');
  const paraHeader = Buffer.alloc(22);
  paraHeader.writeUInt32LE(utf16Body.length / 2, 0);
  return Buffer.concat([
    makeHwpRecord(66, level, paraHeader), // HWPTAG_PARA_HEADER
    makeHwpRecord(67, level, utf16Body) // HWPTAG_PARA_TEXT
  ]);
}

function makeHwpTableRecords(tableRows, baseLevel = 0) {
  const nRows = tableRows.length;
  const nCols = Math.max(...tableRows.map(r => r.length));
  const parts = [];

  // 표를 담는 문단 헤더 + 확장 제어문자(코드 11 = 그리기/표 개체, 8 WCHAR = 16바이트)
  const ctrlParaText = Buffer.alloc(18);
  ctrlParaText.writeUInt16LE(11, 0); // 확장 제어문자 시작 코드 11
  ctrlParaText.writeUInt16LE(13, 16); // 문단 끝 \r
  const paraHdr = Buffer.alloc(22);
  paraHdr.writeUInt32LE(9, 0);
  parts.push(makeHwpRecord(66, baseLevel, paraHdr));
  parts.push(makeHwpRecord(67, baseLevel, ctrlParaText));

  // HWPTAG_CTRL_HEADER (71) 'tbl ' at baseLevel + 1
  const ctrlBuf = Buffer.alloc(4);
  const tblDword =
    (('t'.charCodeAt(0) << 24) |
      ('b'.charCodeAt(0) << 16) |
      ('l'.charCodeAt(0) << 8) |
      ' '.charCodeAt(0)) >>>
    0;
  ctrlBuf.writeUInt32LE(tblDword, 0);
  parts.push(makeHwpRecord(71, baseLevel + 1, ctrlBuf));

  // HWPTAG_TABLE (77) at baseLevel + 2
  const tblInfo = Buffer.alloc(18);
  tblInfo.writeUInt32LE(0, 0);
  tblInfo.writeUInt16LE(nRows, 4);
  tblInfo.writeUInt16LE(nCols, 6);
  parts.push(makeHwpRecord(77, baseLevel + 2, tblInfo));

  // 각 셀: HWPTAG_LIST_HEADER (72) at baseLevel + 2 -> 문단 at baseLevel + 3
  for (let r = 0; r < nRows; r += 1) {
    const row = tableRows[r];
    for (let c = 0; c < nCols; c += 1) {
      const cellStr = String(row[c] ?? '');
      const listHdr = Buffer.alloc(24);
      listHdr.writeInt16LE(1, 0); // nParas = 1
      listHdr.writeUInt32LE(0, 2); // flags
      listHdr.writeUInt16LE(0, 6); // align padding
      listHdr.writeUInt16LE(c, 8); // colAddr
      listHdr.writeUInt16LE(r, 10); // rowAddr
      listHdr.writeUInt16LE(1, 12); // colSpan
      listHdr.writeUInt16LE(1, 14); // rowSpan
      parts.push(makeHwpRecord(72, baseLevel + 2, listHdr));
      parts.push(makeHwpParaRecords(cellStr, baseLevel + 3));
    }
  }

  return Buffer.concat(parts);
}

function writeDirEntry(buf, index, {
  name,
  objType,
  color = 1,
  leftId = 0xffffffff,
  rightId = 0xffffffff,
  childId = 0xffffffff,
  startSector = 0xfffffffe,
  streamSize = 0
}) {
  const base = index * 128;
  buf.fill(0, base, base + 128);
  if (name) {
    const nameUtf16 = Buffer.from(`${name}\0`, 'utf16le');
    nameUtf16.copy(buf, base, 0, Math.min(64, nameUtf16.length));
    buf.writeUInt16LE(Math.min(64, nameUtf16.length), base + 64);
  }
  buf[base + 66] = objType;
  buf[base + 67] = color;
  buf.writeUInt32LE(leftId >>> 0, base + 68);
  buf.writeUInt32LE(rightId >>> 0, base + 72);
  buf.writeUInt32LE(childId >>> 0, base + 76);
  buf.writeUInt32LE(startSector >>> 0, base + 116);
  buf.writeUInt32LE(streamSize >>> 0, base + 120);
}

export function buildSyntheticHwp5Buffer({
  paragraphs = [],
  tableRows = [],
  encrypted = false,
  includeScriptFlag = false,
  embedImage = false
} = {}) {
  // 1) FileHeader (256 bytes)
  const fileHeader = Buffer.alloc(256, 0);
  Buffer.from('HWP Document File', 'ascii').copy(fileHeader, 0);
  fileHeader.writeUInt32LE(0x05000300, 32); // v5.0.3.0
  let flags = 0x01; // bit 0: compressed
  if (encrypted) flags |= 0x02; // bit 1: encrypted
  if (includeScriptFlag) flags |= 0x08; // bit 3: script
  fileHeader.writeUInt32LE(flags >>> 0, 36);

  // 2) DocInfo (최소 유효 레코드)
  const docInfoRaw = makeHwpRecord(16, 0, Buffer.alloc(26, 0));
  const docInfoStream = deflateRawSync(docInfoRaw);

  // 3) BodyText/Section0
  const secParts = [];
  for (const p of paragraphs) {
    secParts.push(makeHwpParaRecords(p, 0));
  }
  if (Array.isArray(tableRows) && tableRows.length > 0) {
    secParts.push(makeHwpTableRecords(tableRows, 0));
  }
  const secRaw = secParts.length > 0 ? Buffer.concat(secParts) : Buffer.alloc(0);
  const section0Stream = encrypted ? Buffer.from([0xde, 0xad, 0xbe, 0xef]) : deflateRawSync(secRaw);

  // MS-CFB v3: 소형 스트림(<4096)은 Root Entry의 MiniStream(64B 단위) + MiniFAT에 배치
  const miniStreams = [
    { key: 'FileHeader', data: fileHeader },
    { key: 'DocInfo', data: docInfoStream },
    { key: 'Section0', data: section0Stream }
  ];
  if (embedImage) {
    miniStreams.push({ key: 'BIN0001.png', data: TINY_1X1_PNG });
  }

  const miniFatEntries = [];
  const miniStreamChunks = [];
  let nextMiniSec = 0;

  for (const ms of miniStreams) {
    ms.startMiniSec = ms.data.length === 0 ? 0xfffffffe : nextMiniSec;
    const count = Math.ceil(ms.data.length / 64);
    for (let i = 0; i < count; i += 1) {
      const piece = Buffer.alloc(64, 0);
      ms.data.copy(piece, 0, i * 64, Math.min(ms.data.length, (i + 1) * 64));
      miniStreamChunks.push(piece);
      miniFatEntries.push(i === count - 1 ? 0xfffffffe : nextMiniSec + i + 1);
    }
    nextMiniSec += count;
  }

  const fullMiniStream = Buffer.concat(miniStreamChunks);
  const miniStreamNormalSectors = Math.max(1, Math.ceil(fullMiniStream.length / 512));

  // 섹터 배치:
  // Sector 0: FAT Sector
  // Sector 1..2: Directory Sectors (8 entries = 1024 bytes = 2 sectors)
  // Sector 3: MiniFAT Sector (512 bytes = 128 mini-sectors)
  // Sector 4..(4 + miniStreamNormalSectors - 1): Root MiniStream data
  const dirBuf = Buffer.alloc(1024, 0);
  // Entry 0: Root Entry
  // Entry 1: BodyText (Storage, child=4)
  // Entry 2: FileHeader (Stream, left=1, right=3)
  // Entry 3: DocInfo (Stream, right=embedImage ? 5 : 0xffffffff)
  // Entry 4: Section0 (Stream)
  // Entry 5: BinData (Storage, child=6) [optional]
  // Entry 6: BIN0001.png (Stream) [optional]
  writeDirEntry(dirBuf, 0, {
    name: 'Root Entry',
    objType: 5,
    color: 0,
    childId: 2,
    startSector: 4,
    streamSize: fullMiniStream.length
  });
  writeDirEntry(dirBuf, 1, {
    name: 'BodyText',
    objType: 1,
    childId: 4
  });
  writeDirEntry(dirBuf, 2, {
    name: 'FileHeader',
    objType: 2,
    leftId: 1,
    rightId: 3,
    startSector: miniStreams[0].startMiniSec,
    streamSize: miniStreams[0].data.length
  });
  writeDirEntry(dirBuf, 3, {
    name: 'DocInfo',
    objType: 2,
    rightId: embedImage ? 5 : 0xffffffff,
    startSector: miniStreams[1].startMiniSec,
    streamSize: miniStreams[1].data.length
  });
  writeDirEntry(dirBuf, 4, {
    name: 'Section0',
    objType: 2,
    startSector: miniStreams[2].startMiniSec,
    streamSize: miniStreams[2].data.length
  });
  if (embedImage) {
    writeDirEntry(dirBuf, 5, {
      name: 'BinData',
      objType: 1,
      childId: 6
    });
    writeDirEntry(dirBuf, 6, {
      name: 'BIN0001.png',
      objType: 2,
      startSector: miniStreams[3].startMiniSec,
      streamSize: miniStreams[3].data.length
    });
  }

  const miniFatBuf = Buffer.alloc(512, 0xff);
  for (let i = 0; i < miniFatEntries.length; i += 1) {
    miniFatBuf.writeUInt32LE(miniFatEntries[i] >>> 0, i * 4);
  }

  const paddedMiniStream = Buffer.alloc(miniStreamNormalSectors * 512, 0);
  fullMiniStream.copy(paddedMiniStream, 0);

  const fatBuf = Buffer.alloc(512, 0xff);
  fatBuf.writeUInt32LE(0xfffffffd, 0 * 4); // Sector 0 = FATSECT
  fatBuf.writeUInt32LE(2, 1 * 4); // Sector 1 -> Sector 2 (Dir)
  fatBuf.writeUInt32LE(0xfffffffe, 2 * 4); // Sector 2 = ENDOFCHAIN
  fatBuf.writeUInt32LE(0xfffffffe, 3 * 4); // Sector 3 = MiniFAT ENDOFCHAIN
  for (let s = 0; s < miniStreamNormalSectors; s += 1) {
    const secIdx = 4 + s;
    fatBuf.writeUInt32LE(
      s === miniStreamNormalSectors - 1 ? 0xfffffffe : secIdx + 1,
      secIdx * 4
    );
  }

  const cfbHeader = Buffer.alloc(512, 0);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(cfbHeader, 0);
  cfbHeader.writeUInt16LE(0x003e, 24);
  cfbHeader.writeUInt16LE(0x0003, 26);
  cfbHeader.writeUInt16LE(0xfffe, 28);
  cfbHeader.writeUInt16LE(9, 30); // sectorShift = 9 (512B)
  cfbHeader.writeUInt16LE(6, 32); // miniSectorShift = 6 (64B)
  cfbHeader.writeUInt32LE(1, 44); // numFatSectors = 1
  cfbHeader.writeUInt32LE(1, 48); // firstDirSector = 1
  cfbHeader.writeUInt32LE(4096, 56); // miniStreamCutoffSize = 4096
  cfbHeader.writeUInt32LE(3, 60); // firstMiniFatSector = 3
  cfbHeader.writeUInt32LE(1, 64); // numMiniFatSectors = 1
  cfbHeader.writeUInt32LE(0xfffffffe, 68); // firstDifatSector = ENDOFCHAIN
  cfbHeader.writeUInt32LE(0, 72); // numDifatSectors = 0
  cfbHeader.fill(0xff, 76, 512);
  cfbHeader.writeUInt32LE(0, 76); // DIFAT[0] = Sector 0

  return Buffer.concat([cfbHeader, fatBuf, dirBuf, miniFatBuf, paddedMiniStream]);
}

// ============================================================================
// 5. 금요일 데모 및 회귀 시험용 가상 거래문서 샘플 카탈로그 (실제 바이너리 생성)
// ============================================================================
export const SYNTHETIC_DOCUMENT_SAMPLES = Object.freeze({
  rfq_xlsx_450: {
    sampleId: 'rfq_xlsx_450',
    titleKo: '[견적문의 · .xlsx] 삼성전자(가상) A커넥터 450개 단가·납기 견적 요청서',
    fileName: 'synth-doc-01-rfq-450.xlsx',
    expectedFormat: 'XLSX_OOXML',
    expectedTask: 'RFQ',
    buildBuffer: () =>
      buildSyntheticXlsxBuffer({
        sheetName: '견적요청서',
        rows: [
          ['문서종류', '견적문의서 (Request for Quotation · 시연용 가상 문서)'],
          ['발신거래처', '삼성전자 (시연용 가상 고객)'],
          ['품목명', 'A커넥터 (PART-A-CONN)'],
          ['요청수량', '450개'],
          ['희망납기일', '2026-12-19'],
          ['요청사항', '계약 세전 단가 및 현재 재고·입고 일정 확인 후 견적 회신 요청']
        ]
      })
  },
  rfq_pdf_450: {
    sampleId: 'rfq_pdf_450',
    titleKo: '[견적문의 · 텍스트 .pdf] 동일 450개 견적문의 (파일 형식과 무관한 동일 분류 검증)',
    fileName: 'synth-doc-02-rfq-450.pdf',
    expectedFormat: 'PDF_TEXT',
    expectedTask: 'RFQ',
    buildBuffer: () =>
      buildSyntheticPdfBuffer({
        pages: [
          [
            '[시연용 가상 거래문서] 부품 단가 및 납기 견적문의서 (RFQ)',
            '발신 거래처: 삼성전자 (시연용 가상 고객)',
            '품목명 | A커넥터 (PART-A-CONN) | 요청수량 | 450개',
            '희망납기일 | 2026-12-19 | 요청업무 | 세전 견적 및 수급 확인 요청'
          ]
        ]
      })
  },
  rfq_hwpx_450: {
    sampleId: 'rfq_hwpx_450',
    titleKo: '[견적문의 · 한글 .hwpx] 동일 450개 견적문의 (.hwpx 개방형 표/문단)',
    fileName: 'synth-doc-03-rfq-450.hwpx',
    expectedFormat: 'HWPX_OWPML',
    expectedTask: 'RFQ',
    buildBuffer: () =>
      buildSyntheticHwpxBuffer({
        paragraphs: [
          '[시연용 가상 거래문서] 견적문의서 (RFQ)',
          '귀사의 일익 번창하심을 기원하며 아래 부품의 세전 견적 및 가용 수급 확인을 요청합니다.'
        ],
        tableRows: [
          ['거래처명', '삼성전자 (시연용 가상 고객)'],
          ['품목코드', 'PART-A-CONN (A커넥터)'],
          ['요청수량', '450개'],
          ['희망납기일', '2026-12-19']
        ]
      })
  },
  rfq_hwp5_450: {
    sampleId: 'rfq_hwp5_450',
    titleKo: '[견적문의 · 기존 한글 .hwp 5.x] 동일 450개 견적문의 (OLE2 HWP 5.x 바이너리)',
    fileName: 'synth-doc-04-rfq-450.hwp',
    expectedFormat: 'HWP5_OLE',
    expectedTask: 'RFQ',
    buildBuffer: () =>
      buildSyntheticHwp5Buffer({
        paragraphs: [
          '[시연용 가상 거래문서] 부품 견적 요청의 건 (RFQ)',
          '삼성전자(시연용 가상 고객) 구매팀에서 아래 품목의 견적서 회신을 요청드립니다.'
        ],
        tableRows: [
          ['품목명', 'A커넥터 (PART-A-CONN)'],
          ['요청수량', '450개'],
          ['희망납기일', '2026-12-19']
        ]
      })
  },
  po_xlsx_diff: {
    sampleId: 'po_xlsx_diff',
    titleKo: '[고객 발주서 PO · .xlsx] 참조 견적 대비 수량(520개)·단가(1,900원)·납기 차이 발생 건',
    fileName: 'synth-doc-05-po-diff.xlsx',
    expectedFormat: 'XLSX_OOXML',
    expectedTask: 'PURCHASE_ORDER',
    buildBuffer: ({
      referenceQuoteNumber = 'QT-SYNTH-20261202-REF500',
      poNumber = 'PO-SAM-20261202-019'
    } = {}) =>
      buildSyntheticXlsxBuffer({
        sheetName: '발주내역',
        rows: [
          ['문서구분', '고객 구매발주서 (Purchase Order · 시연용 가상 발주서)'],
          ['발주번호', poNumber],
          ['발주처', '삼성전자 (시연용 가상 고객)'],
          ['참조견적번호', referenceQuoteNumber],
          ['품목코드', 'PART-A-CONN (A커넥터)'],
          ['발주수량', '520개'],
          ['발주단가(세전)', '1,900원'],
          ['요청납품일', '2026-12-12'],
          ['비고', '참조 견적 대비 수량 20개 증량 및 단가 인하 적용 발주 요청']
        ]
      })
  },
  po_hwp5_matched_price: {
    sampleId: 'po_hwp5_matched_price',
    titleKo: '[고객 발주서 PO · 기존 .hwp 5.x] 참조 견적과 품목·수량(500개)·단가(2,000원) 일치 발주서',
    fileName: 'synth-doc-06-po-500.hwp',
    expectedFormat: 'HWP5_OLE',
    expectedTask: 'PURCHASE_ORDER',
    buildBuffer: ({ referenceQuoteNumber = 'QT-SYNTH-20261202-REF500' } = {}) =>
      buildSyntheticHwp5Buffer({
        paragraphs: [
          '[시연용 가상 문서] 구매발주서 (Purchase Order)',
          '귀사 제출 견적서를 기준으로 아래와 같이 발주하오니 수주 검토 바랍니다.'
        ],
        tableRows: [
          ['발주번호', 'PO-SAM-20261202-020'],
          ['발주처', '삼성전자 (시연용 가상 고객)'],
          ['참조견적번호', referenceQuoteNumber],
          ['품목코드', 'PART-A-CONN (A커넥터)'],
          ['발주수량', '500개'],
          ['발주단가(세전)', '2,000원'],
          ['희망납기일', '2026-12-18']
        ]
      })
  },
  partner_xlsx_proposal: {
    sampleId: 'partner_xlsx_proposal',
    titleKo: '[협업·제휴 제안 · .xlsx] 차세대 전장 커넥터 공동 개발 제휴 제안서 (같은 .xlsx 다른 업무)',
    fileName: 'synth-doc-07-partner.xlsx',
    expectedFormat: 'XLSX_OOXML',
    expectedTask: 'PARTNERSHIP_PROPOSAL',
    buildBuffer: () =>
      buildSyntheticXlsxBuffer({
        sheetName: '제휴제안요약',
        rows: [
          ['문서제목', '차세대 전장용 고내열 커넥터 공동 기술제휴 제안서 (시연용 가상 문서)'],
          ['제안기관', '한빛오토모티브연구소 (시연용 가상 파트너)'],
          ['제안목적', '차세대 전장용 고내열 커넥터 금형 표준화 및 공동 실증 협력 제안'],
          ['협의기한', '2026-12-20'],
          ['담당업무', '선행개발팀 기구설계 검토 및 품질보증팀 내환경 신뢰성 시험'],
          ['요청사항', '단가 견적이나 물품 발주가 아닌 기술제휴 실무 킥오프 검토 요청']
        ]
      })
  },
  partner_hwpx_proposal: {
    sampleId: 'partner_hwpx_proposal',
    titleKo: '[협업·제휴 제안 · 한글 .hwpx] 친환경 패키징 공동 실증 제휴 제안서',
    fileName: 'synth-doc-08-partner.hwpx',
    expectedFormat: 'HWPX_OWPML',
    expectedTask: 'PARTNERSHIP_PROPOSAL',
    buildBuffer: () =>
      buildSyntheticHwpxBuffer({
        paragraphs: [
          '[시연용 가상 문서] 공동 기술협업 및 사업제휴 제안서',
          '당사와 귀사 간 친환경 전자부품 트레이 재사용 체계 구축을 위한 업무협약(MOU) 검토를 제안합니다.'
        ],
        tableRows: [
          ['제안기관', '그린패키징랩 (시연용 가상 제휴처)'],
          ['제안목적', '방진·정전기 방지 순환형 부품 트레이 공동 실증 및 원가절감 제휴'],
          ['협의기한', '2026-12-23'],
          ['담당업무', '생산관리·물류팀 포장 규격 호환성 및 회수 프로세스 검토']
        ]
      })
  },
  hold_pdf_composite: {
    sampleId: 'hold_pdf_composite',
    titleKo: '[복합 요청 보류 · 텍스트 .pdf] 발주서(PO)와 신규 기술제휴 요청이 한 문서에 혼재된 건',
    fileName: 'synth-doc-09-composite-hold.pdf',
    expectedFormat: 'PDF_TEXT',
    expectedTask: 'HOLD_CLARIFICATION_REQUIRED',
    buildBuffer: () =>
      buildSyntheticPdfBuffer({
        pages: [
          [
            '[시연용 가상 문서] 구매발주 및 신규 공동개발 제휴 일괄 요청 건',
            '발신: 삼성전자 (시연용 가상 고객) / 참조견적번호: QT-SYNTH-20261202-REF500',
            '1) 구매발주(PO): A커넥터(PART-A-CONN) 발주수량 500개, 발주단가 2,000원 즉시 수주 처리 요청',
            '2) 기술제휴 제안: 차세대 광모듈 공동개발 MOU 체결 제안 (협의기한 2026-12-24, 담당업무 선행연구팀)'
          ]
        ]
      })
  },
  hold_hwpx_missing_info: {
    sampleId: 'hold_hwpx_missing_info',
    titleKo: '[정보 누락 보류 · 한글 .hwpx] 수량 및 희망 납기일이 비어 있는 견적문의서',
    fileName: 'synth-doc-10-missing-qty.hwpx',
    expectedFormat: 'HWPX_OWPML',
    expectedTask: 'HOLD_CLARIFICATION_REQUIRED',
    buildBuffer: () =>
      buildSyntheticHwpxBuffer({
        paragraphs: [
          '[시연용 가상 문서] 부품 견적문의서 (RFQ)',
          '삼성전자(시연용 가상 고객)에서 A커넥터 단가 및 납기 견적을 문의드립니다.'
        ],
        tableRows: [
          ['거래처명', '삼성전자 (시연용 가상 고객)'],
          ['품목명', 'A커넥터 (PART-A-CONN)'],
          ['요청수량', '추후 통보 (미기재)'],
          ['희망납기일', '미정']
        ]
      })
  },
  hold_pdf_scanned: {
    sampleId: 'hold_pdf_scanned',
    titleKo: '[스캔본 보류 · 이미지 PDF] 텍스트 레이어가 없는 스캔 이미지 문서 (대체 입력 안내)',
    fileName: 'synth-doc-11-scanned-only.pdf',
    expectedFormat: 'PDF_TEXT',
    expectedTask: 'HOLD_EXTRACTION_CONFIRMATION_REQUIRED',
    buildBuffer: () =>
      buildSyntheticPdfBuffer({
        scannedImageOnly: true
      })
  },
  hold_hwp5_encrypted: {
    sampleId: 'hold_hwp5_encrypted',
    titleKo: '[암호 문서 보류 · 기존 .hwp 5.x] 암호 설정 HWP 5.x 문서 (대체 입력 안내)',
    fileName: 'synth-doc-12-encrypted.hwp',
    expectedFormat: 'HWP5_OLE',
    expectedTask: 'HOLD_EXTRACTION_CONFIRMATION_REQUIRED',
    buildBuffer: () =>
      buildSyntheticHwp5Buffer({
        encrypted: true,
        paragraphs: ['비밀 원문']
      })
  }
});

export function listSyntheticDocumentSampleMetadata() {
  return Object.values(SYNTHETIC_DOCUMENT_SAMPLES).map(s => ({
    sampleId: s.sampleId,
    titleKo: s.titleKo,
    fileName: s.fileName,
    expectedFormat: s.expectedFormat,
    expectedTask: s.expectedTask
  }));
}
