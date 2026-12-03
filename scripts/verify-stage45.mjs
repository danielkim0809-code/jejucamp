import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import {
  buildQuoteDraftFromScenario,
  openApprovalWorkflowStore
} from '../src/approval-workflow.mjs';
import { assertZeroSecretsExposed } from '../src/demo-auth.mjs';
import { createReviewAppServer } from '../src/review-server.mjs';
import { rootDir } from '../src/store.mjs';
import { openTestInboxStore } from '../src/test-inbox.mjs';

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i += 1) {
    const t = argv[i];
    if (t.startsWith('--')) {
      const k = t.slice(2);
      const n = argv[i + 1];
      if (!n || n.startsWith('--')) {
        out[k] = true;
      } else {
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
    get hasCookie() {
      return Boolean(sessionCookie);
    },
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
      const setCookie = res.headers.get('set-cookie');
      if (setCookie) {
        const kv = setCookie.split(';')[0];
        if (setCookie.includes('Max-Age=0')) {
          sessionCookie = '';
        } else {
          sessionCookie = kv;
        }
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

  let jarCookie = '';
  const bootCode = scriptMatch[1].replace(
    /loadOverview\(\)\s*;\s*$/,
    'globalThis.__boot = loadOverview();'
  );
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
      if (sc) {
        jarCookie = sc.includes('Max-Age=0') ? '' : sc.split(';')[0];
      }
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

async function runStage45SuiteAgainstServer({
  baseUrl,
  modeLabel,
  operatorPasscode,
  ceoPasscode,
  preservedReceiptsToVerify = []
}) {
  const forbiddenSecretList = [operatorPasscode, ceoPasscode];
  const anon = createSessionClient(baseUrl);
  const operatorClient = createSessionClient(baseUrl);
  const ceoClient = createSessionClient(baseUrl);

  const checks = [];

  // 1) 공개 기본 상태 · 데모 정책 기본값 표시 · 상용 Sentinel 미연동(false) vs 구조화 보안감사(true) · 내부 실행 MCP 경계 확인
  const health = await anon.request('/api/health');
  assert.equal(health.status, 200);
  assertZeroSecretsExposed(health.rawText, forbiddenSecretList);
  assert.equal(health.json.companyApprovalPolicy.isDemoDefaultPolicy, true);
  assert.equal(health.json.companyApprovalPolicy.operatorFinalMaxAmountPreTaxKrw, 1000000);
  assert.equal(health.json.safetyBoundary.agentApprovalToolExposed, false);
  assert.equal(health.json.safetyBoundary.agentErpExecutionToolExposed, false);
  assert.equal(health.json.safetyBoundary.internalErpMcpServerActive, true);
  assert.equal(health.json.safetyBoundary.commercialSentinelConnected, false);
  assert.equal(health.json.safetyBoundary.structuredSecurityAuditEnabled, true);

  const ov0 = await anon.request('/api/overview');
  assert.equal(ov0.status, 200);
  assertZeroSecretsExposed(ov0.rawText, forbiddenSecretList);
  assert.equal(ov0.json.auth.authenticated, false);
  assert.equal(ov0.json.companyApprovalPolicy.isDemoDefaultPolicy, true);
  assert.equal(ov0.json.securityAndGovernance.commercialSentinelConnected, false);
  assert.equal(ov0.json.securityAndGovernance.structuredSecurityAuditEnabled, true);

  checks.push({
    checkId: 'policy_demo_default_and_sentinel_honesty_verified',
    passed: true,
    detail:
      '결재 한도(세전 1,000,000원) 데모 기본값 명시, 에이전트 읽기 전용 MCP와 서버 내부 실행 MCP 경계 분리, 상용 Sentinel 미연동(false)과 영속 구조화 보안 감사(true) 구별 확인'
  });

  // 1-B) 가변 수량·납기 보존 검증 (누락 시 400 · 500개 기본값 미채움, 275개 입고 조회 불필요 550,000원, 450개 320+130 입고 협의 900,000원)
  const missingInput = await anon.request('/api/custom-inquiries', {
    method: 'POST',
    body: { scenarioId: 'stock_320', requestedQty: '', requestedDeliveryDate: '' }
  });
  assert.equal(missingInput.status, 400);
  assert.equal(missingInput.json.code, 'INVALID_INQUIRY_INPUT');

  const c275 = await anon.request('/api/custom-inquiries', {
    method: 'POST',
    body: { scenarioId: 'stock_320', requestedQty: 275, requestedDeliveryDate: '2026-12-18' }
  });
  assert.equal(c275.status, 201);
  assert.equal(c275.json.draft.quantityBreakdown.requestedQty, 275);
  assert.equal(c275.json.draft.quantityBreakdown.currentAvailableAllocatedQty, 275);
  assert.equal(c275.json.draft.quantityBreakdown.scheduledInboundAllocatedQty, 0);
  assert.equal(c275.json.draft.quantityBreakdown.unbackedShortageQty, 0);
  assert.equal(c275.json.draft.pricing.totalSupplyAmountPreTaxKrw, 550000);
  assert.equal(c275.json.draft.inboundLookupPerformed, false);
  assert.equal(c275.json.draft.liveModelUsed, false);

  const c450 = await anon.request('/api/custom-inquiries', {
    method: 'POST',
    body: { scenarioId: 'stock_320', requestedQty: 450, requestedDeliveryDate: '2026-12-18' }
  });
  assert.equal(c450.status, 201);
  assert.equal(c450.json.draft.quantityBreakdown.requestedQty, 450);
  assert.equal(c450.json.draft.quantityBreakdown.currentAvailableAllocatedQty, 320);
  assert.equal(c450.json.draft.quantityBreakdown.scheduledInboundAllocatedQty, 130);
  assert.equal(c450.json.draft.quantityBreakdown.unbackedShortageQty, 0);
  assert.equal(c450.json.draft.pricing.totalSupplyAmountPreTaxKrw, 900000);
  assert.deepEqual(c450.json.draft.dateDistinction.warehouseInboundDates, ['2026-12-14']);
  assert.equal(c450.json.draft.dateDistinction.confirmedCustomerDeliveryDate, null);

  checks.push({
    checkId: 'custom_quantity_and_date_275_450_and_no_500_fallback_verified',
    passed: true,
    detail:
      '수량·납기 누락 시 500개 기본값 채움 없이 400 차단, 275개(입고 조회 생략·세전 550,000원), 450개(320+130 창고입고 협의·세전 900,000원·고객 납품 확정일 null) 보존 확인'
  });

  // 2) 비인증 임의 이름·역할 사칭 승인 차단(401) 및 잘못된 패스코드 차단(401) + 역할 교차/위변조 차단(403)
  // 먼저 500개(세전 1,000,000원 정확히 경계) 맞춤 견적 생성
  const c500 = await anon.request('/api/custom-inquiries', {
    method: 'POST',
    body: {
      scenarioId: 'stock_320',
      requestedQty: 500,
      requestedDeliveryDate: '2026-12-18'
    }
  });
  assert.equal(c500.status, 201);
  assertZeroSecretsExposed(c500.rawText, forbiddenSecretList);
  const draftId500 = c500.json.draftId;
  assert.equal(c500.json.draft.pricing.totalSupplyAmountPreTaxKrw, 1000000);
  assert.equal(c500.json.approvalPolicy.requiresCeoApproval, false);
  assert.equal(c500.json.approvalPolicy.approvalTier, 'OPERATOR_FINAL');

  // 비로그인 상태에서 임의로 approverId/approverName/role을 적어 승인 시도 -> 401 차단
  const unauthApprove = await anon.request(`/api/drafts/${encodeURIComponent(draftId500)}/approve`, {
    method: 'POST',
    body: {
      expectedDraftVersion: 1,
      expectedDraftSha256: c500.json.draftSha256,
      approverId: 'OP-KIM-01',
      approverName: '임의입력사칭자',
      role: 'OPERATOR',
      explicitHumanConfirm: true
    }
  });
  assert.equal(unauthApprove.status, 401);
  assert.equal(unauthApprove.json.code, 'AUTHENTICATION_REQUIRED');

  // 잘못된 인증코드 로그인 시도 -> 401 차단
  const wrongLogin = await anon.request('/api/auth/login', {
    method: 'POST',
    body: { role: 'CEO', accessCode: 'wrong-code-attempt-000' }
  });
  assert.equal(wrongLogin.status, 401);

  // 두 개의 완전히 분리된 세션(operatorClient, ceoClient) 각각 로그인
  const opLogin = await operatorClient.request('/api/auth/login', {
    method: 'POST',
    body: { role: 'OPERATOR', accessCode: operatorPasscode }
  });
  assert.equal(opLogin.status, 200);
  assertZeroSecretsExposed(opLogin.rawText, forbiddenSecretList);
  assert.equal(opLogin.json.session.user.role, 'OPERATOR');
  assert.equal(opLogin.json.session.user.userId, 'OP-KIM-01');

  const ceoLogin = await ceoClient.request('/api/auth/login', {
    method: 'POST',
    body: { role: 'CEO', accessCode: ceoPasscode }
  });
  assert.equal(ceoLogin.status, 200);
  assertZeroSecretsExposed(ceoLogin.rawText, forbiddenSecretList);
  assert.equal(ceoLogin.json.session.user.role, 'CEO');
  assert.equal(ceoLogin.json.session.user.userId, 'CEO-PARK-01');

  // 담당자 세션에서 요청 본문에 CEO 신원 사칭 전달 시 403 차단
  const spoofAttempt = await operatorClient.request(
    `/api/drafts/${encodeURIComponent(draftId500)}/approve`,
    {
      method: 'POST',
      body: {
        expectedDraftVersion: 1,
        expectedDraftSha256: c500.json.draftSha256,
        approverId: 'CEO-PARK-01',
        role: 'CEO',
        explicitHumanConfirm: true
      }
    }
  );
  assert.equal(spoofAttempt.status, 403);
  assert.equal(spoofAttempt.json.code, 'IDENTITY_OR_ROLE_SPOOF_BLOCKED');

  checks.push({
    checkId: 'server_authenticated_isolated_sessions_and_anti_spoofing',
    passed: true,
    detail:
      '비로그인 임의 이름/역할 사칭(401), 오답 인증코드(401), 로그인 후 타 역할/ID 위변조(403) 모두 차단 및 비밀·세션토큰 응답 미노출 확인'
  });

  // 3) 경계값 ①: 500개 = 세전 1,000,000원 (담당자 전결 상한) → 담당자 단독 최종 승인 → 사내 견적 확정(QT) + 가계획 불필요(null) + 수신함(RCPT)
  const opApprove500 = await operatorClient.request(
    `/api/drafts/${encodeURIComponent(draftId500)}/approve`,
    {
      method: 'POST',
      body: {
        expectedDraftVersion: 1,
        expectedDraftSha256: c500.json.draftSha256,
        explicitHumanConfirm: true,
        ttlSeconds: 1800
      }
    }
  );
  assert.equal(opApprove500.status, 200);
  assertZeroSecretsExposed(opApprove500.rawText, forbiddenSecretList);
  assert.equal(opApprove500.json.approved, true);
  assert.equal(opApprove500.json.finalApproved, true);
  assert.equal(opApprove500.json.escalatedToCeo, false);
  assert.equal(opApprove500.json.detail.workflowStatus, 'APPROVED');

  const exec500 = await operatorClient.request(
    `/api/drafts/${encodeURIComponent(draftId500)}/execute-erp`,
    {
      method: 'POST',
      body: {
        expectedDraftVersion: 1,
        expectedDraftSha256: c500.json.draftSha256
      }
    }
  );
  assert.equal(exec500.status, 201);
  assertZeroSecretsExposed(exec500.rawText, forbiddenSecretList);
  assert.equal(exec500.json.published, true);
  assert.equal(exec500.json.quoteCreatedCount, 1);
  assert.equal(exec500.json.planCreatedCount, 0);
  assert.equal(exec500.json.inboxCreatedCount, 1);
  assert.match(exec500.json.quoteNumber, /^QT-/);
  assert.equal(exec500.json.planNumber, null);
  assert.match(exec500.json.receiptNumber, /^RCPT-/);

  // 4) 경계값 ②: 501개 = 세전 1,002,000원 (> 1,000,000원, 미확보 1개)
  //    담당자 검토 전 대표 직권 결재 차단 → 담당자 검토·상신(PENDING_CEO_APPROVAL) → 대표 승인 전 이전/신규 발행 경로 모두 차단 → 담당자 대표결재 사칭 차단 → 대표 승인 → 견적 확정 + 미확보 1개 생산 가계획 반영
  const c501 = await anon.request('/api/custom-inquiries', {
    method: 'POST',
    body: {
      scenarioId: 'stock_320',
      requestedQty: 501,
      requestedDeliveryDate: '2026-12-18'
    }
  });
  assert.equal(c501.status, 201);
  const draftId501 = c501.json.draftId;
  assert.equal(c501.json.draft.pricing.totalSupplyAmountPreTaxKrw, 1002000);
  assert.equal(c501.json.draft.quantityBreakdown.unbackedShortageQty, 1);
  assert.equal(c501.json.approvalPolicy.requiresCeoApproval, true);
  assert.equal(c501.json.approvalPolicy.approvalTier, 'CEO_APPROVAL_REQUIRED');

  // 담당자 검토 전 CEO가 먼저 결재 시도 -> 422 OPERATOR_REVIEW_REQUIRED_FIRST
  const ceoBeforeOp = await ceoClient.request(
    `/api/drafts/${encodeURIComponent(draftId501)}/ceo-decision`,
    {
      method: 'POST',
      body: {
        decision: 'APPROVED',
        expectedDraftVersion: 1,
        expectedDraftSha256: c501.json.draftSha256,
        explicitHumanConfirm: true
      }
    }
  );
  assert.equal(ceoBeforeOp.status, 422);
  assert.equal(ceoBeforeOp.json.code, 'OPERATOR_REVIEW_REQUIRED_FIRST');

  // 담당자 승인 호출 -> 전결되지 않고 별도 대표 승인 요청함으로 상신(PENDING_CEO_APPROVAL)
  const opEscalate501 = await operatorClient.request(
    `/api/drafts/${encodeURIComponent(draftId501)}/approve`,
    {
      method: 'POST',
      body: {
        expectedDraftVersion: 1,
        expectedDraftSha256: c501.json.draftSha256,
        explicitHumanConfirm: true
      }
    }
  );
  assert.equal(opEscalate501.status, 200);
  assert.equal(opEscalate501.json.approved, false);
  assert.equal(opEscalate501.json.finalApproved, false);
  assert.equal(opEscalate501.json.escalatedToCeo, true);
  assert.equal(opEscalate501.json.code, 'PENDING_CEO_APPROVAL');
  const ceoReqId501 = opEscalate501.json.ceoRequest.requestId;
  assert.match(ceoReqId501, /^CEO-REQ-/);

  // 대표 승인 완료 전: 신규 ERP 경로 및 이전 발행 경로(/publish-test-inbox, /api/test-inbox/publish) 모두 차단 확인
  for (const [path, payload] of [
    [`/api/drafts/${encodeURIComponent(draftId501)}/execute-erp`, {}],
    [`/api/drafts/${encodeURIComponent(draftId501)}/publish-test-inbox`, {}],
    ['/api/test-inbox/publish', { draftId: draftId501 }]
  ]) {
    const blockedBeforeCeo = await operatorClient.request(path, {
      method: 'POST',
      body: payload
    });
    assert.equal(blockedBeforeCeo.status, 422);
    assert.equal(blockedBeforeCeo.json.code, 'CEO_APPROVAL_REQUIRED');
    assert.equal(blockedBeforeCeo.json.createdCount, 0);
  }

  // 담당자(OPERATOR) 세션으로 대표 승인 요청함 결재 시도 -> 403 INSUFFICIENT_ROLE_PERMISSION
  const opTryCeo = await operatorClient.request(
    `/api/ceo-requests/${encodeURIComponent(ceoReqId501)}/decide`,
    {
      method: 'POST',
      body: {
        decision: 'APPROVED',
        explicitHumanConfirm: true
      }
    }
  );
  assert.equal(opTryCeo.status, 403);
  assert.equal(opTryCeo.json.code, 'INSUFFICIENT_ROLE_PERMISSION');

  // 대표(CEO) 세션에서 501개 상신 건 승인(APPROVED) 후 사내 반영 -> 미확보 1개 생산 가계획 반영 확인
  const ceoApprove501 = await ceoClient.request(
    `/api/ceo-requests/${encodeURIComponent(ceoReqId501)}/decide`,
    {
      method: 'POST',
      body: {
        decision: 'APPROVED',
        expectedDraftVersion: 1,
        expectedDraftSha256: c501.json.draftSha256,
        explicitHumanConfirm: true,
        decisionNote: '501개(세전 1,002,000원 · 미확보 1개 가계획) 대표 최종 승인'
      }
    }
  );
  assert.equal(ceoApprove501.status, 200);
  assert.equal(ceoApprove501.json.finalApproved, true);
  assert.equal(ceoApprove501.json.detail.workflowStatus, 'APPROVED');

  const exec501 = await operatorClient.request(
    `/api/drafts/${encodeURIComponent(draftId501)}/execute-erp`,
    {
      method: 'POST',
      body: {
        expectedDraftVersion: 1,
        expectedDraftSha256: c501.json.draftSha256
      }
    }
  );
  assert.equal(exec501.status, 201);
  assert.equal(exec501.json.quoteCreatedCount, 1);
  assert.equal(exec501.json.planCreatedCount, 1);
  assert.equal(exec501.json.inboxCreatedCount, 1);
  assert.equal(exec501.json.productionPlanRecord.targetUnbackedShortageQty, 1);
  assert.equal(exec501.json.productionPlanRecord.tentativePlannedQty, 1);
  assert.equal(exec501.json.productionPlanRecord.planStatus, 'TENTATIVE_PLANNED');

  // 4-B) 530개 대표 반려 케이스: 담당자 상신 후 대표 반려(REJECTED_BY_CEO) 시 사내 반영·발행 원천 차단(0건)
  const c530RejectCase = await anon.request('/api/custom-inquiries', {
    method: 'POST',
    body: {
      scenarioId: 'stock_320',
      requestedQty: 530,
      requestedDeliveryDate: '2026-12-18'
    }
  });
  assert.equal(c530RejectCase.status, 201);
  const draftId530Rej = c530RejectCase.json.draftId;
  const opEsc530Rej = await operatorClient.request(
    `/api/drafts/${encodeURIComponent(draftId530Rej)}/approve`,
    {
      method: 'POST',
      body: {
        expectedDraftVersion: 1,
        expectedDraftSha256: c530RejectCase.json.draftSha256,
        explicitHumanConfirm: true
      }
    }
  );
  assert.equal(opEsc530Rej.status, 200);
  const ceoReqId530Rej = opEsc530Rej.json.ceoRequest.requestId;

  const ceoReject530 = await ceoClient.request(
    `/api/ceo-requests/${encodeURIComponent(ceoReqId530Rej)}/decide`,
    {
      method: 'POST',
      body: {
        decision: 'REJECTED',
        decisionNote: '530개 미확보 30개 납기 조건 고객 재협의 후 재상신 바람'
      }
    }
  );
  assert.equal(ceoReject530.status, 200);
  assert.equal(ceoReject530.json.decision, 'REJECTED');
  assert.equal(ceoReject530.json.detail.workflowStatus, 'REJECTED_BY_CEO');

  for (const [path, payload] of [
    [`/api/drafts/${encodeURIComponent(draftId530Rej)}/execute-erp`, {}],
    [`/api/drafts/${encodeURIComponent(draftId530Rej)}/publish-test-inbox`, {}],
    ['/api/test-inbox/publish', { draftId: draftId530Rej }]
  ]) {
    const pubAfterReject = await ceoClient.request(path, {
      method: 'POST',
      body: payload
    });
    assert.equal(pubAfterReject.status, 422);
    assert.equal(pubAfterReject.json.code, 'DRAFT_REJECTED_BY_CEO');
    assert.equal(pubAfterReject.json.createdCount, 0);
  }

  checks.push({
    checkId: 'boundary_500_vs_501_and_ceo_rejection_verified',
    passed: true,
    detail: `500개=1,000,000원 담당자 전결(${exec500.json.quoteNumber}, 가계획 0건), 501개=1,002,000원 담당자 상신(${ceoReqId501})→미결재 발행차단→대표 승인 후 미확보 1개 가계획(${exec501.json.planNumber}), 530개 대표 반려(${ceoReqId530Rej})→발행 0건 차단 검증`
  });

  // 5) 530개(재고 320 + 12/14 창고입고 180 + 미확보 잔량 30 → 생산 가계획 30)
  //    담당자 상신 → 대표 최종 승인 → 사내 반영·발행 연속 재시도 3회(1,0,0) 및 동시 재시도 → 공개 화면·API 재조회 일관성 검증
  const c530 = await anon.request('/api/custom-inquiries', {
    method: 'POST',
    body: {
      scenarioId: 'stock_320',
      requestedQty: 530,
      requestedDeliveryDate: '2026-12-18'
    }
  });
  assert.equal(c530.status, 201);
  const draftId530 = c530.json.draftId;
  const inquiryId530 = c530.json.inquiry.inquiryId;
  assert.equal(c530.json.draft.quantityBreakdown.currentAvailableAllocatedQty, 320);
  assert.equal(c530.json.draft.quantityBreakdown.scheduledInboundAllocatedQty, 180);
  assert.equal(c530.json.draft.quantityBreakdown.unbackedShortageQty, 30);
  assert.equal(c530.json.draft.pricing.totalSupplyAmountPreTaxKrw, 1060000);
  assert.equal(c530.json.tentativeProductionPreview.targetUnbackedShortageQty, 30);
  assert.equal(c530.json.tentativeProductionPreview.tentativePlannedQty, 30);
  assert.equal(c530.json.tentativeProductionPreview.planStatus, 'TENTATIVE_PLANNED');

  // 1단계: 담당자 검토·상신
  const opEsc530 = await operatorClient.request(
    `/api/drafts/${encodeURIComponent(draftId530)}/approve`,
    {
      method: 'POST',
      body: {
        expectedDraftVersion: 1,
        expectedDraftSha256: c530.json.draftSha256,
        explicitHumanConfirm: true,
        approvalNote: '530개(미확보 30개 가계획 대상) 담당자 검산 상신'
      }
    }
  );
  assert.equal(opEsc530.status, 200);
  assert.equal(opEsc530.json.escalatedToCeo, true);
  const ceoReqId530 = opEsc530.json.ceoRequest.requestId;

  // 기본 공개 화면(미인증)에서 단계별 승인 대기 상태(PENDING_CEO_APPROVAL) 열람 확인
  const publicUiPending = await mountPublicConsoleUi(baseUrl);
  await publicUiPending.context.jumpToLinkedDraft(draftId530);
  assert.ok(
    publicUiPending.document
      .getElementById('stagePipelineBar')
      .textContent.includes('대표 결재 대기')
  );

  // 2단계: 대표 세션에서 최종 승인
  const ceoApp530 = await ceoClient.request(
    `/api/ceo-requests/${encodeURIComponent(ceoReqId530)}/decide`,
    {
      method: 'POST',
      body: {
        decision: 'APPROVED',
        expectedDraftVersion: 1,
        expectedDraftSha256: c530.json.draftSha256,
        explicitHumanConfirm: true,
        decisionNote: '530개 견적 및 미확보 30개 생산 가계획 편성 승인'
      }
    }
  );
  assert.equal(ceoApp530.status, 200);
  assert.equal(ceoApp530.json.finalApproved, true);
  assert.equal(ceoApp530.json.detail.workflowStatus, 'APPROVED');

  // 3단계: 사내 반영·발행 연속 3회 재시도 (1회 신규 + 2회 재시도 → 견적·가계획·수신함 모두 [1, 0, 0] 및 동일 번호)
  const retrySeqResults = [];
  for (let i = 0; i < 3; i += 1) {
    const r = await operatorClient.request(
      `/api/drafts/${encodeURIComponent(draftId530)}/publish-test-inbox`,
      {
        method: 'POST',
        body: {
          expectedDraftVersion: 1,
          expectedDraftSha256: c530.json.draftSha256
        }
      }
    );
    assertZeroSecretsExposed(r.rawText, forbiddenSecretList);
    retrySeqResults.push(r);
  }

  assert.deepEqual(
    retrySeqResults.map(r => r.status),
    [201, 200, 200]
  );
  assert.deepEqual(
    retrySeqResults.map(r => r.json.quoteCreatedCount),
    [1, 0, 0]
  );
  assert.deepEqual(
    retrySeqResults.map(r => r.json.planCreatedCount),
    [1, 0, 0]
  );
  assert.deepEqual(
    retrySeqResults.map(r => r.json.inboxCreatedCount),
    [1, 0, 0]
  );

  const quoteNumber530 = retrySeqResults[0].json.quoteNumber;
  const planNumber530 = retrySeqResults[0].json.planNumber;
  const receiptNumber530 = retrySeqResults[0].json.receiptNumber;
  assert.match(quoteNumber530, /^QT-/);
  assert.match(planNumber530, /^MP-/);
  assert.match(receiptNumber530, /^RCPT-/);

  for (const r of retrySeqResults) {
    assert.equal(r.json.quoteNumber, quoteNumber530);
    assert.equal(r.json.planNumber, planNumber530);
    assert.equal(r.json.receiptNumber, receiptNumber530);
  }

  // 추가 동시 병렬 3회 재시도 시에도 모두 0건 생성 및 동일 번호 반환 확인
  const concRetries530 = await Promise.all(
    Array.from({ length: 3 }, () =>
      ceoClient.request(`/api/drafts/${encodeURIComponent(draftId530)}/execute-erp`, {
        method: 'POST',
        body: {
          expectedDraftVersion: 1,
          expectedDraftSha256: c530.json.draftSha256
        }
      })
    )
  );
  assert.deepEqual(
    concRetries530.map(r => r.json.createdCount),
    [0, 0, 0]
  );
  assert.ok(concRetries530.every(r => r.json.quoteNumber === quoteNumber530 && r.json.planNumber === planNumber530));

  // 4단계: 비인증 기본 공개 화면 및 API에서 견적번호·계획번호·품목/수량/계획일·상태로 재조회 검증
  const quoteLookup = await anon.request(
    `/api/erp/quotes?quoteNumber=${encodeURIComponent(quoteNumber530)}&itemCode=PART-A-CONN&status=CONFIRMED`
  );
  assert.equal(quoteLookup.status, 200);
  assert.equal(quoteLookup.json.quotes.length, 1);
  assert.equal(quoteLookup.json.quotes[0].quoteNumber, quoteNumber530);
  assert.equal(quoteLookup.json.quotes[0].quoteStatus, 'CONFIRMED');
  assert.equal(quoteLookup.json.quotes[0].quantityBreakdown.requestedQty, 530);
  assert.equal(quoteLookup.json.quotes[0].linkedPlanNumber, planNumber530);
  assert.equal(quoteLookup.json.quotes[0].linkedReceiptNumber, receiptNumber530);

  const planLookup = await anon.request(
    `/api/erp/production-plans?planNumber=${encodeURIComponent(planNumber530)}&itemCode=PART-A-CONN&plannedDate=2026-12-16&status=TENTATIVE_PLANNED`
  );
  assert.equal(planLookup.status, 200);
  assert.equal(planLookup.json.plans.length, 1);
  const plan530 = planLookup.json.plans[0];
  assert.equal(plan530.planNumber, planNumber530);
  assert.equal(plan530.quoteNumber, quoteNumber530);
  assert.equal(plan530.requestedQty, 530);
  assert.equal(plan530.currentAvailableAllocatedQty, 320);
  assert.equal(plan530.scheduledInboundAllocatedQty, 180);
  assert.equal(plan530.targetUnbackedShortageQty, 30);
  assert.equal(plan530.tentativePlannedQty, 30);
  assert.equal(plan530.undecidedShortageQty, 0);
  assert.equal(plan530.plannedWorkDateRange, '2026-12-16 ~ 2026-12-17');
  assert.deepEqual(plan530.distinctionGuard.warehouseInboundDates, ['2026-12-14']);
  assert.equal(plan530.distinctionGuard.confirmedCustomerDeliveryDate, null);
  assert.equal(plan530.distinctionGuard.isTentativeProductionPlanOnly, true);

  // 기본 공개 화면(미인증)에서 견적번호·계획번호 열람 동선 확인
  const publicUiAfter = await mountPublicConsoleUi(baseUrl);
  assertZeroSecretsExposed(publicUiAfter.html, forbiddenSecretList);
  publicUiAfter.document.getElementById('erpQuoteLookupInput').value = quoteNumber530;
  await publicUiAfter.context.openErpQuoteFromInput();
  assert.equal(
    publicUiAfter.document.getElementById('openedErpQuoteNumberText').textContent.trim(),
    quoteNumber530
  );
  assert.equal(
    publicUiAfter.document.getElementById('openedQuoteLinkedPlanText').textContent.trim(),
    planNumber530
  );

  publicUiAfter.document.getElementById('erpPlanLookupInput').value = planNumber530;
  await publicUiAfter.context.openErpPlanFromInput();
  assert.equal(
    publicUiAfter.document.getElementById('openedErpPlanNumberText').textContent.trim(),
    planNumber530
  );

  checks.push({
    checkId: 'case_530_ceo_approval_erp_quote_tentative_plan_30_and_3x_idempotency',
    passed: true,
    detail: `530개(재고320+입고180+미확보30) 대표 승인 후 사내 견적(${quoteNumber530})·미확보30 전용 생산가계획(${planNumber530}, 2026-12-16~17)·수신함(${receiptNumber530}) 연속 3회 [1,0,0] 및 공개 화면 재조회 일치`
  });

  // 6) 이전 접수번호 재열람 보존 확인
  const reopenedPreserved = [];
  for (const oldRcptNum of preservedReceiptsToVerify) {
    const r = await anon.request(`/api/test-inbox/receipts/${encodeURIComponent(oldRcptNum)}`);
    assert.equal(r.status, 200, `이전 접수번호(${oldRcptNum})가 그대로 조회되어야 합니다.`);
    assertZeroSecretsExposed(r.rawText, forbiddenSecretList);
    assert.equal(r.json.found, true);
    assert.equal(r.json.receipt.receiptNumber, oldRcptNum);
    reopenedPreserved.push({
      receiptNumber: oldRcptNum,
      draftId: r.json.receipt.draftId,
      requestedQty: r.json.receipt.quantityBreakdown?.requestedQty,
      reopenedOk: true
    });
  }

  // 구조화 보안·결재 감사 로그 누적 확인 (로그인/권한차단/상신/반려/승인/ERP반영/멱등재시도 모두 포함 & 비밀 미노출)
  const secAudits = await anon.request('/api/security-audits');
  assert.equal(secAudits.status, 200);
  assertZeroSecretsExposed(secAudits.rawText, forbiddenSecretList);
  const eventTypes = new Set(secAudits.json.events.map(e => e.eventType));
  for (const reqEv of [
    'UNAUTHENTICATED_ACTION_BLOCKED',
    'DEMO_ROLE_LOGIN_FAILED',
    'DEMO_ROLE_LOGIN_SUCCESS',
    'CLIENT_IDENTITY_OR_ROLE_SPOOF_BLOCKED',
    'OPERATOR_FINAL_APPROVED',
    'OPERATOR_ESCALATED_TO_CEO_INBOX',
    'INSUFFICIENT_ROLE_PERMISSION_BLOCKED',
    'CEO_REJECTED_HIGH_VALUE_QUOTE',
    'CEO_FINAL_APPROVED_HIGH_VALUE_QUOTE',
    'INTERNAL_MCP_ERP_COMMITTED',
    'INTERNAL_MCP_IDEMPOTENT_REPLAY'
  ]) {
    assert.ok(eventTypes.has(reqEv), `구조화 보안 감사 이벤트 누락: ${reqEv}`);
  }

  checks.push({
    checkId: 'structured_security_audit_and_preserved_receipts_verified',
    passed: true,
    detail: `인증·권한차단·결재·반려·내부MCP반영·멱등재시도 전 이벤트 구조화 감사 기록 확인 및 보존 접수번호(${reopenedPreserved.length}건) 재열람 통과`
  });

  return {
    mode: modeLabel,
    baseUrl,
    allPassed: checks.every(c => c.passed),
    customQuotePreservation: {
      missingOrInvalidInputBlockedStatus: 400,
      defaultedTo500: false,
      case275: {
        draftId: c275.json.draftId,
        requestedQty: 275,
        inboundLookupPerformed: false,
        totalSupplyAmountPreTaxKrw: 550000
      },
      case450: {
        draftId: c450.json.draftId,
        requestedQty: 450,
        allocation: { currentStock: 320, warehouseInbound_2026_12_14: 130, unbackedShortage: 0 },
        totalSupplyAmountPreTaxKrw: 900000,
        confirmedCustomerDeliveryDate: null
      }
    },
    boundary500: {
      draftId: draftId500,
      requestedQty: 500,
      serverVerifiedTotalPreTaxKrw: 1000000,
      approvalTier: 'OPERATOR_FINAL',
      quoteNumber: exec500.json.quoteNumber,
      planNumber: exec500.json.planNumber,
      receiptNumber: exec500.json.receiptNumber
    },
    boundary501CeoApproved: {
      draftId: draftId501,
      requestedQty: 501,
      serverVerifiedTotalPreTaxKrw: 1002000,
      approvalTier: 'CEO_APPROVAL_REQUIRED',
      ceoRequestId: ceoReqId501,
      publishBlockedCodeBeforeCeo: 'CEO_APPROVAL_REQUIRED',
      quoteNumber: exec501.json.quoteNumber,
      planNumber: exec501.json.planNumber,
      tentativePlannedQty: exec501.json.productionPlanRecord.tentativePlannedQty,
      receiptNumber: exec501.json.receiptNumber
    },
    case530CeoRejection: {
      draftId: draftId530Rej,
      requestedQty: 530,
      serverVerifiedTotalPreTaxKrw: 1060000,
      ceoRequestId: ceoReqId530Rej,
      finalStatusAfterCeoReject: 'REJECTED_BY_CEO',
      publishBlockedCodeAfterReject: 'DRAFT_REJECTED_BY_CEO',
      publishedCount: 0
    },
    case530TentativePlanAnd3xRetries: {
      inquiryId: inquiryId530,
      draftId: draftId530,
      requestedQty: 530,
      allocation: {
        currentStock: 320,
        warehouseInbound_2026_12_14: 180,
        unbackedShortageToTentativePlan: 30
      },
      serverVerifiedTotalPreTaxKrw: 1060000,
      ceoRequestId: ceoReqId530,
      quoteNumber: quoteNumber530,
      planNumber: planNumber530,
      receiptNumber: receiptNumber530,
      tentativePlanWorkdays: plan530.workdayAllocations,
      plannedWorkDateRange: plan530.plannedWorkDateRange,
      sequential3RetryQuoteCreatedCounts: retrySeqResults.map(r => r.json.quoteCreatedCount),
      sequential3RetryPlanCreatedCounts: retrySeqResults.map(r => r.json.planCreatedCount),
      sequential3RetryInboxCreatedCounts: retrySeqResults.map(r => r.json.inboxCreatedCount),
      concurrent3RetryCreatedCounts: concRetries530.map(r => r.json.createdCount)
    },
    reopenedPreservedReceipts: reopenedPreserved,
    checks
  };
}

const args = parseArgs(process.argv);
const cloudUrl = args.url ? String(args.url).replace(/\/+$/, '') : null;

// [A] 로컬 오프라인 전체 검증 (계획 근거 없음 케이스 + 부분 실패 멱등 복구 + 초안 변경·만료 차단 포함)
let localSummary = null;
{
  const scratchDir = resolve(rootDir, 'var', 'tmp-stage45-local-qa');
  rmSync(scratchDir, { recursive: true, force: true });
  mkdirSync(scratchDir, { recursive: true });

  const localOpCode = `local-op-${randomBytes(12).toString('hex')}`;
  const localCeoCode = `local-ceo-${randomBytes(12).toString('hex')}`;
  const prevOpEnv = process.env.QUOTE_OPS_OPERATOR_PASSCODE;
  const prevCeoEnv = process.env.QUOTE_OPS_CEO_PASSCODE;
  process.env.QUOTE_OPS_OPERATOR_PASSCODE = localOpCode;
  process.env.QUOTE_OPS_CEO_PASSCODE = localCeoCode;

  const wfDbPath = resolve(scratchDir, 'workflow.sqlite');
  const inboxDbPath = resolve(scratchDir, 'inbox.sqlite');
  const refDbPath = resolve(scratchDir, 'ref.sqlite');

  let app = createReviewAppServer({
    storageBackend: 'sqlite',
    workflowDbPath: wfDbPath,
    testInboxDbPath: inboxDbPath,
    referenceDbPath: refDbPath,
    seedInitialDrafts: true
  });
  await app.readyPromise;
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const localBaseUrl = `http://127.0.0.1:${app.server.address().port}`;

  try {
    // 사전 기존 접수번호 1건 생성(로컬에서 이전 접수번호 보존 검증용)
    const opInit = createSessionClient(localBaseUrl);
    await opInit.request('/api/auth/login', {
      method: 'POST',
      body: { role: 'OPERATOR', accessCode: localOpCode }
    });
    const init320 = await opInit.request('/api/drafts/DRAFT-INIT-STOCK_320');
    await opInit.request('/api/drafts/DRAFT-INIT-STOCK_320/approve', {
      method: 'POST',
      body: {
        expectedDraftVersion: init320.json.draftVersion,
        expectedDraftSha256: init320.json.draftSha256,
        explicitHumanConfirm: true
      }
    });
    const pubInit320 = await opInit.request('/api/drafts/DRAFT-INIT-STOCK_320/publish-test-inbox', {
      method: 'POST',
      body: {}
    });
    assert.equal(pubInit320.status, 201);
    const localPreservedReceipt = pubInit320.json.receiptNumber;

    // 작업일/생산능력 근거가 없는 품목(alt_b_relay_250: PART-B-RELAY 미확보 잔량 40개, 875,000원 ≤ 1,000,000원) → UNDECIDED_CONFIRMATION_REQUIRED(미정·확인 필요) 검증
    const createNoCap = await opInit.request('/api/drafts/from-scenario', {
      method: 'POST',
      body: { scenarioId: 'alt_b_relay_250', draftId: 'DRAFT-NO-CAP-BASIS-250' }
    });
    assert.equal(createNoCap.status, 201);
    await opInit.request('/api/drafts/DRAFT-NO-CAP-BASIS-250/approve', {
      method: 'POST',
      body: {
        expectedDraftVersion: 1,
        expectedDraftSha256: createNoCap.json.draftSha256,
        explicitHumanConfirm: true
      }
    });
    const execNoCap = await opInit.request('/api/drafts/DRAFT-NO-CAP-BASIS-250/execute-erp', {
      method: 'POST',
      body: {}
    });
    assert.equal(execNoCap.status, 201);
    assert.equal(
      execNoCap.json.productionPlanRecord.planStatus,
      'UNDECIDED_CONFIRMATION_REQUIRED'
    );
    assert.equal(execNoCap.json.productionPlanRecord.targetUnbackedShortageQty, 40);
    assert.equal(execNoCap.json.productionPlanRecord.tentativePlannedQty, 0);
    assert.equal(execNoCap.json.productionPlanRecord.undecidedShortageQty, 40);
    assert.equal(execNoCap.json.productionPlanRecord.plannedWorkDateRange, null);

    // 공통 Stage 4/5 종단간 시나리오 실행
    localSummary = await runStage45SuiteAgainstServer({
      baseUrl: localBaseUrl,
      modeLabel: 'local_sqlite_and_internal_mcp',
      operatorPasscode: localOpCode,
      ceoPasscode: localCeoCode,
      preservedReceiptsToVerify: [localPreservedReceipt]
    });

    await app.close();
    app = null;

    // 로컬 부분 실패(수신함 기록 직후 크래시) → 재시도 시 중복·고아 없이 멱등 복구 검증
    const crashWf = openApprovalWorkflowStore(wfDbPath, { referenceDbPath: refDbPath });
    const crashInbox = openTestInboxStore(inboxDbPath);
    try {
      const crashDraft = buildQuoteDraftFromScenario({
        scenarioId: 'partial_inbound_50',
        draftId: 'DRAFT-PARTIAL-CRASH-RECOVERY',
        referenceDbPath: refDbPath
      });
      const regCrash = crashWf.registerOrUpdateDraft(crashDraft);
      crashWf.approveDraft({
        draftId: crashDraft.draftId,
        expectedDraftVersion: 1,
        expectedDraftSha256: regCrash.draftSha256,
        approverId: 'OP-KIM-01',
        approverName: '데모 담당자',
        approverRole: 'OPERATOR',
        explicitHumanConfirm: true
      });

      assert.throws(() =>
        crashWf.commitApprovedErpAndInboxBundle({
          inboxStore: crashInbox,
          draftId: crashDraft.draftId,
          simulateCrashBeforeErpCommit: true
        })
      );
      // 크래시 직후: 수신함에는 1건 기록되었으나 ERP 견적대장에는 아직 없더라도, 재시도 시 중복 수신함 생성 없이 ERP 대장·가계획을 완성
      const recovered = crashWf.commitApprovedErpAndInboxBundle({
        inboxStore: crashInbox,
        draftId: crashDraft.draftId
      });
      assert.equal(recovered.published, true);
      assert.equal(recovered.recoveredFromPartialFailure, true);
      assert.equal(recovered.inboxCreatedCount, 0);
      assert.equal(recovered.quoteCreatedCount, 1);
      assert.equal(recovered.planCreatedCount, 1);
      assert.equal(crashInbox.countReceiptsForDraft(crashDraft.draftId), 1);

      const replayAfterRecovery = crashWf.commitApprovedErpAndInboxBundle({
        inboxStore: crashInbox,
        draftId: crashDraft.draftId
      });
      assert.equal(replayAfterRecovery.quoteCreatedCount, 0);
      assert.equal(replayAfterRecovery.planCreatedCount, 0);
      assert.equal(replayAfterRecovery.inboxCreatedCount, 0);
      assert.equal(replayAfterRecovery.quoteNumber, recovered.quoteNumber);
      assert.equal(replayAfterRecovery.planNumber, recovered.planNumber);
      assert.equal(replayAfterRecovery.receiptNumber, recovered.receiptNumber);

      localSummary.noCapacityBasisPlanCheck = {
        draftId: 'DRAFT-NO-CAP-BASIS-250',
        planNumber: execNoCap.json.planNumber,
        planStatus: execNoCap.json.productionPlanRecord.planStatus,
        targetUnbackedShortageQty: 40,
        tentativePlannedQty: 0,
        undecidedShortageQty: 40,
        plannedWorkDateRange: null
      };
      localSummary.partialFailureRecoveryCheck = {
        draftId: crashDraft.draftId,
        recoveredFromPartialFailure: true,
        quoteNumber: recovered.quoteNumber,
        planNumber: recovered.planNumber,
        receiptNumber: recovered.receiptNumber,
        duplicateOrOrphanRecords: 0
      };
    } finally {
      crashWf.close();
      crashInbox.close();
    }
  } finally {
    if (app) await app.close();
    if (prevOpEnv === undefined) delete process.env.QUOTE_OPS_OPERATOR_PASSCODE;
    else process.env.QUOTE_OPS_OPERATOR_PASSCODE = prevOpEnv;
    if (prevCeoEnv === undefined) delete process.env.QUOTE_OPS_CEO_PASSCODE;
    else process.env.QUOTE_OPS_CEO_PASSCODE = prevCeoEnv;
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

// [B] --url 지정 시 동일 Cloud Run 실서버 검증 실행 (Secret Manager에서 메모리 내 시크릿 로드, 절대 출력·저장 금지)
let cloudSummary = null;
if (cloudUrl) {
  const cloudOpPasscode =
    process.env.QUOTE_OPS_CLOUD_OPERATOR_PASSCODE ||
    readSecretFromGcloudInMemory('quote-ops-operator-passcode');
  const cloudCeoPasscode =
    process.env.QUOTE_OPS_CLOUD_CEO_PASSCODE ||
    readSecretFromGcloudInMemory('quote-ops-ceo-passcode');

  cloudSummary = await runStage45SuiteAgainstServer({
    baseUrl: cloudUrl,
    modeLabel: 'cloud_run_firestore_live',
    operatorPasscode: cloudOpPasscode,
    ceoPasscode: cloudCeoPasscode,
    preservedReceiptsToVerify: ['RCPT-20261202-0001-81ECB9', 'RCPT-20261202-0002-2311F4']
  });

  const cloudHealth = await (await fetch(`${cloudUrl}/api/health`)).json();
  cloudSummary.deployedServiceName = cloudHealth.cloudRuntime?.serviceName || 'quote-ops-demo';
  cloudSummary.deployedRevision =
    args.revision || cloudHealth.cloudRuntime?.revisionName || null;
  cloudSummary.firestoreDatabaseId = cloudHealth.cloudRuntime?.firestoreDatabaseId || 'quote-ops-db';

  // 저장 전 비밀·토큰 무유출 최종 검증
  const finalStage45Report = {
    verifiedAt: new Date().toISOString(),
    projectId: process.env.GOOGLE_CLOUD_PROJECT,
    region: 'asia-northeast3',
    serviceName: cloudSummary.deployedServiceName,
    deployedRevision: cloudSummary.deployedRevision,
    publicUrl: cloudUrl,
    additionalGeminiModelCallsUsed: 0,
    companyApprovalPolicy: {
      policyId: 'DEMO-DEFAULT-APPROVAL-POLICY-2026-v1',
      isDemoDefaultPolicy: true,
      operatorFinalMaxAmountPreTaxKrw: 1000000
    },
    securityAndSentinelStatus: {
      agentReadOnlyMcpTools: ['get_inventory', 'get_inbound_schedule', 'get_customer_unit_price'],
      agentHasApprovalOrErpWriteAuthority: false,
      internalExecutionMcpModule: 'src/internal-erp-mcp.mjs',
      internalExecutionMcpTool: 'commit_final_approved_quote_bundle',
      commercialSentinelConnected: false,
      structuredSecurityAuditEnabled: true,
      secretsOrRoleTokensExposedInUiLogsOrReport: false
    },
    localVerification: localSummary,
    cloudRunVerification: cloudSummary,
    reproductionCommandsWithoutSecrets: {
      offlineFullRegressionSuite: 'npm test',
      offlineStage45Only: 'npm run test:stage45',
      localConsoleStart:
        'QUOTE_OPS_OPERATOR_PASSCODE=<비공개코드> QUOTE_OPS_CEO_PASSCODE=<비공개코드> npm run review:serve',
      cloudRunVerificationWithAdcSecretManager: `node scripts/verify-stage45.mjs --url ${cloudUrl}`,
      browserDualRoleDemoGuide:
        '1) 기본 공개 창(미인증)에서 단계별 승인 대기·대표 승인 요청함·사내 견적대장(QT)·생산 가계획(MP) 열람 → 2) 일반 브라우저 창에서 Secret Manager의 quote-ops-operator-passcode로 OPERATOR 로그인 후 검토/전결 또는 상신 → 3) 별도 시크릿 창에서 quote-ops-ceo-passcode로 CEO 로그인 후 대표 승인/반려 및 사내 ERP 반영 실행'
    }
  };

  assertZeroSecretsExposed(finalStage45Report, [cloudOpPasscode, cloudCeoPasscode]);
  const stage45Path = resolve(rootDir, 'var', 'latest-stage45.json');
  writeFileSync(stage45Path, JSON.stringify(finalStage45Report, null, 2));
  console.log(JSON.stringify({ reportPath: stage45Path, ...finalStage45Report }, null, 2));
} else {
  const localOutPath = resolve(rootDir, 'var', 'latest-stage45-local-qa.json');
  const localOnlyReport = {
    verifiedAt: new Date().toISOString(),
    suite: 'stage45-local-erp-and-tiered-approval-qa',
    additionalGeminiModelCallsUsed: 0,
    allChecksPassed: localSummary.allPassed,
    localVerification: localSummary
  };
  assertZeroSecretsExposed(localOnlyReport);
  writeFileSync(localOutPath, JSON.stringify(localOnlyReport, null, 2));
  console.log(JSON.stringify({ outPath: localOutPath, ...localOnlyReport }, null, 2));
}
