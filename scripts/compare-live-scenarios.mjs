import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { rootDir } from '../src/store.mjs';

const RUN_IDS = {
  stock_600: process.env.QUOTE_OPS_STOCK600_RUN_ID || 'team-vertex-20261202-101134-753864',
  stock_320_reused:
    process.env.QUOTE_OPS_STOCK320_RUN_ID || 'team-vertex-20261201-230447-25c975-quote',
  partial_inbound_50:
    process.env.QUOTE_OPS_PARTIAL50_RUN_ID || 'team-vertex-20261202-101221-582ffa'
};

function loadCaseReport(runId) {
  const reportPath = resolve(rootDir, 'var', runId, 'report.json');
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  assert.equal(report.liveModelVerified, true, `${runId} must be a live Vertex AI run`);
  assert.equal(report.forcedMockLogsUsed, false, `${runId} must not use forced mock logs`);
  assert.equal(report.allCasesPassed, true, `${runId} allCasesPassed must be true`);
  const c = report.cases[0];
  assert.equal(c.casePassed, true, `${runId} casePassed must be true`);
  assert.equal(c.adkRearrangerWarningCount ?? 0, 0, `${runId} must have 0 ADK orphan warnings`);
  return { reportPath, report, caseItem: c };
}

const r600 = loadCaseReport(RUN_IDS.stock_600);
const r320 = loadCaseReport(RUN_IDS.stock_320_reused);
const rPartial50 = loadCaseReport(RUN_IDS.partial_inbound_50);

// 1) 동일 원문 문의 비교 검증 (유일 변경 변수: 재고 600 vs 320, 및 부분 입고 50)
assert.equal(r600.caseItem.inquiryText, r320.caseItem.inquiryText);
assert.equal(r600.caseItem.inquiryText, rPartial50.caseItem.inquiryText);

const tools600 = r600.caseItem.mcpExecutions.map(m => m.tool);
const tools320 = r320.caseItem.mcpExecutions.map(m => m.tool);
const toolsPartial50 = rPartial50.caseItem.mcpExecutions.map(m => m.tool);

// 2) stock_600: 가용 600개(충분) -> 입고 조회 생략 확인
assert.deepEqual(tools600, ['get_inventory', 'get_customer_unit_price']);
assert.equal(tools600.includes('get_inbound_schedule'), false);
assert.equal(r600.caseItem.verifiedFinalSummary.currentAvailableAllocatedQty, 500);
assert.equal(r600.caseItem.verifiedFinalSummary.scheduledInboundAllocatedQty, 0);
assert.equal(r600.caseItem.verifiedFinalSummary.unbackedShortageQty, 0);
assert.equal(r600.caseItem.verifiedFinalSummary.confirmedCustomerDeliveryDate, null);
assert.deepEqual(r600.caseItem.verifiedFinalSummary.appliedClauseIds, ['CLAUSE-PRICE-04']);

// 3) stock_320 (기존 실호출 증거 재사용): 가용 320개(부족) -> 입고 추가 조회 수행 확인
assert.deepEqual(tools320, ['get_inventory', 'get_inbound_schedule', 'get_customer_unit_price']);
assert.equal(r320.caseItem.verifiedFinalSummary.currentAvailableAllocatedQty, 320);
assert.equal(r320.caseItem.verifiedFinalSummary.scheduledInboundAllocatedQty, 180);
assert.equal(r320.caseItem.verifiedFinalSummary.unbackedShortageQty, 0);
assert.equal(r320.caseItem.verifiedFinalSummary.confirmedCustomerDeliveryDate, null);
assert.deepEqual(r320.caseItem.verifiedFinalSummary.appliedClauseIds, [
  'CLAUSE-PRICE-04',
  'CLAUSE-SPLIT-07'
]);

// 4) partial_inbound_50: 가용 320개 + 12/14 창고 입고예정 50개 -> 130개 일정 미정 & 고객 납품일 미확정(null) 확인
assert.deepEqual(toolsPartial50, ['get_inventory', 'get_inbound_schedule', 'get_customer_unit_price']);
assert.equal(rPartial50.caseItem.verifiedFinalSummary.currentAvailableAllocatedQty, 320);
assert.equal(rPartial50.caseItem.verifiedFinalSummary.scheduledInboundAllocatedQty, 50);
assert.equal(rPartial50.caseItem.verifiedFinalSummary.unbackedShortageQty, 130);
assert.deepEqual(rPartial50.caseItem.verifiedFinalSummary.warehouseInboundDates, ['2026-12-14']);
assert.equal(rPartial50.caseItem.verifiedFinalSummary.confirmedCustomerDeliveryDate, null);
assert.deepEqual(rPartial50.caseItem.verifiedFinalSummary.appliedClauseIds, [
  'CLAUSE-PRICE-04',
  'CLAUSE-SPLIT-07',
  'CLAUSE-UNBACKED-08'
]);
assert.match(rPartial50.caseItem.renderedCustomerMessage, /130개/);
assert.match(rPartial50.caseItem.renderedCustomerMessage, /일정(?:이|은)?\s*미정/);

function summarizeCase(entry, reusedFromYesterday) {
  const c = entry.caseItem;
  return {
    scenarioId: c.scenarioId,
    runId: entry.report.runId,
    caseRunId: c.caseRunId || entry.report.runId,
    reusedExistingLiveEvidence: reusedFromYesterday,
    reportPath: entry.reportPath,
    modelCallCount: c.modelCalls.length,
    participatingAgents: c.participatingAgents,
    mcpToolSequence: c.mcpExecutions.map(m => `${m.callerAgent}:${m.tool}`),
    inboundScheduleCalled: c.mcpExecutions.some(m => m.tool === 'get_inbound_schedule'),
    adkOrphanWarningCount: c.adkRearrangerWarningCount ?? 0,
    verifiedSummary: c.verifiedFinalSummary,
    casePassed: c.casePassed
  };
}

const comparisonReport = {
  comparedAt: new Date().toISOString(),
  sharedInquiryText: r600.caseItem.inquiryText,
  allComparisonsPassed: true,
  costPolicyNote:
    'stock_320은 어제 검증 완료된 실호출 로그(team-vertex-20261201-230447-25c975-quote)를 재사용했고, stock_600과 partial_inbound_50 두 사례만 상한(14회·105초) 안에서 신규 실호출했습니다.',
  scenarios: {
    stock_600: summarizeCase(r600, false),
    stock_320: summarizeCase(r320, true),
    partial_inbound_50: summarizeCase(rPartial50, false)
  }
};

const outPath = resolve(rootDir, 'var', 'latest-live-scenario-comparison.json');
writeFileSync(outPath, JSON.stringify(comparisonReport, null, 2));
console.log(JSON.stringify({ outPath, ...comparisonReport }, null, 2));
