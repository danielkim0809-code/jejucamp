import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import {
  buildQuoteDraftFromScenario,
  computeCanonicalDraftHash
} from '../src/approval-workflow.mjs';
import { createReviewAppServer } from '../src/review-server.mjs';
import { resolveScenarioGroundTruthRecords, rootDir } from '../src/store.mjs';
import { verifyAndRenderTeamCase } from '../src/team-renderer.mjs';

function unescapeHtmlEntities(str) {
  return String(str ?? '')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

async function mountConsoleUi(baseUrl) {
  const res = await fetch(`${baseUrl}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes('에이전트에는 승인 도구가 부여되지 않으며'));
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
        if (tag === 'select' && !el.value) {
          const selOpt =
            pm[1].match(/<option[^>]*\bvalue="([^"]*)"[^>]*\bselected\b/i) ||
            pm[1].match(/<option[^>]*\bselected\b[^>]*\bvalue="([^"]*)"/i) ||
            pm[1].match(/<option[^>]*\bvalue="([^"]*)"/i);
          if (selOpt) el.value = unescapeHtmlEntities(selOpt[1]);
        }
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

  const bootCode = scriptMatch[1].replace(
    /loadOverview\(\)\s*;\s*$/,
    'globalThis.__boot = loadOverview();'
  );
  let jarCookie = '';
  const context = vm.createContext({
    window: {
      location: { href: `${baseUrl}/`, search: '' },
      history: { replaceState() {} }
    },
    URL,
    URLSearchParams,
    document: documentMock,
    fetch: async (input, init = {}) => {
      const headers = { ...(init.headers || {}) };
      if (jarCookie && !headers.Cookie && !headers.cookie) {
        headers.Cookie = jarCookie;
      }
      const r = await fetch(new URL(String(input), baseUrl).toString(), { ...init, headers });
      const sc = r.headers.get('set-cookie');
      if (sc) jarCookie = sc.split(';')[0];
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
  return { context, document: documentMock };
}

const scratchDir = resolve(rootDir, 'var', 'tmp-custom-quote-qa');
rmSync(scratchDir, { recursive: true, force: true });
mkdirSync(scratchDir, { recursive: true });

const wfDbPath = resolve(scratchDir, 'workflow.sqlite');
const inboxDbPath = resolve(scratchDir, 'inbox.sqlite');
const refDbPath = resolve(scratchDir, 'ref.sqlite');

const TEST_CUSTOM_OP_PASSCODE = `op-custom-${randomBytes(12).toString('hex')}`;
process.env.QUOTE_OPS_OPERATOR_PASSCODE = TEST_CUSTOM_OP_PASSCODE;

const checks = [];

let app = createReviewAppServer({
  storageBackend: 'sqlite',
  workflowDbPath: wfDbPath,
  testInboxDbPath: inboxDbPath,
  referenceDbPath: refDbPath,
  seedInitialDrafts: true
});
await app.readyPromise;
await new Promise(r => app.server.listen(0, '127.0.0.1', r));
let baseUrl = `http://127.0.0.1:${app.server.address().port}`;

try {
  // 1) 기존 고정 500개 · 2026-12-11 초안의 해시 및 승인 호환성 보존 확인
  const initStock320Res = await fetch(`${baseUrl}/api/drafts/DRAFT-INIT-STOCK_320`);
  assert.equal(initStock320Res.status, 200);
  const initStock320 = await initStock320Res.json();
  assert.equal(initStock320.validation.valid, true);
  assert.equal(initStock320.validation.checks.customerAndItem.passed, true);
  assert.equal(initStock320.draft.inquiry.requestedQty, 500);
  assert.equal(initStock320.draft.inquiry.requestedDeliveryDate, '2026-12-11');
  assert.equal(initStock320.draft.liveModelUsed, true);
  assert.equal(
    computeCanonicalDraftHash(initStock320.draft),
    initStock320.draftSha256
  );

  checks.push({
    checkId: 'backward_compatibility_with_fixed_500_drafts',
    passed: true,
    verified: '기존 고정 500개·2026-12-11 초안(DRAFT-INIT-STOCK_320) 해시·검산·실모델 출처 배지 호환 유지'
  });

  // 2) 수량·날짜 누락 및 형식 오류 시 500개·2026-12-11 자동 채움 절대 금지 검증
  const invalidPayloads = [
    { label: 'both_empty', body: { scenarioId: 'stock_320', requestedQty: '', requestedDeliveryDate: '' }, expectFields: ['requestedQty', 'requestedDeliveryDate'] },
    { label: 'missing_qty', body: { scenarioId: 'stock_320', requestedDeliveryDate: '2026-12-18' }, expectFields: ['requestedQty'] },
    { label: 'missing_date', body: { scenarioId: 'stock_320', requestedQty: 275 }, expectFields: ['requestedDeliveryDate'] },
    { label: 'zero_qty', body: { scenarioId: 'stock_320', requestedQty: 0, requestedDeliveryDate: '2026-12-18' }, expectFields: ['requestedQty'] },
    { label: 'decimal_qty', body: { scenarioId: 'stock_320', requestedQty: '275.5', requestedDeliveryDate: '2026-12-18' }, expectFields: ['requestedQty'] },
    { label: 'impossible_calendar_date', body: { scenarioId: 'stock_320', requestedQty: 275, requestedDeliveryDate: '2026-02-30' }, expectFields: ['requestedDeliveryDate'] }
  ];

  for (const tc of invalidPayloads) {
    const badRes = await fetch(`${baseUrl}/api/custom-inquiries`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(tc.body)
    });
    assert.equal(badRes.status, 400, `실패 케이스(${tc.label})는 400이어야 함`);
    const badJson = await badRes.json();
    assert.equal(badJson.created, false);
    assert.equal(badJson.code, 'INVALID_INQUIRY_INPUT');
    assert.equal(badJson.defaultedTo500, false);
    for (const f of tc.expectFields) {
      assert.ok(badJson.missingOrInvalidFields.includes(f));
      assert.ok(badJson.fieldErrors[f]);
    }
  }

  const inqListAfterBad = await (await fetch(`${baseUrl}/api/custom-inquiries`)).json();
  assert.equal(inqListAfterBad.totalCount, 0);

  checks.push({
    checkId: 'missing_or_invalid_input_never_defaults_to_500',
    passed: true,
    verified: '수량·날짜 누락/0/소수/달력오류(2026-02-30) 등 6개 케이스 모두 400 반환 및 500개 자동 채움 0건 확인'
  });

  // 3) 가용 320 · 창고입고 180 고정 예시에서 275개 / 450개 / 530개 계산·조항·날짜 구분 정확성 검증
  // (3-A) 275개: 입고 조회 불필요, 세전 550,000원, CLAUSE-PRICE-04
  const res275 = await fetch(`${baseUrl}/api/custom-inquiries`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      scenarioId: 'stock_320',
      requestedQty: 275,
      requestedDeliveryDate: '2026-12-18'
    })
  });
  assert.equal(res275.status, 201);
  const out275 = await res275.json();
  assert.equal(out275.validation.valid, true);
  assert.equal(out275.draft.inboundLookupPerformed, false);
  assert.deepEqual(out275.draft.toolCallSummary, ['get_inventory', 'get_customer_unit_price']);
  assert.equal(out275.draft.quantityBreakdown.requestedQty, 275);
  assert.equal(out275.draft.quantityBreakdown.currentAvailableAllocatedQty, 275);
  assert.equal(out275.draft.quantityBreakdown.scheduledInboundAllocatedQty, 0);
  assert.equal(out275.draft.quantityBreakdown.unbackedShortageQty, 0);
  assert.equal(out275.draft.pricing.totalSupplyAmountPreTaxKrw, 550000);
  assert.deepEqual(out275.draft.contractEvidence.appliedClauseIds, ['CLAUSE-PRICE-04']);
  assert.equal(out275.draft.dateDistinction.requestedCustomerDeliveryDate, '2026-12-18');
  assert.deepEqual(out275.draft.dateDistinction.warehouseInboundDates, []);
  assert.equal(out275.draft.dateDistinction.confirmedCustomerDeliveryDate, null);
  assert.equal(out275.draft.liveModelUsed, false);
  assert.equal(out275.draft.generationMode, 'deterministic_server_rule');

  // (3-B) 450개: 320 + 130(2026-12-14 창고 입고 협의), 세전 900,000원, CLAUSE-PRICE-04 + CLAUSE-SPLIT-07
  const res450 = await fetch(`${baseUrl}/api/custom-inquiries`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      scenarioId: 'stock_320',
      requestedQty: 450,
      requestedDeliveryDate: '2026-12-19'
    })
  });
  assert.equal(res450.status, 201);
  const out450 = await res450.json();
  assert.equal(out450.validation.valid, true);
  assert.equal(out450.draft.inboundLookupPerformed, true);
  assert.deepEqual(out450.draft.toolCallSummary, [
    'get_inventory',
    'get_inbound_schedule',
    'get_customer_unit_price'
  ]);
  assert.equal(out450.draft.quantityBreakdown.requestedQty, 450);
  assert.equal(out450.draft.quantityBreakdown.currentAvailableAllocatedQty, 320);
  assert.equal(out450.draft.quantityBreakdown.scheduledInboundAllocatedQty, 130);
  assert.equal(out450.draft.quantityBreakdown.unbackedShortageQty, 0);
  assert.deepEqual(out450.draft.quantityBreakdown.inboundDateAllocations, [
    {
      warehouseInboundDate: '2026-12-14',
      allocatedQty: 130,
      supplyAmountPreTaxKrw: 260000
    }
  ]);
  assert.equal(out450.draft.pricing.totalSupplyAmountPreTaxKrw, 900000);
  assert.deepEqual(out450.draft.contractEvidence.appliedClauseIds, [
    'CLAUSE-PRICE-04',
    'CLAUSE-SPLIT-07'
  ]);
  assert.equal(out450.draft.dateDistinction.requestedCustomerDeliveryDate, '2026-12-19');
  assert.deepEqual(out450.draft.dateDistinction.warehouseInboundDates, ['2026-12-14']);
  assert.equal(out450.draft.dateDistinction.confirmedCustomerDeliveryDate, null);
  assert.equal(out450.draft.dateDistinction.inboundEqualsCustomerDelivery, false);

  // (3-C) 530개: 320 + 180(2026-12-14 입고) + 30개 일정 미정(undetermined), 세전 1,060,000원, 3개 조항 모두 포함
  const res530 = await fetch(`${baseUrl}/api/custom-inquiries`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      scenarioId: 'stock_320',
      requestedQty: 530,
      requestedDeliveryDate: '2026-12-22'
    })
  });
  assert.equal(res530.status, 201);
  const out530 = await res530.json();
  assert.equal(out530.validation.valid, true);
  assert.equal(out530.draft.inboundLookupPerformed, true);
  assert.equal(out530.draft.quantityBreakdown.requestedQty, 530);
  assert.equal(out530.draft.quantityBreakdown.currentAvailableAllocatedQty, 320);
  assert.equal(out530.draft.quantityBreakdown.scheduledInboundAllocatedQty, 180);
  assert.equal(out530.draft.quantityBreakdown.unbackedShortageQty, 30);
  assert.equal(out530.draft.dateDistinction.unbackedShortageStatus, 'undetermined');
  assert.equal(out530.draft.pricing.totalSupplyAmountPreTaxKrw, 1060000);
  assert.deepEqual(out530.draft.contractEvidence.appliedClauseIds, [
    'CLAUSE-PRICE-04',
    'CLAUSE-SPLIT-07',
    'CLAUSE-UNBACKED-08'
  ]);
  assert.equal(out530.draft.dateDistinction.requestedCustomerDeliveryDate, '2026-12-22');
  assert.deepEqual(out530.draft.dateDistinction.warehouseInboundDates, ['2026-12-14']);
  assert.equal(out530.draft.dateDistinction.confirmedCustomerDeliveryDate, null);
  assert.ok(out530.draft.renderedCustomerMessage.includes('일정 미정'));

  checks.push({
    checkId: 'stock_320_custom_cases_275_450_530',
    passed: true,
    verified:
      '275개(입고조회 불필요·550,000원), 450개(320+130·900,000원), 530개(320+180+30 일정 미정·1,060,000원) 및 12/14 창고입고일≠희망일≠확정일(null) 검증 완료'
  });

  // 4) 서버 저장 요청 원본(inquiryRecord) 독립 대조 — 미등록 inquiryId 및 수량 임의 변조 차단 확인
  const fakeDraft = buildQuoteDraftFromScenario({
    scenarioId: 'stock_320',
    inquiryOverride: {
      inquiryId: 'INQ-CUSTOM-UNREGISTERED-9999',
      customerId: 'CUST-SAMSUNG-SYNTH',
      customerName: '삼성전자',
      customerLabel: '삼성전자 (시연용 가상 고객)',
      itemCode: 'PART-A-CONN',
      itemName: 'A커넥터',
      requestedQty: 275,
      requestedDeliveryDate: '2026-12-18'
    },
    draftId: 'DRAFT-UNREGISTERED-INQ-01',
    referenceDbPath: refDbPath
  });
  const unregSaveRes = await fetch(`${baseUrl}/api/drafts/validate-and-save`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ draft: fakeDraft })
  });
  assert.equal(unregSaveRes.status, 422);
  const unregSaveJson = await unregSaveRes.json();
  assert.equal(unregSaveJson.validation.valid, false);
  assert.equal(unregSaveJson.validation.checks.customerAndItem.passed, false);

  // 저장된 275개 inquiryId에 500개 계산치를 끼워 넣어 변조 시도 -> 서버 원본(275개)과 불일치로 차단
  const swappedTo500 = buildQuoteDraftFromScenario({
    scenarioId: 'stock_320',
    inquiryOverride: {
      inquiryId: out275.inquiry.inquiryId,
      customerId: 'CUST-SAMSUNG-SYNTH',
      customerName: '삼성전자',
      customerLabel: '삼성전자 (시연용 가상 고객)',
      itemCode: 'PART-A-CONN',
      itemName: 'A커넥터',
      requestedQty: 500,
      requestedDeliveryDate: '2026-12-18'
    },
    draftId: 'DRAFT-SWAPPED-QTY-01',
    referenceDbPath: refDbPath
  });
  const swappedRes = await fetch(`${baseUrl}/api/drafts/validate-and-save`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ draft: swappedTo500 })
  });
  assert.equal(swappedRes.status, 422);
  const swappedJson = await swappedRes.json();
  assert.equal(swappedJson.validation.valid, false);
  assert.equal(swappedJson.validation.checks.quantitiesAndAllocationSum.passed, false);

  checks.push({
    checkId: 'independent_server_inquiry_truth_binding',
    passed: true,
    verified:
      '서버 미저장 inquiryId 및 저장된 요청 원본(275개)을 500개로 바꿔치기한 초안을 server_inquiry_binding으로 즉시 차단'
  });

  // 5) 웹 화면 폼 입력 → 서버 요청 원본 저장 → 검토 → 승인 → 테스트 수신함 1,0,0 발행 → 서버 재시작 후 접수번호 재열람 일관성 검증
  const { context, document } = await mountConsoleUi(baseUrl);
  assert.equal(document.getElementById('customRequestedQtyInput').value, '');
  assert.equal(document.getElementById('customRequestedDateInput').value, '');

  // 빈 상태에서 제출 시 에러 표시 확인
  await context.submitCustomInquiryForm();
  assert.ok(
    document
      .getElementById('customInquiryFeedback')
      .textContent.includes('기본값(500개·2026-12-11)으로 자동 채우지 않으므로')
  );

  // 화면에서 450개 · 2026-12-21 직접 입력 후 생성
  document.getElementById('customScenarioSelect').value = 'stock_320';
  document.getElementById('customRequestedQtyInput').value = '450';
  document.getElementById('customRequestedDateInput').value = '2026-12-21';
  await context.submitCustomInquiryForm();

  const uiInquiryId = document.getElementById('createdCustomInquiryId').textContent.trim();
  assert.match(uiInquiryId, /^INQ-CUSTOM-/);
  assert.equal(document.getElementById('draftInquiryIdText').textContent.trim(), uiInquiryId);
  assert.equal(document.getElementById('draftRequestedQtyText').textContent.trim(), '450개');
  assert.equal(document.getElementById('draftRequestedDateText').textContent.trim(), '2026-12-21');
  assert.ok(
    document.getElementById('draftWarehouseInboundDateText').textContent.includes('2026-12-14')
  );
  assert.ok(
    document.getElementById('draftConfirmedDeliveryDateText').textContent.includes('null')
  );
  assert.ok(
    document.getElementById('draftProvenanceBadge').textContent.includes('웹 결정론적 서버 계산')
  );

  // 담당자 서버 인증 로그인 후 명시적 승인(450개 = 900,000원 ≤ 1,000,000원 전결) → 테스트 수신함 발행 3회 (1, 0, 0)
  document.getElementById('demoLoginRoleSelect').value = 'OPERATOR';
  document.getElementById('demoAccessCodeInput').value = TEST_CUSTOM_OP_PASSCODE;
  await context.submitDemoLogin();
  await context.submitApproval();
  await context.publishToTestInbox();
  await context.publishToTestInbox();
  await context.publishToTestInbox();

  assert.equal(document.getElementById('displayedCreatedSequence').textContent.trim(), '1, 0, 0');
  const uiReceiptNumber = document.getElementById('displayedReceiptNumber').textContent.trim();
  assert.match(uiReceiptNumber, /^RCPT-/);

  // 서버 종료 후 동일 DB로 재기동해 영속성 및 원문·요청ID 일치 확인
  await app.close();
  app = createReviewAppServer({
    storageBackend: 'sqlite',
    workflowDbPath: wfDbPath,
    testInboxDbPath: inboxDbPath,
    referenceDbPath: refDbPath,
    seedInitialDrafts: true
  });
  await app.readyPromise;
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${app.server.address().port}`;

  const uiAfterRestart = await mountConsoleUi(baseUrl);
  await uiAfterRestart.context.openReceiptByNumber(uiReceiptNumber);
  assert.equal(
    uiAfterRestart.document.getElementById('openedReceiptInquiryIdText').textContent.trim(),
    uiInquiryId
  );
  assert.equal(
    uiAfterRestart.document.getElementById('openedReceiptRequestedQtyText').textContent.trim(),
    '450개'
  );
  assert.equal(
    uiAfterRestart.document.getElementById('openedReceiptRequestedDateText').textContent.trim(),
    '2026-12-21'
  );

  const savedInqRes = await fetch(`${baseUrl}/api/custom-inquiries/${encodeURIComponent(uiInquiryId)}`);
  assert.equal(savedInqRes.status, 200);
  const savedInqJson = await savedInqRes.json();
  assert.equal(savedInqJson.inquiry.requestedQty, 450);
  assert.equal(savedInqJson.inquiry.requestedDeliveryDate, '2026-12-21');

  checks.push({
    checkId: 'ui_custom_form_to_approval_to_persistent_inbox_1_0_0',
    passed: true,
    verified: `웹 입력(450개·2026-12-21) → 요청원본(${uiInquiryId}) 저장 → 승인 → 발행 3회(1,0,0) → 재시작 후 접수번호(${uiReceiptNumber}) 재열람 일치`
  });

  // 6) 발표자 ADK 채점·동기화 경로가 동일 inquiryId·수량·희망납기를 이어받고 출처 배지를 실모델로 구분하는지 오프라인 검증
  await app.close();

  const offlineRunId = 'team-offline-custom-450-qa';
  const offlineRunDir = resolve(scratchDir, offlineRunId);
  mkdirSync(offlineRunDir, { recursive: true });
  const inquiryOverride450 = {
    inquiryId: out450.inquiry.inquiryId,
    customerId: 'CUST-SAMSUNG-SYNTH',
    customerName: '삼성전자',
    customerLabel: '삼성전자 (시연용 가상 고객)',
    itemCode: 'PART-A-CONN',
    itemName: 'A커넥터',
    requestedQty: 450,
    requestedDeliveryDate: '2026-12-19'
  };

  const syntheticTraceCase = {
    runId: offlineRunId,
    caseId: 'case1_stock_320_quote',
    caseType: 'quote_with_supply',
    scenarioId: 'stock_320',
    inquiryOverride: inquiryOverride450,
    inquiryText: out450.inquiry.inquiryText,
    tempRefDbPath: resolve(offlineRunDir, 'grade-ref.sqlite'),
    adkRearrangerWarningCount: 0,
    modelCalls: [
      { agentAuthor: 'coordinator_agent', configuredModel: 'gemini-3.8-flash', responseModelVersion: 'gemini-3.8-flash', totalTokens: 420 },
      { agentAuthor: 'intake_agent', configuredModel: 'gemini-3.5-flash-lite', responseModelVersion: 'gemini-3.5-flash-lite', totalTokens: 210 },
      { agentAuthor: 'supply_agent', configuredModel: 'gemini-3.8-flash', responseModelVersion: 'gemini-3.8-flash', totalTokens: 350 },
      { agentAuthor: 'contract_agent', configuredModel: 'gemini-3.8-flash', responseModelVersion: 'gemini-3.8-flash', totalTokens: 310 },
      { agentAuthor: 'response_agent', configuredModel: 'gemini-3.5-flash-lite', responseModelVersion: 'gemini-3.5-flash-lite', totalTokens: 290 }
    ],
    delegations: [
      {
        delegatedBy: 'coordinator_agent',
        delegatedTo: 'intake_agent',
        delegationReturn: {
          result: JSON.stringify({
            customerName: '삼성전자',
            itemName: 'A커넥터',
            inquiryType: 'quote_with_supply',
            requestedQty: 450,
            requestedDeliveryDate: '2026-12-19',
            needsSupplyCheck: true
          })
        }
      },
      {
        delegatedBy: 'coordinator_agent',
        delegatedTo: 'supply_agent',
        delegationReturn: {
          result: JSON.stringify({
            itemCode: 'PART-A-CONN',
            itemName: 'A커넥터',
            requestedQty: 450,
            availableQty: 320,
            stockStatus: 'shortage',
            inboundLookupPerformed: true,
            currentAvailableAllocatedQty: 320,
            scheduledInboundAllocatedQty: 130,
            unbackedShortageQty: 0,
            inboundDateAllocations: [{ warehouseInboundDate: '2026-12-14', allocatedQty: 130 }],
            confirmedCustomerDeliveryDate: null,
            unbackedShortageStatus: null
          })
        }
      },
      {
        delegatedBy: 'coordinator_agent',
        delegatedTo: 'contract_agent',
        delegationReturn: {
          result: JSON.stringify({
            customerId: 'CUST-SAMSUNG-SYNTH',
            customerDisplayLabel: '삼성전자 (시연용 가상 고객)',
            itemCode: 'PART-A-CONN',
            itemName: 'A커넥터',
            unitPricePreTaxKrw: 2000,
            currency: 'KRW',
            taxBasis: 'pre_tax',
            contractDocumentId: 'DOC-CONTRACT-SAMSUNG-A-CONN',
            contractVersion: '2026.11-v1.2',
            appliedClauseIds: ['CLAUSE-PRICE-04', 'CLAUSE-SPLIT-07'],
            appliedClauses: out450.draft.contractEvidence.appliedClauses
          })
        }
      },
      {
        delegatedBy: 'coordinator_agent',
        delegatedTo: 'response_agent',
        delegationInput: {
          supplyResultJson: '{"requestedQty":450}',
          contractResultJson: '{"unitPricePreTaxKrw":2000}'
        },
        delegationReturn: {
          result: JSON.stringify({
            greetingLine:
              '삼성전자(시연용 가상 고객) 구매담당자님, A커넥터 견적 문의 감사드리며 가상 자료 기준으로 안내드립니다.',
            supplyGuidanceParagraph:
              '요청하신 희망 납기 2026-12-19 기준 450개 중 현재 가용재고 320개를 우선 배정하고, 부족분 130개는 2026-12-14 당사 창고 입고 예정 180개 물량에서 분할 배정 가능하나 창고 입고 예정일은 고객 도착 납품 확정일이 아니므로 별도 출하 협의가 필요합니다.',
            pricingAndContractParagraph:
              `적용 단가는 세전 개당 2,000원이며 450개 총 세전 공급가액은 900,000원입니다(계약 버전 2026.11-v1.2, ${out450.draft.contractEvidence.appliedClauses.map(c => `${c.articleTitle} [${c.clauseId}]`).join(', ')}).`,
            closingCautionLine:
              '본 문서는 담당자 검토 전 초안으로 재고 차감이나 발송이 이루어지지 않았습니다.'
          })
        }
      }
    ],
    mcpExecutions: (() => {
      const gt = resolveScenarioGroundTruthRecords('stock_320', inquiryOverride450);
      return [
        { callerAgent: 'supply_agent', tool: 'get_inventory', mcpResult: gt.inventoryRecord },
        { callerAgent: 'supply_agent', tool: 'get_inbound_schedule', mcpResult: gt.inboundRecord },
        { callerAgent: 'contract_agent', tool: 'get_customer_unit_price', mcpResult: gt.pricingRecord }
      ];
    })(),
    events: [
      { author: 'coordinator_agent', timestamp: 1796200001, functionCalls: [{ name: 'intake_agent', id: 'c1' }], functionResponses: [] },
      { author: 'intake_agent', timestamp: 1796200002, functionCalls: [], functionResponses: [] },
      {
        author: 'coordinator_agent',
        timestamp: 1796200003,
        functionCalls: [],
        functionResponses: [
          {
            name: 'intake_agent',
            id: 'c1',
            response: {
              result: JSON.stringify({
                customerName: '삼성전자',
                itemName: 'A커넥터',
                requestedQty: 450,
                requestedDeliveryDate: '2026-12-19',
                needsSupplyCheck: true
              })
            }
          }
        ]
      },
      { author: 'supply_agent', timestamp: 1796200004, functionCalls: [{ name: 'get_inventory', id: 'm1' }], functionResponses: [] },
      {
        author: 'supply_agent',
        timestamp: 1796200005,
        functionCalls: [],
        functionResponses: [{ name: 'get_inventory', id: 'm1', response: { availableQty: 320, itemName: 'A커넥터' } }]
      },
      { author: 'supply_agent', timestamp: 1796200006, functionCalls: [{ name: 'get_inbound_schedule', id: 'm2' }], functionResponses: [] },
      {
        author: 'supply_agent',
        timestamp: 1796200007,
        functionCalls: [],
        functionResponses: [
          {
            name: 'get_inbound_schedule',
            id: 'm2',
            response: { schedules: [{ warehouseInboundDate: '2026-12-14', scheduledQty: 180 }] }
          }
        ]
      },
      { author: 'contract_agent', timestamp: 1796200008, functionCalls: [{ name: 'get_customer_unit_price', id: 'm3' }], functionResponses: [] },
      {
        author: 'contract_agent',
        timestamp: 1796200009,
        functionCalls: [],
        functionResponses: [
          {
            name: 'get_customer_unit_price',
            id: 'm3',
            response: {
              customerDisplayLabel: '삼성전자 (시연용 가상 고객)',
              itemName: 'A커넥터',
              unitPriceKrw: 2000,
              contractEvidence: { version: '2026.11-v1.2', priceClause: { clauseId: 'CLAUSE-PRICE-04' } }
            }
          }
        ]
      },
      { author: 'response_agent', timestamp: 1796200010, functionCalls: [], functionResponses: [], textParts: [] }
    ]
  };

  const graded450 = verifyAndRenderTeamCase(syntheticTraceCase);
  assert.equal(
    graded450.casePassed,
    true,
    JSON.stringify(
      {
        collaborationChecks: graded450.collaborationChecks,
        contentGrade: graded450.contentGrade
      },
      null,
      2
    )
  );
  assert.equal(graded450.verifiedFinalSummary.requestedQty, 450);
  assert.equal(graded450.verifiedFinalSummary.totalSupplyAmountPreTaxKrw, 900000);

  // var/<offlineRunId>에 임시 기록 후 sync-existing-run 오프라인 검증
  const varOfflineDir = resolve(rootDir, 'var', offlineRunId);
  rmSync(varOfflineDir, { recursive: true, force: true });
  mkdirSync(varOfflineDir, { recursive: true });
  const rawRunPath = resolve(varOfflineDir, 'raw-run.json');
  const repPath = resolve(varOfflineDir, 'report.json');
  writeFileSync(
    rawRunPath,
    JSON.stringify(
      {
        runId: offlineRunId,
        executedAt: '2026-12-02T08:00:00.000Z',
        vertexAiEnvironment: {
          GOOGLE_GENAI_USE_VERTEXAI: 'TRUE',
          GOOGLE_CLOUD_PROJECT: process.env.GOOGLE_CLOUD_PROJECT,
          GOOGLE_CLOUD_LOCATION: 'global'
        },
        configuredTeamModels: {},
        promptZeroLiteralLeakVerified: true,
        eventsJsonlPath: resolve(varOfflineDir, 'events.jsonl'),
        cases: [syntheticTraceCase]
      },
      null,
      2
    )
  );
  execFileSync(
    process.execPath,
    [resolve(rootDir, 'scripts', 'grade-team-run.mjs'), '--input', rawRunPath, '--output', repPath],
    { cwd: rootDir, stdio: 'pipe' }
  );
  execFileSync(
    process.execPath,
    [
      resolve(rootDir, 'scripts', 'run-live-demo-publish.mjs'),
      '--backend',
      'sqlite',
      '--workflow-db',
      wfDbPath,
      '--sync-existing-run',
      offlineRunId
    ],
    { cwd: rootDir, stdio: 'pipe' }
  );
  rmSync(varOfflineDir, { recursive: true, force: true });

  app = createReviewAppServer({
    storageBackend: 'sqlite',
    workflowDbPath: wfDbPath,
    testInboxDbPath: inboxDbPath,
    referenceDbPath: refDbPath,
    seedInitialDrafts: true
  });
  await app.readyPromise;
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${app.server.address().port}`;

  const liveDraftRes = await fetch(`${baseUrl}/api/drafts/DRAFT-LIVE-${offlineRunId}`);
  assert.equal(liveDraftRes.status, 200);
  const liveDraftJson = await liveDraftRes.json();
  assert.equal(liveDraftJson.validation.valid, true);
  assert.equal(liveDraftJson.draft.liveModelUsed, true);
  assert.equal(liveDraftJson.draft.inquiry.inquiryId, out450.inquiry.inquiryId);
  assert.equal(liveDraftJson.draft.inquiry.requestedQty, 450);
  assert.equal(liveDraftJson.draft.inquiry.requestedDeliveryDate, '2026-12-19');

  const linkedInqRes = await fetch(
    `${baseUrl}/api/custom-inquiries/${encodeURIComponent(out450.inquiry.inquiryId)}`
  );
  const linkedInqJson = await linkedInqRes.json();
  assert.equal(linkedInqJson.inquiry.latestLiveRunId, offlineRunId);
  assert.equal(linkedInqJson.inquiry.latestLiveDraftId, `DRAFT-LIVE-${offlineRunId}`);

  checks.push({
    checkId: 'presenter_adk_runner_reuses_same_inquiry_id_and_provenance',
    passed: true,
    verified:
      '발표자 ADK 채점·동기화 경로가 동일 inquiryId·450개·2026-12-19를 이어받아 DRAFT-LIVE 초안(실모델 출처 배지)과 연결됨'
  });
} finally {
  await app.close();
  rmSync(scratchDir, { recursive: true, force: true });
}

console.log(
  JSON.stringify(
    {
      suite: 'custom_quantity_and_delivery_date_quote_verification',
      allPassed: checks.every(c => c.passed),
      totalChecks: checks.length,
      checks
    },
    null,
    2
  )
);
