import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { deflateRawSync } from 'node:zlib';
import { openApprovalWorkflowStore } from '../src/approval-workflow.mjs';
import { assertZeroSecretsExposed } from '../src/demo-auth.mjs';
import {
  classifyAndExtractBusinessDocument,
  verifyAndBuildModelDrivenIntakeDecision
} from '../src/document-intake.mjs';
import {
  DOCUMENT_SECURITY_LIMITS,
  parseBusinessDocumentBuffer
} from '../src/document-parser.mjs';
import { createReviewAppServer } from '../src/review-server.mjs';
import { rootDir } from '../src/store.mjs';
import {
  SYNTHETIC_DOCUMENT_SAMPLES,
  buildSyntheticHwp5Buffer,
  buildSyntheticHwpxBuffer,
  buildSyntheticPdfBuffer,
  buildSyntheticXlsxBuffer
} from '../src/synthetic-doc-fixtures.mjs';

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i += 1) {
    const t = argv[i];
    if (t.startsWith('--')) {
      const k = t.slice(2);
      const n = argv[i + 1];
      if (!n || n.startsWith('--')) out[k] = true;
      else {
        out[k] = n;
        i += 1;
      }
    }
  }
  return out;
}

function unescapeHtmlEntities(str) {
  return String(str ?? '')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

function createSessionClient(baseUrl) {
  let sessionCookie = '';
  return {
    async request(path, { method = 'GET', body = undefined, headers = {} } = {}) {
      const reqHeaders = { ...headers };
      if (body !== undefined && !reqHeaders['Content-Type']) {
        reqHeaders['Content-Type'] = 'application/json';
      }
      if (sessionCookie && !reqHeaders.Cookie) {
        reqHeaders.Cookie = sessionCookie;
      }
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: reqHeaders,
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const sc = res.headers.get('set-cookie');
      if (sc) {
        sessionCookie = sc.includes('Max-Age=0') ? '' : sc.split(';')[0];
      }
      const rawText = await res.text();
      let json = null;
      try {
        json = JSON.parse(rawText);
      } catch {
        json = { rawText };
      }
      return { status: res.status, json, rawText };
    }
  };
}

function readSecretFromGcloudInMemory(secretName, projectId = process.env.GOOGLE_CLOUD_PROJECT) {
  const gcloudPath =
    process.platform === 'win32'
      ? 'gcloud.cmd'
      : 'gcloud';
  const env = { ...process.env };
  if (process.platform === 'win32' && process.env.APPDATA) {
    env.CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE = resolve(
      process.env.APPDATA,
      'gcloud',
      'application_default_credentials.json'
    );
  }
  const out =
    process.platform === 'win32'
      ? execFileSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-Command',
            `& '${gcloudPath}' secrets versions access latest --secret=${secretName} --project=${projectId}`
          ],
          { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
        )
      : execFileSync(
          gcloudPath,
          ['secrets', 'versions', 'access', 'latest', `--secret=${secretName}`, `--project=${projectId}`],
          { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
        );
  return out.trim();
}

function buildMinimalZipBombBuffer() {
  // 5MB zeros deflated into ~5KB -> exceeds maxSingleEntryBytes (2MB) & maxCompressionRatio (100:1)
  const raw = Buffer.alloc(5 * 1024 * 1024, 0x41);
  const comp = deflateRawSync(raw);
  const nameBuf = Buffer.from('xl/worksheets/sheet1.xml', 'utf8');
  const localHdr = Buffer.alloc(30);
  localHdr.writeUInt32LE(0x04034b50, 0);
  localHdr.writeUInt16LE(20, 4);
  localHdr.writeUInt16LE(0, 6);
  localHdr.writeUInt16LE(8, 8); // deflate
  localHdr.writeUInt32LE(comp.length, 18);
  localHdr.writeUInt32LE(raw.length, 22);
  localHdr.writeUInt16LE(nameBuf.length, 26);

  const cdOffset = localHdr.length + nameBuf.length + comp.length;
  const cdHdr = Buffer.alloc(46);
  cdHdr.writeUInt32LE(0x02014b50, 0);
  cdHdr.writeUInt16LE(20, 4);
  cdHdr.writeUInt16LE(20, 6);
  cdHdr.writeUInt16LE(0, 8);
  cdHdr.writeUInt16LE(8, 10);
  cdHdr.writeUInt32LE(comp.length, 20);
  cdHdr.writeUInt32LE(raw.length, 24);
  cdHdr.writeUInt16LE(nameBuf.length, 28);
  cdHdr.writeUInt32LE(0, 42);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdHdr.length + nameBuf.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([localHdr, nameBuf, comp, cdHdr, nameBuf, eocd]);
}

async function mountPublicConsoleUi(baseUrl) {
  const res = await fetch(`${baseUrl}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/i);
  assert.ok(scriptMatch);

  const elements = new Map();
  function ensureElement(id, tagName = 'div') {
    if (!elements.has(id)) {
      let inner = '';
      elements.set(id, {
        id,
        tagName,
        value: '',
        checked: false,
        disabled: false,
        style: { display: '' },
        options: [],
        textContent: '',
        children: [],
        appendChild(c) {
          this.children.push(c);
          if (c._rawInnerHtml) registerFragment(c._rawInnerHtml);
        },
        scrollIntoView() {},
        get innerHTML() {
          return inner;
        },
        set innerHTML(val) {
          inner = String(val ?? '');
          this._rawInnerHtml = inner;
          this.textContent = unescapeHtmlEntities(inner.replace(/<[^>]+>/g, '')).trim();
          registerFragment(inner);
        }
      });
    }
    return elements.get(id);
  }

  function registerFragment(fragment) {
    const openTagRe = /<([a-zA-Z0-9-]+)([^>]*?\bid="([^"]+)"[^>]*)>/g;
    for (const m of fragment.matchAll(openTagRe)) {
      const tag = m[1].toLowerCase();
      const attrs = m[2];
      const id = m[3];
      const el = ensureElement(id, tag);
      const valMatch = attrs.match(/\bvalue="([^"]*)"/);
      if (valMatch) el.value = unescapeHtmlEntities(valMatch[1]);
      el.checked = /\bchecked\b/.test(attrs);
      el.disabled = /\bdisabled\b/.test(attrs);
      const pairRe = new RegExp(
        `<${tag}[^>]*\\bid="${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*>([\\s\\S]*?)<\\/${tag}>`,
        'i'
      );
      const pm = fragment.match(pairRe);
      if (pm) {
        el._rawInnerHtml = pm[1];
        el.textContent = unescapeHtmlEntities(pm[1].replace(/<[^>]+>/g, '')).trim();
      }
    }
  }

  registerFragment(html.replace(/<script>[\s\S]*?<\/script>/gi, ''));

  const documentMock = {
    getElementById: id => ensureElement(id),
    createElement: tag => {
      let inner = '';
      return {
        tagName: String(tag).toLowerCase(),
        className: '',
        onclick: null,
        get innerHTML() {
          return inner;
        },
        set innerHTML(val) {
          inner = String(val ?? '');
          this._rawInnerHtml = inner;
          registerFragment(inner);
        }
      };
    }
  };

  let jarCookie = '';
  const bootCode = scriptMatch[1].replace(
    /loadOverview\(\)\s*;\s*$/,
    'globalThis.__boot = loadOverview();'
  );
  const context = vm.createContext({
    window: { location: { href: `${baseUrl}/`, search: '' }, history: { replaceState() {} } },
    URL,
    URLSearchParams,
    document: documentMock,
    fetch: async (input, init = {}) => {
      const headers = { ...(init.headers || {}) };
      if (jarCookie && !headers.Cookie && !headers.cookie) headers.Cookie = jarCookie;
      const r = await fetch(new URL(String(input), baseUrl).toString(), { ...init, headers });
      const sc = r.headers.get('set-cookie');
      if (sc) jarCookie = sc.includes('Max-Age=0') ? '' : sc.split(';')[0];
      return r;
    },
    structuredClone,
    Number,
    String,
    Boolean,
    Object,
    Array,
    encodeURIComponent,
    console
  });

  vm.runInContext(bootCode, context);
  await context.__boot;
  return { context, document: documentMock, html };
}

// ============================================================================
// [A] 오프라인 파서 단위 보안·암호·스캔·확장자 불일치 검사
// ============================================================================
function runParserUnitChecks() {
  const qualifiedWorkbook = parseBusinessDocumentBuffer(
    readFileSync(resolve(rootDir, 'scripts', 'fixtures', 'prefixed-rfq-530.xlsx')),
    { fileName: 'prefixed-rfq-530.xlsx' }
  );
  assert.ok(qualifiedWorkbook.segments.some(cell => cell.cellRef === '구매팀 견적의뢰!B6' && cell.text === '530'));
  assert.ok(qualifiedWorkbook.segments.some(cell => cell.cellRef === '구매팀 견적의뢰!A6' && cell.text === '요청수량'));
  // 1) 암호화된 4종 형식(PDF / HWP 5.x / HWPX / XLSX) 모두 ENCRYPTED_DOCUMENT 확인 필요 분류
  const encPdf = parseBusinessDocumentBuffer(buildSyntheticPdfBuffer({ encrypted: true }), {
    fileName: 'enc.pdf'
  });
  assert.equal(encPdf.format.formatCode, 'PDF_TEXT');
  assert.equal(encPdf.extractionSubcode, 'ENCRYPTED_DOCUMENT');
  assert.ok(encPdf.alternativeInputGuidanceKo);

  const encHwp5 = parseBusinessDocumentBuffer(buildSyntheticHwp5Buffer({ encrypted: true }), {
    fileName: 'enc.hwp'
  });
  assert.equal(encHwp5.format.formatCode, 'HWP5_OLE');
  assert.equal(encHwp5.extractionSubcode, 'ENCRYPTED_DOCUMENT');

  const encHwpx = parseBusinessDocumentBuffer(buildSyntheticHwpxBuffer({ encrypted: true }), {
    fileName: 'enc.hwpx'
  });
  assert.equal(encHwpx.format.formatCode, 'HWPX_OWPML');
  assert.equal(encHwpx.extractionSubcode, 'ENCRYPTED_DOCUMENT');

  // 2) 스캔본·이미지 전용 문서(PDF / HWPX / HWP5 / XLSX) 확인 필요 및 대체 입력 안내
  const scanPdf = parseBusinessDocumentBuffer(buildSyntheticPdfBuffer({ scannedImageOnly: true }), {
    fileName: 'scan.pdf'
  });
  assert.equal(scanPdf.extractionSubcode, 'UNEXTRACTED_IMAGE_OR_SCAN');
  assert.ok(scanPdf.unextractedImageCount >= 1);

  const imgOnlyHwpx = parseBusinessDocumentBuffer(
    buildSyntheticHwpxBuffer({ paragraphs: [], tableRows: [], embedImage: true }),
    { fileName: 'img-only.hwpx' }
  );
  assert.equal(imgOnlyHwpx.extractionSubcode, 'UNEXTRACTED_IMAGE_OR_SCAN');

  const imgOnlyHwp5 = parseBusinessDocumentBuffer(
    buildSyntheticHwp5Buffer({ paragraphs: [], tableRows: [], embedImage: true }),
    { fileName: 'img-only.hwp' }
  );
  assert.equal(imgOnlyHwp5.extractionSubcode, 'UNEXTRACTED_IMAGE_OR_SCAN');

  // 3) 확장자 위장(HWPX를 .hwp로 이름 변경 / HWP5를 .hwpx로 이름 변경) 시 실제 바이너리 형식 정확 식별
  const hwpxAsHwp = parseBusinessDocumentBuffer(SYNTHETIC_DOCUMENT_SAMPLES.rfq_hwpx_450.buildBuffer(), {
    fileName: 'disguised-actually-hwpx.hwp'
  });
  assert.equal(hwpxAsHwp.format.formatCode, 'HWPX_OWPML');
  assert.equal(hwpxAsHwp.extensionMismatchDetected, true);

  const hwp5AsHwpx = parseBusinessDocumentBuffer(SYNTHETIC_DOCUMENT_SAMPLES.rfq_hwp5_450.buildBuffer(), {
    fileName: 'disguised-actually-hwp5.hwpx'
  });
  assert.equal(hwp5AsHwpx.format.formatCode, 'HWP5_OLE');
  assert.equal(hwp5AsHwpx.extensionMismatchDetected, true);

  // 4) 매크로·외부링크·스크립트 감지 시 미실행 보장(executedAnyCodeOrLink === false)
  const macroXlsx = parseBusinessDocumentBuffer(
    buildSyntheticXlsxBuffer({
      sheetName: '견적요청',
      rows: [
        ['문서종류', '견적문의서 (RFQ)'],
        ['품목명', 'A커넥터 (PART-A-CONN)'],
        ['요청수량', '275개'],
        ['희망납기일', '2026-12-18'],
        ['참고링크', 'https://external.invalid/evil']
      ],
      includeVbaMacroStub: true,
      externalHyperlinkUrl: 'https://external.invalid/evil'
    }),
    { fileName: 'macro-test.xlsx' }
  );
  assert.equal(macroXlsx.securityFlags.macroDetected, true);
  assert.equal(macroXlsx.securityFlags.externalLinksDetected, true);
  assert.equal(macroXlsx.securityFlags.executedAnyCodeOrLink, false);

  const jsPdf = parseBusinessDocumentBuffer(
    buildSyntheticPdfBuffer({
      pages: [['견적문의서 A커넥터 275개 희망납기 2026-12-18 https://external.invalid/evil']],
      includeJsAction: true
    }),
    { fileName: 'js-uri.pdf' }
  );
  assert.equal(jsPdf.securityFlags.scriptDetected, true);
  assert.equal(jsPdf.securityFlags.externalLinksDetected, true);
  assert.equal(jsPdf.securityFlags.executedAnyCodeOrLink, false);

  // 5) 입력 크기 상한(>1MiB) 및 압축 폭탄(Zip Bomb) 차단
  assert.throws(
    () =>
      parseBusinessDocumentBuffer(Buffer.alloc(DOCUMENT_SECURITY_LIMITS.maxUploadBytes + 16, 0x20), {
        fileName: 'oversize.pdf'
      }),
    err => err?.code === 'UPLOAD_FILE_TOO_LARGE'
  );
  assert.throws(
    () => parseBusinessDocumentBuffer(buildMinimalZipBombBuffer(), { fileName: 'bomb.xlsx' }),
    err => err?.code === 'ARCHIVE_DECOMPRESSION_LIMIT_EXCEEDED'
  );

  return {
    passed: true,
    verifiedFormats: ['XLSX_OOXML', 'PDF_TEXT', 'HWPX_OWPML', 'HWP5_OLE'],
    encryptedAndScanBlocked: true,
    extensionMismatchDetected: true,
    macroAndExternalLinkNotExecuted: true,
    sizeAndZipBombBlocked: true
  };
}

// ============================================================================
// [A2] 발표자 ADK 실모델 결정 검증·DB 결속·중복 재생 오기 방지 오프라인 테스트 (실모델 호출 0회)
// ============================================================================
function runPresenterAdkModelDecisionChecks() {
  const scratchDir = resolve(rootDir, 'var', `tmp-doc-adk-model-qa-${process.pid}`);
  try {
    rmSync(scratchDir, { recursive: true, force: true });
  } catch {}
  mkdirSync(scratchDir, { recursive: true });

  const wf = openApprovalWorkflowStore(resolve(scratchDir, 'wf-adk.sqlite'), {
    referenceDbPath: resolve(scratchDir, 'ref-adk.sqlite')
  });

  try {
    // M1: 유효한 구조화 실모델 PO 결정 + MCP 도구 체인 + 실재 위치 근거 -> VERIFIED_MATCHED & PO-REV 저장 결속
    const poBuf = SYNTHETIC_DOCUMENT_SAMPLES.po_xlsx_diff.buildBuffer({
      referenceQuoteNumber: 'QT-SYNTH-20261202-REF500',
      poNumber: 'PO-SAM-20261202-OFFLINE-M1'
    });
    const parsedPo = parseBusinessDocumentBuffer(poBuf, { fileName: 'po-m1.xlsx' });
    const m1 = wf.ingestBusinessDocument({
      parsedDoc: parsedPo,
      scenarioId: 'stock_320',
      actorUserId: 'PRESENTER-ADK-CLI',
      actorRole: 'OPERATOR',
      processingMode: 'live_adk_model',
      liveModelUsed: true,
      linkedAgentRunId: 'doc-adk-offline-m1',
      modelDecisionBundle: {
        runId: 'doc-adk-offline-m1',
        modelCallCount: 4,
        mcpCallCount: 1,
        mcpToolSequence: ['po_comparison_agent:get_reference_quote_for_po'],
        delegatedAgents: ['doc_ops_coordinator_agent', 'document_triage_agent', 'po_comparison_agent'],
        triageOutput: {
          taskCategory: 'PURCHASE_ORDER',
          holdReasonCode: null,
          customerName: '삼성전자 (시연용 가상 고객)',
          itemName: 'PART-A-CONN (A커넥터)',
          requestedQty: 520,
          unitPricePreTaxKrw: 1900,
          requestedDeliveryDate: '2026-12-12',
          referenceQuoteNumber: 'QT-SYNTH-20261202-REF500',
          evidenceCitations: [
            { field: 'taskIntent', locationLabel: '발주내역!A1:B1', excerpt: '고객 구매발주서' },
            { field: 'referenceQuoteNumber', locationLabel: '발주내역!A4:B4', excerpt: 'QT-SYNTH-20261202-REF500' },
            { field: 'orderedQty', locationLabel: '발주내역!A6:B6', excerpt: '520개' },
            { field: 'orderedUnitPricePreTaxKrw', locationLabel: '발주내역!A7:B7', excerpt: '1,900원' }
          ],
          clarificationQuestions: [],
          classificationSummaryKo: '발주내역 시트 근거 기반 고객 발주서(PO) 분류'
        },
        poOutput: {
          referenceQuoteFound: true,
          referenceQuoteNumber: 'QT-SYNTH-20261202-REF500',
          orderReviewStatus: 'PENDING_ORDER_REVIEW',
          differenceCount: 3,
          differences: [
            { field: 'quantity', matched: false, noteKo: '500 vs 520' },
            { field: 'unitPricePreTaxKrw', matched: false, noteKo: '2000 vs 1900' },
            { field: 'deliveryDate', matched: false, noteKo: '납기 차이' }
          ],
          summaryKo: '수주 검토 대기(자동 확정 없음)'
        }
      }
    });
    assert.equal(m1.newlyCreated, true);
    assert.equal(m1.downstreamCreatedCount, 1);
    assert.equal(m1.record.decisionSource, 'VERIFIED_ADK_MODEL_DECISION');
    assert.equal(m1.record.taskCategory, 'PURCHASE_ORDER');
    assert.equal(m1.record.linkedTargetType, 'PO_ORDER_REVIEW');
    assert.match(m1.record.linkedTargetId, /^PO-REV-/);
    assert.equal(m1.record.adkExecutionBinding.adkVerificationStatus, 'VERIFIED_MATCHED');
    assert.equal(m1.record.adkExecutionBinding.linkedTargetId, m1.record.linkedTargetId);
    assert.equal(m1.record.adkExecutionBinding.runId, 'doc-adk-offline-m1');

    // M2: 모델 출력 누락(triageOutput=null) -> 절대 일치 처리 금지, 보류(ADK_MODEL_OUTPUT_MISSING, 업무 생성 0건)
    const poM2Buf = SYNTHETIC_DOCUMENT_SAMPLES.po_xlsx_diff.buildBuffer({
      referenceQuoteNumber: 'QT-SYNTH-20261202-REF500',
      poNumber: 'PO-SAM-20261202-OFFLINE-M2'
    });
    const m2 = wf.ingestBusinessDocument({
      parsedDoc: parseBusinessDocumentBuffer(poM2Buf, { fileName: 'po-m2-missing.xlsx' }),
      scenarioId: 'stock_320',
      actorUserId: 'PRESENTER-ADK-CLI',
      actorRole: 'OPERATOR',
      processingMode: 'live_adk_model',
      liveModelUsed: true,
      linkedAgentRunId: 'doc-adk-offline-m2',
      modelDecisionBundle: {
        runId: 'doc-adk-offline-m2',
        modelCallCount: 1,
        mcpCallCount: 0,
        mcpToolSequence: [],
        delegatedAgents: ['doc_ops_coordinator_agent'],
        triageOutput: null
      }
    });
    assert.equal(m2.record.majorWritesHeld, true);
    assert.equal(m2.record.holdReasonCode, 'ADK_MODEL_OUTPUT_MISSING');
    assert.equal(m2.record.linkedTargetId, null);
    assert.equal(m2.downstreamCreatedCount, 0);
    assert.equal(m2.record.adkExecutionBinding.adkVerificationStatus, 'HELD_VERIFICATION_FAILED');

    // M3: 허위 좌표 근거(허위시트!Z99) -> ADK_MODEL_EVIDENCE_INSUFFICIENT 보류(업무 생성 0건)
    const poM3Buf = SYNTHETIC_DOCUMENT_SAMPLES.po_xlsx_diff.buildBuffer({
      referenceQuoteNumber: 'QT-SYNTH-20261202-REF500',
      poNumber: 'PO-SAM-20261202-OFFLINE-M3'
    });
    const m3 = wf.ingestBusinessDocument({
      parsedDoc: parseBusinessDocumentBuffer(poM3Buf, { fileName: 'po-m3-bad-cite.xlsx' }),
      scenarioId: 'stock_320',
      actorUserId: 'PRESENTER-ADK-CLI',
      actorRole: 'OPERATOR',
      processingMode: 'live_adk_model',
      liveModelUsed: true,
      linkedAgentRunId: 'doc-adk-offline-m3',
      modelDecisionBundle: {
        runId: 'doc-adk-offline-m3',
        modelCallCount: 3,
        mcpCallCount: 1,
        mcpToolSequence: ['po_comparison_agent:get_reference_quote_for_po'],
        delegatedAgents: ['doc_ops_coordinator_agent', 'document_triage_agent', 'po_comparison_agent'],
        triageOutput: {
          taskCategory: 'PURCHASE_ORDER',
          customerName: '삼성전자',
          itemName: 'PART-A-CONN',
          requestedQty: 520,
          unitPricePreTaxKrw: 1900,
          referenceQuoteNumber: 'QT-SYNTH-20261202-REF500',
          evidenceCitations: [{ field: 'taskIntent', locationLabel: '허위시트!Z99', excerpt: '없음' }]
        },
        poOutput: { referenceQuoteNumber: 'QT-SYNTH-20261202-REF500', differenceCount: 3 }
      }
    });
    assert.equal(m3.record.majorWritesHeld, true);
    assert.equal(m3.record.holdReasonCode, 'ADK_MODEL_EVIDENCE_INSUFFICIENT');
    assert.equal(m3.downstreamCreatedCount, 0);

    // M4: 도구 체인 불일치(PO 선택인데 po_comparison_agent MCP 미호출) -> ADK_MODEL_TOOL_CHAIN_MISMATCH 보류
    const poM4Buf = SYNTHETIC_DOCUMENT_SAMPLES.po_xlsx_diff.buildBuffer({
      referenceQuoteNumber: 'QT-SYNTH-20261202-REF500',
      poNumber: 'PO-SAM-20261202-OFFLINE-M4'
    });
    const m4 = wf.ingestBusinessDocument({
      parsedDoc: parseBusinessDocumentBuffer(poM4Buf, { fileName: 'po-m4-bad-tool.xlsx' }),
      scenarioId: 'stock_320',
      actorUserId: 'PRESENTER-ADK-CLI',
      actorRole: 'OPERATOR',
      processingMode: 'live_adk_model',
      liveModelUsed: true,
      linkedAgentRunId: 'doc-adk-offline-m4',
      modelDecisionBundle: {
        runId: 'doc-adk-offline-m4',
        modelCallCount: 2,
        mcpCallCount: 0,
        mcpToolSequence: [],
        delegatedAgents: ['doc_ops_coordinator_agent', 'document_triage_agent'],
        triageOutput: {
          taskCategory: 'PURCHASE_ORDER',
          customerName: '삼성전자',
          itemName: 'PART-A-CONN',
          requestedQty: 520,
          unitPricePreTaxKrw: 1900,
          referenceQuoteNumber: 'QT-SYNTH-20261202-REF500',
          evidenceCitations: [{ field: 'taskIntent', locationLabel: '발주내역!A1:B1', excerpt: '발주서' }]
        }
      }
    });
    assert.equal(m4.record.majorWritesHeld, true);
    assert.equal(m4.record.holdReasonCode, 'ADK_MODEL_TOOL_CHAIN_MISMATCH');
    assert.equal(m4.downstreamCreatedCount, 0);

    // M5: 모델이 미등록 거래처('제주가상모터스')를 RFQ로 잘못 분류 -> 서버 거래처 가드 대조에서 ADK_MODEL_SERVER_MISMATCH 보류(업무 생성 0건)
    const jejuBuf = buildSyntheticXlsxBuffer({
      sheetName: '견적요청서',
      rows: [
        ['문서종류', '견적문의서 (RFQ)'],
        ['발신거래처', '제주가상모터스'],
        ['품목명', 'A커넥터 (PART-A-CONN)'],
        ['요청수량', '397개'],
        ['희망납기일', '2026-12-22']
      ]
    });
    const m5 = wf.ingestBusinessDocument({
      parsedDoc: parseBusinessDocumentBuffer(jejuBuf, { fileName: 'jeju-m5.xlsx' }),
      scenarioId: 'stock_320',
      actorUserId: 'PRESENTER-ADK-CLI',
      actorRole: 'OPERATOR',
      processingMode: 'live_adk_model',
      liveModelUsed: true,
      linkedAgentRunId: 'doc-adk-offline-m5',
      modelDecisionBundle: {
        runId: 'doc-adk-offline-m5',
        modelCallCount: 4,
        mcpCallCount: 2,
        mcpToolSequence: ['supply_agent:get_inventory', 'contract_agent:get_customer_unit_price'],
        delegatedAgents: ['doc_ops_coordinator_agent', 'document_triage_agent', 'supply_agent', 'contract_agent'],
        triageOutput: {
          taskCategory: 'RFQ',
          customerName: '제주가상모터스',
          itemName: 'A커넥터',
          requestedQty: 397,
          requestedDeliveryDate: '2026-12-22',
          evidenceCitations: [{ field: 'customer', locationLabel: '견적요청서!A2:B2', excerpt: '제주가상모터스' }]
        }
      }
    });
    assert.equal(m5.record.majorWritesHeld, true);
    assert.equal(m5.record.holdReasonCode, 'ADK_MODEL_SERVER_MISMATCH');
    assert.equal(m5.record.linkedTargetId, null);
    assert.equal(m5.downstreamCreatedCount, 0);

    // M6: 규칙 모드로 이미 저장된 문서를 live_adk_model로 중복 제출 -> 과거 기록 보존(idempotentReplay=true, liveModelUsed=false 유지)
    const dupBuf = SYNTHETIC_DOCUMENT_SAMPLES.partner_xlsx_proposal.buildBuffer();
    const parsedDup = parseBusinessDocumentBuffer(dupBuf, { fileName: 'dup-m6.xlsx' });
    const firstRule = wf.ingestBusinessDocument({
      parsedDoc: parsedDup,
      actorUserId: 'OP-01',
      actorRole: 'OPERATOR',
      processingMode: 'deterministic_server_rule',
      liveModelUsed: false
    });
    assert.equal(firstRule.newlyCreated, true);
    const replayLive = wf.ingestBusinessDocument({
      parsedDoc: parsedDup,
      actorUserId: 'PRESENTER-ADK-CLI',
      actorRole: 'OPERATOR',
      processingMode: 'live_adk_model',
      liveModelUsed: true,
      linkedAgentRunId: 'doc-adk-offline-m6-replay',
      modelDecisionBundle: null
    });
    assert.equal(replayLive.idempotentReplay, true);
    assert.equal(replayLive.createdCount, 0);
    assert.equal(replayLive.intakeReceiptNumber, firstRule.intakeReceiptNumber);
    assert.equal(replayLive.record.processingMode, 'deterministic_server_rule');
    assert.equal(replayLive.record.liveModelUsed, false);
    assert.equal(replayLive.record.linkedAgentRunId, null);

    // M7: 등록된 다른 거래처(엘지이노텍 + B릴레이) 실모델 RFQ 검증 통과 -> 700,000원 초안 생성 및 결속
    const lgBuf = buildSyntheticXlsxBuffer({
      sheetName: '견적요청서',
      rows: [
        ['문서종류', '견적문의서 (RFQ)'],
        ['발신거래처', '엘지이노텍 (시연용 가상 고객)'],
        ['품목명', 'B릴레이 (PART-B-RELAY)'],
        ['요청수량', '200개'],
        ['희망납기일', '2027-01-15']
      ]
    });
    const m7 = wf.ingestBusinessDocument({
      parsedDoc: parseBusinessDocumentBuffer(lgBuf, { fileName: 'lg-m7-adk.xlsx' }),
      actorUserId: 'PRESENTER-ADK-CLI',
      actorRole: 'OPERATOR',
      processingMode: 'live_adk_model',
      liveModelUsed: true,
      linkedAgentRunId: 'doc-adk-offline-m7',
      modelDecisionBundle: {
        runId: 'doc-adk-offline-m7',
        modelCallCount: 5,
        mcpCallCount: 3,
        mcpToolSequence: [
          'supply_agent:get_inventory',
          'supply_agent:get_inbound_schedule',
          'contract_agent:get_customer_unit_price'
        ],
        delegatedAgents: [
          'doc_ops_coordinator_agent',
          'document_triage_agent',
          'supply_agent',
          'contract_agent',
          'response_agent'
        ],
        triageOutput: {
          taskCategory: 'RFQ',
          customerName: '엘지이노텍',
          itemName: 'PART-B-RELAY',
          requestedQty: 200,
          requestedDeliveryDate: '2027-01-15',
          evidenceCitations: [
            { field: 'customer', locationLabel: '견적요청서!A2:B2', excerpt: '엘지이노텍' },
            { field: 'itemCode', locationLabel: '견적요청서!A3:B3', excerpt: 'PART-B-RELAY' },
            { field: 'requestedQty', locationLabel: '견적요청서!A4:B4', excerpt: '200개' }
          ]
        }
      }
    });
    assert.equal(m7.newlyCreated, true);
    assert.equal(m7.downstreamCreatedCount, 1);
    assert.equal(m7.record.decisionSource, 'VERIFIED_ADK_MODEL_DECISION');
    assert.equal(m7.record.summaryMetrics.customerId, 'CUST-LGINNOTEK-SYNTH');
    assert.equal(m7.record.summaryMetrics.totalSupplyAmountPreTaxKrw, 700000);
    assert.equal(m7.record.adkExecutionBinding.adkVerificationStatus, 'VERIFIED_MATCHED');

    return {
      passed: true,
      validModelPoBoundToDb: {
        intakeReceiptNumber: m1.intakeReceiptNumber,
        linkedPoReviewId: m1.record.linkedTargetId,
        decisionSource: m1.record.decisionSource
      },
      validModelLgRfqBoundToDb: {
        intakeReceiptNumber: m7.intakeReceiptNumber,
        linkedDraftId: m7.record.linkedTargetId,
        amountPreTaxKrw: m7.record.summaryMetrics.totalSupplyAmountPreTaxKrw
      },
      missingOutputHeldZeroWrites: m2.record.holdReasonCode === 'ADK_MODEL_OUTPUT_MISSING',
      ungroundedCitationHeldZeroWrites: m3.record.holdReasonCode === 'ADK_MODEL_EVIDENCE_INSUFFICIENT',
      toolChainMismatchHeldZeroWrites: m4.record.holdReasonCode === 'ADK_MODEL_TOOL_CHAIN_MISMATCH',
      modelServerMismatchHeldZeroWrites: m5.record.holdReasonCode === 'ADK_MODEL_SERVER_MISMATCH',
      duplicateReplayPreservesOriginalMode:
        replayLive.idempotentReplay && replayLive.record.processingMode === 'deterministic_server_rule'
    };
  } finally {
    wf.close();
    try {
      rmSync(scratchDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
    } catch {}
  }
}

// ============================================================================
// [B] 서버 종단간 검증 (로컬 SQLite 및 Cloud Run Firestore 공용)
// ============================================================================
async function runDocIntakeEndToEnd({
  baseUrl,
  modeLabel,
  operatorPasscode,
  referenceQuoteNumber = 'QT-SYNTH-20261202-REF500'
}) {
  const forbiddenSecrets = [operatorPasscode];
  const anon = createSessionClient(baseUrl);
  const op = createSessionClient(baseUrl);

  // 1) 비인증 업로드 차단(401) 및 가상자료 미확인 차단(400)
  const unauthUp = await anon.request('/api/documents/intake', {
    method: 'POST',
    body: { sampleId: 'rfq_xlsx_450', syntheticDataConfirmed: true }
  });
  assert.equal(unauthUp.status, 401);
  assert.equal(unauthUp.json.code, 'AUTHENTICATION_REQUIRED');

  const loginRes = await op.request('/api/auth/login', {
    method: 'POST',
    body: { role: 'OPERATOR', accessCode: operatorPasscode }
  });
  assert.equal(loginRes.status, 200);

  const noSynthConfirm = await op.request('/api/documents/intake', {
    method: 'POST',
    body: { sampleId: 'rfq_xlsx_450', syntheticDataConfirmed: false }
  });
  assert.equal(noSynthConfirm.status, 400);
  assert.equal(noSynthConfirm.json.code, 'SYNTHETIC_DATA_CONFIRMATION_REQUIRED');

  // Zip bomb over HTTP -> 422 차단 확인
  const bombRes = await op.request('/api/documents/intake', {
    method: 'POST',
    body: {
      syntheticDataConfirmed: true,
      fileName: 'zipbomb.xlsx',
      fileBase64: buildMinimalZipBombBuffer().toString('base64')
    }
  });
  assert.equal(bombRes.status, 422);
  assert.equal(bombRes.json.code, 'ARCHIVE_DECOMPRESSION_LIMIT_EXCEEDED');

  // 2) 동일 업무(RFQ 450개) / 상이한 4종 확장자(.xlsx, .pdf, .hwpx, .hwp 5.x) 모두 동일 업무 분류 + 표/셀·페이지/문단 위치 근거 검증
  const rfqSameTaskAcross4Formats = [];
  for (const [sampleId, expectedFmt, locRe] of [
    ['rfq_xlsx_450', 'XLSX_OOXML', /견적요청서![A-Z]\d+/],
    ['rfq_pdf_450', 'PDF_TEXT', /1페이지\s+(?:\d+문단|표\d+\s+R\d+C\d+)/],
    ['rfq_hwpx_450', 'HWPX_OWPML', /섹션1\s+표1\s+R\d+C\d+/],
    ['rfq_hwp5_450', 'HWP5_OLE', /섹션1\s+표1\s+R\d+C\d+/]
  ]) {
    const r = await op.request('/api/documents/intake', {
      method: 'POST',
      body: { sampleId, syntheticDataConfirmed: true, scenarioId: 'stock_320' }
    });
    assert.ok(r.status === 201 || r.status === 200);
    assertZeroSecretsExposed(r.rawText, forbiddenSecrets);
    assert.equal(r.json.record.format.formatCode, expectedFmt);
    assert.equal(r.json.record.taskCategory, 'RFQ');
    assert.equal(r.json.record.majorWritesHeld, false);
    assert.equal(r.json.record.linkedTargetType, 'QUOTE_DRAFT');
    assert.match(r.json.record.linkedTargetId, /^DRAFT-DOC-/);
    assert.equal(r.json.record.summaryMetrics.requestedQty, 450);
    assert.equal(r.json.record.summaryMetrics.totalSupplyAmountPreTaxKrw, 900000);
    const qtyEv = r.json.record.evidenceRefs.find(e => e.field === 'requestedQty');
    assert.ok(qtyEv && locRe.test(qtyEv.locationLabel), `${sampleId} 위치 근거 형식 불일치: ${qtyEv?.locationLabel}`);
    rfqSameTaskAcross4Formats.push({
      sampleId,
      intakeReceiptNumber: r.json.intakeReceiptNumber,
      formatCode: r.json.record.format.formatCode,
      taskCategory: r.json.record.taskCategory,
      linkedDraftId: r.json.record.linkedTargetId,
      qtyLocation: qtyEv.locationLabel
    });
  }

  // 3) 같은 확장자(.xlsx) / 서로 다른 3개 업무(RFQ vs PO vs Partnership) — 파일 형식으로 업무 추정 절대 금지 검증
  const poDiffRes = await op.request('/api/documents/intake', {
    method: 'POST',
    body: {
      sampleId: 'po_xlsx_diff',
      referenceQuoteNumber,
      syntheticDataConfirmed: true
    }
  });
  assert.ok(poDiffRes.status === 201 || poDiffRes.status === 200);
  assert.equal(poDiffRes.json.record.format.formatCode, 'XLSX_OOXML');
  assert.equal(poDiffRes.json.record.taskCategory, 'PURCHASE_ORDER');
  assert.equal(poDiffRes.json.record.linkedTargetType, 'PO_ORDER_REVIEW');
  assert.equal(poDiffRes.json.linkedPoReview.orderStatus, 'PENDING_ORDER_REVIEW');
  assert.equal(poDiffRes.json.linkedPoReview.orderConfirmed, false);
  assert.equal(poDiffRes.json.linkedPoReview.deliveryAutoPromised, false);
  assert.ok(poDiffRes.json.linkedPoReview.differenceCount >= 3); // 수량 520, 단가 1900, 납기 12/12 차이

  // 기존 .hwp 5.x로 접수한 PO(핵심 수량·단가 일치 건)도 발주 자동 확정 없음(PENDING_ORDER_REVIEW)
  const poHwp5Res = await op.request('/api/documents/intake', {
    method: 'POST',
    body: {
      sampleId: 'po_hwp5_matched_price',
      referenceQuoteNumber,
      syntheticDataConfirmed: true
    }
  });
  assert.ok(poHwp5Res.status === 201 || poHwp5Res.status === 200);
  assert.equal(poHwp5Res.json.record.format.formatCode, 'HWP5_OLE');
  assert.equal(poHwp5Res.json.record.taskCategory, 'PURCHASE_ORDER');
  assert.equal(poHwp5Res.json.linkedPoReview.orderConfirmed, false);
  assert.equal(poHwp5Res.json.linkedPoReview.comparison.corePriceItemQtyMatched, true);

  // 같은 .xlsx로 접수한 협업·제휴 제안서 -> PARTNERSHIP_PROPOSAL + 검토함 1건
  const partnerXlsxRes = await op.request('/api/documents/intake', {
    method: 'POST',
    body: { sampleId: 'partner_xlsx_proposal', syntheticDataConfirmed: true }
  });
  assert.ok(partnerXlsxRes.status === 201 || partnerXlsxRes.status === 200);
  assert.equal(partnerXlsxRes.json.record.format.formatCode, 'XLSX_OOXML');
  assert.equal(partnerXlsxRes.json.record.taskCategory, 'PARTNERSHIP_PROPOSAL');
  assert.equal(partnerXlsxRes.json.record.linkedTargetType, 'PARTNERSHIP_REVIEW');
  assert.equal(partnerXlsxRes.json.linkedPartnershipReview.contractCommitted, false);
  assert.equal(partnerXlsxRes.json.linkedPartnershipReview.consultationDeadline, '2026-12-20');

  // 4) 복합 요청 · 정보 누락 · 스캔본 · 암호 문서 보류(중대한 쓰기 0건 + 구체적 확인 질문/대체 입력 안내)
  const holdResults = {};
  for (const [sampleId, expectCode] of [
    ['hold_pdf_composite', 'COMPOSITE_MULTI_TASK'],
    ['hold_hwpx_missing_info', 'MISSING_REQUIRED_FIELDS'],
    ['hold_pdf_scanned', 'UNEXTRACTED_IMAGE_OR_SCAN'],
    ['hold_hwp5_encrypted', 'ENCRYPTED_DOCUMENT']
  ]) {
    const hr = await op.request('/api/documents/intake', {
      method: 'POST',
      body: { sampleId, syntheticDataConfirmed: true }
    });
    assert.ok(hr.status === 201 || hr.status === 200);
    assert.equal(hr.json.record.majorWritesHeld, true);
    assert.equal(hr.json.record.linkedTargetId, null);
    assert.equal(hr.json.downstreamCreatedCount, 0);
    assert.ok(hr.json.record.clarificationQuestions.length >= 1);
    const actualCode = hr.json.record.holdReasonCode || hr.json.record.extractionSubcode;
    assert.equal(actualCode, expectCode);
    if (sampleId === 'hold_pdf_scanned' || sampleId === 'hold_hwp5_encrypted') {
      assert.ok(hr.json.record.alternativeInputGuidanceKo);
    }
    holdResults[sampleId] = {
      intakeReceiptNumber: hr.json.intakeReceiptNumber,
      formatCode: hr.json.record.format.formatCode,
      holdReasonCode: actualCode,
      majorWritesHeld: true,
      downstreamCreatedCount: 0
    };
  }

  // 4B) 거래처·품목/계약 명시적 일치 대조 검증 (정상 삼성 397개 · 타 등록 고객 엘지이노텍 B릴레이 vs 빈 거래처 · 미등록 '제주가상모터스' · 모호 · 계약 불일치 · PO 발주처 불일치)
  async function uploadCustomXlsx(fileName, sheetName, rows, scenario = 'stock_320') {
    const buf = buildSyntheticXlsxBuffer({ sheetName, rows });
    const res = await op.request('/api/documents/intake', {
      method: 'POST',
      body: {
        syntheticDataConfirmed: true,
        scenarioId: scenario,
        fileName,
        fileBase64: buf.toString('base64')
      }
    });
    assert.ok(res.status === 201 || res.status === 200, `${fileName} 업로드 실패: ${res.status}`);
    assertZeroSecretsExposed(res.rawText, forbiddenSecrets);
    return res;
  }

  // (a) 삼성전자 정상 397개 -> CUST-SAMSUNG-SYNTH + PART-A-CONN = 794,000원 초안 생성 허용
  const samsung397 = await uploadCustomXlsx('contrast-01-samsung-397.xlsx', '견적요청서', [
    ['문서종류', '견적문의서 (RFQ · 시연용 가상 문서)'],
    ['발신거래처', '삼성전자 (시연용 가상 고객)'],
    ['품목명', 'A커넥터 (PART-A-CONN)'],
    ['요청수량', '397개'],
    ['희망납기일', '2026-12-22']
  ]);
  assert.equal(samsung397.json.record.taskCategory, 'RFQ');
  assert.equal(samsung397.json.record.majorWritesHeld, false);
  assert.equal(samsung397.json.record.linkedTargetType, 'QUOTE_DRAFT');
  assert.match(samsung397.json.record.linkedTargetId, /^DRAFT-DOC-/);
  assert.equal(samsung397.json.record.summaryMetrics.customerId, 'CUST-SAMSUNG-SYNTH');
  assert.equal(samsung397.json.record.summaryMetrics.requestedQty, 397);
  assert.equal(samsung397.json.record.summaryMetrics.totalSupplyAmountPreTaxKrw, 794000);

  // (b) 등록된 다른 거래처(엘지이노텍 + B릴레이 200개, 3,500원) -> CUST-LGINNOTEK-SYNTH = 700,000원 초안 생성 허용
  const lg200 = await uploadCustomXlsx(
    'contrast-02-lginnotek-brelay-200.xlsx',
    '견적요청서',
    [
      ['문서종류', '견적문의서 (RFQ · 시연용 가상 문서)'],
      ['발신거래처', '엘지이노텍 (시연용 가상 고객)'],
      ['품목명', 'B릴레이 (PART-B-RELAY)'],
      ['요청수량', '200개'],
      ['희망납기일', '2027-01-15']
    ],
    'alt_b_relay_250'
  );
  assert.equal(lg200.json.record.taskCategory, 'RFQ');
  assert.equal(lg200.json.record.majorWritesHeld, false);
  assert.equal(lg200.json.record.linkedTargetType, 'QUOTE_DRAFT');
  assert.match(lg200.json.record.linkedTargetId, /^DRAFT-DOC-/);
  assert.equal(lg200.json.record.summaryMetrics.customerId, 'CUST-LGINNOTEK-SYNTH');
  assert.equal(lg200.json.record.summaryMetrics.itemCode, 'PART-B-RELAY');
  assert.equal(lg200.json.record.summaryMetrics.totalSupplyAmountPreTaxKrw, 700000);

  // (c) 발신 거래처가 비어 있는 397개 XLSX -> 삼성전자 폴백 금지, 보류(업무 생성 0건) + 위치 근거 + 확인 질문
  const blankCust397 = await uploadCustomXlsx('contrast-03-blank-customer-397.xlsx', '견적요청서', [
    ['문서종류', '견적문의서 (RFQ · 시연용 가상 문서)'],
    ['발신거래처', ''],
    ['품목명', 'A커넥터 (PART-A-CONN)'],
    ['요청수량', '397개'],
    ['희망납기일', '2026-12-22']
  ]);
  assert.equal(blankCust397.json.record.taskCategory, 'HOLD_CLARIFICATION_REQUIRED');
  assert.equal(blankCust397.json.record.holdReasonCode, 'CUSTOMER_MISSING_OR_EMPTY');
  assert.equal(blankCust397.json.record.majorWritesHeld, true);
  assert.equal(blankCust397.json.record.linkedTargetId, null);
  assert.equal(blankCust397.json.downstreamCreatedCount, 0);
  assert.ok(blankCust397.json.record.clarificationQuestions.length >= 1);
  assert.ok(blankCust397.json.record.evidenceRefs.some(e => e.field === 'customer' && /견적요청서!A2/.test(e.locationLabel)));

  // (d) 미등록 신규 업체 '제주가상모터스' 397개 XLSX -> 삼성전자 폴백 금지, 보류(업무 생성 0건) + 위치 근거 + 확인 질문
  const jeju397 = await uploadCustomXlsx('contrast-04-jeju-unregistered-397.xlsx', '견적요청서', [
    ['문서종류', '견적문의서 (RFQ · 시연용 가상 문서)'],
    ['발신거래처', '제주가상모터스'],
    ['품목명', 'A커넥터 (PART-A-CONN)'],
    ['요청수량', '397개'],
    ['희망납기일', '2026-12-22']
  ]);
  assert.equal(jeju397.json.record.taskCategory, 'HOLD_CLARIFICATION_REQUIRED');
  assert.equal(jeju397.json.record.holdReasonCode, 'UNREGISTERED_CUSTOMER');
  assert.equal(jeju397.json.record.majorWritesHeld, true);
  assert.equal(jeju397.json.record.linkedTargetId, null);
  assert.equal(jeju397.json.downstreamCreatedCount, 0);
  assert.ok(jeju397.json.record.clarificationQuestions.some(q => q.includes('제주가상모터스')));
  assert.ok(jeju397.json.record.evidenceRefs.some(e => e.field === 'customer' && /견적요청서![AB]2/.test(e.locationLabel)));

  // (e) 모호/복수 거래처 표기 -> 보류(AMBIGUOUS_CUSTOMER, 업무 생성 0건)
  const ambigCust397 = await uploadCustomXlsx('contrast-05-ambiguous-customer-397.xlsx', '견적요청서', [
    ['문서종류', '견적문의서 (RFQ · 시연용 가상 문서)'],
    ['발신거래처', '삼성전자 / 엘지이노텍'],
    ['품목명', 'A커넥터 (PART-A-CONN)'],
    ['요청수량', '397개'],
    ['희망납기일', '2026-12-22']
  ]);
  assert.equal(ambigCust397.json.record.taskCategory, 'HOLD_CLARIFICATION_REQUIRED');
  assert.equal(ambigCust397.json.record.holdReasonCode, 'AMBIGUOUS_CUSTOMER');
  assert.equal(ambigCust397.json.record.majorWritesHeld, true);
  assert.equal(ambigCust397.json.record.linkedTargetId, null);
  assert.equal(ambigCust397.json.downstreamCreatedCount, 0);

  // (f) 등록 거래처와 등록 품목의 계약 조합 불일치 (삼성전자 + B릴레이 / 엘지이노텍 + A커넥터) -> 보류(CUSTOMER_ITEM_CONTRACT_MISMATCH, 업무 생성 0건)
  const mismatchSamB = await uploadCustomXlsx('contrast-06-samsung-brelay-mismatch.xlsx', '견적요청서', [
    ['문서종류', '견적문의서 (RFQ · 시연용 가상 문서)'],
    ['발신거래처', '삼성전자 (시연용 가상 고객)'],
    ['품목명', 'B릴레이 (PART-B-RELAY)'],
    ['요청수량', '200개'],
    ['희망납기일', '2026-12-22']
  ]);
  assert.equal(mismatchSamB.json.record.taskCategory, 'HOLD_CLARIFICATION_REQUIRED');
  assert.equal(mismatchSamB.json.record.holdReasonCode, 'CUSTOMER_ITEM_CONTRACT_MISMATCH');
  assert.equal(mismatchSamB.json.record.majorWritesHeld, true);
  assert.equal(mismatchSamB.json.record.linkedTargetId, null);
  assert.equal(mismatchSamB.json.downstreamCreatedCount, 0);

  const mismatchLgA = await uploadCustomXlsx('contrast-07-lg-aconn-mismatch.xlsx', '견적요청서', [
    ['문서종류', '견적문의서 (RFQ · 시연용 가상 문서)'],
    ['발신거래처', '엘지이노텍 (시연용 가상 고객)'],
    ['품목명', 'A커넥터 (PART-A-CONN)'],
    ['요청수량', '200개'],
    ['희망납기일', '2026-12-22']
  ]);
  assert.equal(mismatchLgA.json.record.taskCategory, 'HOLD_CLARIFICATION_REQUIRED');
  assert.equal(mismatchLgA.json.record.holdReasonCode, 'CUSTOMER_ITEM_CONTRACT_MISMATCH');
  assert.equal(mismatchLgA.json.record.majorWritesHeld, true);
  assert.equal(mismatchLgA.json.record.linkedTargetId, null);
  assert.equal(mismatchLgA.json.downstreamCreatedCount, 0);

  // (g) PO 발주처가 참조 견적 거래처와 불일치(엘지이노텍이 삼성전자 견적번호 참조) -> 보류(PO_CUSTOMER_QUOTE_MISMATCH, 업무 생성 0건)
  const poBuyerMismatch = await uploadCustomXlsx('contrast-08-po-buyer-mismatch.xlsx', '발주내역', [
    ['문서구분', '고객 구매발주서 (Purchase Order · 시연용 가상 발주서)'],
    ['발주번호', 'PO-MISMATCH-20261202-01'],
    ['발주처', '엘지이노텍 (시연용 가상 고객)'],
    ['참조견적번호', referenceQuoteNumber],
    ['품목코드', 'PART-A-CONN (A커넥터)'],
    ['발주수량', '500개'],
    ['발주단가(세전)', '2,000원'],
    ['요청납품일', '2026-12-18']
  ]);
  assert.equal(poBuyerMismatch.json.record.taskCategory, 'HOLD_CLARIFICATION_REQUIRED');
  assert.equal(poBuyerMismatch.json.record.holdReasonCode, 'PO_CUSTOMER_QUOTE_MISMATCH');
  assert.equal(poBuyerMismatch.json.record.majorWritesHeld, true);
  assert.equal(poBuyerMismatch.json.record.linkedTargetId, null);
  assert.equal(poBuyerMismatch.json.downstreamCreatedCount, 0);

  const customerContractGuardContrast = {
    samsungValid397: {
      intakeReceiptNumber: samsung397.json.intakeReceiptNumber,
      linkedDraftId: samsung397.json.record.linkedTargetId,
      customerId: samsung397.json.record.summaryMetrics.customerId,
      amountPreTaxKrw: samsung397.json.record.summaryMetrics.totalSupplyAmountPreTaxKrw
    },
    lgInnotekValid200: {
      intakeReceiptNumber: lg200.json.intakeReceiptNumber,
      linkedDraftId: lg200.json.record.linkedTargetId,
      customerId: lg200.json.record.summaryMetrics.customerId,
      itemCode: lg200.json.record.summaryMetrics.itemCode,
      amountPreTaxKrw: lg200.json.record.summaryMetrics.totalSupplyAmountPreTaxKrw
    },
    blankCustomer397: {
      intakeReceiptNumber: blankCust397.json.intakeReceiptNumber,
      holdReasonCode: blankCust397.json.record.holdReasonCode,
      downstreamCreatedCount: 0,
      linkedTargetId: null
    },
    unregisteredJeju397: {
      intakeReceiptNumber: jeju397.json.intakeReceiptNumber,
      holdReasonCode: jeju397.json.record.holdReasonCode,
      downstreamCreatedCount: 0,
      linkedTargetId: null
    },
    ambiguousCustomer397: {
      intakeReceiptNumber: ambigCust397.json.intakeReceiptNumber,
      holdReasonCode: ambigCust397.json.record.holdReasonCode,
      downstreamCreatedCount: 0
    },
    contractMismatchSamsungBRelay: {
      intakeReceiptNumber: mismatchSamB.json.intakeReceiptNumber,
      holdReasonCode: mismatchSamB.json.record.holdReasonCode,
      downstreamCreatedCount: 0
    },
    contractMismatchLgAConn: {
      intakeReceiptNumber: mismatchLgA.json.intakeReceiptNumber,
      holdReasonCode: mismatchLgA.json.record.holdReasonCode,
      downstreamCreatedCount: 0
    },
    poWrongBuyerMismatch: {
      intakeReceiptNumber: poBuyerMismatch.json.intakeReceiptNumber,
      holdReasonCode: poBuyerMismatch.json.record.holdReasonCode,
      downstreamCreatedCount: 0
    }
  };

  // 5) 중복 업로드·재시도 시 업무 1건 (신규 1 · 재시도 0 · 동시 0) + 원문/비밀 공개 목록·로그 비노출 검증
  const privateSentinelPhrase = `CONFIDENTIAL_SYNTH_BODY_MARKER_${Date.now()}`;
  const uniquePartnerBuf = buildSyntheticHwpxBuffer({
    paragraphs: [
      `[시연용 가상 문서] 공동 기술협업 및 사업제휴 제안서 (${privateSentinelPhrase})`,
      '본 문서는 공개 목록과 서버 감사 로그에 원문이 노출되지 않아야 합니다.'
    ],
    tableRows: [
      ['제안기관', '가상테스트파트너'],
      ['제안목적', '차세대 커넥터 공동 신뢰성 실증 협업 제안'],
      ['협의기한', '2026-12-26'],
      ['담당업무', '선행품질팀 신뢰성 평가 검토']
    ]
  });
  const uniqueB64 = uniquePartnerBuf.toString('base64');

  const retrySeq = [];
  for (let i = 0; i < 3; i += 1) {
    const rr = await op.request('/api/documents/intake', {
      method: 'POST',
      body: {
        syntheticDataConfirmed: true,
        fileName: `retry-partner-${i}.hwpx`,
        fileBase64: uniqueB64
      }
    });
    assertZeroSecretsExposed(rr.rawText, forbiddenSecrets);
    retrySeq.push(rr);
  }
  assert.deepEqual(
    retrySeq.map(r => r.status),
    [201, 200, 200]
  );
  assert.deepEqual(
    retrySeq.map(r => r.json.createdCount),
    [1, 0, 0]
  );
  assert.deepEqual(
    retrySeq.map(r => r.json.downstreamCreatedCount),
    [1, 0, 0]
  );
  const dedupReceiptNo = retrySeq[0].json.intakeReceiptNumber;
  const dedupPartnerId = retrySeq[0].json.record.linkedTargetId;
  assert.ok(retrySeq.every(r => r.json.intakeReceiptNumber === dedupReceiptNo));
  assert.ok(retrySeq.every(r => r.json.record.linkedTargetId === dedupPartnerId));

  // 동시 3회 업로드 재시도도 0건
  const concRes = await Promise.all(
    Array.from({ length: 3 }, (_, idx) =>
      op.request('/api/documents/intake', {
        method: 'POST',
        body: {
          syntheticDataConfirmed: true,
          fileName: `conc-partner-${idx}.hwpx`,
          fileBase64: uniqueB64
        }
      })
    )
  );
  assert.deepEqual(
    concRes.map(r => r.json.createdCount),
    [0, 0, 0]
  );
  assert.ok(concRes.every(r => r.json.intakeReceiptNumber === dedupReceiptNo));

  // 공개 목록·비인증 상세·보안 감사 로그에 원문 센티넬 문구(privateSentinelPhrase) 및 비밀 절대 미노출 확인
  const pubList = await anon.request('/api/documents');
  assert.equal(pubList.status, 200);
  assertZeroSecretsExposed(pubList.rawText, forbiddenSecrets);
  assert.equal(pubList.rawText.includes(privateSentinelPhrase), false, '공개 문서 목록에 원문이 노출됨!');

  const pubOverview = await anon.request('/api/overview');
  assert.equal(pubOverview.status, 200);
  assert.equal(pubOverview.rawText.includes(privateSentinelPhrase), false, '공개 개요에 원문이 노출됨!');

  const pubDetail = await anon.request(`/api/documents/${encodeURIComponent(dedupReceiptNo)}`);
  assert.equal(pubDetail.status, 200);
  assert.equal(pubDetail.json.authenticatedSourceEvidenceIncluded, false);
  assert.equal(pubDetail.json.record.sourceTextVisibility, 'REDACTED_IN_PUBLIC_LIST_AND_LOGS');
  assert.equal(pubDetail.rawText.includes(privateSentinelPhrase), false, '비인증 상세 조회에 원문이 노출됨!');

  const secAudits = await anon.request('/api/security-audits');
  assert.equal(secAudits.status, 200);
  assertZeroSecretsExposed(secAudits.rawText, forbiddenSecrets);
  assert.equal(secAudits.rawText.includes(privateSentinelPhrase), false, '보안 감사 로그에 원문이 노출됨!');

  // 인증된 담당자(OPERATOR)는 동일 접수번호에서 원문+위치 근거 열람 가능
  const authDetail = await op.request(`/api/documents/${encodeURIComponent(dedupReceiptNo)}`);
  assert.equal(authDetail.status, 200);
  assert.equal(authDetail.json.authenticatedSourceEvidenceIncluded, true);
  assert.ok(authDetail.json.record.evidenceRefs.length >= 3);

  // 6) 기본 공개 화면 UI에서 문서 접수번호(DOC-...) 재조회 동작 확인
  const ui = await mountPublicConsoleUi(baseUrl);
  assertZeroSecretsExposed(ui.html, forbiddenSecrets);
  ui.document.getElementById('docReceiptLookupInput').value = poDiffRes.json.intakeReceiptNumber;
  await ui.context.openDocReceiptFromInput();
  assert.equal(
    ui.document.getElementById('openedDocReceiptNumberText').textContent.trim(),
    poDiffRes.json.intakeReceiptNumber
  );
  assert.equal(
    ui.document.getElementById('openedDocLinkedTargetText').textContent.trim(),
    poDiffRes.json.record.linkedTargetId
  );

  return {
    mode: modeLabel,
    baseUrl,
    allPassed: true,
    sameTaskAcross4Formats: rfqSameTaskAcross4Formats,
    sameXlsxExtensionDifferentTasks: [
      {
        formatCode: 'XLSX_OOXML',
        taskCategory: 'RFQ',
        intakeReceiptNumber: rfqSameTaskAcross4Formats[0].intakeReceiptNumber,
        linkedTargetId: rfqSameTaskAcross4Formats[0].linkedDraftId
      },
      {
        formatCode: 'XLSX_OOXML',
        taskCategory: 'PURCHASE_ORDER',
        intakeReceiptNumber: poDiffRes.json.intakeReceiptNumber,
        linkedTargetId: poDiffRes.json.record.linkedTargetId,
        differenceCount: poDiffRes.json.linkedPoReview.differenceCount,
        orderConfirmed: false
      },
      {
        formatCode: 'XLSX_OOXML',
        taskCategory: 'PARTNERSHIP_PROPOSAL',
        intakeReceiptNumber: partnerXlsxRes.json.intakeReceiptNumber,
        linkedTargetId: partnerXlsxRes.json.record.linkedTargetId,
        contractCommitted: false
      }
    ],
    poHwp5MatchedPrice: {
      intakeReceiptNumber: poHwp5Res.json.intakeReceiptNumber,
      poReviewId: poHwp5Res.json.record.linkedTargetId,
      formatCode: poHwp5Res.json.record.format.formatCode,
      orderConfirmed: false
    },
    holdCases: holdResults,
    customerContractGuardContrast,
    idempotency3xSequentialAndConcurrent: {
      intakeReceiptNumber: dedupReceiptNo,
      linkedPartnerReviewId: dedupPartnerId,
      sequentialCreatedCounts: retrySeq.map(r => r.json.createdCount),
      sequentialDownstreamCounts: retrySeq.map(r => r.json.downstreamCreatedCount),
      concurrentCreatedCounts: concRes.map(r => r.json.createdCount)
    },
    privacyAndSecurity: {
      unauthUploadBlocked401: true,
      missingSyntheticConfirmBlocked400: true,
      zipBombBlocked422: true,
      rawTextRedactedInPublicListOverviewDetailAndAuditLogs: true,
      authenticatedReviewerSeesEvidenceRefs: true
    }
  };
}

const args = parseArgs(process.argv);
const cloudUrl = args.url ? String(args.url).replace(/\/+$/, '') : null;

const parserUnitSummary = runParserUnitChecks();
const presenterAdkModelDecisionSummary = runPresenterAdkModelDecisionChecks();

// [1] 로컬 SQLite 검증
let localSummary = null;
{
  const scratchDir = resolve(rootDir, 'var', `tmp-doc-intake-qa-${process.pid}`);
  try {
    rmSync(scratchDir, { recursive: true, force: true });
  } catch {}
  mkdirSync(scratchDir, { recursive: true });

  const localOpCode = `doc-op-${randomBytes(12).toString('hex')}`;
  const localCeoCode = `doc-ceo-${randomBytes(12).toString('hex')}`;
  const prevOp = process.env.QUOTE_OPS_OPERATOR_PASSCODE;
  const prevCeo = process.env.QUOTE_OPS_CEO_PASSCODE;
  process.env.QUOTE_OPS_OPERATOR_PASSCODE = localOpCode;
  process.env.QUOTE_OPS_CEO_PASSCODE = localCeoCode;

  const app = createReviewAppServer({
    storageBackend: 'sqlite',
    workflowDbPath: resolve(scratchDir, 'wf.sqlite'),
    testInboxDbPath: resolve(scratchDir, 'inbox.sqlite'),
    referenceDbPath: resolve(scratchDir, 'ref.sqlite'),
    seedInitialDrafts: true
  });
  await app.readyPromise;
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const localBaseUrl = `http://127.0.0.1:${app.server.address().port}`;

  try {
    localSummary = await runDocIntakeEndToEnd({
      baseUrl: localBaseUrl,
      modeLabel: 'local_sqlite_doc_intake',
      operatorPasscode: localOpCode
    });
  } finally {
    await app.close();
    if (prevOp === undefined) delete process.env.QUOTE_OPS_OPERATOR_PASSCODE;
    else process.env.QUOTE_OPS_OPERATOR_PASSCODE = prevOp;
    if (prevCeo === undefined) delete process.env.QUOTE_OPS_CEO_PASSCODE;
    else process.env.QUOTE_OPS_CEO_PASSCODE = prevCeo;
    try {
      rmSync(scratchDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
    } catch {}
  }
}

// [2] --url 지정 시 Cloud Run Firestore 실서버 검증
let cloudSummary = null;
if (cloudUrl) {
  const cloudOp =
    process.env.QUOTE_OPS_CLOUD_OPERATOR_PASSCODE ||
    readSecretFromGcloudInMemory('quote-ops-operator-passcode');
  // 실서버의 실제 확정 견적번호(QT-20261202-0001-A58BF2: 500개, 세전 2,000원, 2026-12-18)를 참조해 PO 대조 검증!
  cloudSummary = await runDocIntakeEndToEnd({
    baseUrl: cloudUrl,
    modeLabel: 'cloud_run_firestore_doc_intake',
    operatorPasscode: cloudOp,
    referenceQuoteNumber: args['ref-quote'] || 'QT-20261202-0001-A58BF2'
  });
}

const report = {
  verifiedAt: new Date().toISOString(),
  suite: 'document_intake_mvp_4_formats_and_security_qa',
  allPassed: Boolean(
    parserUnitSummary.passed &&
      presenterAdkModelDecisionSummary.passed &&
      localSummary?.allPassed &&
      (!cloudUrl || cloudSummary?.allPassed)
  ),
  parserUnitSummary,
  presenterAdkModelDecisionSummary,
  localVerification: localSummary,
  cloudRunVerification: cloudSummary
};

assertZeroSecretsExposed(report);
const outPath = resolve(
  rootDir,
  'var',
  cloudUrl ? 'latest-doc-intake-cloud.json' : 'latest-doc-intake-local.json'
);
writeFileSync(outPath, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ outPath, ...report }, null, 2));
