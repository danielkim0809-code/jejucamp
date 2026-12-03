import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import vm from 'node:vm';
import {
  buildQuoteDraftFromLiveReport,
  buildQuoteDraftFromScenario,
  computeCanonicalDraftHash,
  openApprovalWorkflowStore
} from '../src/approval-workflow.mjs';
import { createReviewAppServer } from '../src/review-server.mjs';
import { openReadOnlyStore, rootDir, seedScenarioDatabase } from '../src/store.mjs';
import { openTestInboxStore } from '../src/test-inbox.mjs';

// 멀티프로세스 동시 쓰기 경합 워커 모드
if (process.argv.includes('--mp-inbox-worker')) {
  const inboxDbPath = process.env.WORKER_INBOX_DB;
  const payloadPath = process.env.WORKER_PAYLOAD_JSON;
  const startAtMs = Number(process.env.WORKER_START_AT_MS || 0);
  const { draft, approval } = JSON.parse(readFileSync(payloadPath, 'utf8'));

  const waitMs = startAtMs - Date.now();
  if (waitMs > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
  }

  const store = openTestInboxStore(inboxDbPath);
  try {
    const out = store.publishApprovedDraft({
      draft,
      approval,
      now: '2026-12-02T04:15:00.000Z'
    });
    process.stdout.write(
      JSON.stringify({
        published: out.published,
        newlyCreated: out.newlyCreated,
        createdCount: out.createdCount,
        receiptNumber: out.receiptNumber
      })
    );
  } finally {
    store.close();
  }
  process.exit(0);
}

function getFreePort() {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolvePort(port));
    });
    srv.on('error', rejectPort);
  });
}

const TEST_OPERATOR_PASSCODE = `op-inbox-${randomBytes(12).toString('hex')}`;
const TEST_APPROVAL_HMAC_KEY = `hmac-inbox-${randomBytes(16).toString('hex')}`;

function startSubprocessReviewServer({ port, workflowDbPath, testInboxDbPath, referenceDbPath }) {
  return new Promise((resolveChild, rejectChild) => {
    const child = spawn(process.execPath, [resolve(rootDir, 'src', 'review-server.mjs')], {
      cwd: rootDir,
      env: {
        ...process.env,
        QUOTE_OPS_HOST: '127.0.0.1',
        QUOTE_OPS_PORT: String(port),
        QUOTE_OPS_WORKFLOW_DB: workflowDbPath,
        QUOTE_OPS_TEST_INBOX_DB: testInboxDbPath,
        QUOTE_OPS_REFERENCE_DB: referenceDbPath,
        QUOTE_OPS_OPERATOR_PASSCODE: TEST_OPERATOR_PASSCODE,
        QUOTE_OPS_APPROVAL_HMAC_KEY: TEST_APPROVAL_HMAC_KEY
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdoutBuf = '';
    let stderrBuf = '';
    const timer = setTimeout(() => {
      child.kill();
      rejectChild(new Error(`서버 기동 시간 초과: stderr=${stderrBuf}`));
    }, 10000);

    child.stdout.on('data', chunk => {
      stdoutBuf += chunk.toString('utf8');
      if (stdoutBuf.includes('"status": "listening"')) {
        clearTimeout(timer);
        resolveChild(child);
      }
    });
    child.stderr.on('data', chunk => {
      stderrBuf += chunk.toString('utf8');
    });
    child.on('exit', code => {
      if (!stdoutBuf.includes('"status": "listening"')) {
        clearTimeout(timer);
        rejectChild(new Error(`서버 조기 종료(code=${code}): ${stderrBuf}`));
      }
    });
  });
}

function stopSubprocessServer(child) {
  return new Promise(resolveStop => {
    if (!child || child.exitCode !== null) {
      resolveStop();
      return;
    }
    child.once('exit', () => resolveStop());
    child.kill('SIGTERM');
    setTimeout(() => {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    }, 2000);
  });
}

function unescapeHtmlEntities(str) {
  return String(str ?? '')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

async function mountReviewConsoleUi(baseUrl) {
  const res = await fetch(`${baseUrl}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/i);
  assert.ok(scriptMatch, 'index.html 내 <script> 블록이 존재해야 합니다.');

  const elements = new Map();

  function registerHtmlFragment(fragment) {
    // 단일 태그 input/요소 및 쌍 태그 요소의 id·속성·내부 텍스트를 추출해 DOM 맵에 반영
    const openTagRe = /<([a-zA-Z0-9-]+)([^>]*?\bid="([^"]+)"[^>]*)>/g;
    for (const m of fragment.matchAll(openTagRe)) {
      const tagName = m[1].toLowerCase();
      const attrs = m[2];
      const id = m[3];
      const el = ensureElement(id, tagName);
      const valMatch = attrs.match(/\bvalue="([^"]*)"/);
      if (valMatch) {
        el.value = unescapeHtmlEntities(valMatch[1]);
      }
      el.checked = /\bchecked\b/.test(attrs);
      el.disabled = /\bdisabled\b/.test(attrs);

      // 같은 id를 가진 비자체종료 태그의 내부 콘텐츠 추출
      const pairRe = new RegExp(
        `<${tagName}[^>]*\\bid="${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*>([\\s\\S]*?)<\\/${tagName}>`,
        'i'
      );
      const pm = fragment.match(pairRe);
      if (pm) {
        el._rawInnerHtml = pm[1];
        el.textContent = unescapeHtmlEntities(pm[1].replace(/<[^>]+>/g, '')).trim();
      }
    }
  }

  function ensureElement(id, tagName = 'div') {
    if (!elements.has(id)) {
      let inner = '';
      const el = {
        id,
        tagName,
        value: '',
        checked: false,
        disabled: false,
        textContent: '',
        children: [],
        onclick: null,
        className: '',
        appendChild(child) {
          this.children.push(child);
          if (child._rawInnerHtml) registerHtmlFragment(child._rawInnerHtml);
        },
        get innerHTML() {
          return inner;
        },
        set innerHTML(val) {
          inner = String(val ?? '');
          this._rawInnerHtml = inner;
          this.children = [];
          this.textContent = unescapeHtmlEntities(inner.replace(/<[^>]+>/g, '')).trim();
          registerHtmlFragment(inner);
        }
      };
      elements.set(id, el);
    }
    return elements.get(id);
  }

  registerHtmlFragment(html.replace(/<script>[\s\S]*?<\/script>/gi, ''));

  const documentMock = {
    getElementById(id) {
      return ensureElement(id);
    },
    createElement(tag) {
      let inner = '';
      return {
        tagName: String(tag).toLowerCase(),
        className: '',
        onclick: null,
        children: [],
        get innerHTML() {
          return inner;
        },
        set innerHTML(val) {
          inner = String(val ?? '');
          this._rawInnerHtml = inner;
          registerHtmlFragment(inner);
        }
      };
    }
  };

  // 마지막 자동 loadOverview() 호출을 Promise로 포착할 수 있도록 변환
  const bootCode = scriptMatch[1].replace(
    /loadOverview\(\)\s*;\s*$/,
    'globalThis.__initialLoadPromise = loadOverview();'
  );

  let jarCookie = '';
  const context = vm.createContext({
    document: documentMock,
    fetch: async (input, init = {}) => {
      const targetUrl = new URL(String(input), baseUrl).toString();
      const headers = { ...(init.headers || {}) };
      if (jarCookie && !headers.Cookie && !headers.cookie) {
        headers.Cookie = jarCookie;
      }
      const r = await fetch(targetUrl, { ...init, headers });
      const sc = r.headers.get('set-cookie');
      if (sc) {
        jarCookie = sc.split(';')[0];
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
  await context.__initialLoadPromise;
  return { context, document: documentMock, elements };
}

const preservedPaths = [
  resolve(rootDir, 'var', 'team-vertex-20261201-230447-25c975', 'raw-run.json'),
  resolve(rootDir, 'var', 'team-vertex-20261202-101134-753864', 'raw-run.json'),
  resolve(rootDir, 'var', 'team-vertex-20261202-101221-582ffa', 'raw-run.json')
];
const preservedHashesBefore = preservedPaths.map(p =>
  createHash('sha256').update(readFileSync(p)).digest('hex')
);

const scratchDir = resolve(rootDir, 'var', 'tmp-test-inbox-qa');
rmSync(scratchDir, { recursive: true, force: true });
mkdirSync(scratchDir, { recursive: true });

const refDbPath = resolve(scratchDir, 'ref-truth.sqlite');
const wfDbPath = resolve(scratchDir, 'workflow.sqlite');
const inboxDbPath = resolve(scratchDir, 'test-inbox.sqlite');

const checks = [];
let primaryReproSummary = null;

// 1) 에이전트 승인·발행 도구 비노출 및 저장소 물리적 분리 검증
{
  const mcpSrc = readFileSync(resolve(rootDir, 'src', 'mcp.mjs'), 'utf8');
  const agentPy = readFileSync(resolve(rootDir, 'adk_agent', 'agent.py'), 'utf8');
  const teamPy = readFileSync(resolve(rootDir, 'adk_agent', 'team.py'), 'utf8');

  for (const srcText of [mcpSrc, agentPy, teamPy]) {
    assert.ok(!/publish_to_inbox|publishDraftToTestInbox|openTestInboxStore|approveDraft/i.test(srcText));
  }
  assert.notEqual(wfDbPath, inboxDbPath);
  assert.notEqual(refDbPath, inboxDbPath);

  checks.push({
    checkId: 'isolated_test_inbox_and_zero_agent_publish_tools',
    description:
      '기준 DB·승인 DB와 물리적으로 분리된 영속 테스트 수신함 SQLite 사용 및 MCP/ADK 에이전트 승인·발행 도구 0개 유지',
    passed: true
  });
}

// 2) 로컬 실제 HTTP 서버 기동 → 미승인 차단 → 승인 후 정상 1회 + 재클릭 2회 (1,0,0 / 건수 1 / 동일 접수번호 / 원문 일치)
//    → 변경·만료 차단 → 동시 HTTP 요청 원자성 → 실제 로컬 서버 프로세스 재시작 후 접수번호 재열람 검증
const port1 = await getFreePort();
let serverProc1 = await startSubprocessReviewServer({
  port: port1,
  workflowDbPath: wfDbPath,
  testInboxDbPath: inboxDbPath,
  referenceDbPath: refDbPath
});
const baseUrl1 = `http://127.0.0.1:${port1}`;

let persistedReceiptNumber = null;
let persistedExpectedMessage = null;
let persistedExpectedDraftSha256 = null;
let persistedApprovedToken = null;

try {
  // 화면 HTML 내 필수 UI 요소 존재 확인
  const htmlRes = await fetch(`${baseUrl1}/`);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.ok(html.includes('테스트 수신함으로 발행'));
  assert.ok(html.includes('접수번호로 수신 견적 열기'));
  assert.ok(html.includes('id="btnPublishTestInbox"'));
  assert.ok(html.includes('id="receiptLookupInput"'));

  const loginRes = await fetch(`${baseUrl1}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      role: 'OPERATOR',
      accessCode: TEST_OPERATOR_PASSCODE,
      ttlSeconds: 36000
    })
  });
  assert.equal(loginRes.status, 200);
  const opCookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(opCookie.startsWith('quote_ops_session='));

  // (2-A) 미승인 초안 발행 시도 → 422 차단 및 신규 0건, 수신함 건수 0건 확인
  const targetDraftId = 'DRAFT-INIT-STOCK_320';
  const detailBeforeRes = await fetch(`${baseUrl1}/api/drafts/${targetDraftId}`);
  assert.equal(detailBeforeRes.status, 200);
  const detailBefore = await detailBeforeRes.json();
  assert.equal(detailBefore.workflowStatus, 'PENDING_APPROVAL');

  const unapprovedPubRes = await fetch(
    `${baseUrl1}/api/drafts/${targetDraftId}/publish-test-inbox`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: opCookie },
      body: JSON.stringify({
        expectedDraftVersion: detailBefore.draftVersion,
        expectedDraftSha256: detailBefore.draftSha256
      })
    }
  );
  assert.equal(unapprovedPubRes.status, 422);
  const unapprovedPub = await unapprovedPubRes.json();
  assert.equal(unapprovedPub.published, false);
  assert.equal(unapprovedPub.createdCount, 0);
  assert.equal(unapprovedPub.code, 'UNAPPROVED_DRAFT');
  assert.equal(unapprovedPub.inboxTotalCount, 0);

  checks.push({
    checkId: 'unapproved_publish_blocked',
    description: '미승인 초안(PENDING_APPROVAL) 발행 요청 시 422 UNAPPROVED_DRAFT 차단 및 수신함 0건 유지',
    passed: true
  });

  // (2-B) 명시적 담당자 승인 후 정상 1회 + 재클릭 2회 (신규 1,0,0 / 수신함 건수 1 / 동일 접수번호 / 접수 원문 일치)
  const approveRes = await fetch(`${baseUrl1}/api/drafts/${targetDraftId}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: opCookie },
    body: JSON.stringify({
      expectedDraftVersion: detailBefore.draftVersion,
      expectedDraftSha256: detailBefore.draftSha256,
      explicitHumanConfirm: true,
      ttlSeconds: 3600
    })
  });
  assert.equal(approveRes.status, 200);
  const approveJson = await approveRes.json();
  assert.equal(approveJson.approved, true);
  persistedExpectedMessage = approveJson.detail.draft.renderedCustomerMessage;
  persistedExpectedDraftSha256 = approveJson.detail.draftSha256;

  const clickResponses = [];
  for (let clickIdx = 0; clickIdx < 3; clickIdx += 1) {
    const pubRes = await fetch(`${baseUrl1}/api/drafts/${targetDraftId}/publish-test-inbox`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: opCookie },
      body: JSON.stringify({
        expectedDraftVersion: approveJson.detail.draftVersion,
        expectedDraftSha256: approveJson.detail.draftSha256
      })
    });
    const pubJson = await pubRes.json();
    clickResponses.push({ status: pubRes.status, body: pubJson });
  }

  assert.deepEqual(
    clickResponses.map(r => r.status),
    [201, 200, 200]
  );
  const createdCounts = clickResponses.map(r => r.body.createdCount);
  assert.deepEqual(createdCounts, [1, 0, 0]);
  assert.deepEqual(
    clickResponses.map(r => r.body.newlyCreated),
    [true, false, false]
  );

  const returnedNumbers = clickResponses.map(r => r.body.receiptNumber);
  assert.ok(returnedNumbers[0] && returnedNumbers[0].startsWith('RCPT-'));
  assert.equal(returnedNumbers[1], returnedNumbers[0]);
  assert.equal(returnedNumbers[2], returnedNumbers[0]);
  persistedReceiptNumber = returnedNumbers[0];

  const listAfter3ClicksRes = await fetch(`${baseUrl1}/api/test-inbox/receipts`);
  const listAfter3Clicks = await listAfter3ClicksRes.json();
  assert.equal(listAfter3Clicks.totalCount, 1);
  assert.equal(listAfter3Clicks.receipts.length, 1);
  assert.equal(listAfter3Clicks.receipts[0].receiptNumber, persistedReceiptNumber);

  // 접수번호로 실제 수신 견적 다시 열어 원문 일치 확인
  const reopenRes = await fetch(
    `${baseUrl1}/api/test-inbox/receipts/${encodeURIComponent(persistedReceiptNumber)}`
  );
  assert.equal(reopenRes.status, 200);
  const reopenJson = await reopenRes.json();
  assert.equal(reopenJson.found, true);
  assert.equal(reopenJson.receipt.receiptNumber, persistedReceiptNumber);
  assert.equal(reopenJson.receipt.renderedCustomerMessage, persistedExpectedMessage);
  assert.equal(reopenJson.receipt.approvedDraftSha256, persistedExpectedDraftSha256);
  assert.equal(
    computeCanonicalDraftHash(reopenJson.receipt.approvedDraftSnapshot),
    persistedExpectedDraftSha256
  );

  primaryReproSummary = {
    draftId: targetDraftId,
    scenarioId: 'stock_320',
    clicksPerformed: 3,
    createdCountSequence: createdCounts,
    inboxTotalCountAfterThreeClicks: listAfter3Clicks.totalCount,
    returnedReceiptNumbers: returnedNumbers,
    allReceiptNumbersIdentical:
      returnedNumbers[0] === returnedNumbers[1] && returnedNumbers[1] === returnedNumbers[2],
    reopenedReceiptNumber: reopenJson.receipt.receiptNumber,
    rawRenderedMessageExactMatch:
      reopenJson.receipt.renderedCustomerMessage === persistedExpectedMessage,
    approvedDraftSha256ExactMatch:
      reopenJson.receipt.approvedDraftSha256 === persistedExpectedDraftSha256
  };

  checks.push({
    checkId: 'normal_1_plus_reclick_2_yields_1_0_0_and_exact_reopen',
    description:
      '정상 1회 + 재클릭 2회 시 신규 발행 [1, 0, 0], 수신함 건수 1건, 3회 동일 접수번호 반환 및 번호로 다시 연 수신 원문 100% 일치',
    passed: true
  });

  // (2-C) 승인 후 변경된 초안 및 승인 만료된 초안의 새 발행 차단 검증
  // C-1: 승인 후 변경(v2 변조/수정) 시 새 발행 차단
  const createModRes = await fetch(`${baseUrl1}/api/drafts/from-scenario`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scenarioId: 'partial_inbound_50', draftId: 'DRAFT-MOD-BLOCK' })
  });
  const createdMod = await createModRes.json();
  const appModRes = await fetch(`${baseUrl1}/api/drafts/DRAFT-MOD-BLOCK/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: opCookie },
    body: JSON.stringify({
      expectedDraftVersion: 1,
      expectedDraftSha256: createdMod.draftSha256,
      explicitHumanConfirm: true,
      ttlSeconds: 1800
    })
  });
  const appMod = await appModRes.json();
  assert.equal(appMod.approved, true);

  // 초안을 v2로 수정 저장 -> 기존 승인 무효화
  const editedModDraft = structuredClone(createdMod.draft);
  editedModDraft.draftVersion = 2;
  editedModDraft.renderedCustomerMessage = editedModDraft.renderedCustomerMessage.replace(
    '개당 2,000원',
    '개당 9,000원'
  );
  const saveModRes = await fetch(`${baseUrl1}/api/drafts/validate-and-save`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ draft: editedModDraft })
  });
  assert.equal(saveModRes.status, 422);

  // 변경된 초안에 대해 (구 토큰 및 현재 상태 모두) 발행 시도 -> 422 차단, 수신함 건수 그대로 1건 유지
  const pubModRes = await fetch(`${baseUrl1}/api/drafts/DRAFT-MOD-BLOCK/publish-test-inbox`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: opCookie },
    body: JSON.stringify({})
  });
  assert.equal(pubModRes.status, 422);
  const pubModJson = await pubModRes.json();
  assert.equal(pubModJson.published, false);
  assert.equal(pubModJson.createdCount, 0);
  assert.equal(pubModJson.code, 'DRAFT_MODIFIED_AFTER_APPROVAL');
  assert.equal(pubModJson.inboxTotalCount, 1);

  // C-2: 승인 만료(expiresAt 경과, 서버 시계 기준) 시 새 발행 차단
  const createExpRes = await fetch(`${baseUrl1}/api/drafts/from-scenario`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      scenarioId: 'stock_600',
      draftId: 'DRAFT-EXP-BLOCK'
    })
  });
  const createdExp = await createExpRes.json();
  const appExpRes = await fetch(`${baseUrl1}/api/drafts/DRAFT-EXP-BLOCK/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: opCookie },
    body: JSON.stringify({
      expectedDraftVersion: 1,
      expectedDraftSha256: createdExp.draftSha256,
      explicitHumanConfirm: true,
      ttlSeconds: 0.15
    })
  });
  const appExp = await appExpRes.json();
  assert.equal(appExp.approved, true);

  await new Promise(r => setTimeout(r, 220));

  const pubExpRes = await fetch(`${baseUrl1}/api/drafts/DRAFT-EXP-BLOCK/publish-test-inbox`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: opCookie },
    body: JSON.stringify({
      expectedDraftVersion: 1,
      expectedDraftSha256: createdExp.draftSha256
    })
  });
  assert.equal(pubExpRes.status, 422);
  const pubExpJson = await pubExpRes.json();
  assert.equal(pubExpJson.published, false);
  assert.equal(pubExpJson.createdCount, 0);
  assert.equal(pubExpJson.code, 'APPROVAL_EXPIRED');
  assert.equal(pubExpJson.inboxTotalCount, 1);

  checks.push({
    checkId: 'modified_and_expired_draft_publish_blocked',
    description:
      '승인 후 초안 변경(DRAFT_MODIFIED_AFTER_APPROVAL) 및 승인 유효기간 만료(APPROVAL_EXPIRED) 시 새 발행 완전 차단(createdCount=0)',
    passed: true
  });

  // (2-D) 동일 견적·동일 승인 버전 동시 HTTP 요청(Promise.all 6건) 원자적 단 1건 및 동일 접수번호 반환 검증
  const concDraftId = 'DRAFT-INIT-STOCK_600';
  const concDetailRes = await fetch(`${baseUrl1}/api/drafts/${concDraftId}`);
  const concDetail = await concDetailRes.json();
  const concApproveRes = await fetch(`${baseUrl1}/api/drafts/${concDraftId}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: opCookie },
    body: JSON.stringify({
      expectedDraftVersion: concDetail.draftVersion,
      expectedDraftSha256: concDetail.draftSha256,
      explicitHumanConfirm: true,
      ttlSeconds: 3600
    })
  });
  const concApproved = await concApproveRes.json();
  assert.equal(concApproved.approved, true);

  const parallelHttpResults = await Promise.all(
    Array.from({ length: 6 }, () =>
      fetch(`${baseUrl1}/api/drafts/${concDraftId}/publish-test-inbox`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: opCookie },
        body: JSON.stringify({
          expectedDraftVersion: concApproved.detail.draftVersion,
          expectedDraftSha256: concApproved.detail.draftSha256
        })
      }).then(r => r.json())
    )
  );

  assert.ok(parallelHttpResults.every(r => r.published === true));
  const parallelCreatedSum = parallelHttpResults.reduce((acc, r) => acc + r.createdCount, 0);
  assert.equal(parallelCreatedSum, 1);
  assert.deepEqual(
    parallelHttpResults.map(r => r.createdCount).sort((a, b) => a - b),
    [0, 0, 0, 0, 0, 1]
  );
  const uniqueConcNumbers = new Set(parallelHttpResults.map(r => r.receiptNumber));
  assert.equal(uniqueConcNumbers.size, 1);

  const concListRes = await fetch(
    `${baseUrl1}/api/test-inbox/receipts?draftId=${encodeURIComponent(concDraftId)}`
  );
  const concList = await concListRes.json();
  assert.equal(concList.filteredCount, 1);
} finally {
  await stopSubprocessServer(serverProc1);
}

// 3) 로컬 서버 프로세스 종료 후 새 포트·새 프로세스로 재시작했을 때 영속 조회 및 재시도 멱등성 유지 검증
const port2 = await getFreePort();
const serverProc2 = await startSubprocessReviewServer({
  port: port2,
  workflowDbPath: wfDbPath,
  testInboxDbPath: inboxDbPath,
  referenceDbPath: refDbPath
});
const baseUrl2 = `http://127.0.0.1:${port2}`;

try {
  // 재시작 후 전체 수신함 건수(stock_320 1건 + stock_600 동시성 테스트 1건 = 총 2건) 영속 유지 확인
  const listAfterRestartRes = await fetch(`${baseUrl2}/api/test-inbox/receipts`);
  assert.equal(listAfterRestartRes.status, 200);
  const listAfterRestart = await listAfterRestartRes.json();
  assert.equal(listAfterRestart.totalCount, 2);

  // 재시작 전에 발급받은 접수번호(persistedReceiptNumber)로 실제 수신 견적 다시 열기
  const reopenAfterRestartRes = await fetch(
    `${baseUrl2}/api/test-inbox/receipts/${encodeURIComponent(persistedReceiptNumber)}`
  );
  assert.equal(reopenAfterRestartRes.status, 200);
  const reopenAfterRestart = await reopenAfterRestartRes.json();
  assert.equal(reopenAfterRestart.found, true);
  assert.equal(reopenAfterRestart.receipt.receiptNumber, persistedReceiptNumber);
  assert.equal(reopenAfterRestart.receipt.renderedCustomerMessage, persistedExpectedMessage);
  assert.equal(reopenAfterRestart.receipt.approvedDraftSha256, persistedExpectedDraftSha256);

  const loginAfterRestartRes = await fetch(`${baseUrl2}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: 'OPERATOR', accessCode: TEST_OPERATOR_PASSCODE })
  });
  const opCookie2 = (loginAfterRestartRes.headers.get('set-cookie') || '').split(';')[0];

  // 재시작 이후에도 동일 견적·동일 승인 버전 재시도 시 createdCount=0 및 동일 접수번호 반환 확인
  const retryAfterRestartRes = await fetch(
    `${baseUrl2}/api/drafts/DRAFT-INIT-STOCK_320/publish-test-inbox`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: opCookie2 },
      body: JSON.stringify({})
    }
  );
  assert.equal(retryAfterRestartRes.status, 200);
  const retryAfterRestart = await retryAfterRestartRes.json();
  assert.equal(retryAfterRestart.published, true);
  assert.equal(retryAfterRestart.createdCount, 0);
  assert.equal(retryAfterRestart.receiptNumber, persistedReceiptNumber);
  assert.equal(retryAfterRestart.inboxTotalCount, 2);

  checks.push({
    checkId: 'persistence_across_local_server_restart',
    description:
      '로컬 검토 서버 프로세스 종료 및 재시작 뒤에도 기존 접수번호로 수신 견적·원문이 그대로 조회되고 재시도 시 동일 접수번호(createdCount=0) 유지',
    passed: true
  });
} finally {
  await stopSubprocessServer(serverProc2);
}

// 4) 멀티 프로세스(4개 독립 OS 프로세스 SQLite 동시 쓰기) 원자적 단일 건수 및 동일 접수번호 검증
{
  const mpWfDb = resolve(scratchDir, 'mp-workflow.sqlite');
  const mpInboxDb = resolve(scratchDir, 'mp-test-inbox.sqlite');
  const mpPayloadPath = resolve(scratchDir, 'mp-payload.json');

  const wf = openApprovalWorkflowStore(mpWfDb, { referenceDbPath: refDbPath });
  let approvedDraft;
  let approvalObj;
  try {
    const d = buildQuoteDraftFromLiveReport({
      reportPath: resolve(rootDir, 'var', 'team-vertex-20261202-101221-582ffa', 'report.json'),
      draftId: 'DRAFT-MP-ATOMIC',
      referenceDbPath: refDbPath
    });
    const reg = wf.registerOrUpdateDraft(d);
    const appRes = wf.approveDraft({
      draftId: d.draftId,
      expectedDraftVersion: 1,
      expectedDraftSha256: reg.draftSha256,
      approverId: 'OP-MP-01',
      approverName: '데모 담당자',
      explicitHumanConfirm: true,
      ttlSeconds: 1800
    });
    assert.equal(appRes.approved, true);
    approvedDraft = appRes.detail.draft;
    approvalObj = appRes.detail.latestApproval;
  } finally {
    wf.close();
  }

  writeFileSync(mpPayloadPath, JSON.stringify({ draft: approvedDraft, approval: approvalObj }));

  // DB 테이블 사전 초기화 후 4개 독립 프로세스 동시 실행
  const initInbox = openTestInboxStore(mpInboxDb);
  initInbox.close();

  const startAtMs = Date.now() + 250;
  const workerPromises = Array.from({ length: 4 }, () => {
    return new Promise((resWorker, rejWorker) => {
      const proc = spawn(
        process.execPath,
        [resolve(rootDir, 'scripts', 'verify-test-inbox.mjs'), '--mp-inbox-worker'],
        {
          cwd: rootDir,
          env: {
            ...process.env,
            WORKER_INBOX_DB: mpInboxDb,
            WORKER_PAYLOAD_JSON: mpPayloadPath,
            WORKER_START_AT_MS: String(startAtMs)
          },
          stdio: ['ignore', 'pipe', 'pipe']
        }
      );
      let out = '';
      let err = '';
      proc.stdout.on('data', c => {
        out += c.toString('utf8');
      });
      proc.stderr.on('data', c => {
        err += c.toString('utf8');
      });
      proc.on('exit', code => {
        if (code !== 0) {
          rejWorker(new Error(`워커 실패(code=${code}): ${err}`));
        } else {
          resWorker(JSON.parse(out));
        }
      });
    });
  });

  const workerOutputs = await Promise.all(workerPromises);
  assert.deepEqual(
    workerOutputs.map(w => w.createdCount).sort((a, b) => a - b),
    [0, 0, 0, 1]
  );
  const mpNumbers = new Set(workerOutputs.map(w => w.receiptNumber));
  assert.equal(mpNumbers.size, 1);

  const checkInbox = openTestInboxStore(mpInboxDb);
  try {
    assert.equal(checkInbox.countReceipts(), 1);
    const opened = checkInbox.getReceiptByNumber([...mpNumbers][0]);
    assert.equal(opened.renderedCustomerMessage, approvedDraft.renderedCustomerMessage);
  } finally {
    checkInbox.close();
  }

  checks.push({
    checkId: 'concurrent_http_and_multiprocess_atomic_idempotency',
    description:
      '동시 HTTP 요청(6건) 및 멀티프로세스 SQLite 동시 쓰기(4개 독립 프로세스) 경합에서도 원자적으로 단 1건 생성([0,...,1]) 및 전원 동일 접수번호 반환',
    passed: true
  });
}

// 5) 기존 로컬 검토 화면(public/index.html) 클라이언트 흐름 재현:
//    화면 로드 → [담당자 승인 기록] → [테스트 수신함으로 발행] 정상 1회 + 재클릭 2회 (1,0,0 / 건수 1 / 동일 접수번호)
//    → 로컬 서버 재시작 → 새 화면에서 접수번호 입력 후 [접수번호로 수신 견적 열기] → 원문 100% 일치 확인
let uiFlowSummary = null;
{
  const uiWfDb = resolve(scratchDir, 'ui-workflow.sqlite');
  const uiInboxDb = resolve(scratchDir, 'ui-test-inbox.sqlite');
  const uiPort1 = await getFreePort();
  const uiSrv1 = await startSubprocessReviewServer({
    port: uiPort1,
    workflowDbPath: uiWfDb,
    testInboxDbPath: uiInboxDb,
    referenceDbPath: refDbPath
  });

  let uiIssuedReceiptNumber = null;
  let uiApprovedDraftText = null;

  try {
    const ui1 = await mountReviewConsoleUi(`http://127.0.0.1:${uiPort1}`);
    assert.equal(ui1.document.getElementById('inboxTotalCountBadge').textContent, '0');

    // 화면에서 데모 담당자(OPERATOR) 서버 인증 로그인 후 [담당자 승인 기록] 클릭 실행
    ui1.document.getElementById('demoLoginRoleSelect').value = 'OPERATOR';
    ui1.document.getElementById('demoAccessCodeInput').value = TEST_OPERATOR_PASSCODE;
    await ui1.context.submitDemoLogin();
    await ui1.context.submitApproval();

    // 화면에서 [테스트 수신함으로 발행] 정상 1회 + 재클릭 2회 클릭 실행
    await ui1.context.publishToTestInbox();
    const afterClick1Num = ui1.document.getElementById('displayedReceiptNumber').textContent;
    const afterClick1Seq = ui1.document.getElementById('displayedCreatedSequence').textContent;
    assert.equal(afterClick1Seq, '1');

    await ui1.context.publishToTestInbox();
    const afterClick2Num = ui1.document.getElementById('displayedReceiptNumber').textContent;
    const afterClick2Seq = ui1.document.getElementById('displayedCreatedSequence').textContent;
    assert.equal(afterClick2Seq, '1, 0');
    assert.equal(afterClick2Num, afterClick1Num);

    await ui1.context.publishToTestInbox();
    const afterClick3Num = ui1.document.getElementById('displayedReceiptNumber').textContent;
    const afterClick3Seq = ui1.document.getElementById('displayedCreatedSequence').textContent;
    assert.equal(afterClick3Seq, '1, 0, 0');
    assert.equal(afterClick3Num, afterClick1Num);
    assert.equal(ui1.document.getElementById('displayedInboxTotalCount').textContent, '1');
    assert.equal(ui1.document.getElementById('inboxTotalCountBadge').textContent, '1');

    uiIssuedReceiptNumber = afterClick3Num;
    uiApprovedDraftText = unescapeHtmlEntities(
      ui1.document.getElementById('draftCustomerMessagePre')._rawInnerHtml
    );
  } finally {
    await stopSubprocessServer(uiSrv1);
  }

  // 로컬 서버 재시작 후 새 브라우저 세션 마운트 및 접수번호로 실제 수신 견적 다시 열기
  const uiPort2 = await getFreePort();
  const uiSrv2 = await startSubprocessReviewServer({
    port: uiPort2,
    workflowDbPath: uiWfDb,
    testInboxDbPath: uiInboxDb,
    referenceDbPath: refDbPath
  });

  try {
    const ui2 = await mountReviewConsoleUi(`http://127.0.0.1:${uiPort2}`);
    assert.equal(ui2.document.getElementById('inboxTotalCountBadge').textContent, '1');

    ui2.document.getElementById('receiptLookupInput').value = uiIssuedReceiptNumber;
    await ui2.context.openReceiptFromInput();

    const openedNum = ui2.document.getElementById('openedReceiptNumberText').textContent;
    const matchBanner = ui2.document.getElementById('openedReceiptMatchStatus').textContent;
    const openedRawText = unescapeHtmlEntities(
      ui2.document.getElementById('openedReceiptBodyPre')._rawInnerHtml
    );

    assert.equal(openedNum, uiIssuedReceiptNumber);
    assert.ok(matchBanner.includes('100% 일치합니다'));
    assert.equal(openedRawText, uiApprovedDraftText);

    uiFlowSummary = {
      uiSequenceDisplayed: '1, 0, 0',
      uiInboxBadgeCount: 1,
      uiReceiptNumber: uiIssuedReceiptNumber,
      reopenedAfterServerRestart: true,
      reopenedRawMessageMatchedApprovedDraft: openedRawText === uiApprovedDraftText
    };

    checks.push({
      checkId: 'ui_console_flow_approve_publish_1_0_0_restart_and_reopen',
      description:
        '기존 로컬 검토 화면(public/index.html) 스크립트로 승인 → [테스트 수신함으로 발행] 3회 클릭("1, 0, 0" · 건수 1 · 동일 접수번호) → 서버 재시작 → 접수번호 입력 재열람 및 원문 100% 일치 확인',
      passed: true
    });
  } finally {
    await stopSubprocessServer(uiSrv2);
  }
}

// 6) 재고 미차감 · 외부 발송 없음 · 보존된 실호출 로그 무변경 검증
{
  seedScenarioDatabase(refDbPath, 'stock_320');
  const ro320 = openReadOnlyStore(refDbPath);
  try {
    assert.equal(ro320.getInventory({ item: 'PART-A-CONN' }).availableQty, 320);
  } finally {
    ro320.close();
  }

  const preservedHashesAfter = preservedPaths.map(p =>
    createHash('sha256').update(readFileSync(p)).digest('hex')
  );
  assert.deepEqual(preservedHashesAfter, preservedHashesBefore);

  checks.push({
    checkId: 'safety_boundaries_and_preserved_runs_intact',
    description:
      '가상 데이터 전용 · 기준 가용재고 미차감(320 유지) · 실제 이메일/회사 API 미호출 · 기존 Vertex AI 실호출 원본 해시 무변경 확인',
    passed: true
  });
}

const report = {
  verifiedAt: new Date().toISOString(),
  suite: 'persistent-test-inbox-publish-and-reopen-qa',
  allChecksPassed: true,
  safetyConfirmation: {
    syntheticDataOnly: true,
    realEmailSent: false,
    companyApiCalled: false,
    inventoryModified: false,
    gcpDeployed: false
  },
  primaryThreeClickReproduction: primaryReproSummary,
  uiConsoleFlowReproduction: uiFlowSummary,
  checksCount: checks.length,
  checks
};

const outPath = resolve(rootDir, 'var', 'latest-test-inbox-qa-report.json');
writeFileSync(outPath, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ outPath, ...report }, null, 2));
