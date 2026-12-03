import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openApprovalWorkflowStore } from '../src/approval-workflow.mjs';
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
      const setCookie = res.headers.get('set-cookie');
      if (setCookie) {
        sessionCookie = setCookie.includes('Max-Age=0') ? '' : setCookie.split(';')[0];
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

const args = parseArgs(process.argv);
const cloudUrl = args.url ? String(args.url).replace(/\/+$/, '') : null;

const localOpCode = `rem-op-${randomBytes(12).toString('hex')}`;
const localCeoCode = `rem-ceo-${randomBytes(12).toString('hex')}`;
const prevOpEnv = process.env.QUOTE_OPS_OPERATOR_PASSCODE;
const prevCeoEnv = process.env.QUOTE_OPS_CEO_PASSCODE;
process.env.QUOTE_OPS_OPERATOR_PASSCODE = localOpCode;
process.env.QUOTE_OPS_CEO_PASSCODE = localCeoCode;

const scratchDir = resolve(rootDir, 'var', `tmp-stage45-remediation-qa-${process.pid}`);
try {
  rmSync(scratchDir, { recursive: true, force: true });
} catch {}
mkdirSync(scratchDir, { recursive: true });

let localCapacityResult = null;
let localHistoricalOverCapacityResult = null;
let isolatedClockDefenseResult = null;
let cloudNormalRegressionResult = null;

try {
  // ============================================================================
  // [검증 1-A] 로컬 정상 다중 견적 · 중복 클릭 재차감 금지 · 동시 승인/실행 잔여능력 원자성 검증
  // ============================================================================
  {
    const dirA = resolve(scratchDir, 'case-a');
    mkdirSync(dirA, { recursive: true });
    const appA = createReviewAppServer({
      storageBackend: 'sqlite',
      workflowDbPath: resolve(dirA, 'wf.sqlite'),
      testInboxDbPath: resolve(dirA, 'inbox.sqlite'),
      referenceDbPath: resolve(dirA, 'ref.sqlite'),
      seedInitialDrafts: true
    });
    await appA.readyPromise;
    await new Promise(r => appA.server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${appA.server.address().port}`;

    try {
      const op = createSessionClient(baseUrl);
      const ceo = createSessionClient(baseUrl);
      await op.request('/api/auth/login', {
        method: 'POST',
        body: { role: 'OPERATOR', accessCode: localOpCode }
      });
      await ceo.request('/api/auth/login', {
        method: 'POST',
        body: { role: 'CEO', accessCode: localCeoCode }
      });

      // 견적 1: 501개 (미확보 1개) -> 12/16 한도 20개 중 1개 배정(잔여 19개), 3회 클릭 시 재차감 없음
      const q501 = await op.request('/api/custom-inquiries', {
        method: 'POST',
        body: { scenarioId: 'stock_320', requestedQty: 501, requestedDeliveryDate: '2026-12-18' }
      });
      assert.equal(q501.status, 201);
      const esc501 = await op.request(`/api/drafts/${q501.json.draftId}/approve`, {
        method: 'POST',
        body: {
          expectedDraftVersion: 1,
          expectedDraftSha256: q501.json.draftSha256,
          explicitHumanConfirm: true
        }
      });
      await ceo.request(`/api/ceo-requests/${esc501.json.ceoRequest.requestId}/decide`, {
        method: 'POST',
        body: {
          decision: 'APPROVED',
          expectedDraftVersion: 1,
          expectedDraftSha256: q501.json.draftSha256,
          explicitHumanConfirm: true
        }
      });

      const clicks501 = [];
      for (let i = 0; i < 3; i += 1) {
        clicks501.push(
          await op.request(`/api/drafts/${q501.json.draftId}/execute-erp`, {
            method: 'POST',
            body: {}
          })
        );
      }
      assert.deepEqual(
        clicks501.map(c => c.json.planCreatedCount),
        [1, 0, 0]
      );

      const capAfter501 = await op.request('/api/erp/capacity-summary?itemCode=PART-A-CONN');
      const slot1216After501 = capAfter501.json.slots.find(s => s.workDate === '2026-12-16');
      assert.equal(slot1216After501.committedQty, 1);
      assert.equal(slot1216After501.remainingPlannableQty, 19);

      // 견적 2: 530개 (미확보 30개) -> 12/16 잔여 19개 + 12/17 11개 = 30개 배정 (12/16 합계 정확히 20/20!)
      const q530 = await op.request('/api/custom-inquiries', {
        method: 'POST',
        body: { scenarioId: 'stock_320', requestedQty: 530, requestedDeliveryDate: '2026-12-18' }
      });
      const esc530 = await op.request(`/api/drafts/${q530.json.draftId}/approve`, {
        method: 'POST',
        body: {
          expectedDraftVersion: 1,
          expectedDraftSha256: q530.json.draftSha256,
          explicitHumanConfirm: true
        }
      });
      await ceo.request(`/api/ceo-requests/${esc530.json.ceoRequest.requestId}/decide`, {
        method: 'POST',
        body: {
          decision: 'APPROVED',
          expectedDraftVersion: 1,
          expectedDraftSha256: q530.json.draftSha256,
          explicitHumanConfirm: true
        }
      });
      const exec530 = await op.request(`/api/drafts/${q530.json.draftId}/execute-erp`, {
        method: 'POST',
        body: {}
      });
      assert.equal(exec530.status, 201);
      assert.deepEqual(
        exec530.json.productionPlanRecord.workdayAllocations.map(w => ({
          workDate: w.workDate,
          qty: w.tentativePlannedQty
        })),
        [
          { workDate: '2026-12-16', qty: 19 },
          { workDate: '2026-12-17', qty: 11 }
        ]
      );

      // 견적 3 & 4 동시 승인·실행: 12/17 잔여 9개에 대해 서로 다른 두 견적(미확보 6개 + 미확보 8개 = 14개) 동시 경합
      const [q506, q508] = await Promise.all([
        op.request('/api/custom-inquiries', {
          method: 'POST',
          body: { scenarioId: 'stock_320', requestedQty: 506, requestedDeliveryDate: '2026-12-19' }
        }),
        op.request('/api/custom-inquiries', {
          method: 'POST',
          body: { scenarioId: 'stock_320', requestedQty: 508, requestedDeliveryDate: '2026-12-19' }
        })
      ]);
      const [esc506, esc508] = await Promise.all([
        op.request(`/api/drafts/${q506.json.draftId}/approve`, {
          method: 'POST',
          body: {
            expectedDraftVersion: 1,
            expectedDraftSha256: q506.json.draftSha256,
            explicitHumanConfirm: true
          }
        }),
        op.request(`/api/drafts/${q508.json.draftId}/approve`, {
          method: 'POST',
          body: {
            expectedDraftVersion: 1,
            expectedDraftSha256: q508.json.draftSha256,
            explicitHumanConfirm: true
          }
        })
      ]);
      await Promise.all([
        ceo.request(`/api/ceo-requests/${esc506.json.ceoRequest.requestId}/decide`, {
          method: 'POST',
          body: {
            decision: 'APPROVED',
            expectedDraftVersion: 1,
            expectedDraftSha256: q506.json.draftSha256,
            explicitHumanConfirm: true
          }
        }),
        ceo.request(`/api/ceo-requests/${esc508.json.ceoRequest.requestId}/decide`, {
          method: 'POST',
          body: {
            decision: 'APPROVED',
            expectedDraftVersion: 1,
            expectedDraftSha256: q508.json.draftSha256,
            explicitHumanConfirm: true
          }
        })
      ]);

      const [exec506, exec508] = await Promise.all([
        op.request(`/api/drafts/${q506.json.draftId}/execute-erp`, { method: 'POST', body: {} }),
        ceo.request(`/api/drafts/${q508.json.draftId}/execute-erp`, { method: 'POST', body: {} })
      ]);
      assert.equal(exec506.status, 201);
      assert.equal(exec508.status, 201);

      const plannedSum34 =
        exec506.json.productionPlanRecord.tentativePlannedQty +
        exec508.json.productionPlanRecord.tentativePlannedQty;
      const undecidedSum34 =
        exec506.json.productionPlanRecord.undecidedShortageQty +
        exec508.json.productionPlanRecord.undecidedShortageQty;
      assert.equal(plannedSum34, 9, '남은 9개 한도를 절대 초과하지 않고 정확히 9개만 배정되어야 함');
      assert.equal(undecidedSum34, 5, '초과 수요 5개는 미정(undecidedShortageQty)으로 분리되어야 함');

      // 견적 5: 모든 일자 소진 후 추가 견적(503개, 미확보 3개) -> 전량 UNDECIDED_CONFIRMATION_REQUIRED
      const q503 = await op.request('/api/custom-inquiries', {
        method: 'POST',
        body: { scenarioId: 'stock_320', requestedQty: 503, requestedDeliveryDate: '2026-12-20' }
      });
      const esc503 = await op.request(`/api/drafts/${q503.json.draftId}/approve`, {
        method: 'POST',
        body: {
          expectedDraftVersion: 1,
          expectedDraftSha256: q503.json.draftSha256,
          explicitHumanConfirm: true
        }
      });
      await ceo.request(`/api/ceo-requests/${esc503.json.ceoRequest.requestId}/decide`, {
        method: 'POST',
        body: {
          decision: 'APPROVED',
          expectedDraftVersion: 1,
          expectedDraftSha256: q503.json.draftSha256,
          explicitHumanConfirm: true
        }
      });
      const exec503 = await op.request(`/api/drafts/${q503.json.draftId}/execute-erp`, {
        method: 'POST',
        body: {}
      });
      assert.equal(exec503.json.productionPlanRecord.tentativePlannedQty, 0);
      assert.equal(exec503.json.productionPlanRecord.undecidedShortageQty, 3);
      assert.equal(exec503.json.productionPlanRecord.planStatus, 'UNDECIDED_CONFIRMATION_REQUIRED');

      const finalCap = await op.request('/api/erp/capacity-summary?itemCode=PART-A-CONN');
      assert.equal(finalCap.json.hasOverCapacityWarning, false);
      for (const slot of finalCap.json.slots) {
        assert.equal(slot.committedQty, 20);
        assert.equal(slot.overAllocatedQty, 0);
        assert.equal(slot.remainingPlannableQty, 0);
      }

      localCapacityResult = {
        passed: true,
        sameQuote3ClicksPlanCreatedCounts: clicks501.map(c => c.json.planCreatedCount),
        quote501_plus_quote530_on_1216: {
          quote501Allocated: 1,
          quote530AllocatedOn1216: 19,
          quote530AllocatedOn1217: 11,
          slot1216Total: 20,
          slot1216Limit: 20
        },
        concurrentQuotes506And508OnRemaining9: {
          plannedSum: plannedSum34,
          undecidedSum: undecidedSum34,
          statuses: [
            exec506.json.productionPlanRecord.planStatus,
            exec508.json.productionPlanRecord.planStatus
          ]
        },
        exhaustedQuote503: {
          tentativePlannedQty: exec503.json.productionPlanRecord.tentativePlannedQty,
          undecidedShortageQty: exec503.json.productionPlanRecord.undecidedShortageQty,
          planStatus: exec503.json.productionPlanRecord.planStatus
        },
        finalWorkdaySlots: finalCap.json.slots.map(s => ({
          workDate: s.workDate,
          lineCode: s.lineCode,
          committedQty: s.committedQty,
          dailyPlannableQty: s.dailyPlannableQty,
          overAllocatedQty: s.overAllocatedQty
        }))
      };
    } finally {
      await appA.close();
    }
  }

  // ============================================================================
  // [검증 1-B] 과거 한도 초과 기록(1+20=21) 무덮어쓰기 보존 · 확인 필요 표시 · 신규 건 남은 일자 배정 검증
  // ============================================================================
  {
    const dirB = resolve(scratchDir, 'case-b');
    mkdirSync(dirB, { recursive: true });
    const wfPathB = resolve(dirB, 'wf.sqlite');
    const inboxPathB = resolve(dirB, 'inbox.sqlite');
    const refPathB = resolve(dirB, 'ref.sqlite');

    // 먼저 스토어 테이블 초기화 후 과거 레거시 과배정 상태(12/16 1+20=21, 12/17 10) 직접 시드
    const wfSeed = openApprovalWorkflowStore(wfPathB, { referenceDbPath: refPathB });
    wfSeed.close();
    const inboxSeed = openTestInboxStore(inboxPathB);
    inboxSeed.close();

    const rawDb = new DatabaseSync(wfPathB);
    try {
      const insertStmt = rawDb.prepare(`
        INSERT INTO erp_production_plans
          (plan_number, idempotency_key, quote_number, draft_id, item_code, unbacked_shortage_qty, tentative_planned_qty, undecided_shortage_qty, planned_work_date_range, plan_status, plan_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const hist1 = {
        planNumber: 'MP-HIST-20261202-0001',
        quoteNumber: 'QT-HIST-20261202-0001',
        draftId: 'DRAFT-HIST-501',
        itemCode: 'PART-A-CONN',
        itemName: 'A커넥터',
        lineCode: 'LINE-SMT-A1',
        targetUnbackedShortageQty: 1,
        tentativePlannedQty: 1,
        undecidedShortageQty: 0,
        plannedWorkDateRange: '2026-12-16',
        planStatus: 'TENTATIVE_PLANNED',
        workdayAllocations: [
          {
            workDate: '2026-12-16',
            lineCode: 'LINE-SMT-A1',
            dailyPlannableQty: 20,
            tentativePlannedQty: 1
          }
        ],
        createdAt: '2026-12-02T10:44:00.000Z'
      };
      const hist2 = {
        planNumber: 'MP-HIST-20261202-0002',
        quoteNumber: 'QT-HIST-20261202-0002',
        draftId: 'DRAFT-HIST-530',
        itemCode: 'PART-A-CONN',
        itemName: 'A커넥터',
        lineCode: 'LINE-SMT-A1',
        targetUnbackedShortageQty: 30,
        tentativePlannedQty: 30,
        undecidedShortageQty: 0,
        plannedWorkDateRange: '2026-12-16 ~ 2026-12-17',
        planStatus: 'TENTATIVE_PLANNED',
        workdayAllocations: [
          {
            workDate: '2026-12-16',
            lineCode: 'LINE-SMT-A1',
            dailyPlannableQty: 20,
            tentativePlannedQty: 20
          },
          {
            workDate: '2026-12-17',
            lineCode: 'LINE-SMT-A1',
            dailyPlannableQty: 20,
            tentativePlannedQty: 10
          }
        ],
        createdAt: '2026-12-02T10:44:02.000Z'
      };
      insertStmt.run(
        hist1.planNumber,
        'hist-key-1',
        hist1.quoteNumber,
        hist1.draftId,
        'PART-A-CONN',
        1,
        1,
        0,
        '2026-12-16',
        'TENTATIVE_PLANNED',
        JSON.stringify(hist1),
        hist1.createdAt
      );
      insertStmt.run(
        hist2.planNumber,
        'hist-key-2',
        hist2.quoteNumber,
        hist2.draftId,
        'PART-A-CONN',
        30,
        30,
        0,
        '2026-12-16 ~ 2026-12-17',
        'TENTATIVE_PLANNED',
        JSON.stringify(hist2),
        hist2.createdAt
      );
    } finally {
      rawDb.close();
    }

    const appB = createReviewAppServer({
      storageBackend: 'sqlite',
      workflowDbPath: wfPathB,
      testInboxDbPath: inboxPathB,
      referenceDbPath: refPathB,
      seedInitialDrafts: false
    });
    await appB.readyPromise;
    await new Promise(r => appB.server.listen(0, '127.0.0.1', r));
    const baseUrlB = `http://127.0.0.1:${appB.server.address().port}`;

    try {
      const op = createSessionClient(baseUrlB);
      const ceo = createSessionClient(baseUrlB);
      await op.request('/api/auth/login', {
        method: 'POST',
        body: { role: 'OPERATOR', accessCode: localOpCode }
      });
      await ceo.request('/api/auth/login', {
        method: 'POST',
        body: { role: 'CEO', accessCode: localCeoCode }
      });

      const capBefore = await op.request('/api/erp/capacity-summary?itemCode=PART-A-CONN');
      assert.equal(capBefore.json.hasOverCapacityWarning, true);
      const s16 = capBefore.json.slots.find(s => s.workDate === '2026-12-16');
      const s17 = capBefore.json.slots.find(s => s.workDate === '2026-12-17');
      assert.equal(s16.committedQty, 21);
      assert.equal(s16.overAllocatedQty, 1);
      assert.equal(s16.slotStatus, 'OVER_CAPACITY_CONFIRMATION_REQUIRED');
      assert.equal(s17.committedQty, 10);
      assert.equal(s17.remainingPlannableQty, 10);

      // 과거 기록 원문 무덮어쓰기 보존 + 조회 시 확인 필요(OVER_CAPACITY_CONFIRMATION_REQUIRED) 상태 표시 확인
      const histLookup1 = await op.request('/api/erp/production-plans/MP-HIST-20261202-0001');
      const histLookup2 = await op.request('/api/erp/production-plans/MP-HIST-20261202-0002');
      assert.equal(histLookup1.json.plan.tentativePlannedQty, 1);
      assert.equal(histLookup2.json.plan.tentativePlannedQty, 30);
      assert.equal(
        histLookup1.json.plan.capacityHealth.capacityHealthStatus,
        'OVER_CAPACITY_CONFIRMATION_REQUIRED'
      );
      assert.equal(
        histLookup2.json.plan.capacityHealth.capacityHealthStatus,
        'OVER_CAPACITY_CONFIRMATION_REQUIRED'
      );

      // 새 견적(504개, 미확보 4개) -> 한도 초과인 12/16을 건너뛰고 남은 일자 12/17에 4개 배정!
      const q504 = await op.request('/api/custom-inquiries', {
        method: 'POST',
        body: { scenarioId: 'stock_320', requestedQty: 504, requestedDeliveryDate: '2026-12-19' }
      });
      const esc504 = await op.request(`/api/drafts/${q504.json.draftId}/approve`, {
        method: 'POST',
        body: {
          expectedDraftVersion: 1,
          expectedDraftSha256: q504.json.draftSha256,
          explicitHumanConfirm: true
        }
      });
      await ceo.request(`/api/ceo-requests/${esc504.json.ceoRequest.requestId}/decide`, {
        method: 'POST',
        body: {
          decision: 'APPROVED',
          expectedDraftVersion: 1,
          expectedDraftSha256: q504.json.draftSha256,
          explicitHumanConfirm: true
        }
      });
      const exec504 = await op.request(`/api/drafts/${q504.json.draftId}/execute-erp`, {
        method: 'POST',
        body: {}
      });
      assert.equal(exec504.status, 201);
      assert.equal(exec504.json.productionPlanRecord.plannedWorkDateRange, '2026-12-17');
      assert.equal(exec504.json.productionPlanRecord.skippedWorkdays[0].workDate, '2026-12-16');
      assert.equal(
        exec504.json.productionPlanRecord.skippedWorkdays[0].skipReason,
        'OVER_CAPACITY_CONFIRMATION_REQUIRED'
      );

      localHistoricalOverCapacityResult = {
        passed: true,
        historicalRecordsPreservedWithoutOverwrite: true,
        slot1216Status: s16.slotStatus,
        slot1216CommittedVsLimit: `${s16.committedQty}/${s16.dailyPlannableQty}`,
        newQuote504Skipped1216AndAllocatedOn1217: exec504.json.productionPlanRecord.workdayAllocations
      };
    } finally {
      await appB.close();
    }
  }

  // ============================================================================
  // [검증 2] 공개 HTTP 시각 주입 방어 코드 정적 점검 + 격리된 내부 시험 시계(clock) 단위 검증
  //         (실제 Cloud Run 서비스에 취약점 재현 요청을 보내지 않고 로컬 격리 환경에서만 검증)
  // ============================================================================
  {
    const serverSource = readFileSync(resolve(rootDir, 'src', 'review-server.mjs'), 'utf8');
    assert.equal(
      /\bbody\??\.now\b/.test(serverSource),
      false,
      'review-server.mjs에서 요청 본문의 body.now를 참조하면 안 됩니다.'
    );
    assert.equal(
      /searchParams\.get\(\s*['"]now['"]\s*\)/.test(serverSource),
      false,
      'review-server.mjs에서 쿼리 파라미터 now를 참조하면 안 됩니다.'
    );

    const dirC = resolve(scratchDir, 'case-clock');
    mkdirSync(dirC, { recursive: true });
    let testClockIso = '2026-12-02T12:00:00.000Z';

    const appC = createReviewAppServer({
      storageBackend: 'sqlite',
      workflowDbPath: resolve(dirC, 'wf.sqlite'),
      testInboxDbPath: resolve(dirC, 'inbox.sqlite'),
      referenceDbPath: resolve(dirC, 'ref.sqlite'),
      seedInitialDrafts: true,
      clock: () => testClockIso
    });
    await appC.readyPromise;
    await new Promise(r => appC.server.listen(0, '127.0.0.1', r));
    const baseUrlC = `http://127.0.0.1:${appC.server.address().port}`;

    try {
      const op = createSessionClient(baseUrlC);
      const ceo = createSessionClient(baseUrlC);

      // 클라이언트가 임의 미래 시각(2099년)을 body.now로 주입해도 서버 시계(12:00:00Z)로만 발급됨
      const loginOp = await op.request('/api/auth/login', {
        method: 'POST',
        body: {
          role: 'OPERATOR',
          accessCode: localOpCode,
          ttlSeconds: 7200,
          now: '2099-12-31T23:59:59.000Z'
        }
      });
      assert.equal(loginOp.status, 200);
      assert.equal(loginOp.json.session.issuedAt, '2026-12-02T12:00:00.000Z');
      assert.equal(loginOp.json.session.expiresAt, '2026-12-02T14:00:00.000Z');

      await ceo.request('/api/auth/login', {
        method: 'POST',
        body: { role: 'CEO', accessCode: localCeoCode, ttlSeconds: 7200 }
      });

      const d320 = await op.request('/api/drafts/DRAFT-INIT-STOCK_320?now=2000-01-01T00:00:00.000Z');
      assert.equal(d320.status, 200);

      // 승인 시 ttlSeconds=1800(30분 -> 12:30:00Z 만료), body.now=2099년 주입 무시 확인
      const appRes = await op.request('/api/drafts/DRAFT-INIT-STOCK_320/approve', {
        method: 'POST',
        body: {
          expectedDraftVersion: d320.json.draftVersion,
          expectedDraftSha256: d320.json.draftSha256,
          explicitHumanConfirm: true,
          ttlSeconds: 1800,
          now: '2099-12-31T00:00:00.000Z'
        }
      });
      assert.equal(appRes.status, 200);
      assert.equal(appRes.json.detail.latestApproval.approvedAt, '2026-12-02T12:00:00.000Z');
      assert.equal(appRes.json.detail.latestApproval.expiresAt, '2026-12-02T12:30:00.000Z');

      // 내부 시험 시계만 31분 경과(12:31:00Z)시키고, 공개 HTTP 요청에는 과거 시각(12:05:00Z)을 넣어 우회 시도 -> 반드시 422 APPROVAL_EXPIRED로 차단!
      testClockIso = '2026-12-02T12:31:00.000Z';
      const expiredExec = await op.request('/api/drafts/DRAFT-INIT-STOCK_320/execute-erp', {
        method: 'POST',
        body: {
          expectedDraftVersion: d320.json.draftVersion,
          expectedDraftSha256: d320.json.draftSha256,
          now: '2026-12-02T12:05:00.000Z'
        }
      });
      assert.equal(expiredExec.status, 422);
      assert.equal(expiredExec.json.code, 'APPROVAL_EXPIRED');
      assert.equal(expiredExec.json.createdCount, 0);

      // 내부 시험 시계를 세션 만료(14:05:00Z) 이후로 진행 후 body.now 과거 시각 주입 시도 -> 반드시 401 AUTHENTICATION_REQUIRED로 차단!
      testClockIso = '2026-12-02T14:05:00.000Z';
      const expiredSess = await op.request('/api/drafts/DRAFT-INIT-STOCK_600/approve', {
        method: 'POST',
        body: {
          expectedDraftVersion: 1,
          expectedDraftSha256: 'dummy',
          explicitHumanConfirm: true,
          now: '2026-12-02T12:05:00.000Z'
        }
      });
      assert.equal(expiredSess.status, 401);
      assert.equal(expiredSess.json.code, 'AUTHENTICATION_REQUIRED');

      const audits = await ceo.request('/api/security-audits');
      assert.ok(
        audits.json.events.every(
          e =>
            !String(e.eventAt).startsWith('2099-') && !String(e.eventAt).startsWith('2000-')
        ),
        '감사 로그 시각에도 클라이언트 주입 시각이 절대 기록되면 안 됩니다.'
      );

      isolatedClockDefenseResult = {
        passed: true,
        liveServiceExploitAttempted: false,
        staticServerSourceClientNowReferences: 0,
        clientFutureNowIgnoredOnLoginAndApproval: true,
        clientPastNowIgnoredAfterApprovalExpiryStatus: expiredExec.status,
        clientPastNowIgnoredAfterSessionExpiryStatus: expiredSess.status,
        auditTimestampsStrictlyServerClock: true
      };
    } finally {
      await appC.close();
    }
  }

  // ============================================================================
  // [선택 실서버 정상 업무 회귀] --url 지정 시 Cloud Run에서 정상 업무 회귀만 수행 (취약점 재현 없음)
  // ============================================================================
  if (cloudUrl) {
    const cloudOpCode =
      process.env.QUOTE_OPS_CLOUD_OPERATOR_PASSCODE ||
      readSecretFromGcloudInMemory('quote-ops-operator-passcode');
    const cloudCeoCode =
      process.env.QUOTE_OPS_CLOUD_CEO_PASSCODE ||
      readSecretFromGcloudInMemory('quote-ops-ceo-passcode');
    const forbiddenSecrets = [cloudOpCode, cloudCeoCode];

    const anon = createSessionClient(cloudUrl);
    const op = createSessionClient(cloudUrl);
    const ceo = createSessionClient(cloudUrl);

    const health = await anon.request('/api/health');
    assert.equal(health.status, 200);
    assertZeroSecretsExposed(health.rawText, forbiddenSecrets);
    assert.equal(health.json.securityAndGovernance.publicHttpClockPolicy, 'SERVER_CLOCK_ONLY');

    // 1) 과거 기록 보존 및 2026-12-16 한도 초과(21/20) 확인 필요 표시 확인
    const capBefore = await anon.request('/api/erp/capacity-summary?itemCode=PART-A-CONN');
    assert.equal(capBefore.status, 200);
    const slot16Before = capBefore.json.slots.find(s => s.workDate === '2026-12-16');
    const slot17Before = capBefore.json.slots.find(s => s.workDate === '2026-12-17');
    assert.ok(slot16Before.committedQty >= 21);
    assert.equal(slot16Before.slotStatus, 'OVER_CAPACITY_CONFIRMATION_REQUIRED');

    const histPlan1 = await anon.request('/api/erp/production-plans/MP-20261202-0001-F31647');
    const histPlan2 = await anon.request('/api/erp/production-plans/MP-20261202-0002-1E047D');
    assert.equal(histPlan1.status, 200);
    assert.equal(histPlan2.status, 200);
    assert.equal(histPlan1.json.plan.tentativePlannedQty, 1);
    assert.equal(histPlan2.json.plan.tentativePlannedQty, 30);
    assert.equal(
      histPlan1.json.plan.capacityHealth.capacityHealthStatus,
      'OVER_CAPACITY_CONFIRMATION_REQUIRED'
    );
    assert.equal(
      histPlan2.json.plan.capacityHealth.capacityHealthStatus,
      'OVER_CAPACITY_CONFIRMATION_REQUIRED'
    );

    // 2) 기존 접수번호 보존 확인
    for (const rcpt of ['RCPT-20261202-0001-81ECB9', 'RCPT-20261202-0002-2311F4']) {
      const r = await anon.request(`/api/test-inbox/receipts/${rcpt}`);
      assert.equal(r.status, 200);
    }

    await op.request('/api/auth/login', {
      method: 'POST',
      body: { role: 'OPERATOR', accessCode: cloudOpCode }
    });
    await ceo.request('/api/auth/login', {
      method: 'POST',
      body: { role: 'CEO', accessCode: cloudCeoCode }
    });

    // 3) 같은 견적 중복 클릭(3회) 재차감 없음 + 서로 다른 두 견적 동시 승인·실행 시 남은 12/17 잔여 능력 안에서만 배정되고 초과분은 미정 처리
    const [cqA, cqB] = await Promise.all([
      op.request('/api/custom-inquiries', {
        method: 'POST',
        body: { scenarioId: 'stock_320', requestedQty: 506, requestedDeliveryDate: '2026-12-19' }
      }),
      op.request('/api/custom-inquiries', {
        method: 'POST',
        body: { scenarioId: 'stock_320', requestedQty: 507, requestedDeliveryDate: '2026-12-19' }
      })
    ]);
    const [escA, escB] = await Promise.all([
      op.request(`/api/drafts/${cqA.json.draftId}/approve`, {
        method: 'POST',
        body: {
          expectedDraftVersion: 1,
          expectedDraftSha256: cqA.json.draftSha256,
          explicitHumanConfirm: true
        }
      }),
      op.request(`/api/drafts/${cqB.json.draftId}/approve`, {
        method: 'POST',
        body: {
          expectedDraftVersion: 1,
          expectedDraftSha256: cqB.json.draftSha256,
          explicitHumanConfirm: true
        }
      })
    ]);
    await Promise.all([
      ceo.request(`/api/ceo-requests/${escA.json.ceoRequest.requestId}/decide`, {
        method: 'POST',
        body: {
          decision: 'APPROVED',
          expectedDraftVersion: 1,
          expectedDraftSha256: cqA.json.draftSha256,
          explicitHumanConfirm: true
        }
      }),
      ceo.request(`/api/ceo-requests/${escB.json.ceoRequest.requestId}/decide`, {
        method: 'POST',
        body: {
          decision: 'APPROVED',
          expectedDraftVersion: 1,
          expectedDraftSha256: cqB.json.draftSha256,
          explicitHumanConfirm: true
        }
      })
    ]);

    const remainingBeforeAB = slot17Before.remainingPlannableQty;
    const [execA1, execB1] = await Promise.all([
      op.request(`/api/drafts/${cqA.json.draftId}/execute-erp`, { method: 'POST', body: {} }),
      ceo.request(`/api/drafts/${cqB.json.draftId}/execute-erp`, { method: 'POST', body: {} })
    ]);
    assert.equal(execA1.status, 201);
    assert.equal(execB1.status, 201);

    // 같은 견적(cqA) 추가 2회 중복 클릭 -> 재차감 0건 확인
    const execA2 = await op.request(`/api/drafts/${cqA.json.draftId}/execute-erp`, {
      method: 'POST',
      body: {}
    });
    const execA3 = await op.request(`/api/drafts/${cqA.json.draftId}/execute-erp`, {
      method: 'POST',
      body: {}
    });
    assert.deepEqual(
      [execA1.json.planCreatedCount, execA2.json.planCreatedCount, execA3.json.planCreatedCount],
      [1, 0, 0]
    );

    const totalNewlyPlannedOn17 =
      execA1.json.productionPlanRecord.tentativePlannedQty +
      execB1.json.productionPlanRecord.tentativePlannedQty;
    const totalUndecidedAB =
      execA1.json.productionPlanRecord.undecidedShortageQty +
      execB1.json.productionPlanRecord.undecidedShortageQty;
    assert.equal(totalNewlyPlannedOn17, Math.min(13, remainingBeforeAB));
    assert.equal(totalNewlyPlannedOn17 + totalUndecidedAB, 13);

    const capAfter = await anon.request('/api/erp/capacity-summary?itemCode=PART-A-CONN');
    const slot16After = capAfter.json.slots.find(s => s.workDate === '2026-12-16');
    const slot17After = capAfter.json.slots.find(s => s.workDate === '2026-12-17');
    assert.equal(
      slot16After.committedQty,
      slot16Before.committedQty,
      '이미 한도 초과인 2026-12-16에는 신규 배정이 추가되면 안 됩니다.'
    );
    assert.ok(
      slot17After.committedQty <= slot17After.dailyPlannableQty,
      '2026-12-17 누적 배정량은 일일 한도(20개)를 절대 초과하면 안 됩니다.'
    );
    assert.equal(slot17After.overAllocatedQty, 0);

    cloudNormalRegressionResult = {
      passed: true,
      deployedRevision: health.json.cloudRuntime?.revisionName || args.revision || null,
      liveExploitPayloadSent: false,
      preservedHistoricalPlansChecked: [
        {
          planNumber: 'MP-20261202-0001-F31647',
          tentativePlannedQty: 1,
          capacityHealthStatus: histPlan1.json.plan.capacityHealth.capacityHealthStatus
        },
        {
          planNumber: 'MP-20261202-0002-1E047D',
          tentativePlannedQty: 30,
          capacityHealthStatus: histPlan2.json.plan.capacityHealth.capacityHealthStatus
        }
      ],
      sameQuote3ClickPlanCreatedCounts: [
        execA1.json.planCreatedCount,
        execA2.json.planCreatedCount,
        execA3.json.planCreatedCount
      ],
      concurrentQuotes506And507: {
        quoteA: {
          quoteNumber: execA1.json.quoteNumber,
          planNumber: execA1.json.planNumber,
          tentativePlannedQty: execA1.json.productionPlanRecord.tentativePlannedQty,
          undecidedShortageQty: execA1.json.productionPlanRecord.undecidedShortageQty,
          planStatus: execA1.json.productionPlanRecord.planStatus
        },
        quoteB: {
          quoteNumber: execB1.json.quoteNumber,
          planNumber: execB1.json.planNumber,
          tentativePlannedQty: execB1.json.productionPlanRecord.tentativePlannedQty,
          undecidedShortageQty: execB1.json.productionPlanRecord.undecidedShortageQty,
          planStatus: execB1.json.productionPlanRecord.planStatus
        }
      },
      slotSummaryAfterRegression: capAfter.json.slots.map(s => ({
        workDate: s.workDate,
        lineCode: s.lineCode,
        dailyPlannableQty: s.dailyPlannableQty,
        committedQty: s.committedQty,
        remainingPlannableQty: s.remainingPlannableQty,
        overAllocatedQty: s.overAllocatedQty,
        slotStatus: s.slotStatus
      }))
    };

    assertZeroSecretsExposed(cloudNormalRegressionResult, forbiddenSecrets);
  }

  const report = {
    verifiedAt: new Date().toISOString(),
    distinctionFromPreviousStage45Report: {
      previousReportPath: 'var/latest-stage45.json',
      independentFindingPath: 'var/latest-stage45-independent-readback.json',
      remediation1_atomicRemainingCapacityAndNoSilentOverwrite:
        '이전 리비전(00005-7c6)에서는 견적별로 정적 일일 한도(20개)만 참조해 12/16에 1+20=21개가 배정되었으나, 본 개선에서는 저장소 트랜잭션 내에서 기존 가계획 전체를 집계해 잔여 능력만 원자적으로 차감·배정하고 중복 클릭은 재차감하지 않으며, 과거 초과 기록(21/20)은 덮어쓰지 않고 OVER_CAPACITY_CONFIRMATION_REQUIRED(한도 초과·확인 필요)로 명시 표시함',
      remediation2_serverClockOnlyOnPublicHttp:
        '이전 코드에서는 공개 HTTP 본문/쿼리의 now가 스토어·세션 시각으로 전달될 수 있었으나, 본 개선에서는 공개 HTTP의 모든 세션·결재·실행·감사 시각을 서버 시계(SERVER_CLOCK_ONLY)로 고정하고 시험 시계(clock)는 비프로덕션 in-process 단위 테스트에서만 주입하도록 분리함(실서비스 취약점 재현 없이 격리 검증)'
    },
    remediation1_capacityAtomicAllocation: {
      localFreshMultiQuoteAndConcurrency: localCapacityResult,
      localHistoricalOverCapacityPreservation: localHistoricalOverCapacityResult
    },
    remediation2_isolatedServerClockDefense: isolatedClockDefenseResult,
    cloudRunNormalBusinessRegression: cloudNormalRegressionResult
  };

  assertZeroSecretsExposed(report);
  const outPath = resolve(
    rootDir,
    'var',
    cloudUrl ? 'latest-stage45-remediation.json' : 'latest-stage45-remediation-local.json'
  );
  writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ outPath, ...report }, null, 2));
} finally {
  if (prevOpEnv === undefined) delete process.env.QUOTE_OPS_OPERATOR_PASSCODE;
  else process.env.QUOTE_OPS_OPERATOR_PASSCODE = prevOpEnv;
  if (prevCeoEnv === undefined) delete process.env.QUOTE_OPS_CEO_PASSCODE;
  else process.env.QUOTE_OPS_CEO_PASSCODE = prevCeoEnv;
  try {
    rmSync(scratchDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
  } catch {}
}
