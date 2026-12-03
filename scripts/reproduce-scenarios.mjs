import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  rootDir,
  fixtures,
  resolveScenarioMaterializedData,
  seedScenarioDatabase
} from '../src/store.mjs';
import { connectQuoteOpsMcp } from '../src/mcp-client.mjs';
import { executeInquiryLookupViaMcp } from '../src/lookup-runner.mjs';

const runId = `verify-${Date.now()}`;
const runDir = resolve(rootDir, 'var', runId);
mkdirSync(runDir, { recursive: true });

// 0. 원래 기준 두 시나리오(stock_600 vs stock_320)의 유일한 입력 차이가 가용재고(600 vs 320)뿐인지 검증
const s600Data = resolveScenarioMaterializedData('stock_600');
const s320Data = resolveScenarioMaterializedData('stock_320');
assert.deepEqual(s600Data.inquiry, s320Data.inquiry);
assert.deepEqual(s600Data.customers, s320Data.customers);
assert.deepEqual(s600Data.contracts, s320Data.contracts);
assert.deepEqual(s600Data.inboundSchedules, s320Data.inboundSchedules);
assert.deepEqual(s600Data.customerUnitPrices, s320Data.customerUnitPrices);
assert.equal(s600Data.items[0].availableQty, 600);
assert.equal(s320Data.items[0].availableQty, 320);
assert.deepEqual(
  { ...s600Data.items[0], availableQty: undefined },
  { ...s320Data.items[0], availableQty: undefined }
);

async function runSingleScenario(scenarioId) {
  const scenarioData = resolveScenarioMaterializedData(scenarioId);
  const scenarioInquiry = scenarioData.inquiry;
  const dbPath = seedScenarioDatabase(resolve(runDir, `${scenarioId}.sqlite`), scenarioId);
  const mcp = await connectQuoteOpsMcp({ dbPath, scenarioId });
  try {
    const listed = await mcp.client.listTools();
    const toolNames = listed.tools.map(t => t.name);
    assert.deepEqual(toolNames, [
      'get_inventory',
      'get_inbound_schedule',
      'get_customer_unit_price'
    ]);
    assert.ok(listed.tools.every(t => t.annotations?.readOnlyHint === true));
    assert.ok(!toolNames.some(n => /deduct|reserve|send|issue|save|update|delete|approve/i.test(n)));

    const execution = await executeInquiryLookupViaMcp(mcp, scenarioInquiry);
    const afterInventory = await mcp.call('get_inventory', { item: scenarioInquiry.itemName });
    assert.equal(afterInventory.availableQty, execution.rawToolOutputs.inventoryRecord.availableQty);

    return {
      scenarioId,
      exposedTools: toolNames,
      workflowToolSequence: execution.toolSequence,
      ruleRegressionCallCount: execution.toolSequence.length,
      inventoryBefore: execution.rawToolOutputs.inventoryRecord.availableQty,
      inventoryAfter: afterInventory.availableQty,
      contractVersionInPriceTool: execution.rawToolOutputs.pricingRecord.contractEvidence.version,
      plan: execution.plan
    };
  } finally {
    await mcp.close();
  }
}

const sufficientRun = await runSingleScenario('stock_600');
const shortageRun = await runSingleScenario('stock_320');
const partialInbound50Run = await runSingleScenario('partial_inbound_50');
const emptyInboundRun = await runSingleScenario('empty_inbound');
const multiInboundRun = await runSingleScenario('multi_inbound');
const altRelay250Run = await runSingleScenario('alt_b_relay_250');

// 1. 원래 충분 시나리오(stock_600)
assert.deepEqual(sufficientRun.workflowToolSequence, ['get_inventory', 'get_customer_unit_price']);
assert.equal(sufficientRun.ruleRegressionCallCount, 2);
assert.deepEqual(sufficientRun.plan.quantityBreakdown, {
  requestedQty: 500,
  currentAvailableAllocatedQty: 500,
  scheduledInboundAllocatedQty: 0,
  unbackedShortageQty: 0,
  sumMatchesRequested: true
});

// 2. 원래 부족 시나리오(stock_320)
assert.deepEqual(shortageRun.workflowToolSequence, [
  'get_inventory',
  'get_inbound_schedule',
  'get_customer_unit_price'
]);
assert.equal(shortageRun.ruleRegressionCallCount, 3);
assert.deepEqual(shortageRun.plan.quantityBreakdown, {
  requestedQty: 500,
  currentAvailableAllocatedQty: 320,
  scheduledInboundAllocatedQty: 180,
  unbackedShortageQty: 0,
  sumMatchesRequested: true
});

// 3. 부분 입고(partial_inbound_50): 320 / 50 / 미정 130
assert.deepEqual(partialInbound50Run.plan.quantityBreakdown, {
  requestedQty: 500,
  currentAvailableAllocatedQty: 320,
  scheduledInboundAllocatedQty: 50,
  unbackedShortageQty: 130,
  sumMatchesRequested: true
});

// 4. 빈 입고(empty_inbound): 320 / 0 / 미정 180
assert.deepEqual(emptyInboundRun.plan.quantityBreakdown, {
  requestedQty: 500,
  currentAvailableAllocatedQty: 320,
  scheduledInboundAllocatedQty: 0,
  unbackedShortageQty: 180,
  sumMatchesRequested: true
});

// 5. 복수 입고(multi_inbound): 320 / 50+80 / 미정 50
assert.deepEqual(multiInboundRun.plan.quantityBreakdown, {
  requestedQty: 500,
  currentAvailableAllocatedQty: 320,
  scheduledInboundAllocatedQty: 130,
  unbackedShortageQty: 50,
  sumMatchesRequested: true
});

// 6. 시연외 별도 가상 사례(alt_b_relay_250): 요청 250 · 가용 140 · 입고예정 70 · 미정 40 · 단가 3,500원 · 계약 2027.01-v2.0
assert.deepEqual(altRelay250Run.plan.quantityBreakdown, {
  requestedQty: 250,
  currentAvailableAllocatedQty: 140,
  scheduledInboundAllocatedQty: 70,
  unbackedShortageQty: 40,
  sumMatchesRequested: true
});
assert.equal(altRelay250Run.plan.pricing.unitPriceKrw, 3500);
assert.equal(altRelay250Run.plan.pricing.totalSupplyAmountPreTaxKrw, 875_000);
assert.equal(altRelay250Run.plan.contractEvidence.version, '2027.01-v2.0');
assert.deepEqual(
  altRelay250Run.plan.contractEvidence.appliedClauses.map(c => c.clauseId),
  ['CLAUSE-B-PRICE-11', 'CLAUSE-B-SPLIT-15', 'CLAUSE-B-UNBACKED-16']
);

const report = {
  executedAt: new Date().toISOString(),
  stage: 'stage1-2-mcp-rule-regression',
  mode: 'synthetic',
  executionCategory: 'deterministic_mcp_rule_regression',
  modelConnected: false,
  liveModelVerified: false,
  evaluationSeparation:
    '결정론적 MCP 규칙 회귀 검증이며 실제 Gemini 모델 호출 결과를 포함하지 않음(2/3 호출 횟수는 규칙 회귀 지표)',
  inquiry: fixtures.inquiry,
  onlyChangedInputBetweenPrimaryPair: {
    field: 'inventory.PART-A-CONN.availableQty',
    stock_600: 600,
    stock_320: 320
  },
  primaryPair: {
    stock_600: sufficientRun,
    stock_320: shortageRun
  },
  edgeScenarios: {
    partial_inbound_50: partialInbound50Run,
    empty_inbound: emptyInboundRun,
    multi_inbound: multiInboundRun,
    alt_b_relay_250: altRelay250Run
  },
  disclaimer:
    '모든 거래처·계약서·단가·재고·입고 일정은 시연 및 검증용 가상 데이터이며, 재고 차감·외부 견적 발송을 수행하지 않습니다.'
};

const reportPath = resolve(runDir, 'report.json');
const latestPath = resolve(rootDir, 'var', 'latest-report.json');
writeFileSync(reportPath, JSON.stringify(report, null, 2));
writeFileSync(latestPath, JSON.stringify(report, null, 2));

console.log(
  JSON.stringify(
    {
      status: 'ok',
      reportPath,
      latestPath,
      liveModelVerified: false,
      primaryPairSummary: [sufficientRun, shortageRun].map(r => ({
        scenarioId: r.scenarioId,
        mcpToolCalls: r.workflowToolSequence,
        ruleRegressionCallCount: r.ruleRegressionCallCount,
        quantityBreakdown: r.plan.quantityBreakdown,
        contractVersion: r.plan.contractEvidence.version,
        inventoryUnchanged: `${r.inventoryBefore} -> ${r.inventoryAfter}`
      })),
      edgeScenarioSummary: [
        partialInbound50Run,
        emptyInboundRun,
        multiInboundRun,
        altRelay250Run
      ].map(r => ({
        scenarioId: r.scenarioId,
        quantityBreakdown: r.plan.quantityBreakdown,
        unitPricePreTaxKrw: r.plan.pricing.unitPriceKrw,
        totalSupplyPreTaxKrw: r.plan.pricing.totalSupplyAmountPreTaxKrw,
        contractVersion: r.plan.contractEvidence.version,
        appliedClauses: r.plan.contractEvidence.appliedClauses.map(c => c.clauseId)
      }))
    },
    null,
    2
  )
);
