import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import {
  assertPublicRunSummarySafe,
  buildPublicAgentRunSummary
} from '../src/agent-run-sanitizer.mjs';
import { buildQuoteDraftFromLiveReport } from '../src/approval-workflow.mjs';
import { createReviewAppServer } from '../src/review-server.mjs';
import { rootDir } from '../src/store.mjs';

function unescapeHtmlEntities(str) {
  return String(str ?? '')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

async function mountUiWithQuery(baseUrl, queryString = '') {
  const res = await fetch(`${baseUrl}/${queryString}`);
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

  const bootCode = scriptMatch[1].replace(
    /loadOverview\(\)\s*;\s*$/,
    'globalThis.__boot = loadOverview();'
  );
  const windowMock = {
    location: {
      href: `${baseUrl}/${queryString}`,
      search: queryString
    },
    history: {
      replaceState() {}
    }
  };

  let jarCookie = '';
  const context = vm.createContext({
    window: windowMock,
    URL,
    URLSearchParams,
    document: documentMock,
    fetch: async (input, init = {}) => {
      const headers = { ...(init.headers || {}) };
      if (jarCookie && !headers.Cookie && !headers.cookie) headers.Cookie = jarCookie;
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

const scratchDir = resolve(rootDir, 'var', 'tmp-agent-trace-qa');
rmSync(scratchDir, { recursive: true, force: true });
mkdirSync(scratchDir, { recursive: true });

const wfDbPath = resolve(scratchDir, 'workflow.sqlite');
const inboxDbPath = resolve(scratchDir, 'inbox.sqlite');
const refDbPath = resolve(scratchDir, 'ref.sqlite');

const TEST_TRACE_OP_PASSCODE = `op-trace-${randomBytes(12).toString('hex')}`;
process.env.QUOTE_OPS_OPERATOR_PASSCODE = TEST_TRACE_OP_PASSCODE;

const checks = [];

// 1) 민감정보(키/토큰/승인토큰/로컬경로/내부추론) 차단 및 마스킹 오프라인 검증
{
  const cleaned = buildPublicAgentRunSummary({
    runId: 'OFFLINE-SANITIZE-01',
    scenarioId: 'stock_600',
    inquiryText:
      '문의 C:\\Users\\demo-user\\secret.json Bearer ya29.a0AfH6SM_fake_token atok_APPR_12345 AIzaSyFakeKey1234567890123456789',
    status: 'FAILED',
    isLiveModel: false,
    startedAt: '2026-12-02T05:30:00.000Z',
    failureReasonKo: '오류 경로 /Users/demo-user/private/key.pem 토큰 ya29.fake123'
  });
  assert.equal(assertPublicRunSummarySafe(cleaned), true);
  const rawStr = JSON.stringify(cleaned);
  assert.ok(!rawStr.includes('ya29.'));
  assert.ok(!rawStr.includes('C:\\Users\\'));
  assert.ok(!rawStr.includes('AIzaSyFakeKey'));
  assert.ok(!rawStr.includes('atok_APPR'));

  const poisoned = structuredClone(cleaned);
  poisoned.leakedThought = '{"thought":true,"secret":"ya29.leak"}';
  assert.throws(() => assertPublicRunSummarySafe(poisoned), /민감 패턴/);

  checks.push({
    checkId: 'zero_secret_token_thought_and_local_path_leak',
    description:
      'OAuth 토큰·API 키·승인 토큰·로컬 경로 마스킹 및 내부 추론(thought) 포함 객체 저장 즉시 차단 확인',
    passed: true
  });
}

// 2) 오프라인 이벤트 재생을 통한 RUNNING 누적 → COMPLETED(600 입고 생략 vs 320 입고 조회) / FAILED 전이 및 UI 초안 연결 동선 검증
const app = createReviewAppServer({
  storageBackend: 'sqlite',
  workflowDbPath: wfDbPath,
  testInboxDbPath: inboxDbPath,
  referenceDbPath: refDbPath,
  seedInitialDrafts: true
});
await app.readyPromise;
await new Promise(r => app.server.listen(0, '127.0.0.1', r));
const { port } = app.server.address();
const baseUrl = `http://127.0.0.1:${port}`;

try {
  // (2-A) 공개 방문자 모델 호출 시도 차단(POST /api/agent-runs -> 405)
  const postRunRes = await fetch(`${baseUrl}/api/agent-runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scenarioId: 'stock_320' })
  });
  assert.equal(postRunRes.status, 405);
  const postRunJson = await postRunRes.json();
  assert.equal(postRunJson.code, 'PUBLIC_MODEL_EXECUTION_FORBIDDEN');

  checks.push({
    checkId: 'public_visitor_model_invocation_blocked',
    description: '공개 HTTP를 통한 에이전트/유료 모델 실행 요청(POST /api/agent-runs)이 405로 원천 차단됨',
    passed: true
  });

  // (2-B) 기존 보존 로그(모델 재호출 0회)로 600 vs 320 진행 중(RUNNING) -> 완료 기록(COMPLETED) 전이 검증
  const raw600 = JSON.parse(
    readFileSync(resolve(rootDir, 'var', 'team-vertex-20261202-101134-753864', 'raw-run.json'), 'utf8')
  );
  const rep600 = JSON.parse(
    readFileSync(resolve(rootDir, 'var', 'team-vertex-20261202-101134-753864', 'report.json'), 'utf8')
  );
  const raw320 = JSON.parse(
    readFileSync(
      resolve(rootDir, 'var', 'team-vertex-20261201-230447-25c975-quote', 'raw-run.json'),
      'utf8'
    )
  );
  const rep320 = JSON.parse(
    readFileSync(
      resolve(rootDir, 'var', 'team-vertex-20261201-230447-25c975-quote', 'report.json'),
      'utf8'
    )
  );

  // RUNNING 중간 단계 저장 확인
  const running320 = buildPublicAgentRunSummary({
    runId: 'OFFLINE-RUN-320',
    scenarioId: 'stock_320',
    inquiryText: raw320.cases[0].inquiryText,
    status: 'RUNNING',
    isLiveModel: false,
    startedAt: '2026-12-02T05:31:00.000Z',
    events: raw320.cases[0].events.slice(0, 5)
  });
  app.agentRunStore.saveAgentRunSummary(running320);

  const midRes = await fetch(`${baseUrl}/api/agent-runs/OFFLINE-RUN-320`);
  assert.equal(midRes.status, 200);
  const midJson = await midRes.json();
  assert.equal(midJson.run.status, 'RUNNING');
  assert.equal(midJson.run.isStoredHistoricalRecord, false);
  assert.ok(midJson.run.steps.length >= 2);

  // COMPLETED 완료 전환 + 승인 대기 초안 등록 (600 & 320)
  const draft600 = buildQuoteDraftFromLiveReport({
    reportPath: resolve(rootDir, 'var', 'team-vertex-20261202-101134-753864', 'report.json'),
    draftId: 'DRAFT-LIVE-OFFLINE-RUN-600',
    referenceDbPath: refDbPath
  });
  app.workflowStore.registerOrUpdateDraft(draft600);
  const completed600 = buildPublicAgentRunSummary({
    runId: 'OFFLINE-RUN-600',
    scenarioId: 'stock_600',
    inquiryText: raw600.cases[0].inquiryText,
    status: 'COMPLETED',
    isLiveModel: false,
    startedAt: '2026-12-02T05:30:00.000Z',
    completedAt: '2026-12-02T05:30:20.000Z',
    events: raw600.cases[0].events,
    modelCallCount: raw600.cases[0].modelCalls.length,
    gradedCase: rep600.cases[0],
    linkedDraftId: draft600.draftId
  });
  app.agentRunStore.saveAgentRunSummary(completed600);

  const draft320 = buildQuoteDraftFromLiveReport({
    reportPath: resolve(rootDir, 'var', 'team-vertex-20261201-230447-25c975-quote', 'report.json'),
    draftId: 'DRAFT-LIVE-OFFLINE-RUN-320',
    referenceDbPath: refDbPath
  });
  app.workflowStore.registerOrUpdateDraft(draft320);
  const completed320 = buildPublicAgentRunSummary({
    runId: 'OFFLINE-RUN-320',
    scenarioId: 'stock_320',
    inquiryText: raw320.cases[0].inquiryText,
    status: 'COMPLETED',
    isLiveModel: false,
    startedAt: '2026-12-02T05:31:00.000Z',
    completedAt: '2026-12-02T05:31:25.000Z',
    events: raw320.cases[0].events,
    modelCallCount: raw320.cases[0].modelCalls.length,
    gradedCase: rep320.cases[0],
    linkedDraftId: draft320.draftId
  });
  app.agentRunStore.saveAgentRunSummary(completed320);

  // FAILED 기록 확인
  const failedRun = buildPublicAgentRunSummary({
    runId: 'OFFLINE-RUN-FAIL',
    scenarioId: 'stock_320',
    inquiryText: raw320.cases[0].inquiryText,
    status: 'FAILED',
    isLiveModel: false,
    startedAt: '2026-12-02T05:32:00.000Z',
    completedAt: '2026-12-02T05:32:10.000Z',
    events: [],
    failureReasonKo: '모델 호출 상한 도달로 안전 중단됨'
  });
  app.agentRunStore.saveAgentRunSummary(failedRun);

  const get600 = await (await fetch(`${baseUrl}/api/agent-runs/OFFLINE-RUN-600`)).json();
  const get320 = await (await fetch(`${baseUrl}/api/agent-runs/OFFLINE-RUN-320`)).json();
  const getFail = await (await fetch(`${baseUrl}/api/agent-runs/OFFLINE-RUN-FAIL`)).json();

  assert.equal(get600.run.status, 'COMPLETED');
  assert.equal(get600.run.statusLabelKo, '저장된 완료 기록');
  assert.equal(get600.run.isStoredHistoricalRecord, true);
  assert.equal(get600.run.decisionSummary.inboundLookupPerformed, false);
  assert.ok(!get600.run.mcpCalls.some(m => m.toolName === 'get_inbound_schedule'));

  assert.equal(get320.run.status, 'COMPLETED');
  assert.equal(get320.run.statusLabelKo, '저장된 완료 기록');
  assert.equal(get320.run.decisionSummary.inboundLookupPerformed, true);
  const inbCall320 = get320.run.mcpCalls.find(m => m.toolName === 'get_inbound_schedule');
  assert.ok(inbCall320);
  assert.ok(inbCall320.resultSummaryKo.includes('2026-12-14'));
  assert.ok(inbCall320.resultSummaryKo.includes('180개'));
  assert.ok(inbCall320.resultSummaryKo.includes('미확정'));

  assert.equal(getFail.run.status, 'FAILED');
  assert.equal(getFail.run.statusLabelKo, '실행 실패 기록');

  checks.push({
    checkId: 'running_to_completed_and_failed_600_vs_320_verified',
    description:
      '실행 중(RUNNING) 누적 표시 → 완료 기록(COMPLETED: 600 입고 조회 생략 / 320 입고 일정 180개·2026-12-14·납품 미확정) 및 실패 기록(FAILED) 구분 검증',
    passed: true
  });

  // (2-C) 실제 UI(public/index.html)에서 ?runId=OFFLINE-RUN-320 열람 및 승인할 초안으로 이동 동선 검증
  const ui = await mountUiWithQuery(baseUrl, '?runId=OFFLINE-RUN-320');
  assert.equal(ui.document.getElementById('observedRunIdText').textContent, 'OFFLINE-RUN-320');
  assert.equal(ui.document.getElementById('agentRunStatusBadge').textContent, '저장된 완료 기록');
  assert.ok(
    ui.document.getElementById('observedInboundDecisionText').textContent.includes('get_inbound_schedule')
  );

  // [승인할 견적 초안으로 이동] 클릭 동작 실행 -> 해당 초안 선택 및 승인 가능 확인
  await ui.context.jumpToLinkedDraft('DRAFT-LIVE-OFFLINE-RUN-320');
  assert.ok(
    ui.document.getElementById('detailPane').textContent.includes('DRAFT-LIVE-OFFLINE-RUN-320')
  );
  ui.document.getElementById('demoLoginRoleSelect').value = 'OPERATOR';
  ui.document.getElementById('demoAccessCodeInput').value = TEST_TRACE_OP_PASSCODE;
  await ui.context.submitDemoLogin();
  await ui.context.submitApproval();
  assert.ok(ui.document.getElementById('detailPane').textContent.includes('상태: APPROVED'));

  checks.push({
    checkId: 'viewer_link_to_approval_draft_journey_verified',
    description:
      '관람객 링크(?runId=...) 진입 시 한국어 행동 관찰·완료 기록 배지가 표시되고 [승인할 견적 초안으로 이동]을 통해 승인 흐름까지 연결됨',
    passed: true
  });
} finally {
  await app.close();
}

const report = {
  verifiedAt: new Date().toISOString(),
  suite: 'agent-run-trace-offline-qa',
  liveModelCallsUsed: 0,
  allChecksPassed: true,
  checksCount: checks.length,
  checks
};
const outPath = resolve(rootDir, 'var', 'latest-agent-trace-offline-qa.json');
writeFileSync(outPath, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ outPath, ...report }, null, 2));
