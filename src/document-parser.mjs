import { createHash } from 'node:crypto';
import { inflateRawSync, inflateSync } from 'node:zlib';

export const DOCUMENT_SECURITY_LIMITS = Object.freeze({
  maxUploadBytes: 1024 * 1024, // 1 MiB 업로드 원본 상한
  maxArchiveEntries: 120, // ZIP/CFB 내부 엔트리 수 상한
  maxSingleEntryBytes: 2 * 1024 * 1024, // 단일 스트림 압축 해제 상한 (2 MiB)
  maxTotalUncompressedBytes: 4 * 1024 * 1024, // 전체 누적 압축 해제 상한 (4 MiB)
  maxCompressionRatio: 100 // 압축 폭탄(Zip Bomb) 비율 상한 (100:1)
});

export const SUPPORTED_DOCUMENT_FORMATS = Object.freeze({
  XLSX_OOXML: {
    formatCode: 'XLSX_OOXML',
    canonicalExtension: '.xlsx',
    formatFamily: 'ooxml_spreadsheet',
    labelKo: 'Excel 통합문서 (.xlsx · OOXML 표/셀)'
  },
  PDF_TEXT: {
    formatCode: 'PDF_TEXT',
    canonicalExtension: '.pdf',
    formatFamily: 'pdf_1x',
    labelKo: '텍스트 PDF 문서 (.pdf · 페이지/문단)'
  },
  HWPX_OWPML: {
    formatCode: 'HWPX_OWPML',
    canonicalExtension: '.hwpx',
    formatFamily: 'hancom_hwpx_owpml',
    labelKo: '한글 개방형 문서 (.hwpx · OWPML ZIP/XML)'
  },
  HWP5_OLE: {
    formatCode: 'HWP5_OLE',
    canonicalExtension: '.hwp',
    formatFamily: 'hancom_hwp_legacy_5x',
    labelKo: '기존 한글 5.x 문서 (.hwp · OLE2 Compound Binary)'
  }
});

const ALTERNATIVE_INPUT_GUIDANCE_KO =
  '자동 추출이 불완전하거나 암호·스캔 이미지 문서인 경우 내용을 임의 추정해 확정하지 않습니다. (대체 방법: ① 암호 해제 후 텍스트 선택이 가능한 .xlsx / .hwpx / 텍스트 .pdf 재업로드, ② 그림·스캔 표 수치를 텍스트 표로 변환해 재제출, ③ 견적 문의는 콘솔 좌측 [수량·희망 납기 직접 입력] 폼 사용)';

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function decodeXmlEntities(str) {
  return String(str ?? '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#([0-9]+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function normalizeText(str) {
  return String(str ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function extractDeclaredExtension(fileName = '') {
  const clean = String(fileName || '').trim().toLowerCase();
  const idx = clean.lastIndexOf('.');
  return idx >= 0 ? clean.slice(idx) : '';
}

function assertXmlSafeFromXxe(xmlText, entryName) {
  if (/<!ENTITY\b/i.test(xmlText) || /<!DOCTYPE[^>]+(?:SYSTEM|PUBLIC)\b/i.test(xmlText)) {
    const err = new Error(`문서 내부 XML(${entryName})에서 외부 엔티티(XXE/DTD) 선언이 감지되어 차단되었습니다.`);
    err.code = 'XXE_OR_EXTERNAL_DTD_BLOCKED';
    throw err;
  }
}

// ============================================================================
// 1. 안전한 ZIP 아카이브 리더 (압축 폭탄 · 엔트리 수 · 경로 이탈 · 암호 플래그 검사)
// ============================================================================
function readZipArchiveSafely(buffer, limits = DOCUMENT_SECURITY_LIMITS) {
  if (buffer.length < 22) {
    const err = new Error('유효하지 않은 ZIP 컨테이너입니다.');
    err.code = 'CORRUPT_ARCHIVE';
    throw err;
  }

  // EOCD(End of Central Directory: 0x06054b50) 탐색 (최대 주석 65535바이트 범위)
  const minEocdOffset = Math.max(0, buffer.length - 65557);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= minEocdOffset; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    const err = new Error('ZIP 중앙 디렉터리(EOCD)를 찾을 수 없습니다.');
    err.code = 'CORRUPT_ARCHIVE';
    throw err;
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  if (totalEntries > limits.maxArchiveEntries) {
    const err = new Error(
      `압축 문서 내부 파일 수(${totalEntries}개)가 허용 상한(${limits.maxArchiveEntries}개)을 초과했습니다.`
    );
    err.code = 'ARCHIVE_DECOMPRESSION_LIMIT_EXCEEDED';
    throw err;
  }

  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > buffer.length) {
    const err = new Error('ZIP 중앙 디렉터리 오프셋이 손상되었습니다.');
    err.code = 'CORRUPT_ARCHIVE';
    throw err;
  }

  const files = new Map();
  let totalUncompressed = 0;
  let zipEncryptedEntryFound = false;
  let pos = cdOffset;

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (pos + 46 > buffer.length || buffer.readUInt32LE(pos) !== 0x02014b50) {
      const err = new Error('ZIP 중앙 디렉터리 레코드 시그니처가 손상되었습니다.');
      err.code = 'CORRUPT_ARCHIVE';
      throw err;
    }
    const gpFlags = buffer.readUInt16LE(pos + 8);
    const compressionMethod = buffer.readUInt16LE(pos + 10);
    const compSize = buffer.readUInt32LE(pos + 20);
    const uncompSize = buffer.readUInt32LE(pos + 24);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const localHeaderOffset = buffer.readUInt32LE(pos + 42);

    const entryName = buffer.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (
      entryName.includes('..') ||
      entryName.startsWith('/') ||
      entryName.startsWith('\\') ||
      entryName.includes('\0')
    ) {
      const err = new Error(`압축 엔트리 경로 이탈 시도(${entryName})가 차단되었습니다.`);
      err.code = 'ARCHIVE_PATH_TRAVERSAL_BLOCKED';
      throw err;
    }

    if ((gpFlags & 0x0001) !== 0 || compressionMethod === 99) {
      zipEncryptedEntryFound = true;
      continue;
    }

    if (entryName.endsWith('/')) continue;

    if (uncompSize > limits.maxSingleEntryBytes) {
      const err = new Error(
        `압축 해제 단일 항목 크기(${uncompSize}B)가 상한(${limits.maxSingleEntryBytes}B)을 초과했습니다.`
      );
      err.code = 'ARCHIVE_DECOMPRESSION_LIMIT_EXCEEDED';
      throw err;
    }

    if (compSize > 0 && uncompSize / compSize > limits.maxCompressionRatio && uncompSize > 65536) {
      const err = new Error(
        `비정상적인 압축 비율(${Math.round(uncompSize / compSize)}:1)이 감지되어 압축 폭탄 방어 상한으로 차단되었습니다.`
      );
      err.code = 'ARCHIVE_DECOMPRESSION_LIMIT_EXCEEDED';
      throw err;
    }

    if (localHeaderOffset + 30 > buffer.length || buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      const err = new Error('ZIP 로컬 파일 헤더가 손상되었습니다.');
      err.code = 'CORRUPT_ARCHIVE';
      throw err;
    }

    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buffer.length) {
      const err = new Error('ZIP 압축 데이터 범위가 파일 크기를 초과합니다.');
      err.code = 'CORRUPT_ARCHIVE';
      throw err;
    }

    const rawSlice = buffer.subarray(dataStart, dataEnd);
    let outBuf;
    if (compressionMethod === 0) {
      outBuf = Buffer.from(rawSlice);
    } else if (compressionMethod === 8) {
      try {
        outBuf = inflateRawSync(rawSlice, { maxOutputLength: limits.maxSingleEntryBytes });
      } catch (zErr) {
        if (/maxOutputLength|Cannot create a Buffer|ERR_BUFFER_TOO_LARGE|Output length/i.test(String(zErr?.message))) {
          const err = new Error('압축 해제 중 허용 메모리 상한(maxSingleEntryBytes)을 초과했습니다.');
          err.code = 'ARCHIVE_DECOMPRESSION_LIMIT_EXCEEDED';
          throw err;
        }
        throw zErr;
      }
    } else {
      const err = new Error(`지원하지 않는 ZIP 압축 방식(${compressionMethod})입니다.`);
      err.code = 'UNSUPPORTED_COMPRESSION_METHOD';
      throw err;
    }

    if (
      compSize > 0 &&
      outBuf.length / compSize > limits.maxCompressionRatio &&
      outBuf.length > 65536
    ) {
      const err = new Error('실제 압축 해제 비율이 허용 상한을 초과하여 차단되었습니다.');
      err.code = 'ARCHIVE_DECOMPRESSION_LIMIT_EXCEEDED';
      throw err;
    }

    totalUncompressed += outBuf.length;
    if (totalUncompressed > limits.maxTotalUncompressedBytes) {
      const err = new Error(
        `누적 압축 해제 크기(${totalUncompressed}B)가 허용 상한(${limits.maxTotalUncompressedBytes}B)을 초과했습니다.`
      );
      err.code = 'ARCHIVE_DECOMPRESSION_LIMIT_EXCEEDED';
      throw err;
    }

    files.set(entryName, outBuf);
  }

  return {
    files,
    encrypted: zipEncryptedEntryFound,
    totalUncompressedBytes: totalUncompressed
  };
}

// ============================================================================
// 2. OLE2 Compound File Binary (CFB) 리더 (.hwp 5.x 및 암호화 OOXML 감지용)
// ============================================================================
const CFB_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const ENDOFCHAIN = 0xfffffffe;
const FREESECT = 0xffffffff;

function readOle2CompoundFile(buffer, limits = DOCUMENT_SECURITY_LIMITS) {
  if (buffer.length < 512 || !buffer.subarray(0, 8).equals(CFB_MAGIC)) {
    const err = new Error('유효한 OLE2 Compound Binary 컨테이너가 아닙니다.');
    err.code = 'INVALID_OLE2_CONTAINER';
    throw err;
  }

  const sectorShift = buffer.readUInt16LE(30);
  const miniSectorShift = buffer.readUInt16LE(32);
  if (sectorShift !== 9 && sectorShift !== 12) {
    const err = new Error(`비표준 OLE2 섹터 시프트(${sectorShift})입니다.`);
    err.code = 'INVALID_OLE2_CONTAINER';
    throw err;
  }
  const sectorSize = 1 << sectorShift;
  const miniSectorSize = 1 << miniSectorShift;
  const numFatSectors = buffer.readUInt32LE(44);
  const firstDirSector = buffer.readUInt32LE(48);
  const miniStreamCutoff = buffer.readUInt32LE(56) || 4096;
  const firstMiniFatSector = buffer.readUInt32LE(60);
  const numMiniFatSectors = buffer.readUInt32LE(64);
  const firstDifatSector = buffer.readUInt32LE(68);
  const numDifatSectors = buffer.readUInt32LE(72);

  function readSectorSlice(secId) {
    const offset = (secId + 1) * sectorSize;
    if (offset < 0 || offset + sectorSize > buffer.length) {
      const err = new Error(`OLE2 섹터 범위 초과(sec=${secId})`);
      err.code = 'CORRUPT_OLE2_SECTOR';
      throw err;
    }
    return buffer.subarray(offset, offset + sectorSize);
  }

  // DIFAT 수집 (헤더 109개 + 추가 DIFAT 체인)
  const fatSectorIds = [];
  for (let i = 0; i < 109 && fatSectorIds.length < numFatSectors; i += 1) {
    const sec = buffer.readUInt32LE(76 + i * 4);
    if (sec !== FREESECT && sec !== ENDOFCHAIN) {
      fatSectorIds.push(sec);
    }
  }
  let difatSec = firstDifatSector;
  let difatVisited = 0;
  const entriesPerDifat = sectorSize / 4 - 1;
  while (
    difatSec !== ENDOFCHAIN &&
    difatSec !== FREESECT &&
    difatVisited < numDifatSectors &&
    fatSectorIds.length < numFatSectors
  ) {
    const slice = readSectorSlice(difatSec);
    for (let i = 0; i < entriesPerDifat && fatSectorIds.length < numFatSectors; i += 1) {
      const sec = slice.readUInt32LE(i * 4);
      if (sec !== FREESECT && sec !== ENDOFCHAIN) {
        fatSectorIds.push(sec);
      }
    }
    difatSec = slice.readUInt32LE(entriesPerDifat * 4);
    difatVisited += 1;
  }

  const fat = [];
  for (const fSec of fatSectorIds) {
    const slice = readSectorSlice(fSec);
    for (let i = 0; i < sectorSize; i += 4) {
      fat.push(slice.readUInt32LE(i));
    }
  }

  function readNormalChain(startSec, byteLength = null) {
    if (startSec === ENDOFCHAIN || startSec === FREESECT) return Buffer.alloc(0);
    const chunks = [];
    let total = 0;
    let cur = startSec;
    const visited = new Set();
    while (cur !== ENDOFCHAIN && cur !== FREESECT) {
      if (visited.has(cur)) {
        const err = new Error('OLE2 FAT 순환 참조가 감지되었습니다.');
        err.code = 'CORRUPT_OLE2_CHAIN';
        throw err;
      }
      visited.add(cur);
      const slice = readSectorSlice(cur);
      chunks.push(slice);
      total += slice.length;
      if (total > limits.maxTotalUncompressedBytes) {
        const err = new Error('OLE2 스트림 크기가 허용 상한을 초과했습니다.');
        err.code = 'ARCHIVE_DECOMPRESSION_LIMIT_EXCEEDED';
        throw err;
      }
      if (byteLength !== null && total >= byteLength) break;
      cur = cur < fat.length ? fat[cur] : ENDOFCHAIN;
    }
    const merged = Buffer.concat(chunks);
    return byteLength !== null ? merged.subarray(0, byteLength) : merged;
  }

  const dirBuf = readNormalChain(firstDirSector);
  const dirCount = Math.floor(dirBuf.length / 128);
  if (dirCount > limits.maxArchiveEntries * 2) {
    const err = new Error('OLE2 디렉터리 엔트리 수가 허용 상한을 초과했습니다.');
    err.code = 'ARCHIVE_DECOMPRESSION_LIMIT_EXCEEDED';
    throw err;
  }

  const dirEntries = [];
  for (let i = 0; i < dirCount; i += 1) {
    const base = i * 128;
    const objType = dirBuf[base + 66];
    const nameByteLen = dirBuf.readUInt16LE(base + 64);
    const cleanNameLen = Math.max(0, Math.min(64, nameByteLen) - 2);
    const name =
      objType === 0 ? '' : dirBuf.subarray(base, base + cleanNameLen).toString('utf16le');
    const leftSiblingId = dirBuf.readUInt32LE(base + 68);
    const rightSiblingId = dirBuf.readUInt32LE(base + 72);
    const childId = dirBuf.readUInt32LE(base + 76);
    const startSector = dirBuf.readUInt32LE(base + 116);
    const streamSize =
      sectorShift === 12
        ? Number(dirBuf.readBigUInt64LE(base + 120))
        : dirBuf.readUInt32LE(base + 120);
    dirEntries.push({
      id: i,
      name,
      objType,
      leftSiblingId,
      rightSiblingId,
      childId,
      startSector,
      streamSize
    });
  }

  const rootEntry = dirEntries[0];
  let miniFat = [];
  let miniStreamBuf = Buffer.alloc(0);
  if (
    rootEntry &&
    rootEntry.startSector !== ENDOFCHAIN &&
    rootEntry.startSector !== FREESECT &&
    rootEntry.streamSize > 0
  ) {
    miniStreamBuf = readNormalChain(rootEntry.startSector, rootEntry.streamSize);
    if (firstMiniFatSector !== ENDOFCHAIN && firstMiniFatSector !== FREESECT && numMiniFatSectors > 0) {
      const mfBuf = readNormalChain(firstMiniFatSector, numMiniFatSectors * sectorSize);
      for (let i = 0; i < mfBuf.length; i += 4) {
        miniFat.push(mfBuf.readUInt32LE(i));
      }
    }
  }

  function readMiniChain(startMiniSec, byteLength) {
    if (byteLength === 0 || startMiniSec === ENDOFCHAIN || startMiniSec === FREESECT) {
      return Buffer.alloc(0);
    }
    const chunks = [];
    let total = 0;
    let cur = startMiniSec;
    const visited = new Set();
    while (cur !== ENDOFCHAIN && cur !== FREESECT && total < byteLength) {
      if (visited.has(cur)) break;
      visited.add(cur);
      const off = cur * miniSectorSize;
      if (off + miniSectorSize > miniStreamBuf.length) {
        chunks.push(miniStreamBuf.subarray(off));
        break;
      }
      chunks.push(miniStreamBuf.subarray(off, off + miniSectorSize));
      total += miniSectorSize;
      cur = cur < miniFat.length ? miniFat[cur] : ENDOFCHAIN;
    }
    return Buffer.concat(chunks).subarray(0, byteLength);
  }

  const streams = new Map();
  const visitedDirIds = new Set();

  function walkTree(nodeId, parentPath) {
    if (
      nodeId === 0xffffffff ||
      nodeId >= dirEntries.length ||
      visitedDirIds.has(nodeId)
    ) {
      return;
    }
    visitedDirIds.add(nodeId);
    const entry = dirEntries[nodeId];
    if (!entry || entry.objType === 0) return;

    walkTree(entry.leftSiblingId, parentPath);

    const fullPath = parentPath ? `${parentPath}/${entry.name}` : entry.name;
    if (entry.objType === 1) {
      walkTree(entry.childId, fullPath);
    } else if (entry.objType === 2) {
      if (entry.streamSize > limits.maxSingleEntryBytes) {
        const err = new Error(
          `OLE2 스트림(${fullPath}) 크기(${entry.streamSize}B)가 허용 상한을 초과했습니다.`
        );
        err.code = 'ARCHIVE_DECOMPRESSION_LIMIT_EXCEEDED';
        throw err;
      }
      const data =
        entry.streamSize < miniStreamCutoff && miniStreamBuf.length > 0
          ? readMiniChain(entry.startSector, entry.streamSize)
          : readNormalChain(entry.startSector, entry.streamSize);
      streams.set(fullPath, data);
    }

    walkTree(entry.rightSiblingId, parentPath);
  }

  if (rootEntry && rootEntry.childId !== 0xffffffff) {
    walkTree(rootEntry.childId, '');
  }

  return { streams };
}

// ============================================================================
// 3. 포맷별 상세 파서 (.xlsx / .pdf / .hwpx / .hwp 5.x)
// ============================================================================

function readSpreadsheetXml(files, path) {
  const xml = files.get(path).toString('utf8');
  assertXmlSafeFromXxe(xml, path);
  // SpreadsheetML exporters may qualify every element instead of using a default namespace.
  const root = xml.match(/<([A-Za-z_][\w.-]*):(?:workbook|worksheet|sst)\b[^>]*>/);
  if (!root) return xml;
  const prefix = root[1].replaceAll('.', '\\.');
  const namespace = new RegExp(`\\sxmlns:${prefix}\\s*=\\s*(["'])([^"']+)\\1`, 'g');
  const uri = root[0].matchAll(namespace).next().value?.[2];
  if (!['http://schemas.openxmlformats.org/spreadsheetml/2006/main',
        'http://purl.oclc.org/ooxml/spreadsheetml/main'].includes(uri)) return xml;
  for (const declaration of xml.matchAll(namespace)) {
    if (declaration[2] !== uri) return xml;
  }
  return xml.replace(new RegExp('(</?)' + prefix + ':(?=[A-Za-z_])', 'g'), '$1');
}

function parseExcelXlsx(zipResult, declaredExt, limits) {
  const { files, encrypted } = zipResult;
  const securityFlags = {
    macroDetected: false,
    scriptDetected: false,
    externalLinksDetected: false,
    externalLinkSamples: [],
    executedAnyCodeOrLink: false
  };

  if (encrypted) {
    return {
      format: SUPPORTED_DOCUMENT_FORMATS.XLSX_OOXML,
      declaredExtension: declaredExt,
      extensionMismatchDetected: declaredExt !== '' && declaredExt !== '.xlsx',
      extractionStatus: 'HOLD_EXTRACTION_CONFIRMATION_REQUIRED',
      extractionSubcode: 'ENCRYPTED_DOCUMENT',
      extractionWarningKo:
        '암호가 설정된 Excel(.xlsx) 문서입니다. 내용을 임의 추정하지 않고 확인 필요 상태로 보류했습니다.',
      alternativeInputGuidanceKo: ALTERNATIVE_INPUT_GUIDANCE_KO,
      segments: [],
      tables: [],
      unextractedImageCount: 0,
      securityFlags
    };
  }

  let unextractedImageCount = 0;
  for (const name of files.keys()) {
    if (/vbaProject\.bin$/i.test(name) || /macrosheets\//i.test(name)) {
      securityFlags.macroDetected = true;
    }
    if (/^xl\/externalLinks\//i.test(name)) {
      securityFlags.externalLinksDetected = true;
    }
    if (/^xl\/media\//i.test(name)) {
      unextractedImageCount += 1;
    }
    if (/\.rels$/i.test(name)) {
      const relTxt = files.get(name).toString('utf8');
      assertXmlSafeFromXxe(relTxt, name);
      for (const m of relTxt.matchAll(/Target="([^"]+)"[^>]*TargetMode="External"/gi)) {
        securityFlags.externalLinksDetected = true;
        if (securityFlags.externalLinkSamples.length < 5) {
          securityFlags.externalLinkSamples.push(m[1]);
        }
      }
    }
  }

  // SharedStrings 파싱
  const sharedStrings = [];
  if (files.has('xl/sharedStrings.xml')) {
    const ssXml = readSpreadsheetXml(files, 'xl/sharedStrings.xml');
    for (const siMatch of ssXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
      const parts = [];
      for (const tMatch of siMatch[1].matchAll(/<t(?:\s+[^>]*)?>([\s\S]*?)<\/t>/g)) {
        parts.push(decodeXmlEntities(tMatch[1]));
      }
      sharedStrings.push(parts.join(''));
    }
  }

  // Workbook 시트명 <-> 경로 매핑
  const relIdToTarget = new Map();
  if (files.has('xl/_rels/workbook.xml.rels')) {
    const wbRels = files.get('xl/_rels/workbook.xml.rels').toString('utf8');
    assertXmlSafeFromXxe(wbRels, 'xl/_rels/workbook.xml.rels');
    for (const rm of wbRels.matchAll(/<Relationship\b([^>]+)\/?>/g)) {
      const idM = rm[1].match(/\bId="([^"]+)"/);
      const targetM = rm[1].match(/\bTarget="([^"]+)"/);
      if (idM && targetM) {
        const cleanTarget = targetM[1].replace(/^\/+/, '');
        relIdToTarget.set(
          idM[1],
          cleanTarget.startsWith('xl/') ? cleanTarget : `xl/${cleanTarget}`
        );
      }
    }
  }

  const sheetSpecs = [];
  if (files.has('xl/workbook.xml')) {
    const wbXml = readSpreadsheetXml(files, 'xl/workbook.xml');
    for (const sm of wbXml.matchAll(/<sheet\b([^>]+)\/?>/g)) {
      const nameM = sm[1].match(/\bname="([^"]+)"/);
      const ridM = sm[1].match(/\br:id="([^"]+)"/);
      const sheetName = nameM ? decodeXmlEntities(nameM[1]) : `Sheet${sheetSpecs.length + 1}`;
      const targetPath = ridM ? relIdToTarget.get(ridM[1]) : null;
      if (targetPath && files.has(targetPath)) {
        sheetSpecs.push({ sheetName, path: targetPath });
      }
    }
  }
  if (sheetSpecs.length === 0) {
    for (const k of [...files.keys()].sort()) {
      if (/^xl\/worksheets\/sheet\d+\.xml$/i.test(k)) {
        sheetSpecs.push({ sheetName: `Sheet${sheetSpecs.length + 1}`, path: k });
      }
    }
  }

  function colLettersToIndex(colStr) {
    let n = 0;
    for (let i = 0; i < colStr.length; i += 1) {
      n = n * 26 + (colStr.charCodeAt(i) - 64);
    }
    return n;
  }

  const segments = [];
  const tables = [];

  for (let sIdx = 0; sIdx < sheetSpecs.length; sIdx += 1) {
    const { sheetName, path } = sheetSpecs[sIdx];
    const sheetXml = readSpreadsheetXml(files, path);

    if (/<hyperlinks\b/i.test(sheetXml)) {
      securityFlags.externalLinksDetected = true;
    }

    const tableRows = [];
    for (const rowM of sheetXml.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/g)) {
      const rowNumM = rowM[1].match(/\br="(\d+)"/);
      const rowNum = rowNumM ? Number(rowNumM[1]) : tableRows.length + 1;
      const rowCells = [];

      for (const cellM of rowM[2].matchAll(/<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const cellAttrs = cellM[1] || '';
        const cellInner = cellM[2] || '';
        const refM = cellAttrs.match(/\br="([A-Z]+)(\d+)"/);
        const colLetters = refM ? refM[1] : 'A';
        const cellRef = refM ? `${refM[1]}${refM[2]}` : `R${rowNum}`;
        const cellTypeM = cellAttrs.match(/\bt="([^"]+)"/);
        const cellType = cellTypeM ? cellTypeM[1] : '';

        if (/<f\b[^>]*>([\s\S]*?)<\/f>/i.test(cellInner)) {
          const formulaTxt = cellInner.match(/<f\b[^>]*>([\s\S]*?)<\/f>/i)[1];
          if (/HYPERLINK|WEBSERVICE|http:\/\/|https:\/\//i.test(formulaTxt)) {
            securityFlags.externalLinksDetected = true;
          }
        }

        let valText = '';
        if (cellType === 'inlineStr') {
          const parts = [];
          for (const tm of cellInner.matchAll(/<t(?:\s+[^>]*)?>([\s\S]*?)<\/t>/g)) {
            parts.push(decodeXmlEntities(tm[1]));
          }
          valText = parts.join('');
        } else {
          const vm = cellInner.match(/<v>([\s\S]*?)<\/v>/);
          if (vm) {
            const rawV = decodeXmlEntities(vm[1]);
            if (cellType === 's') {
              const idx = Number(rawV);
              valText = sharedStrings[idx] ?? '';
            } else {
              valText = rawV;
            }
          }
        }

        valText = normalizeText(valText);
        if (valText) {
          const colIdx = colLettersToIndex(colLetters);
          const locationLabel = `${sheetName}!${cellRef} (표1 R${rowNum}C${colIdx})`;
          const cellEntry = {
            cellRef,
            row: rowNum,
            col: colIdx,
            text: valText,
            locationLabel
          };
          rowCells.push(cellEntry);
          segments.push({
            kind: 'table_cell',
            sheetName,
            tableIndex: 1,
            row: rowNum,
            col: colIdx,
            cellRef: `${sheetName}!${cellRef}`,
            locationLabel,
            text: valText
          });
        }
      }

      if (rowCells.length > 0) {
        tableRows.push({
          row: rowNum,
          cells: rowCells,
          joinedRowText: rowCells.map(c => `${c.cellRef}:${c.text}`).join(' | ')
        });
      }
    }

    if (tableRows.length > 0) {
      tables.push({
        sheetName,
        tableIndex: sIdx + 1,
        rows: tableRows
      });
    }
  }

  if (segments.length === 0) {
    return {
      format: SUPPORTED_DOCUMENT_FORMATS.XLSX_OOXML,
      declaredExtension: declaredExt,
      extensionMismatchDetected: declaredExt !== '' && declaredExt !== '.xlsx',
      extractionStatus: 'HOLD_EXTRACTION_CONFIRMATION_REQUIRED',
      extractionSubcode:
        unextractedImageCount > 0 ? 'UNEXTRACTED_IMAGE_OR_SCAN' : 'EMPTY_OR_UNREADABLE_CONTENT',
      extractionWarningKo:
        unextractedImageCount > 0
          ? `시트 셀 텍스트는 없고 추출되지 않은 내장 이미지(${unextractedImageCount}개)만 포함되어 있어 확인 필요로 보류했습니다.`
          : 'Excel 시트에서 추출 가능한 텍스트·표 셀이 확인되지 않아 확인 필요로 보류했습니다.',
      alternativeInputGuidanceKo: ALTERNATIVE_INPUT_GUIDANCE_KO,
      segments: [],
      tables: [],
      unextractedImageCount,
      securityFlags
    };
  }

  return {
    format: SUPPORTED_DOCUMENT_FORMATS.XLSX_OOXML,
    declaredExtension: declaredExt,
    extensionMismatchDetected: declaredExt !== '' && declaredExt !== '.xlsx',
    extractionStatus: 'OK',
    extractionSubcode: unextractedImageCount > 0 ? 'TEXT_EXTRACTED_WITH_UNEXTRACTED_IMAGES' : null,
    extractionWarningKo:
      unextractedImageCount > 0
        ? `주의: 표 셀 텍스트 외에 자동 추출되지 않은 첨부 그림(${unextractedImageCount}개)이 함께 포함되어 있습니다.`
        : null,
    alternativeInputGuidanceKo: unextractedImageCount > 0 ? ALTERNATIVE_INPUT_GUIDANCE_KO : null,
    segments,
    tables,
    unextractedImageCount,
    securityFlags
  };
}

function parseHwpxOwpml(zipResult, declaredExt) {
  const { files, encrypted } = zipResult;
  const securityFlags = {
    macroDetected: false,
    scriptDetected: false,
    externalLinksDetected: false,
    externalLinkSamples: [],
    executedAnyCodeOrLink: false
  };

  let manifestEncrypted = encrypted;
  if (files.has('META-INF/manifest.xml')) {
    const mf = files.get('META-INF/manifest.xml').toString('utf8');
    assertXmlSafeFromXxe(mf, 'META-INF/manifest.xml');
    if (/encryption-data/i.test(mf)) {
      manifestEncrypted = true;
    }
  }

  if (manifestEncrypted) {
    return {
      format: SUPPORTED_DOCUMENT_FORMATS.HWPX_OWPML,
      declaredExtension: declaredExt,
      extensionMismatchDetected: declaredExt !== '' && declaredExt !== '.hwpx',
      extractionStatus: 'HOLD_EXTRACTION_CONFIRMATION_REQUIRED',
      extractionSubcode: 'ENCRYPTED_DOCUMENT',
      extractionWarningKo:
        '암호가 설정된 한글 개방형 문서(.hwpx)입니다. 내용을 임의 추정하지 않고 확인 필요로 보류했습니다.',
      alternativeInputGuidanceKo: ALTERNATIVE_INPUT_GUIDANCE_KO,
      segments: [],
      tables: [],
      unextractedImageCount: 0,
      securityFlags
    };
  }

  let unextractedImageCount = 0;
  const sectionPaths = [];
  for (const name of [...files.keys()].sort()) {
    if (/^BinData\/.+\.(png|jpg|jpeg|bmp|gif|tif|tiff|wmf|emf)$/i.test(name)) {
      unextractedImageCount += 1;
    }
    if (/^Contents\/section\d+\.xml$/i.test(name)) {
      sectionPaths.push(name);
    }
    if (/script/i.test(name) && /\.(js|vbs|bin)$/i.test(name)) {
      securityFlags.scriptDetected = true;
    }
  }

  const segments = [];
  const tables = [];

  function extractHwpxTextFromXmlChunk(xmlChunk) {
    const withBreaks = xmlChunk
      .replace(/<(?:[\w-]+:)?lineBreak\s*\/>/g, '\n')
      .replace(/<(?:[\w-]+:)?tab\s*\/>/g, '\t')
      .replace(/<(?:[\w-]+:)?fwSpace\s*\/>/g, ' ');
    const runs = [];
    for (const tm of withBreaks.matchAll(/<(?:[\w-]+:)?t(?:\s+[^>]*)?>([\s\S]*?)<\/(?:[\w-]+:)?t>/g)) {
      runs.push(decodeXmlEntities(tm[1]));
    }
    return normalizeText(runs.join(''));
  }

  for (let secIdx = 0; secIdx < sectionPaths.length; secIdx += 1) {
    const secNum = secIdx + 1;
    const secXml = files.get(sectionPaths[secIdx]).toString('utf8');
    assertXmlSafeFromXxe(secXml, sectionPaths[secIdx]);

    if (/https?:\/\/|mailto:|file:\/\//i.test(secXml)) {
      securityFlags.externalLinksDetected = true;
    }
    const picTagMatches = [...secXml.matchAll(/<(?:[\w-]+:)?pic\b/g)];
    if (picTagMatches.length > unextractedImageCount) {
      unextractedImageCount = picTagMatches.length;
    }

    // 1) 먼저 표(<hp:tbl>) 단위 셀 추출 후 본문에서 표 영역을 치환하여 문단 중복 방지
    let tableOrdinal = 0;
    const strippedSecXml = secXml.replace(
      /<([\w-]+:)?tbl\b[^>]*>([\s\S]*?)<\/\1tbl>/g,
      (_fullTbl, _ns, tblInner) => {
        tableOrdinal += 1;
        const tIdx = tableOrdinal;
        const rowsOut = [];
        let rowAuto = 0;
        for (const trM of tblInner.matchAll(/<([\w-]+:)?tr\b[^>]*>([\s\S]*?)<\/\1tr>/g)) {
          rowAuto += 1;
          let colAuto = 0;
          const rowCells = [];
          for (const tcM of trM[2].matchAll(/<([\w-]+:)?tc\b[^>]*>([\s\S]*?)<\/\1tc>/g)) {
            colAuto += 1;
            const tcInner = tcM[2];
            const addrM = tcInner.match(
              /<(?:[\w-]+:)?cellAddr\b[^>]*\bcolAddr="(\d+)"[^>]*\browAddr="(\d+)"/
            ) ||
              tcInner.match(
                /<(?:[\w-]+:)?cellAddr\b[^>]*\browAddr="(\d+)"[^>]*\bcolAddr="(\d+)"/
              );
            let rNum = rowAuto;
            let cNum = colAuto;
            if (addrM) {
              const isColFirst = /colAddr="(\d+)"[^>]*rowAddr=/.test(addrM[0]);
              cNum = Number(isColFirst ? addrM[1] : addrM[2]) + 1;
              rNum = Number(isColFirst ? addrM[2] : addrM[1]) + 1;
            }
            const cellText = extractHwpxTextFromXmlChunk(tcInner);
            if (cellText) {
              const locationLabel = `섹션${secNum} 표${tIdx} R${rNum}C${cNum}`;
              rowCells.push({
                row: rNum,
                col: cNum,
                text: cellText,
                locationLabel
              });
              segments.push({
                kind: 'table_cell',
                section: secNum,
                tableIndex: tIdx,
                row: rNum,
                col: cNum,
                locationLabel,
                text: cellText
              });
            }
          }
          if (rowCells.length > 0) {
            rowsOut.push({ row: rowAuto, cells: rowCells });
          }
        }
        if (rowsOut.length > 0) {
          tables.push({
            section: secNum,
            tableIndex: tIdx,
            rows: rowsOut
          });
        }
        return `<__TABLE_PLACEHOLDER_${tIdx}__/>`;
      }
    );

    // 2) 표 외부 일반 문단(<hp:p>) 추출
    let paraNum = 0;
    for (const pM of strippedSecXml.matchAll(/<([\w-]+:)?p\b[^>]*>([\s\S]*?)<\/\1p>/g)) {
      const pText = extractHwpxTextFromXmlChunk(pM[2]);
      if (pText) {
        paraNum += 1;
        const locationLabel = `섹션${secNum} 문단${paraNum}`;
        segments.push({
          kind: 'paragraph',
          section: secNum,
          paragraph: paraNum,
          locationLabel,
          text: pText
        });
      }
    }
  }

  // 문서 내 순서 정렬: 문단과 표 셀이 모두 segments에 유지됨
  if (segments.length === 0) {
    return {
      format: SUPPORTED_DOCUMENT_FORMATS.HWPX_OWPML,
      declaredExtension: declaredExt,
      extensionMismatchDetected: declaredExt !== '' && declaredExt !== '.hwpx',
      extractionStatus: 'HOLD_EXTRACTION_CONFIRMATION_REQUIRED',
      extractionSubcode:
        unextractedImageCount > 0 ? 'UNEXTRACTED_IMAGE_OR_SCAN' : 'EMPTY_OR_UNREADABLE_CONTENT',
      extractionWarningKo:
        unextractedImageCount > 0
          ? `한글(.hwpx) 본문 텍스트 없이 추출되지 않은 그림 개체(${unextractedImageCount}개)만 포함되어 확인 필요로 보류했습니다.`
          : '한글(.hwpx) 본문에서 추출 가능한 문단·표 텍스트를 찾지 못해 확인 필요로 보류했습니다.',
      alternativeInputGuidanceKo: ALTERNATIVE_INPUT_GUIDANCE_KO,
      segments: [],
      tables: [],
      unextractedImageCount,
      securityFlags
    };
  }

  return {
    format: SUPPORTED_DOCUMENT_FORMATS.HWPX_OWPML,
    declaredExtension: declaredExt,
    extensionMismatchDetected: declaredExt !== '' && declaredExt !== '.hwpx',
    extractionStatus: 'OK',
    extractionSubcode: unextractedImageCount > 0 ? 'TEXT_EXTRACTED_WITH_UNEXTRACTED_IMAGES' : null,
    extractionWarningKo:
      unextractedImageCount > 0
        ? `주의: 본문 외에 텍스트가 추출되지 않은 그림 개체(${unextractedImageCount}개)가 포함되어 있습니다.`
        : null,
    alternativeInputGuidanceKo: unextractedImageCount > 0 ? ALTERNATIVE_INPUT_GUIDANCE_KO : null,
    segments,
    tables,
    unextractedImageCount,
    securityFlags
  };
}

// HWP 5.0 8-WCHAR(16바이트) 인라인/확장 제어문자 코드 집합
const HWP5_MULTI_WCHAR_CONTROLS = new Set([
  1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23
]);

function decodeHwp5ParaText(recBuf) {
  const chars = [];
  const wcharCount = Math.floor(recBuf.length / 2);
  let i = 0;
  while (i < wcharCount) {
    const code = recBuf.readUInt16LE(i * 2);
    if (HWP5_MULTI_WCHAR_CONTROLS.has(code)) {
      if (code === 9) chars.push('\t');
      i += 8; // 제어문자 시작 1 WCHAR + 부가정보 7 WCHAR = 총 8 WCHAR(16바이트) 건너뜀
      continue;
    }
    if (code === 10 || code === 13) {
      chars.push('\n');
    } else if (code === 24) {
      chars.push('-');
    } else if (code === 30 || code === 31) {
      chars.push(' ');
    } else if (code >= 32) {
      chars.push(String.fromCharCode(code));
    }
    i += 1;
  }
  return normalizeText(chars.join(''));
}

function parseHwp5Ole(cfbResult, declaredExt, limits) {
  const { streams } = cfbResult;
  const securityFlags = {
    macroDetected: false,
    scriptDetected: false,
    externalLinksDetected: false,
    externalLinkSamples: [],
    executedAnyCodeOrLink: false
  };

  const fileHeader = streams.get('FileHeader');
  if (!fileHeader || fileHeader.length < 40) {
    const err = new Error('HWP 5.x FileHeader 스트림이 누락되었거나 손상되었습니다.');
    err.code = 'INVALID_HWP5_HEADER';
    throw err;
  }

  const sigText = fileHeader.subarray(0, 17).toString('ascii');
  if (sigText !== 'HWP Document File') {
    const err = new Error('유효한 한글 5.x(HWP Document File) 시그니처가 아닙니다.');
    err.code = 'INVALID_HWP5_SIGNATURE';
    throw err;
  }

  const verDword = fileHeader.readUInt32LE(32);
  const hwpVersion = `${(verDword >>> 24) & 0xff}.${(verDword >>> 16) & 0xff}.${(verDword >>> 8) & 0xff}.${verDword & 0xff}`;
  const flags = fileHeader.readUInt32LE(36);
  const isCompressed = (flags & 0x01) !== 0;
  const isEncrypted = (flags & 0x02) !== 0;
  const isDistribution = (flags & 0x04) !== 0;
  const hasScript = (flags & 0x08) !== 0;

  if (hasScript) {
    securityFlags.scriptDetected = true;
  }

  let unextractedImageCount = 0;
  const sectionStreamKeys = [];
  for (const k of [...streams.keys()].sort()) {
    if (/^BinData\//i.test(k)) {
      unextractedImageCount += 1;
    }
    if (/^Scripts\//i.test(k)) {
      securityFlags.scriptDetected = true;
    }
    if (/^BodyText\/Section\d+$/i.test(k)) {
      sectionStreamKeys.push(k);
    }
  }

  if (isEncrypted || (isDistribution && sectionStreamKeys.length === 0)) {
    return {
      format: {
        ...SUPPORTED_DOCUMENT_FORMATS.HWP5_OLE,
        hwpVersion
      },
      declaredExtension: declaredExt,
      extensionMismatchDetected: declaredExt !== '' && declaredExt !== '.hwp',
      extractionStatus: 'HOLD_EXTRACTION_CONFIRMATION_REQUIRED',
      extractionSubcode: 'ENCRYPTED_DOCUMENT',
      extractionWarningKo: `암호 또는 배포 제한이 설정된 기존 한글 5.x(.hwp, v${hwpVersion}) 문서입니다. 임의 추정 없이 확인 필요로 보류했습니다.`,
      alternativeInputGuidanceKo: ALTERNATIVE_INPUT_GUIDANCE_KO,
      segments: [],
      tables: [],
      unextractedImageCount,
      securityFlags
    };
  }

  const segments = [];
  const tables = [];
  let totalDecompressed = 0;

  for (let sIdx = 0; sIdx < sectionStreamKeys.length; sIdx += 1) {
    const secNum = sIdx + 1;
    const rawSec = streams.get(sectionStreamKeys[sIdx]);
    const secBuf = isCompressed
      ? inflateRawSync(rawSec, { maxOutputLength: limits.maxSingleEntryBytes })
      : rawSec;

    totalDecompressed += secBuf.length;
    if (totalDecompressed > limits.maxTotalUncompressedBytes) {
      const err = new Error('HWP 5.x 섹션 압축 해제 누적 크기가 상한을 초과했습니다.');
      err.code = 'ARCHIVE_DECOMPRESSION_LIMIT_EXCEEDED';
      throw err;
    }

    let pos = 0;
    let paraOrdinal = 0;
    let tableOrdinal = 0;
    let activeTable = null;

    while (pos + 4 <= secBuf.length) {
      const hdr = secBuf.readUInt32LE(pos);
      pos += 4;
      const tagId = hdr & 0x3ff;
      const level = (hdr >>> 10) & 0x3ff;
      let recSize = (hdr >>> 20) & 0xfff;
      if (recSize === 0xfff) {
        if (pos + 4 > secBuf.length) break;
        recSize = secBuf.readUInt32LE(pos);
        pos += 4;
      }
      if (pos + recSize > secBuf.length) break;
      const recBuf = secBuf.subarray(pos, pos + recSize);
      pos += recSize;

      // 테이블 레벨을 벗어나면 활성 테이블 종료
      if (activeTable && level <= activeTable.ctrlLevel && tagId !== 77 && tagId !== 72) {
        if (activeTable.rowsMap.size > 0) {
          const rowsArr = [...activeTable.rowsMap.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([r, cells]) => ({ row: r, cells }));
          tables.push({
            section: secNum,
            tableIndex: activeTable.tableIndex,
            rows: rowsArr
          });
        }
        activeTable = null;
      }

      // HWPTAG_CTRL_HEADER = 71 (16 + 55)
      if (tagId === 71 && recBuf.length >= 4) {
        const ctrlDword = recBuf.readUInt32LE(0);
        const ctrlId = String.fromCharCode(
          (ctrlDword >>> 24) & 0xff,
          (ctrlDword >>> 16) & 0xff,
          (ctrlDword >>> 8) & 0xff,
          ctrlDword & 0xff
        );
        if (ctrlId === 'tbl ') {
          if (activeTable && activeTable.rowsMap.size > 0) {
            const rowsArr = [...activeTable.rowsMap.entries()]
              .sort((a, b) => a[0] - b[0])
              .map(([r, cells]) => ({ row: r, cells }));
            tables.push({
              section: secNum,
              tableIndex: activeTable.tableIndex,
              rows: rowsArr
            });
          }
          tableOrdinal += 1;
          activeTable = {
            tableIndex: tableOrdinal,
            ctrlLevel: level,
            nRows: 0,
            nCols: 0,
            seqCellCount: 0,
            currentCell: null,
            rowsMap: new Map()
          };
        } else if (ctrlId === '$pic' || ctrlId === 'gso ') {
          // 그림/그리기 개체 참고
          if (unextractedImageCount === 0 && ctrlId === '$pic') {
            unextractedImageCount += 1;
          }
        }
      }
      // HWPTAG_TABLE = 77 (16 + 61)
      else if (tagId === 77 && activeTable && recBuf.length >= 8) {
        activeTable.nRows = recBuf.readUInt16LE(4);
        activeTable.nCols = recBuf.readUInt16LE(6);
      }
      // HWPTAG_LIST_HEADER = 72 (16 + 56) -> 표 내부 셀 시작 좌표
      else if (tagId === 72 && activeTable && level > activeTable.ctrlLevel) {
        let colIdx = 0;
        let rowIdx = 0;
        if (recBuf.length >= 16) {
          const c8 = recBuf.readUInt16LE(8);
          const r8 = recBuf.readUInt16LE(10);
          if (
            activeTable.nCols > 0 &&
            activeTable.nRows > 0 &&
            c8 < activeTable.nCols &&
            r8 < activeTable.nRows
          ) {
            colIdx = c8;
            rowIdx = r8;
          } else {
            const c6 = recBuf.readUInt16LE(6);
            const r6 = recBuf.readUInt16LE(8);
            if (
              activeTable.nCols > 0 &&
              activeTable.nRows > 0 &&
              c6 < activeTable.nCols &&
              r6 < activeTable.nRows
            ) {
              colIdx = c6;
              rowIdx = r6;
            } else if (activeTable.nCols > 0) {
              rowIdx = Math.floor(activeTable.seqCellCount / activeTable.nCols);
              colIdx = activeTable.seqCellCount % activeTable.nCols;
            }
          }
        } else if (activeTable.nCols > 0) {
          rowIdx = Math.floor(activeTable.seqCellCount / activeTable.nCols);
          colIdx = activeTable.seqCellCount % activeTable.nCols;
        }
        activeTable.seqCellCount += 1;
        activeTable.currentCell = {
          row: rowIdx + 1,
          col: colIdx + 1
        };
      }
      // HWPTAG_PARA_TEXT = 67 (16 + 51)
      else if (tagId === 67) {
        const text = decodeHwp5ParaText(recBuf);
        if (!text) continue;
        if (/https?:\/\/|mailto:|file:\/\//i.test(text)) {
          securityFlags.externalLinksDetected = true;
        }

        if (activeTable && activeTable.currentCell && level > activeTable.ctrlLevel) {
          const rNum = activeTable.currentCell.row;
          const cNum = activeTable.currentCell.col;
          const locationLabel = `섹션${secNum} 표${activeTable.tableIndex} R${rNum}C${cNum}`;
          const cellItem = { row: rNum, col: cNum, text, locationLabel };
          if (!activeTable.rowsMap.has(rNum)) {
            activeTable.rowsMap.set(rNum, []);
          }
          activeTable.rowsMap.get(rNum).push(cellItem);
          segments.push({
            kind: 'table_cell',
            section: secNum,
            tableIndex: activeTable.tableIndex,
            row: rNum,
            col: cNum,
            locationLabel,
            text
          });
        } else {
          paraOrdinal += 1;
          const locationLabel = `섹션${secNum} 문단${paraOrdinal}`;
          segments.push({
            kind: 'paragraph',
            section: secNum,
            paragraph: paraOrdinal,
            locationLabel,
            text
          });
        }
      }
    }

    if (activeTable && activeTable.rowsMap.size > 0) {
      const rowsArr = [...activeTable.rowsMap.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([r, cells]) => ({ row: r, cells }));
      tables.push({
        section: secNum,
        tableIndex: activeTable.tableIndex,
        rows: rowsArr
      });
    }
  }

  if (segments.length === 0) {
    return {
      format: {
        ...SUPPORTED_DOCUMENT_FORMATS.HWP5_OLE,
        hwpVersion
      },
      declaredExtension: declaredExt,
      extensionMismatchDetected: declaredExt !== '' && declaredExt !== '.hwp',
      extractionStatus: 'HOLD_EXTRACTION_CONFIRMATION_REQUIRED',
      extractionSubcode:
        unextractedImageCount > 0 ? 'UNEXTRACTED_IMAGE_OR_SCAN' : 'EMPTY_OR_UNREADABLE_CONTENT',
      extractionWarningKo:
        unextractedImageCount > 0
          ? `기존 한글 5.x(.hwp) 본문 텍스트 없이 추출되지 않은 그림(${unextractedImageCount}개)만 포함되어 확인 필요로 보류했습니다.`
          : '기존 한글 5.x(.hwp) 본문에서 추출 가능한 텍스트가 확인되지 않아 확인 필요로 보류했습니다.',
      alternativeInputGuidanceKo: ALTERNATIVE_INPUT_GUIDANCE_KO,
      segments: [],
      tables: [],
      unextractedImageCount,
      securityFlags
    };
  }

  return {
    format: {
      ...SUPPORTED_DOCUMENT_FORMATS.HWP5_OLE,
      hwpVersion
    },
    declaredExtension: declaredExt,
    extensionMismatchDetected: declaredExt !== '' && declaredExt !== '.hwp',
    extractionStatus: 'OK',
    extractionSubcode: unextractedImageCount > 0 ? 'TEXT_EXTRACTED_WITH_UNEXTRACTED_IMAGES' : null,
    extractionWarningKo:
      unextractedImageCount > 0
        ? `주의: 한글 5.x 본문 외에 텍스트 미추출 내장 그림(${unextractedImageCount}개)이 함께 존재합니다.`
        : null,
    alternativeInputGuidanceKo: unextractedImageCount > 0 ? ALTERNATIVE_INPUT_GUIDANCE_KO : null,
    segments,
    tables,
    unextractedImageCount,
    securityFlags
  };
}

function decodePdfLiteralStringBytes(rawStr) {
  const bytes = [];
  for (let i = 0; i < rawStr.length; i += 1) {
    const ch = rawStr[i];
    if (ch === '\\' && i + 1 < rawStr.length) {
      const next = rawStr[i + 1];
      if (/[0-7]/.test(next)) {
        const oct = rawStr.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)[0];
        bytes.push(parseInt(oct, 8) & 0xff);
        i += oct.length;
      } else {
        const map = { n: 10, r: 13, t: 9, b: 8, f: 12, '(': 40, ')': 41, '\\': 92 };
        if (next === '\r' || next === '\n') {
          if (next === '\r' && rawStr[i + 2] === '\n') i += 1;
        } else {
          bytes.push(map[next] ?? next.charCodeAt(0));
        }
        i += 1;
      }
    } else {
      bytes.push(rawStr.charCodeAt(i) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

function decodePdfHexBytes(hexStr) {
  const clean = hexStr.replace(/\s+/g, '');
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  return Buffer.from(padded, 'hex');
}

function parseToUnicodeCMap(cmapText) {
  const map = new Map();
  let codeByteLen = 2;

  for (const blockM of cmapText.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const lineM of blockM[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      const srcHex = lineM[1].toUpperCase();
      codeByteLen = Math.max(1, Math.floor(srcHex.length / 2));
      const dstBuf = decodePdfHexBytes(lineM[2]);
      let str = '';
      for (let i = 0; i + 1 < dstBuf.length; i += 2) {
        str += String.fromCharCode(dstBuf.readUInt16BE(i));
      }
      map.set(parseInt(srcHex, 16), str);
    }
  }

  for (const blockM of cmapText.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const lineM of blockM[1].matchAll(
      /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g
    )) {
      const startCode = parseInt(lineM[1], 16);
      const endCode = parseInt(lineM[2], 16);
      codeByteLen = Math.max(1, Math.floor(lineM[1].length / 2));
      let baseUnicode = parseInt(lineM[3], 16);
      for (let c = startCode; c <= endCode && c - startCode < 4096; c += 1) {
        map.set(c, String.fromCodePoint(baseUnicode));
        baseUnicode += 1;
      }
    }
  }

  return { map, codeByteLen };
}

function decodePdfStringToken(tokenBuf, activeCMap) {
  if (tokenBuf.length >= 2 && tokenBuf[0] === 0xfe && tokenBuf[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < tokenBuf.length; i += 2) {
      out += String.fromCharCode(tokenBuf.readUInt16BE(i));
    }
    return out;
  }
  if (activeCMap && activeCMap.map.size > 0) {
    const step = activeCMap.codeByteLen === 2 && tokenBuf.length % 2 === 0 ? 2 : 1;
    let out = '';
    let mappedCount = 0;
    for (let i = 0; i + step <= tokenBuf.length; i += step) {
      const cid = step === 2 ? tokenBuf.readUInt16BE(i) : tokenBuf[i];
      if (activeCMap.map.has(cid)) {
        out += activeCMap.map.get(cid);
        mappedCount += 1;
      } else if (step === 2 && cid >= 32) {
        out += String.fromCharCode(cid);
      } else if (step === 1 && cid >= 32 && cid < 127) {
        out += String.fromCharCode(cid);
      }
    }
    if (mappedCount > 0 || out.trim().length > 0) return out;
  }
  return tokenBuf.toString('latin1');
}

function parsePdfTextDocument(buffer, declaredExt, limits) {
  const securityFlags = {
    macroDetected: false,
    scriptDetected: false,
    externalLinksDetected: false,
    externalLinkSamples: [],
    executedAnyCodeOrLink: false
  };

  const latinText = buffer.toString('latin1');
  if (/\/JS\b|\/JavaScript\b|\/Launch\b/i.test(latinText)) {
    securityFlags.scriptDetected = true;
  }
  if (/\/URI\b|https?:\/\//i.test(latinText)) {
    securityFlags.externalLinksDetected = true;
  }

  // /Encrypt 딕셔너리 감지 (주석 제외)
  if (/\/Encrypt\s+\d+\s+\d+\s+R\b|\/Encrypt\s*<</.test(latinText)) {
    return {
      format: SUPPORTED_DOCUMENT_FORMATS.PDF_TEXT,
      declaredExtension: declaredExt,
      extensionMismatchDetected: declaredExt !== '' && declaredExt !== '.pdf',
      extractionStatus: 'HOLD_EXTRACTION_CONFIRMATION_REQUIRED',
      extractionSubcode: 'ENCRYPTED_DOCUMENT',
      extractionWarningKo:
        '암호가 설정된 PDF 문서(/Encrypt)입니다. 내용을 임의 추정하지 않고 확인 필요 상태로 보류했습니다.',
      alternativeInputGuidanceKo: ALTERNATIVE_INPUT_GUIDANCE_KO,
      segments: [],
      tables: [],
      unextractedImageCount: 0,
      securityFlags
    };
  }

  // 간접 객체 수집: N G obj ... endobj
  const objects = new Map();
  let totalDecompressed = 0;

  const objRegex = /(\d+)\s+(\d+)\s+obj\b([\s\S]*?)endobj/g;
  for (const m of latinText.matchAll(objRegex)) {
    const objNum = Number(m[1]);
    const bodyLatin = m[3];
    const objStartByte = m.index + m[0].indexOf(bodyLatin);
    const streamIdx = bodyLatin.indexOf('stream');
    let dictText = bodyLatin;
    let decodedStream = null;

    if (streamIdx >= 0) {
      dictText = bodyLatin.slice(0, streamIdx);
      let sStart = objStartByte + streamIdx + 6;
      if (buffer[sStart] === 0x0d && buffer[sStart + 1] === 0x0a) sStart += 2;
      else if (buffer[sStart] === 0x0a || buffer[sStart] === 0x0d) sStart += 1;

      const endStreamRel = bodyLatin.lastIndexOf('endstream');
      if (endStreamRel > streamIdx) {
        const lenMatch = dictText.match(/\/Length\s+(\d+)\b/);
        let sEnd = objStartByte + endStreamRel;
        if (lenMatch && sStart + Number(lenMatch[1]) <= sEnd) {
          sEnd = sStart + Number(lenMatch[1]);
        } else if (sEnd - 2 >= sStart && buffer[sEnd - 2] === 0x0d && buffer[sEnd - 1] === 0x0a) {
          sEnd -= 2;
        } else if (sEnd - 1 >= sStart && (buffer[sEnd - 1] === 0x0a || buffer[sEnd - 1] === 0x0d)) {
          sEnd -= 1;
        }
        const rawStream = buffer.subarray(sStart, sEnd);
        if (/\/Filter\s*(?:\[\s*)?\/FlateDecode\b/.test(dictText)) {
          try {
            decodedStream = inflateSync(rawStream, { maxOutputLength: limits.maxSingleEntryBytes });
          } catch (e1) {
            if (/maxOutputLength|Output length/i.test(String(e1?.message))) {
              const err = new Error('PDF FlateDecode 스트림 해제 상한을 초과했습니다.');
              err.code = 'ARCHIVE_DECOMPRESSION_LIMIT_EXCEEDED';
              throw err;
            }
            try {
              decodedStream = inflateRawSync(rawStream, {
                maxOutputLength: limits.maxSingleEntryBytes
              });
            } catch {
              decodedStream = null;
            }
          }
          if (decodedStream) {
            totalDecompressed += decodedStream.length;
            if (totalDecompressed > limits.maxTotalUncompressedBytes) {
              const err = new Error('PDF 누적 스트림 압축 해제 크기가 상한을 초과했습니다.');
              err.code = 'ARCHIVE_DECOMPRESSION_LIMIT_EXCEEDED';
              throw err;
            }
          }
        } else if (!/\/Filter\b/.test(dictText)) {
          decodedStream = rawStream;
        }
      }
    }

    objects.set(objNum, { objNum, dictText, decodedStream });
  }

  // ToUnicode CMap 파싱 및 폰트 오브젝트 매핑
  const cmapsByObj = new Map();
  for (const [objNum, obj] of objects.entries()) {
    if (obj.decodedStream) {
      const txt = obj.decodedStream.toString('latin1');
      if (txt.includes('begincmap') && (txt.includes('beginbfchar') || txt.includes('beginbfrange'))) {
        cmapsByObj.set(objNum, parseToUnicodeCMap(txt));
      }
    }
  }

  const fontObjToCMap = new Map();
  for (const [objNum, obj] of objects.entries()) {
    const tuM = obj.dictText.match(/\/ToUnicode\s+(\d+)\s+\d+\s+R\b/);
    if (tuM) {
      const cmap = cmapsByObj.get(Number(tuM[1]));
      if (cmap) fontObjToCMap.set(objNum, cmap);
    }
  }

  let unextractedImageCount = 0;
  for (const obj of objects.values()) {
    if (/\/Subtype\s*\/Image\b/.test(obj.dictText)) {
      unextractedImageCount += 1;
    }
  }

  // Page 오브젝트 수집 (/Type /Page, /Type /Pages 제외)
  const pageObjs = [...objects.values()]
    .filter(o => /\/Type\s*\/Page\b(?!s)/.test(o.dictText))
    .sort((a, b) => a.objNum - b.objNum);

  const segments = [];
  const tables = [];

  for (let pIdx = 0; pIdx < pageObjs.length; pIdx += 1) {
    const pageNum = pIdx + 1;
    const pageObj = pageObjs[pIdx];

    // 페이지 폰트 리소스 확인
    const pageFontMap = new Map();
    let resText = pageObj.dictText;
    const resRefM = pageObj.dictText.match(/\/Resources\s+(\d+)\s+\d+\s+R\b/);
    if (resRefM && objects.has(Number(resRefM[1]))) {
      resText += '\n' + objects.get(Number(resRefM[1])).dictText;
    }
    const fontDictRefM = resText.match(/\/Font\s+(\d+)\s+\d+\s+R\b/);
    if (fontDictRefM && objects.has(Number(fontDictRefM[1]))) {
      resText += '\n' + objects.get(Number(fontDictRefM[1])).dictText;
    }
    for (const fm of resText.matchAll(/\/([A-Za-z0-9_.+-]+)\s+(\d+)\s+\d+\s+R\b/g)) {
      const fObjNum = Number(fm[2]);
      if (fontObjToCMap.has(fObjNum)) {
        pageFontMap.set(fm[1], fontObjToCMap.get(fObjNum));
      }
    }

    // 페이지 Contents 스트림 수집
    const contentRefs = [];
    const arrM = pageObj.dictText.match(/\/Contents\s*\[([\s\S]*?)\]/);
    if (arrM) {
      for (const rm of arrM[1].matchAll(/(\d+)\s+\d+\s+R\b/g)) {
        contentRefs.push(Number(rm[1]));
      }
    } else {
      const singleM = pageObj.dictText.match(/\/Contents\s+(\d+)\s+\d+\s+R\b/);
      if (singleM) contentRefs.push(Number(singleM[1]));
    }

    const streamChunks = [];
    if (pageObj.decodedStream) streamChunks.push(pageObj.decodedStream.toString('latin1'));
    for (const refNum of contentRefs) {
      const cObj = objects.get(refNum);
      if (cObj?.decodedStream) {
        streamChunks.push(cObj.decodedStream.toString('latin1'));
      }
    }
    const contentText = streamChunks.join('\n');
    if (!contentText) continue;

    const fallbackCMap = [...cmapsByObj.values()][0] || null;
    let currentCMap = fallbackCMap;
    const rawLines = [];

    for (const btMatch of contentText.matchAll(/\bBT\b([\s\S]*?)\bET\b/g)) {
      const block = btMatch[1];
      let currentLineParts = [];
      let currentY = null;

      // 토큰 순서대로 스캔: /FontName size Tf | x y Td/TD | a b c d e f Tm | T* | (...) Tj | <...> Tj | [...] TJ
      const tokenRe =
        /\/([A-Za-z0-9_.+-]+)\s+[-0-9.]+\s+Tf\b|([-0-9.]+)\s+([-0-9.]+)\s+T[dD]\b|[-0-9.]+\s+[-0-9.]+\s+[-0-9.]+\s+[-0-9.]+\s+([-0-9.]+)\s+([-0-9.]+)\s+Tm\b|\bT\*\b|\((?:\\.|[^\\)])*\)\s*(?:Tj|')|<([0-9A-Fa-f\s]+)>\s*Tj|\[([\s\S]*?)\]\s*TJ/g;

      for (const tm of block.matchAll(tokenRe)) {
        const whole = tm[0];
        if (tm[1]) {
          currentCMap = pageFontMap.get(tm[1]) || fallbackCMap;
        } else if (tm[3] !== undefined) {
          const dy = Number(tm[3]);
          if (Math.abs(dy) > 1 && currentLineParts.length > 0) {
            rawLines.push(normalizeText(currentLineParts.join('')));
            currentLineParts = [];
          }
          currentY = currentY === null ? dy : currentY + dy;
        } else if (tm[5] !== undefined) {
          const newY = Number(tm[5]);
          if (currentY !== null && Math.abs(newY - currentY) > 2 && currentLineParts.length > 0) {
            rawLines.push(normalizeText(currentLineParts.join('')));
            currentLineParts = [];
          }
          currentY = newY;
        } else if (whole === 'T*') {
          if (currentLineParts.length > 0) {
            rawLines.push(normalizeText(currentLineParts.join('')));
            currentLineParts = [];
          }
        } else if (tm[6] !== undefined) {
          currentLineParts.push(decodePdfStringToken(decodePdfHexBytes(tm[6]), currentCMap));
        } else if (tm[7] !== undefined) {
          const arrInner = tm[7];
          for (const subM of arrInner.matchAll(/\((?:\\.|[^\\)])*\)|<([0-9A-Fa-f\s]+)>|(-?\d+(?:\.\d+)?)/g)) {
            if (subM[1] !== undefined) {
              currentLineParts.push(decodePdfStringToken(decodePdfHexBytes(subM[1]), currentCMap));
            } else if (subM[2] !== undefined) {
              if (Number(subM[2]) < -180) currentLineParts.push(' ');
            } else {
              const litInner = subM[0].slice(1, -1);
              currentLineParts.push(
                decodePdfStringToken(decodePdfLiteralStringBytes(litInner), currentCMap)
              );
            }
          }
        } else if (whole.startsWith('(')) {
          const closeIdx = whole.lastIndexOf(')');
          const litInner = whole.slice(1, closeIdx);
          currentLineParts.push(
            decodePdfStringToken(decodePdfLiteralStringBytes(litInner), currentCMap)
          );
        }
      }

      if (currentLineParts.length > 0) {
        rawLines.push(normalizeText(currentLineParts.join('')));
      }
    }

    let paraNum = 0;
    let tableIdx = 0;
    let tableRowNum = 0;
    let currentTableRows = [];

    for (const line of rawLines.filter(Boolean)) {
      // 파이프(|) 구분 행은 페이지 내 표 행 좌표로도 함께 인덱싱
      if (line.includes('|') && line.split('|').filter(s => s.trim()).length >= 2) {
        if (tableIdx === 0) tableIdx = 1;
        tableRowNum += 1;
        const cells = line
          .split('|')
          .map(s => s.trim())
          .filter(Boolean)
          .map((cellTxt, idx) => {
            const loc = `${pageNum}페이지 표${tableIdx} R${tableRowNum}C${idx + 1}`;
            segments.push({
              kind: 'table_cell',
              page: pageNum,
              tableIndex: tableIdx,
              row: tableRowNum,
              col: idx + 1,
              locationLabel: loc,
              text: cellTxt
            });
            return { row: tableRowNum, col: idx + 1, text: cellTxt, locationLabel: loc };
          });
        currentTableRows.push({ row: tableRowNum, cells });
      } else {
        if (/https?:\/\/|mailto:|file:\/\//i.test(line)) {
          securityFlags.externalLinksDetected = true;
        }
        paraNum += 1;
        const loc = `${pageNum}페이지 ${paraNum}문단`;
        segments.push({
          kind: 'paragraph',
          page: pageNum,
          paragraph: paraNum,
          locationLabel: loc,
          text: line
        });
      }
    }

    if (currentTableRows.length > 0) {
      tables.push({
        page: pageNum,
        tableIndex: tableIdx,
        rows: currentTableRows
      });
    }
  }

  for (const seg of segments) {
    if (/https?:\/\/|mailto:|file:\/\//i.test(seg.text)) {
      securityFlags.externalLinksDetected = true;
    }
  }

  if (segments.length === 0) {
    return {
      format: SUPPORTED_DOCUMENT_FORMATS.PDF_TEXT,
      declaredExtension: declaredExt,
      extensionMismatchDetected: declaredExt !== '' && declaredExt !== '.pdf',
      extractionStatus: 'HOLD_EXTRACTION_CONFIRMATION_REQUIRED',
      extractionSubcode:
        unextractedImageCount > 0 ? 'UNEXTRACTED_IMAGE_OR_SCAN' : 'EMPTY_OR_UNREADABLE_CONTENT',
      extractionWarningKo:
        unextractedImageCount > 0
          ? `텍스트 레이어가 없는 스캔본·이미지 전용 PDF(이미지 개체 ${unextractedImageCount}개)입니다. OCR 임의 추정 없이 확인 필요로 보류했습니다.`
          : 'PDF 페이지에서 추출 가능한 텍스트 스트림이 확인되지 않아 확인 필요로 보류했습니다.',
      alternativeInputGuidanceKo: ALTERNATIVE_INPUT_GUIDANCE_KO,
      segments: [],
      tables: [],
      unextractedImageCount,
      securityFlags
    };
  }

  return {
    format: SUPPORTED_DOCUMENT_FORMATS.PDF_TEXT,
    declaredExtension: declaredExt,
    extensionMismatchDetected: declaredExt !== '' && declaredExt !== '.pdf',
    extractionStatus: 'OK',
    extractionSubcode: unextractedImageCount > 0 ? 'TEXT_EXTRACTED_WITH_UNEXTRACTED_IMAGES' : null,
    extractionWarningKo:
      unextractedImageCount > 0
        ? `주의: 텍스트 외에 자동 판독하지 않은 이미지 개체(${unextractedImageCount}개)가 PDF에 포함되어 있습니다.`
        : null,
    alternativeInputGuidanceKo: unextractedImageCount > 0 ? ALTERNATIVE_INPUT_GUIDANCE_KO : null,
    segments,
    tables,
    unextractedImageCount,
    securityFlags
  };
}

// ============================================================================
// 4. 통합 진입점: 바이너리 시그니처 기반 포맷 판별(확장자 추정 금지) 및 추출
// ============================================================================
export function parseBusinessDocumentBuffer(inputOrBuffer, maybeOptions = {}) {
  const isRawBuf = Buffer.isBuffer(inputOrBuffer);
  const buffer = isRawBuf ? inputOrBuffer : inputOrBuffer?.buffer;
  const fileName =
    (isRawBuf ? maybeOptions?.fileName : inputOrBuffer?.fileName) ?? 'document.bin';
  const limits =
    (isRawBuf ? maybeOptions?.limits : inputOrBuffer?.limits) ?? DOCUMENT_SECURITY_LIMITS;

  if (!Buffer.isBuffer(buffer)) {
    const err = new Error('유효한 바이너리 파일 버퍼가 필요합니다.');
    err.code = 'INVALID_DOCUMENT_BUFFER';
    throw err;
  }

  if (buffer.length === 0) {
    const err = new Error('빈 파일(0 바이트)은 접수할 수 없습니다.');
    err.code = 'EMPTY_UPLOAD_FILE';
    throw err;
  }

  if (buffer.length > limits.maxUploadBytes) {
    const err = new Error(
      `업로드 파일 크기(${buffer.length.toLocaleString('ko-KR')} bytes)가 허용 상한(${limits.maxUploadBytes.toLocaleString('ko-KR')} bytes)을 초과했습니다.`
    );
    err.code = 'UPLOAD_FILE_TOO_LARGE';
    throw err;
  }

  const fileSha256 = sha256Hex(buffer);
  const declaredExtension = extractDeclaredExtension(fileName);

  // 1) PDF 매직 바이트 (%PDF-)
  const pdfHeaderIdx = buffer.subarray(0, 32).indexOf('%PDF-');
  if (pdfHeaderIdx >= 0) {
    const parsed = parsePdfTextDocument(buffer, declaredExtension, limits);
    return {
      ...parsed,
      fileSha256,
      byteLength: buffer.length
    };
  }

  // 2) OLE2 Compound File Binary (D0 CF 11 E0 A1 B1 1A E1) -> 기존 한글 5.x (.hwp) vs 암호화된 OOXML(.xlsx) 구분
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(CFB_MAGIC)) {
    const cfb = readOle2CompoundFile(buffer, limits);
    if (cfb.streams.has('EncryptionInfo') || cfb.streams.has('EncryptedPackage')) {
      return {
        format: SUPPORTED_DOCUMENT_FORMATS.XLSX_OOXML,
        declaredExtension,
        extensionMismatchDetected: declaredExtension !== '' && declaredExtension !== '.xlsx',
        extractionStatus: 'HOLD_EXTRACTION_CONFIRMATION_REQUIRED',
        extractionSubcode: 'ENCRYPTED_DOCUMENT',
        extractionWarningKo:
          'OLE2 암호화 컨테이너(EncryptedPackage)로 잠긴 통합문서입니다. 내용을 임의 추정하지 않고 확인 필요로 보류했습니다.',
        alternativeInputGuidanceKo: ALTERNATIVE_INPUT_GUIDANCE_KO,
        segments: [],
        tables: [],
        unextractedImageCount: 0,
        securityFlags: {
          macroDetected: false,
          scriptDetected: false,
          externalLinksDetected: false,
          externalLinkSamples: [],
          executedAnyCodeOrLink: false
        },
        fileSha256,
        byteLength: buffer.length
      };
    }

    if (cfb.streams.has('FileHeader')) {
      const parsedHwp5 = parseHwp5Ole(cfb, declaredExtension, limits);
      return {
        ...parsedHwp5,
        fileSha256,
        byteLength: buffer.length
      };
    }

    const err = new Error(
      '지원하지 않는 구형 OLE2 바이너리 형식입니다(.hwp 5.x 외 구형 .xls/.doc 등은 .xlsx/.hwpx/PDF를 사용해 주세요).'
    );
    err.code = 'UNSUPPORTED_DOCUMENT_FORMAT';
    throw err;
  }

  // 3) ZIP 컨테이너 (PK\x03\x04) -> 내부 구조로 .xlsx(OOXML)와 .hwpx(OWPML) 명시적 구분
  if (buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50) {
    const zip = readZipArchiveSafely(buffer, limits);
    const entryNames = [...zip.files.keys()];

    // 암호화된 ZIP인 경우 중앙 디렉터리 엔트리명으로 .hwpx vs .xlsx 식별
    const rawCdText = buffer.toString('latin1');
    const looksHwpx =
      zip.files.has('Contents/content.hpf') ||
      entryNames.some(n => /^Contents\/section\d+\.xml$/i.test(n)) ||
      (zip.files.has('mimetype') &&
        zip.files.get('mimetype').toString('utf8').includes('hwp')) ||
      rawCdText.includes('Contents/section0.xml') ||
      rawCdText.includes('Contents/content.hpf');

    const looksXlsx =
      zip.files.has('xl/workbook.xml') ||
      entryNames.some(n => /^xl\/worksheets\/sheet\d+\.xml$/i.test(n)) ||
      rawCdText.includes('xl/workbook.xml');

    if (looksHwpx) {
      const parsedHwpx = parseHwpxOwpml(zip, declaredExtension);
      return {
        ...parsedHwpx,
        fileSha256,
        byteLength: buffer.length
      };
    }

    if (looksXlsx) {
      const parsedXlsx = parseExcelXlsx(zip, declaredExtension, limits);
      return {
        ...parsedXlsx,
        fileSha256,
        byteLength: buffer.length
      };
    }

    const err = new Error(
      '지원하지 않는 ZIP 기반 문서입니다. Excel(.xlsx), 한글(.hwpx), 기존 한글 5.x(.hwp), 텍스트 PDF(.pdf)만 지원합니다.'
    );
    err.code = 'UNSUPPORTED_DOCUMENT_FORMAT';
    throw err;
  }

  const err = new Error(
    '지원하지 않는 파일 시그니처입니다. 실제 .xlsx, 텍스트 .pdf, .hwpx, 기존 .hwp(5.x) 파일만 처리합니다.'
  );
  err.code = 'UNSUPPORTED_DOCUMENT_FORMAT';
  throw err;
}
