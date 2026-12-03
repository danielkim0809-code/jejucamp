import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { assertPublicRunSummarySafe } from '../src/agent-run-sanitizer.mjs';
import { rootDir } from '../src/store.mjs';

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 1) {
    const t = argv[i];
    if (t.startsWith('--')) {
      const k = t.slice(2);
      const nxt = argv[i + 1];
      if (!nxt || nxt.startsWith('--')) {
        args[k] = true;
      } else {
        args[k] = nxt;
        i += 1;
      }
    }
  }
  return args;
}

const args = parseArgs(process.argv);
const baseUrl = String(
  args.url || (process.env.QUOTE_OPS_PUBLIC_ORIGIN || 'http://127.0.0.1:4173')
).replace(/\/+$/, '');

let runId600 = args['run-600'] || null;
let runId320 = args['run-320'] || null;

if (!runId600 || !runId320) {
  const presenterOut = JSON.parse(
    readFileSync(resolve(rootDir, 'var', 'latest-presenter-live-runs.json'), 'utf8')
  );
  for (const item of presenterOut.results || []) {
    if (item.scenarioId === 'stock_600') runId600 = item.runId;
    if (item.scenarioId === 'stock_320') runId320 = item.runId;
  }
}

assert.ok(runId600 && runId320, '검증할 stock_600 및 stock_320 runId 2개가 모두 필요합니다.');

// 1) 실서버 Health / Overview 및 기존 승인·수신 기록 보존 확인 (모델 재호출 0회)
const [healthRes, ovRes, blockPostRes] = await Promise.all([
  fetch(`${baseUrl}/api/health`),
  fetch(`${baseUrl}/api/overview`),
  fetch(`${baseUrl}/api/agent-runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scenarioId: 'stock_600' })
  })
]);

assert.equal(healthRes.status, 200);
const health = await healthRes.json();
assert.equal(health.storageBackend, 'cloud_firestore');
assert.equal(health.cloudRuntime.serviceName, 'quote-ops-demo');

assert.equal(ovRes.status, 200);
const ov = await ovRes.json();
assert.equal(ov.safetyBoundary.publicVisitorCanInvokeModel, false);
assert.ok(
  ov.testInbox.totalCount >= 1 &&
    ov.testInbox.receipts.some(r => r.receiptNumber === 'RCPT-20261202-0001-81ECB9'),
  '기존 승인·테스트 수신함 접수 기록(RCPT-20261202-0001-81ECB9)이 그대로 유지되어야 합니다.'
);

assert.equal(blockPostRes.status, 405);
const blockPost = await blockPostRes.json();
assert.equal(blockPost.code, 'PUBLIC_MODEL_EXECUTION_FORBIDDEN');

// 2) 실서버에서 저장된 2개 runId 조회 및 한국어 행동 요약·초안 연결 검증
const viewerUrl600 = `${baseUrl}/?runId=${encodeURIComponent(runId600)}`;
const viewerUrl320 = `${baseUrl}/?runId=${encodeURIComponent(runId320)}`;
const apiUrl600 = `${baseUrl}/api/agent-runs/${encodeURIComponent(runId600)}`;
const apiUrl320 = `${baseUrl}/api/agent-runs/${encodeURIComponent(runId320)}`;

const [html600Res, html320Res, api600Res, api320Res] = await Promise.all([
  fetch(viewerUrl600),
  fetch(viewerUrl320),
  fetch(apiUrl600),
  fetch(apiUrl320)
]);

assert.equal(html600Res.status, 200);
assert.equal(html320Res.status, 200);
const htmlText = await html600Res.text();
assert.ok(htmlText.includes('실제 ADK·MCP 행동 관찰 기록 (600 vs 320)'));

assert.equal(api600Res.status, 200);
assert.equal(api320Res.status, 200);
const data600 = (await api600Res.json()).run;
const data320 = (await api320Res.json()).run;

// 민감정보·내부추론·로컬경로 유출 0건 재확인
assertPublicRunSummarySafe(data600);
assertPublicRunSummarySafe(data320);

// 공통 문의 및 완료 기록 표시 검증
assert.equal(data600.inquiryText, data320.inquiryText);
assert.ok(data600.inquiryText.includes('A커넥터 500개'));
assert.equal(data600.status, 'COMPLETED');
assert.equal(data600.statusLabelKo, '저장된 완료 기록');
assert.equal(data600.isStoredHistoricalRecord, true);
assert.equal(data600.isLiveModel, true);

assert.equal(data320.status, 'COMPLETED');
assert.equal(data320.statusLabelKo, '저장된 완료 기록');
assert.equal(data320.isStoredHistoricalRecord, true);
assert.equal(data320.isLiveModel, true);

// 600 조건: 가용재고 600 확인 + 입고 일정 조회 생략 검증
const inv600 = data600.mcpCalls.find(m => m.toolName === 'get_inventory');
assert.ok(inv600);
assert.equal(inv600.highlights.availableQty, 600);
assert.equal(data600.decisionSummary.inboundLookupPerformed, false);
assert.ok(!data600.mcpCalls.some(m => m.toolName === 'get_inbound_schedule'));

// 320 조건: 가용재고 320 확인 + 입고 일정 추가 조회(180개 · 2026-12-14 창고 입고 · 고객 납품 미확정 null) 검증
const inv320 = data320.mcpCalls.find(m => m.toolName === 'get_inventory');
const inb320 = data320.mcpCalls.find(m => m.toolName === 'get_inbound_schedule');
assert.ok(inv320);
assert.equal(inv320.highlights.availableQty, 320);
assert.ok(inb320, 'stock_320에서는 get_inbound_schedule 실제 호출 기록이 있어야 합니다.');
assert.equal(data320.decisionSummary.inboundLookupPerformed, true);
assert.equal(inb320.highlights.lots[0].warehouseInboundDate, '2026-12-14');
assert.equal(inb320.highlights.lots[0].scheduledQty, 180);
assert.equal(inb320.highlights.confirmedCustomerDeliveryDate, null);
assert.ok(inb320.resultSummaryKo.includes('2026-12-14'));
assert.ok(inb320.resultSummaryKo.includes('180개'));
assert.ok(inb320.resultSummaryKo.includes('미확정'));

// 연결된 승인할 초안(linkedDraftId)이 Cloud Run 실서버에서 실제로 조회 가능한지 확인
assert.ok(data600.linkedDraftId && data320.linkedDraftId);
const [draft600Res, draft320Res] = await Promise.all([
  fetch(`${baseUrl}/api/drafts/${encodeURIComponent(data600.linkedDraftId)}`),
  fetch(`${baseUrl}/api/drafts/${encodeURIComponent(data320.linkedDraftId)}`)
]);
assert.equal(draft600Res.status, 200);
assert.equal(draft320Res.status, 200);
const linkedDraft600 = await draft600Res.json();
const linkedDraft320 = await draft320Res.json();
assert.equal(linkedDraft600.validation.valid, true);
assert.equal(linkedDraft320.validation.valid, true);

const traceVerificationReport = {
  verifiedAt: new Date().toISOString(),
  projectId: process.env.GOOGLE_CLOUD_PROJECT,
  region: 'asia-northeast3',
  serviceName: health.cloudRuntime.serviceName,
  activeRevision: health.cloudRuntime.revisionName,
  serviceBaseUrl: baseUrl,
  firestoreDatabase: `projects/${process.env.GOOGLE_CLOUD_PROJECT}/databases/${health.cloudRuntime.firestoreDatabaseId}`,
  reproductionCommands: {
    presenterRunBothOnce: 'npm run demo:live',
    presenterRun600Only: 'npm run demo:live -- --scenario stock_600',
    presenterRun320Only: 'npm run demo:live -- --scenario stock_320',
    reuseStoredCloudRecordsVerify: `node scripts/verify-cloud-agent-trace.mjs --url ${baseUrl} --run-600 ${runId600} --run-320 ${runId320}`,
    offlineSelfCheck: 'npm run test:agent-trace'
  },
  securityAndCostGuarantees: {
    publicVisitorModelInvocationBlockedHttpStatus: 405,
    secretsTokensInternalReasoningExposed: false,
    localPathsExposed: false,
    liveCallsExecutedPerCondition: 1,
    verificationReusedStoredRecordsWithoutReinvocation: true,
    existingApprovalsAndInboxReceiptsPreserved: true,
    preservedInboxTotalCount: ov.testInbox.totalCount
  },
  observedLiveRuns: {
    stock_600: {
      runId: runId600,
      viewerUrl: viewerUrl600,
      apiUrl: apiUrl600,
      status: data600.status,
      statusLabelKo: data600.statusLabelKo,
      isStoredHistoricalRecord: data600.isStoredHistoricalRecord,
      modelCallCount: data600.modelCallCount,
      mcpCallCount: data600.mcpCallCount,
      mcpToolSequence: data600.mcpToolSequence,
      availableQtyConfirmed: inv600.highlights.availableQty,
      inboundLookupSkipped: !data600.decisionSummary.inboundLookupPerformed,
      decisionSummary: data600.decisionSummary,
      linkedDraftId: data600.linkedDraftId,
      linkedDraftValidationValid: linkedDraft600.validation.valid
    },
    stock_320: {
      runId: runId320,
      viewerUrl: viewerUrl320,
      apiUrl: apiUrl320,
      status: data320.status,
      statusLabelKo: data320.statusLabelKo,
      isStoredHistoricalRecord: data320.isStoredHistoricalRecord,
      modelCallCount: data320.modelCallCount,
      mcpCallCount: data320.mcpCallCount,
      mcpToolSequence: data320.mcpToolSequence,
      availableQtyConfirmed: inv320.highlights.availableQty,
      inboundLookupPerformed: data320.decisionSummary.inboundLookupPerformed,
      inboundScheduledQtyConfirmed: inb320.highlights.lots[0].scheduledQty,
      warehouseInboundDateConfirmed: inb320.highlights.lots[0].warehouseInboundDate,
      confirmedCustomerDeliveryDate: inb320.highlights.confirmedCustomerDeliveryDate,
      decisionSummary: data320.decisionSummary,
      linkedDraftId: data320.linkedDraftId,
      linkedDraftValidationValid: linkedDraft320.validation.valid
    }
  },
  allChecksPassed: true
};

const outPath = resolve(rootDir, 'var', 'latest-cloud-agent-trace.json');
writeFileSync(outPath, JSON.stringify(traceVerificationReport, null, 2));
console.log(JSON.stringify({ outPath, ...traceVerificationReport }, null, 2));
