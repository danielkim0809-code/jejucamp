import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { openApprovalWorkflowStore } from '../src/approval-workflow.mjs';
import { assertZeroSecretsExposed } from '../src/demo-auth.mjs';
import {
  classifyAndExtractBusinessDocument,
  comparePurchaseOrderAgainstQuote,
  normalizeAndReconcileModelPoComparison,
  resolveStrictCustomerFieldValue,
  resolveStrictItemFieldValue
} from '../src/document-intake.mjs';
import { parseBusinessDocumentBuffer } from '../src/document-parser.mjs';
import { createReviewAppServer } from '../src/review-server.mjs';
import { rootDir } from '../src/store.mjs';
import {
  SYNTHETIC_DOCUMENT_SAMPLES,
  buildSyntheticHwp5Buffer,
  buildSyntheticPdfBuffer,
  buildSyntheticXlsxBuffer
} from '../src/synthetic-doc-fixtures.mjs';

function sha256File(absPath) {
  return createHash('sha256').update(readFileSync(absPath)).digest('hex');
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

// ============================================================================
// 0. 기존 증빙 파일 무변경(읽기 전용) 해시 스냅샷
// ============================================================================
const browserEvidencePath = resolve(
  rootDir,
  'var',
  '20261203-independent-doc-followup-browser.json'
);
const cloudAdkEvidencePath = resolve(rootDir, 'var', 'latest-doc-intake-adk-cloud.json');
const beforeHashes = {
  browserEvidenceSha256: sha256File(browserEvidencePath),
  cloudAdkEvidenceSha256: sha256File(cloudAdkEvidencePath)
};
const storedCloudAdkRecord = JSON.parse(readFileSync(cloudAdkEvidencePath, 'utf8'));

// ============================================================================
// 1. 단위 수준 엄격 일치 및 상충 이름(코드) 검증
// ============================================================================
assert.equal(resolveStrictCustomerFieldValue('삼성전자').status, 'MATCHED');
assert.equal(resolveStrictCustomerFieldValue('삼성전자 (시연용 가상 고객)').status, 'MATCHED');
assert.equal(resolveStrictCustomerFieldValue('CUST-SAMSUNG-SYNTH').status, 'MATCHED');
assert.equal(resolveStrictCustomerFieldValue('삼성전자 (CUST-SAMSUNG-SYNTH)').status, 'MATCHED');
assert.equal(resolveStrictCustomerFieldValue('LG이노텍').customerId, 'CUST-LGINNOTEK-SYNTH');
assert.equal(resolveStrictCustomerFieldValue('LG Innotek').customerId, 'CUST-LGINNOTEK-SYNTH');

assert.equal(resolveStrictCustomerFieldValue('삼성전자물류').status, 'UNREGISTERED');
assert.equal(resolveStrictCustomerFieldValue('제주삼성전자물류').status, 'UNREGISTERED');
assert.equal(resolveStrictCustomerFieldValue('CUST-SAMSUNG-SYNTH-NEW').status, 'UNREGISTERED');
assert.equal(resolveStrictCustomerFieldValue('삼성전자 (CUST-LGINNOTEK-SYNTH)').status, 'CONFLICT');
assert.equal(resolveStrictCustomerFieldValue('삼성전자 (CUST-SAMSUNG-SYNTH-NEW)').status, 'CONFLICT');
assert.equal(resolveStrictCustomerFieldValue('삼성전자물류 (CUST-SAMSUNG-SYNTH)').status, 'CONFLICT');

assert.equal(resolveStrictItemFieldValue('PART-A-CONN').status, 'MATCHED');
assert.equal(resolveStrictItemFieldValue('A커넥터').status, 'MATCHED');
assert.equal(resolveStrictItemFieldValue('A-커넥터').status, 'MATCHED');
assert.equal(resolveStrictItemFieldValue('A커넥터 (PART-A-CONN)').status, 'MATCHED');
assert.equal(resolveStrictItemFieldValue('PART-A-CONN (A커넥터)').status, 'MATCHED');
assert.equal(resolveStrictItemFieldValue('B릴레이 (PART-B-RELAY)').itemCode, 'PART-B-RELAY');

assert.equal(resolveStrictItemFieldValue('PART-A-CONN-PLUS').status, 'UNREGISTERED');
assert.equal(resolveStrictItemFieldValue('PART-A-CONN2').status, 'UNREGISTERED');
assert.equal(resolveStrictItemFieldValue('A커넥터 플러스').status, 'UNREGISTERED');
assert.equal(resolveStrictItemFieldValue('A커넥터 (PART-B-RELAY)').status, 'CONFLICT');
assert.equal(resolveStrictItemFieldValue('A커넥터 (PART-A-CONN-PLUS)').status, 'CONFLICT');
assert.equal(resolveStrictItemFieldValue('A커넥터 (PART-A-CONN2)').status, 'CONFLICT');
assert.equal(resolveStrictItemFieldValue('A커넥터 플러스 (PART-A-CONN)').status, 'CONFLICT');
assert.equal(resolveStrictItemFieldValue('B릴레이 (PART-A-CONN)').status, 'CONFLICT');

// ============================================================================
// 2. 격리 로컬 HTTP 서버 기반 ① 거래처·품번 정상·보류·중복 검증
// ============================================================================
const scratchDir = resolve(rootDir, 'var', `tmp-doc-followup-1203-${process.pid}`);
try {
  rmSync(scratchDir, { recursive: true, force: true });
} catch {}
mkdirSync(scratchDir, { recursive: true });

const localOpCode = `fup1203-op-${randomBytes(10).toString('hex')}`;
const localCeoCode = `fup1203-ceo-${randomBytes(10).toString('hex')}`;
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
const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

const issue1NormalResults = [];
const issue1HoldResults = [];
let issue1DuplicateResult = null;
let issue2ReplayResults = null;

try {
  const op = createSessionClient(baseUrl);
  const loginRes = await op.request('/api/auth/login', {
    method: 'POST',
    body: { role: 'OPERATOR', accessCode: localOpCode }
  });
  assert.equal(loginRes.status, 200);

  async function uploadBuf(fileName, buffer, scenarioId = 'stock_320') {
    const res = await op.request('/api/documents/intake', {
      method: 'POST',
      body: {
        syntheticDataConfirmed: true,
        scenarioId,
        fileName,
        fileBase64: buffer.toString('base64')
      }
    });
    assert.ok(res.status === 201 || res.status === 200);
    assertZeroSecretsExposed(res.rawText, [localOpCode, localCeoCode]);
    return res;
  }

  function makeRfqXlsx({ customer, item, qty = '397개', dueDate = '2026-12-22' }) {
    return buildSyntheticXlsxBuffer({
      sheetName: '견적요청서',
      rows: [
        ['문서종류', '견적문의서 (RFQ · 12/3 로컬 회귀 검증)'],
        ['발신거래처', customer],
        ['품목코드', item],
        ['요청수량', qty],
        ['희망납기일', dueDate]
      ]
    });
  }

  function makeSenderHwp(paragraphs) {
    return buildSyntheticHwp5Buffer({
      paragraphs: ['부품 견적 요청 (RFQ)', ...paragraphs],
      tableRows: [['품목명', 'A커넥터'], ['요청수량', '397개'], ['희망납기일', '2026-12-23']]
    });
  }

  // (2-A) 정상 등록 별칭·양식·줄글 + 3회 중복 업로드 [1, 0, 0]
  const samsung397Buf = makeRfqXlsx({ customer: '삼성전자', item: 'PART-A-CONN' });
  const dupAttempts = [];
  for (let i = 0; i < 3; i += 1) {
    const r = await uploadBuf(`normal-samsung-397-try${i + 1}.xlsx`, samsung397Buf);
    dupAttempts.push({
      httpStatus: r.status,
      createdCount: r.json.createdCount,
      downstreamCreatedCount: r.json.downstreamCreatedCount,
      idempotentReplay: r.json.idempotentReplay,
      intakeReceiptNumber: r.json.intakeReceiptNumber,
      linkedTargetId: r.json.record.linkedTargetId,
      amountPreTaxKrw: r.json.record.summaryMetrics.totalSupplyAmountPreTaxKrw
    });
  }
  assert.deepEqual(
    dupAttempts.map(a => a.createdCount),
    [1, 0, 0]
  );
  assert.deepEqual(
    dupAttempts.map(a => a.downstreamCreatedCount),
    [1, 0, 0]
  );
  assert.ok(dupAttempts.every(a => a.intakeReceiptNumber === dupAttempts[0].intakeReceiptNumber));
  assert.ok(dupAttempts.every(a => a.linkedTargetId === dupAttempts[0].linkedTargetId));
  assert.equal(dupAttempts[0].amountPreTaxKrw, 794000);
  issue1DuplicateResult = {
    label: '정상 삼성전자+PART-A-CONN 397개 3회 중복 업로드',
    intakeReceiptNumber: dupAttempts[0].intakeReceiptNumber,
    linkedDraftId: dupAttempts[0].linkedTargetId,
    createdCounts: dupAttempts.map(a => a.createdCount),
    downstreamCreatedCounts: dupAttempts.map(a => a.downstreamCreatedCount),
    amountPreTaxKrw: 794000
  };

  const normalCases = [
    {
      label: '한글_등록된_수신처와_다른_발신처',
      fileName: 'different-recipient.hwp',
      buf: makeSenderHwp(['수신: LG이노텍 구매팀', '삼성전자 구매팀에서 아래 견적을 요청드립니다.']),
      expectCustomerId: 'CUST-SAMSUNG-SYNTH',
      expectItemCode: 'PART-A-CONN',
      expectAmount: 794000
    },
    {
      label: '정상_삼성전자_가상라벨_표양식',
      fileName: 'normal-samsung-label.xlsx',
      buf: makeRfqXlsx({ customer: '삼성전자 (시연용 가상 고객)', item: 'A커넥터 (PART-A-CONN)', qty: '450개' }),
      expectCustomerId: 'CUST-SAMSUNG-SYNTH',
      expectItemCode: 'PART-A-CONN',
      expectAmount: 900000
    },
    {
      label: '정상_삼성전자_코드별칭_A-커넥터',
      fileName: 'normal-samsung-code-alias.xlsx',
      buf: makeRfqXlsx({ customer: 'CUST-SAMSUNG-SYNTH', item: 'A-커넥터', qty: '397개' }),
      expectCustomerId: 'CUST-SAMSUNG-SYNTH',
      expectItemCode: 'PART-A-CONN',
      expectAmount: 794000
    },
    {
      label: '정상_삼성전자_일치이름코드',
      fileName: 'normal-samsung-matching-name-code.xlsx',
      buf: makeRfqXlsx({
        customer: '삼성전자 (CUST-SAMSUNG-SYNTH)',
        item: 'PART-A-CONN (A커넥터)',
        qty: '397개'
      }),
      expectCustomerId: 'CUST-SAMSUNG-SYNTH',
      expectItemCode: 'PART-A-CONN',
      expectAmount: 794000
    },
    {
      label: '정상_엘지이노텍_별칭_LG이노텍',
      fileName: 'normal-lg-alias.xlsx',
      buf: makeRfqXlsx({ customer: 'LG이노텍', item: 'B릴레이', qty: '200개', dueDate: '2027-01-15' }),
      scenarioId: 'alt_b_relay_250',
      expectCustomerId: 'CUST-LGINNOTEK-SYNTH',
      expectItemCode: 'PART-B-RELAY',
      expectAmount: 700000
    },
    {
      label: '정상_엘지이노텍_영문별칭_LG_Innotek',
      fileName: 'normal-lg-en-alias.xlsx',
      buf: makeRfqXlsx({
        customer: 'LG Innotek',
        item: 'PART-B-RELAY',
        qty: '200개',
        dueDate: '2027-01-15'
      }),
      scenarioId: 'alt_b_relay_250',
      expectCustomerId: 'CUST-LGINNOTEK-SYNTH',
      expectItemCode: 'PART-B-RELAY',
      expectAmount: 700000
    },
    {
      label: '정상_줄글_HWP5_기존샘플보존',
      fileName: 'normal-prose-hwp5.hwp',
      buf: SYNTHETIC_DOCUMENT_SAMPLES.rfq_hwp5_450.buildBuffer(),
      expectCustomerId: 'CUST-SAMSUNG-SYNTH',
      expectItemCode: 'PART-A-CONN',
      expectAmount: 900000
    },
    {
      label: '정상_줄글_PDF_자유서술',
      fileName: 'normal-prose-pdf.pdf',
      buf: buildSyntheticPdfBuffer({
        pages: [
          [
            '[시연용 가상 문서] 부품 견적 요청의 건 (RFQ)',
            '삼성전자에서 A커넥터 397개를 요청수량: 397개, 희망납기일: 2026-12-22 조건으로 견적 문의드립니다.'
          ]
        ]
      }),
      expectCustomerId: 'CUST-SAMSUNG-SYNTH',
      expectItemCode: 'PART-A-CONN',
      expectAmount: 794000
    }
  ];

  for (const nc of normalCases) {
    const r = await uploadBuf(nc.fileName, nc.buf, nc.scenarioId || 'stock_320');
    assert.equal(r.json.record.taskCategory, 'RFQ', `${nc.label} RFQ 분류 실패`);
    assert.equal(r.json.record.majorWritesHeld, false, `${nc.label} 불필요한 보류 발생`);
    assert.equal(r.json.downstreamCreatedCount, 1, `${nc.label} 하위 업무 1건 생성 실패`);
    assert.equal(r.json.record.linkedTargetType, 'QUOTE_DRAFT');
    assert.equal(r.json.record.summaryMetrics.customerId, nc.expectCustomerId);
    assert.equal(r.json.record.summaryMetrics.itemCode, nc.expectItemCode);
    assert.equal(r.json.record.summaryMetrics.totalSupplyAmountPreTaxKrw, nc.expectAmount);
    issue1NormalResults.push({
      label: nc.label,
      intakeReceiptNumber: r.json.intakeReceiptNumber,
      linkedDraftId: r.json.record.linkedTargetId,
      customerId: r.json.record.summaryMetrics.customerId,
      itemCode: r.json.record.summaryMetrics.itemCode,
      amountPreTaxKrw: r.json.record.summaryMetrics.totalSupplyAmountPreTaxKrw,
      downstreamCreatedCount: r.json.downstreamCreatedCount
    });
  }

  // (2-B) 보류 차단 케이스 — 유사 상호, 확장 코드/품번, 파생 품명, 상충 이름(코드), PO 및 줄글 변형 전원 업무 0건!
  const holdCases = [
    {
      label: 'PDF_품명_뒤에_다른_품번이_병기된_문의',
      fileName: 'two-items.pdf',
      buf: buildSyntheticPdfBuffer({ pages: [[
        '부품 견적 요청 (RFQ)', '발신: 삼성전자', '품목명: A커넥터 / PART-A-CONN-PLUS',
        '요청수량: 397개', '희망납기일: 2026-12-23'
      ]] }),
      expectHoldCode: 'AMBIGUOUS_ITEM'
    },
    {
      label: '한글_수신_거래처만_기재',
      fileName: 'recipient-only.hwp',
      buf: makeSenderHwp(['수신 거래처: 삼성전자']),
      expectHoldCode: 'CUSTOMER_MISSING_OR_EMPTY'
    },
    {
      label: '한글_미등록_발신처에서_등록_수신처로_보낸_문의',
      fileName: 'unknown-sender.hwp',
      buf: makeSenderHwp(['제주가상모터스 구매팀에서 삼성전자 구매팀에 견적을 요청드립니다.']),
      expectHoldCode: 'UNREGISTERED_CUSTOMER'
    },
    {
      label: '한글_발신처_두_곳_병기',
      fileName: 'multiple-senders.hwp',
      buf: makeSenderHwp(['발신: 삼성전자 / 제주가상모터스']),
      expectHoldCode: 'AMBIGUOUS_CUSTOMER'
    },
    {
      label: '유사상호_삼성전자물류',
      fileName: 'hold-01-samsung-logistics.xlsx',
      buf: makeRfqXlsx({ customer: '삼성전자물류', item: 'PART-A-CONN' }),
      expectHoldCode: 'UNREGISTERED_CUSTOMER'
    },
    {
      label: '유사상호_제주삼성전자물류',
      fileName: 'hold-02-jeju-samsung-logistics.xlsx',
      buf: makeRfqXlsx({ customer: '제주삼성전자물류', item: 'PART-A-CONN' }),
      expectHoldCode: 'UNREGISTERED_CUSTOMER'
    },
    {
      label: '확장거래처코드_CUST-SAMSUNG-SYNTH-NEW',
      fileName: 'hold-03-cust-new.xlsx',
      buf: makeRfqXlsx({ customer: 'CUST-SAMSUNG-SYNTH-NEW', item: 'PART-A-CONN' }),
      expectHoldCode: 'UNREGISTERED_CUSTOMER'
    },
    {
      label: '확장품번_PART-A-CONN-PLUS',
      fileName: 'hold-04-part-plus.xlsx',
      buf: makeRfqXlsx({ customer: '삼성전자', item: 'PART-A-CONN-PLUS' }),
      expectHoldCode: 'UNREGISTERED_ITEM'
    },
    {
      label: '확장품번_PART-A-CONN2',
      fileName: 'hold-05-part-2.xlsx',
      buf: makeRfqXlsx({ customer: '삼성전자', item: 'PART-A-CONN2' }),
      expectHoldCode: 'UNREGISTERED_ITEM'
    },
    {
      label: '파생품명_A커넥터_플러스',
      fileName: 'hold-06-aconn-plus-ko.xlsx',
      buf: makeRfqXlsx({ customer: '삼성전자', item: 'A커넥터 플러스' }),
      expectHoldCode: 'UNREGISTERED_ITEM'
    },
    {
      label: '상충이름코드_거래처_삼성전자_LG코드',
      fileName: 'hold-07-conflict-cust-lg.xlsx',
      buf: makeRfqXlsx({ customer: '삼성전자 (CUST-LGINNOTEK-SYNTH)', item: 'PART-A-CONN' }),
      expectHoldCode: 'CONFLICTING_CUSTOMER_CODE_OR_NAME'
    },
    {
      label: '상충이름코드_거래처_삼성전자_NEW코드',
      fileName: 'hold-08-conflict-cust-new.xlsx',
      buf: makeRfqXlsx({ customer: '삼성전자 (CUST-SAMSUNG-SYNTH-NEW)', item: 'PART-A-CONN' }),
      expectHoldCode: 'CONFLICTING_CUSTOMER_CODE_OR_NAME'
    },
    {
      label: '상충이름코드_거래처_삼성전자물류_등록코드',
      fileName: 'hold-09-conflict-logistics-regcode.xlsx',
      buf: makeRfqXlsx({ customer: '삼성전자물류 (CUST-SAMSUNG-SYNTH)', item: 'PART-A-CONN' }),
      expectHoldCode: 'CONFLICTING_CUSTOMER_CODE_OR_NAME'
    },
    {
      label: '상충이름코드_품목_A커넥터_B릴레이코드',
      fileName: 'hold-10-conflict-item-brelay.xlsx',
      buf: makeRfqXlsx({ customer: '삼성전자', item: 'A커넥터 (PART-B-RELAY)' }),
      expectHoldCode: 'CONFLICTING_ITEM_CODE_OR_NAME'
    },
    {
      label: '상충이름코드_품목_A커넥터_PLUS코드',
      fileName: 'hold-11-conflict-item-plus.xlsx',
      buf: makeRfqXlsx({ customer: '삼성전자', item: 'A커넥터 (PART-A-CONN-PLUS)' }),
      expectHoldCode: 'CONFLICTING_ITEM_CODE_OR_NAME'
    },
    {
      label: '상충이름코드_품목_A커넥터플러스_등록코드',
      fileName: 'hold-12-conflict-item-koplus-reg.xlsx',
      buf: makeRfqXlsx({ customer: '삼성전자', item: 'A커넥터 플러스 (PART-A-CONN)' }),
      expectHoldCode: 'CONFLICTING_ITEM_CODE_OR_NAME'
    },
    {
      label: 'PO_유사상호_제주삼성전자물류',
      fileName: 'hold-13-po-jeju-logistics.xlsx',
      buf: buildSyntheticXlsxBuffer({
        sheetName: '발주내역',
        rows: [
          ['문서구분', '고객 구매발주서 (Purchase Order)'],
          ['발주번호', 'PO-HOLD-LOGISTICS-01'],
          ['발주처', '제주삼성전자물류'],
          ['참조견적번호', 'QT-SYNTH-20261202-REF500'],
          ['품목코드', 'PART-A-CONN'],
          ['발주수량', '500개'],
          ['발주단가(세전)', '2,000원'],
          ['요청납품일', '2026-12-18']
        ]
      }),
      expectHoldCode: 'UNREGISTERED_CUSTOMER'
    },
    {
      label: 'PO_확장품번_PART-A-CONN-PLUS',
      fileName: 'hold-14-po-part-plus.xlsx',
      buf: buildSyntheticXlsxBuffer({
        sheetName: '발주내역',
        rows: [
          ['문서구분', '고객 구매발주서 (Purchase Order)'],
          ['발주번호', 'PO-HOLD-PARTPLUS-01'],
          ['발주처', '삼성전자'],
          ['참조견적번호', 'QT-SYNTH-20261202-REF500'],
          ['품목코드', 'PART-A-CONN-PLUS'],
          ['발주수량', '500개'],
          ['발주단가(세전)', '2,000원'],
          ['요청납품일', '2026-12-18']
        ]
      }),
      expectHoldCode: 'UNREGISTERED_ITEM'
    },
    {
      label: 'PO_상충이름코드_삼성전자_NEW코드',
      fileName: 'hold-15-po-conflict-cust.xlsx',
      buf: buildSyntheticXlsxBuffer({
        sheetName: '발주내역',
        rows: [
          ['문서구분', '고객 구매발주서 (Purchase Order)'],
          ['발주번호', 'PO-HOLD-CONFLICT-01'],
          ['발주처', '삼성전자 (CUST-SAMSUNG-SYNTH-NEW)'],
          ['참조견적번호', 'QT-SYNTH-20261202-REF500'],
          ['품목코드', 'PART-A-CONN'],
          ['발주수량', '500개'],
          ['발주단가(세전)', '2,000원'],
          ['요청납품일', '2026-12-18']
        ]
      }),
      expectHoldCode: 'CONFLICTING_CUSTOMER_CODE_OR_NAME'
    },
    {
      label: '줄글_PDF_유사상호_제주삼성전자물류',
      fileName: 'hold-16-prose-jeju-logistics.pdf',
      buf: buildSyntheticPdfBuffer({
        pages: [
          [
            '[가상 문서] 부품 견적 요청의 건 (RFQ)',
            '제주삼성전자물류에서 A커넥터 요청수량: 397개, 희망납기일: 2026-12-22 조건으로 견적 문의드립니다.'
          ]
        ]
      }),
      expectHoldCode: 'UNREGISTERED_CUSTOMER'
    },
    {
      label: '줄글_PDF_파생품명_A커넥터_플러스',
      fileName: 'hold-17-prose-aconn-plus.pdf',
      buf: buildSyntheticPdfBuffer({
        pages: [
          [
            '[가상 문서] 부품 견적 요청의 건 (RFQ)',
            '삼성전자 구매팀에서 A커넥터 플러스 요청수량: 397개, 희망납기일: 2026-12-22 조건으로 견적 문의드립니다.'
          ]
        ]
      }),
      expectHoldCode: 'UNREGISTERED_ITEM'
    },
    {
      label: '줄글_HWP5_상충이름코드',
      fileName: 'hold-18-prose-hwp5-conflict.hwp',
      buf: buildSyntheticHwp5Buffer({
        paragraphs: [
          '[가상 문서] 부품 견적 요청의 건 (RFQ)',
          '삼성전자(CUST-SAMSUNG-SYNTH-NEW) 구매팀에서 아래 품목의 견적서 회신을 요청드립니다.'
        ],
        tableRows: [
          ['품목명', 'A커넥터 (PART-A-CONN)'],
          ['요청수량', '397개'],
          ['희망납기일', '2026-12-22']
        ]
      }),
      expectHoldCode: 'CONFLICTING_CUSTOMER_CODE_OR_NAME'
    }
  ];

  for (const hc of holdCases) {
    const r = await uploadBuf(hc.fileName, hc.buf);
    assert.equal(r.json.record.taskCategory, 'HOLD_CLARIFICATION_REQUIRED', `${hc.label} 보류 미동작`);
    assert.equal(r.json.record.holdReasonCode, hc.expectHoldCode, `${hc.label} 보류 코드 불일치`);
    assert.equal(r.json.record.majorWritesHeld, true);
    assert.equal(r.json.record.linkedTargetId, null);
    assert.equal(r.json.downstreamCreatedCount, 0);
    assert.ok(r.json.record.clarificationQuestions.length >= 1);
    issue1HoldResults.push({
      label: hc.label,
      intakeReceiptNumber: r.json.intakeReceiptNumber,
      holdReasonCode: r.json.record.holdReasonCode,
      majorWritesHeld: true,
      downstreamCreatedCount: 0,
      linkedTargetId: null
    });
  }
} finally {
  await app.close();
  if (prevOp === undefined) delete process.env.QUOTE_OPS_OPERATOR_PASSCODE;
  else process.env.QUOTE_OPS_OPERATOR_PASSCODE = prevOp;
  if (prevCeo === undefined) delete process.env.QUOTE_OPS_CEO_PASSCODE;
  else process.env.QUOTE_OPS_CEO_PASSCODE = prevCeo;
}

// ============================================================================
// 3. ② 저장된 Cloud ADK 발주 기록 리플레이 + 중복 병합·충돌·미지원 항목 검증 (실모델 호출 0회)
// ============================================================================
{
  const wf = openApprovalWorkflowStore(resolve(scratchDir, 'wf-po-replay.sqlite'), {
    referenceDbPath: resolve(scratchDir, 'ref-po-replay.sqlite')
  });

  try {
    // 저장된 var/latest-doc-intake-adk-cloud.json의 참조 견적(QT-20261202-0001-A58BF2)과 동일한 조건을 격리 원장에 시드
    const refQuoteForReplay = {
      quoteNumber: storedCloudAdkRecord.refQuoteOverride || 'QT-20261202-0001-A58BF2',
      isSynthetic: true,
      quoteStatus: 'CONFIRMED',
      customer: {
        customerId: storedCloudAdkRecord.mcpToolResults?.[0]?.quoteCustomerId || 'CUST-SAMSUNG-SYNTH',
        customerName: '삼성전자',
        customerLabel: '삼성전자 (시연용 가상 고객)'
      },
      item: {
        itemCode: 'PART-A-CONN',
        itemName: 'A커넥터',
        unit: 'EA'
      },
      quantityBreakdown: {
        requestedQty: storedCloudAdkRecord.mcpToolResults?.[0]?.quoteRequestedQty || 500,
        currentAvailableAllocatedQty: 320,
        scheduledInboundAllocatedQty: 180,
        unbackedShortageQty: 0
      },
      pricing: {
        currency: 'KRW',
        taxBasis: 'pre_tax',
        unitPricePreTaxKrw: storedCloudAdkRecord.mcpToolResults?.[0]?.quoteUnitPricePreTaxKrw || 2000,
        totalSupplyAmountPreTaxKrw: 1000000
      },
      dateDistinction: {
        requestedCustomerDeliveryDate: '2026-12-18',
        warehouseInboundDates: ['2026-12-14'],
        confirmedCustomerDeliveryDate: null
      }
    };

    // (A) 저장된 Cloud ADK PO 모델 원본(수량·단가·납기·납기 4개) 직접 정규화·서버 대조 리플레이
    const storedRawModelPo = storedCloudAdkRecord.adkStructuredSummary.poComparison;
    assert.equal(storedRawModelPo.differenceCount, 4);
    assert.deepEqual(storedRawModelPo.differenceFields, [
      'quantity',
      'unitPricePreTaxKrw',
      'deliveryDate',
      'deliveryDate'
    ]);

    const poBufCloudReplay = SYNTHETIC_DOCUMENT_SAMPLES.po_xlsx_diff.buildBuffer({
      referenceQuoteNumber: 'QT-SYNTH-20261202-REF500',
      poNumber: storedCloudAdkRecord.poNumberOverride || 'PO-SAM-20261202-ADK703'
    });
    const parsedCloudReplay = parseBusinessDocumentBuffer(poBufCloudReplay, {
      fileName: storedCloudAdkRecord.fileName
    });
    const gtReplay = classifyAndExtractBusinessDocument(parsedCloudReplay);
    const serverComparisonReplay = comparePurchaseOrderAgainstQuote({
      poFields: gtReplay.extractedFields,
      referenceQuote: refQuoteForReplay,
      evidenceRefs: gtReplay.evidenceRefs
    });

    const directReconcile = normalizeAndReconcileModelPoComparison({
      modelPoOutput: {
        ...storedRawModelPo,
        differences: [
          { field: 'quantity', matched: false, noteKo: '견적 500개 vs 발주 520개' },
          { field: 'unitPricePreTaxKrw', matched: false, noteKo: '견적 2,000원 vs 발주 1,900원' },
          { field: 'deliveryDate', matched: false, noteKo: '견적 희망일 2026-12-18 vs 발주 요청일 2026-12-12' },
          { field: 'deliveryDate', matched: false, noteKo: '견적 고객 납품 확정일 null(미확정)로 출하 협의 필요' }
        ]
      },
      serverComparison: serverComparisonReplay
    });

    assert.equal(directReconcile.rawModelOutput.rawDifferenceCount, 4);
    assert.deepEqual(directReconcile.rawModelOutput.rawDifferenceFields, [
      'quantity',
      'unitPricePreTaxKrw',
      'deliveryDate',
      'deliveryDate'
    ]);
    assert.equal(directReconcile.normalizedModel.differenceCount, 3);
    assert.deepEqual(directReconcile.normalizedModel.differenceFields, [
      'quantity',
      'unitPricePreTaxKrw',
      'deliveryDate'
    ]);
    assert.deepEqual(directReconcile.normalizedModel.duplicateFieldsCollapsed, ['deliveryDate']);
    assert.equal(directReconcile.normalizedModel.collapsedEntryCount, 1);
    assert.equal(directReconcile.serverGroundTruth.differenceCount, 3);
    assert.equal(directReconcile.reconciliationStatus, 'NORMALIZED_MATCHED_WITH_DEDUP');
    assert.equal(directReconcile.reviewRequired, false);

    // SQLite ingestBusinessDocument 경유 3회 리플레이(1·0·0 멱등 + 정규화 결과 결속 확인)
    const replayBundle = {
      runId: `${storedCloudAdkRecord.runId}-offline-replay`,
      modelCallCount: storedCloudAdkRecord.modelCallCount,
      mcpCallCount: storedCloudAdkRecord.mcpCallCount,
      mcpToolSequence: storedCloudAdkRecord.mcpToolSequence,
      delegatedAgents: storedCloudAdkRecord.delegatedAgents,
      triageOutput: {
        taskCategory: 'PURCHASE_ORDER',
        holdReasonCode: null,
        customerName: '삼성전자 (시연용 가상 고객)',
        itemName: 'PART-A-CONN (A커넥터)',
        requestedQty: 520,
        unitPricePreTaxKrw: 1900,
        requestedDeliveryDate: '2026-12-12',
        referenceQuoteNumber: 'QT-SYNTH-20261202-REF500',
        evidenceCitations: storedCloudAdkRecord.adkStructuredSummary.triageCitationLocations.map(c => ({
          ...c,
          excerpt: c.field
        })),
        clarificationQuestions: [],
        classificationSummaryKo: '저장된 Cloud ADK 실모델 발주서 기록 오프라인 리플레이'
      },
      poOutput: {
        referenceQuoteFound: true,
        referenceQuoteNumber: 'QT-SYNTH-20261202-REF500',
        orderReviewStatus: 'PENDING_ORDER_REVIEW',
        differenceCount: 4,
        differences: [
          { field: 'quantity', matched: false, noteKo: '견적 500개 vs 발주 520개' },
          { field: 'unitPricePreTaxKrw', matched: false, noteKo: '견적 2,000원 vs 발주 1,900원' },
          { field: 'deliveryDate', matched: false, noteKo: '요청일 12/18 vs 12/12' },
          { field: 'deliveryDate', matched: false, noteKo: '고객 납품 확정일 null(미확정)' }
        ],
        summaryKo: '수주 검토 대기(자동 확정 없음)'
      }
    };

    const replayStoreRuns = [];
    for (let i = 0; i < 3; i += 1) {
      const r = wf.ingestBusinessDocument({
        parsedDoc: parsedCloudReplay,
        scenarioId: 'stock_320',
        actorUserId: 'PRESENTER-REPLAY-OFFLINE',
        actorRole: 'OPERATOR',
        processingMode: 'live_adk_model',
        liveModelUsed: true,
        linkedAgentRunId: replayBundle.runId,
        modelDecisionBundle: replayBundle
      });
      replayStoreRuns.push(r);
    }
    assert.deepEqual(
      replayStoreRuns.map(r => r.createdCount),
      [1, 0, 0]
    );
    assert.deepEqual(
      replayStoreRuns.map(r => r.downstreamCreatedCount),
      [1, 0, 0]
    );
    const savedPoReviewDedup = wf.getPoOrderReviewById(replayStoreRuns[0].record.linkedTargetId);
    assert.equal(savedPoReviewDedup.orderStatus, 'PENDING_ORDER_REVIEW');
    assert.equal(savedPoReviewDedup.orderConfirmed, false);
    assert.equal(savedPoReviewDedup.differenceCount, 3);
    assert.equal(savedPoReviewDedup.modelPoReconciliation.rawModelOutput.rawDifferenceCount, 4);
    assert.equal(savedPoReviewDedup.modelPoReconciliation.normalizedModel.differenceCount, 3);
    assert.deepEqual(
      savedPoReviewDedup.modelPoReconciliation.normalizedModel.duplicateFieldsCollapsed,
      ['deliveryDate']
    );
    assert.equal(
      savedPoReviewDedup.modelPoReconciliation.reconciliationStatus,
      'NORMALIZED_MATCHED_WITH_DEDUP'
    );
    assert.equal(
      replayStoreRuns[0].record.adkExecutionBinding.poModelReconciliation.normalizedDifferenceCount,
      3
    );

    // (B) 값/판정 충돌 케이스: 모델이 quantity를 matched=true로 오판 + itemCode를 차이로 오판 -> 명시적 검토 상태(PENDING_ORDER_REVIEW_CONFLICT)
    const conflictPoBuf = SYNTHETIC_DOCUMENT_SAMPLES.po_xlsx_diff.buildBuffer({
      referenceQuoteNumber: 'QT-SYNTH-20261202-REF500',
      poNumber: 'PO-SAM-20261203-CONFLICT-B'
    });
    const conflictRes = wf.ingestBusinessDocument({
      parsedDoc: parseBusinessDocumentBuffer(conflictPoBuf, { fileName: 'po-conflict-b.xlsx' }),
      scenarioId: 'stock_320',
      actorUserId: 'PRESENTER-REPLAY-OFFLINE',
      actorRole: 'OPERATOR',
      processingMode: 'live_adk_model',
      liveModelUsed: true,
      linkedAgentRunId: 'doc-adk-replay-conflict-b',
      modelDecisionBundle: {
        ...replayBundle,
        runId: 'doc-adk-replay-conflict-b',
        poOutput: {
          referenceQuoteFound: true,
          referenceQuoteNumber: 'QT-SYNTH-20261202-REF500',
          orderReviewStatus: 'PENDING_ORDER_REVIEW',
          differenceCount: 3,
          differences: [
            { field: 'quantity', matched: true, noteKo: '수량 일치(오판)' },
            { field: 'itemCode', matched: false, noteKo: '품목 불일치(오판)' },
            { field: 'unitPricePreTaxKrw', matched: false, noteKo: '단가 차이' },
            { field: 'deliveryDate', matched: false, noteKo: '납기 차이' }
          ],
          summaryKo: '모델 값 충돌 시나리오'
        }
      }
    });
    const conflictPoReview = wf.getPoOrderReviewById(conflictRes.record.linkedTargetId);
    assert.equal(conflictPoReview.orderStatus, 'PENDING_ORDER_REVIEW_CONFLICT');
    assert.equal(conflictPoReview.orderConfirmed, false);
    assert.equal(conflictPoReview.modelServerReviewRequired, true);
    assert.equal(
      conflictPoReview.modelPoReconciliation.reconciliationStatus,
      'REVIEW_REQUIRED_MODEL_CONFLICT'
    );
    assert.equal(conflictPoReview.modelPoReconciliation.reviewRequired, true);
    assert.ok(conflictPoReview.modelPoReconciliation.conflicts.length >= 2);
    assert.equal(
      conflictRes.record.adkExecutionBinding.adkVerificationStatus,
      'VERIFIED_WITH_PO_CONFLICT_REVIEW_REQUIRED'
    );

    // (C) 미지원 항목 케이스: 모델이 정규 3건 + 미지원 항목('paymentTerms') 출력 -> 명시적 검토 상태(REVIEW_REQUIRED_UNSUPPORTED_FIELD)
    const unsupportedPoBuf = SYNTHETIC_DOCUMENT_SAMPLES.po_xlsx_diff.buildBuffer({
      referenceQuoteNumber: 'QT-SYNTH-20261202-REF500',
      poNumber: 'PO-SAM-20261203-UNSUP-C'
    });
    const unsupportedRes = wf.ingestBusinessDocument({
      parsedDoc: parseBusinessDocumentBuffer(unsupportedPoBuf, { fileName: 'po-unsup-c.xlsx' }),
      scenarioId: 'stock_320',
      actorUserId: 'PRESENTER-REPLAY-OFFLINE',
      actorRole: 'OPERATOR',
      processingMode: 'live_adk_model',
      liveModelUsed: true,
      linkedAgentRunId: 'doc-adk-replay-unsup-c',
      modelDecisionBundle: {
        ...replayBundle,
        runId: 'doc-adk-replay-unsup-c',
        poOutput: {
          referenceQuoteFound: true,
          referenceQuoteNumber: 'QT-SYNTH-20261202-REF500',
          orderReviewStatus: 'PENDING_ORDER_REVIEW',
          differenceCount: 4,
          differences: [
            { field: 'quantity', matched: false, noteKo: '수량 차이' },
            { field: 'unitPricePreTaxKrw', matched: false, noteKo: '단가 차이' },
            { field: 'deliveryDate', matched: false, noteKo: '납기 차이' },
            { field: 'paymentTerms', matched: false, noteKo: '결제조건 60일(미지원 항목)' }
          ],
          summaryKo: '모델 미지원 항목 시나리오'
        }
      }
    });
    const unsupportedPoReview = wf.getPoOrderReviewById(unsupportedRes.record.linkedTargetId);
    assert.equal(unsupportedPoReview.orderStatus, 'PENDING_ORDER_REVIEW_CONFLICT');
    assert.equal(unsupportedPoReview.orderConfirmed, false);
    assert.equal(unsupportedPoReview.modelServerReviewRequired, true);
    assert.equal(
      unsupportedPoReview.modelPoReconciliation.reconciliationStatus,
      'REVIEW_REQUIRED_UNSUPPORTED_FIELD'
    );
    assert.deepEqual(unsupportedPoReview.modelPoReconciliation.unsupportedFields, ['paymentTerms']);
    assert.equal(unsupportedPoReview.modelPoReconciliation.rawModelOutput.rawDifferenceCount, 4);
    assert.equal(unsupportedPoReview.modelPoReconciliation.normalizedModel.differenceCount, 3);

    // (D) 발표자 ADK 경로에서도 유사 상호('제주삼성전자물류')/확장 품번('PART-A-CONN-PLUS') 오분류 시 보류 0건 확인
    const adkJejuLogisticsBuf = buildSyntheticXlsxBuffer({
      sheetName: '견적요청서',
      rows: [
        ['문서종류', '견적문의서 (RFQ)'],
        ['발신거래처', '제주삼성전자물류'],
        ['품목코드', 'PART-A-CONN'],
        ['요청수량', '397개'],
        ['희망납기일', '2026-12-22']
      ]
    });
    const adkJejuBlocked = wf.ingestBusinessDocument({
      parsedDoc: parseBusinessDocumentBuffer(adkJejuLogisticsBuf, {
        fileName: 'adk-jeju-logistics.xlsx'
      }),
      scenarioId: 'stock_320',
      actorUserId: 'PRESENTER-REPLAY-OFFLINE',
      actorRole: 'OPERATOR',
      processingMode: 'live_adk_model',
      liveModelUsed: true,
      linkedAgentRunId: 'doc-adk-replay-jeju-logistics',
      modelDecisionBundle: {
        runId: 'doc-adk-replay-jeju-logistics',
        modelCallCount: 4,
        mcpCallCount: 2,
        mcpToolSequence: ['supply_agent:get_inventory', 'contract_agent:get_customer_unit_price'],
        delegatedAgents: ['doc_ops_coordinator_agent', 'document_triage_agent', 'supply_agent', 'contract_agent'],
        triageOutput: {
          taskCategory: 'RFQ',
          customerName: '제주삼성전자물류',
          itemName: 'PART-A-CONN',
          requestedQty: 397,
          requestedDeliveryDate: '2026-12-22',
          evidenceCitations: [{ field: 'customer', locationLabel: '견적요청서!B2 (표1 R2C2)', excerpt: '제주삼성전자물류' }]
        }
      }
    });
    assert.equal(adkJejuBlocked.record.majorWritesHeld, true);
    assert.equal(adkJejuBlocked.record.holdReasonCode, 'ADK_MODEL_SERVER_MISMATCH');
    assert.equal(adkJejuBlocked.downstreamCreatedCount, 0);
    assert.equal(adkJejuBlocked.record.linkedTargetId, null);

    issue2ReplayResults = {
      sourceCloudRecordPreserved: {
        file: 'var/latest-doc-intake-adk-cloud.json',
        runId: storedCloudAdkRecord.runId,
        originalIntakeReceiptNumber: storedCloudAdkRecord.savedSummary.intakeReceiptNumber,
        originalPoReviewId: storedCloudAdkRecord.savedSummary.linkedTargetId,
        originalRawModelDifferenceCount: storedRawModelPo.differenceCount,
        originalRawModelDifferenceFields: storedRawModelPo.differenceFields
      },
      storedRecordDedupReplay: {
        reconciliationStatus: directReconcile.reconciliationStatus,
        rawModelDifferenceCount: directReconcile.rawModelOutput.rawDifferenceCount,
        normalizedDifferenceCount: directReconcile.normalizedModel.differenceCount,
        normalizedDifferenceFields: directReconcile.normalizedModel.differenceFields,
        duplicateFieldsCollapsed: directReconcile.normalizedModel.duplicateFieldsCollapsed,
        serverDifferenceCount: directReconcile.serverGroundTruth.differenceCount,
        reviewRequired: directReconcile.reviewRequired,
        storeReplayCreatedCounts: replayStoreRuns.map(r => r.createdCount),
        storeReplayDownstreamCounts: replayStoreRuns.map(r => r.downstreamCreatedCount),
        replayedIntakeReceiptNumber: replayStoreRuns[0].intakeReceiptNumber,
        replayedPoReviewId: replayStoreRuns[0].record.linkedTargetId,
        orderStatus: savedPoReviewDedup.orderStatus,
        orderConfirmed: false
      },
      modelServerValueConflictCase: {
        reconciliationStatus: conflictPoReview.modelPoReconciliation.reconciliationStatus,
        reviewRequired: conflictPoReview.modelPoReconciliation.reviewRequired,
        orderStatus: conflictPoReview.orderStatus,
        orderConfirmed: false,
        adkVerificationStatus: conflictRes.record.adkExecutionBinding.adkVerificationStatus,
        conflictTypes: conflictPoReview.modelPoReconciliation.conflicts.map(c => c.type)
      },
      modelUnsupportedFieldCase: {
        reconciliationStatus: unsupportedPoReview.modelPoReconciliation.reconciliationStatus,
        reviewRequired: unsupportedPoReview.modelPoReconciliation.reviewRequired,
        orderStatus: unsupportedPoReview.orderStatus,
        orderConfirmed: false,
        unsupportedFields: unsupportedPoReview.modelPoReconciliation.unsupportedFields,
        rawModelDifferenceCount: unsupportedPoReview.modelPoReconciliation.rawModelOutput.rawDifferenceCount,
        normalizedDifferenceCount: unsupportedPoReview.modelPoReconciliation.normalizedModel.differenceCount
      },
      adkPathSimilarCustomerBlocked: {
        intakeReceiptNumber: adkJejuBlocked.intakeReceiptNumber,
        holdReasonCode: adkJejuBlocked.record.holdReasonCode,
        downstreamCreatedCount: 0
      }
    };
  } finally {
    wf.close();
  }
}

try {
  rmSync(scratchDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
} catch {}

// 기존 증빙 파일 무변경 최종 대조
const afterHashes = {
  browserEvidenceSha256: sha256File(browserEvidencePath),
  cloudAdkEvidenceSha256: sha256File(cloudAdkEvidencePath)
};
assert.deepEqual(afterHashes, beforeHashes, '기존 증빙 파일이 변경되었습니다!');

const report = {
  verifiedAt: new Date().toISOString(),
  suite: '20261203_independent_followup_strict_matching_and_po_reconciliation_offline',
  newGeminiCallsMade: 0,
  allPassed: true,
  preservedExistingEvidenceFilesUnmodified: {
    'var/20261203-independent-doc-followup-browser.json': afterHashes.browserEvidenceSha256,
    'var/latest-doc-intake-adk-cloud.json': afterHashes.cloudAdkEvidenceSha256
  },
  issue1StrictCustomerAndItemMatching: {
    duplicate3xNormalCase: issue1DuplicateResult,
    normalPreservedCount: issue1NormalResults.length,
    normalPreservedResults: issue1NormalResults,
    holdBlockedCount: issue1HoldResults.length,
    holdBlockedResults: issue1HoldResults
  },
  issue2PoDiffNormalizationAndReplay: issue2ReplayResults
};

assertZeroSecretsExposed(report);
const outPath = resolve(rootDir, 'var', '20261203-doc-followup-local-verification.json');
writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({ outPath, ...report }, null, 2));
