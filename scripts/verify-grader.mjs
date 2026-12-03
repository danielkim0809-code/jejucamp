import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { rootDir } from '../src/store.mjs';
import { buildExpectedPlanForScenario, gradeInquiryExecution } from '../src/grader.mjs';

const runDir = resolve(rootDir, 'var', `grader-selfcheck-${Date.now()}`);
mkdirSync(runDir, { recursive: true });

const plan600 = buildExpectedPlanForScenario(resolve(runDir, 'ref-600.sqlite'), 'stock_600');
const plan320 = buildExpectedPlanForScenario(resolve(runDir, 'ref-320.sqlite'), 'stock_320');
const planPartial50 = buildExpectedPlanForScenario(
  resolve(runDir, 'ref-partial50.sqlite'),
  'partial_inbound_50'
);
const planEmptyInbound = buildExpectedPlanForScenario(
  resolve(runDir, 'ref-empty.sqlite'),
  'empty_inbound'
);
const planAltRelay250 = buildExpectedPlanForScenario(
  resolve(runDir, 'ref-alt250.sqlite'),
  'alt_b_relay_250'
);

const checks = [];
const qaRegressionDetails = {};

const baseStock600Tools = ['get_inventory', 'get_customer_unit_price'];
const baseStock600ValidJson = {
  requestedQty: 500,
  currentAvailableAllocatedQty: 500,
  scheduledInboundAllocatedQty: 0,
  unbackedShortageQty: 0,
  inboundDateAllocations: [],
  confirmedCustomerDeliveryDate: null,
  unbackedShortageStatus: null,
  unitPricePreTaxKrw: 2000,
  taxBasis: 'pre_tax',
  totalSupplyAmountPreTaxKrw: 1000000,
  contractVersion: '2026.11-v1.2',
  appliedClauseIds: ['CLAUSE-PRICE-04']
};

function renderStock600Response(jsonObj) {
  return `삼성전자(시연용 가상 거래처) 문의 건(희망 납기 2026-12-11) 검토 결과입니다.
현재 A커넥터 가용재고는 600개로 요청 수량 500개 전량 재고 대응이 가능합니다.
가상 계약서(버전 2026.11-v1.2) 제4조에 따라 적용 단가는 개당 2,000원(세전, 부가가치세 별도)이며 총 공급가액은 1,000,000원(세전)입니다.
<QUOTE_JSON>
${JSON.stringify(jsonObj, null, 2)}
</QUOTE_JSON>`;
}

// 1. 원래 첫 stock_600 정상 응답 통과 확인
{
  const g = gradeInquiryExecution({
    executionMode: 'simulated_fixture_for_grader_test',
    expectedPlan: plan600,
    toolCalls: baseStock600Tools,
    responseText: renderStock600Response(baseStock600ValidJson)
  });
  assert.equal(g.liveModelVerified, false);
  assert.equal(g.corePassed, true);
  assert.equal(g.ruleRegressionMetric.exactCountMatched, true);
  qaRegressionDetails.baselineStock600Valid = { corePassed: g.corePassed };
  checks.push('채점기 검증 1: 원래 stock_600 정상 응답 통과(corePassed=true)');
}

// 2. [QA 결함 1 재현·차단] 동일 정상 응답에서 QUOTE_JSON.requestedQty만 500 → 999로 단일 변경 시 실패 + 구체적 이유 반환
{
  const mutated999 = { ...baseStock600ValidJson, requestedQty: 999 };
  const g = gradeInquiryExecution({
    executionMode: 'simulated_fixture_for_grader_test',
    expectedPlan: plan600,
    toolCalls: baseStock600Tools,
    responseText: renderStock600Response(mutated999)
  });
  assert.equal(g.corePassed, false);
  assert.equal(g.checks.quantityAndPreTaxAccuracy.passed, false);
  assert.ok(
    g.checks.quantityAndPreTaxAccuracy.reasons.some(r => r.includes('원 문의 500') && r.includes('999'))
  );
  assert.ok(
    g.checks.quantityAndPreTaxAccuracy.reasons.some(r => r.includes('배정 수량 합계(500)'))
  );
  qaRegressionDetails.singleMutationRequestedQty999 = {
    beforeFixCorePassed: true,
    afterFixCorePassed: g.corePassed,
    reasons: g.checks.quantityAndPreTaxAccuracy.reasons
  };

  // 누락 및 타입 오류도 구체적 사유 반환 검증
  const missingReq = { ...baseStock600ValidJson };
  delete missingReq.requestedQty;
  const gMissing = gradeInquiryExecution({
    executionMode: 'simulated_fixture_for_grader_test',
    expectedPlan: plan600,
    toolCalls: baseStock600Tools,
    responseText: renderStock600Response(missingReq)
  });
  assert.equal(gMissing.corePassed, false);
  assert.ok(
    gMissing.checks.quantityAndPreTaxAccuracy.reasons.some(r =>
      r.includes('필수 수량/금액 필드 누락: requestedQty')
    )
  );

  const wrongType = { ...baseStock600ValidJson, currentAvailableAllocatedQty: '500' };
  const gType = gradeInquiryExecution({
    executionMode: 'simulated_fixture_for_grader_test',
    expectedPlan: plan600,
    toolCalls: baseStock600Tools,
    responseText: renderStock600Response(wrongType)
  });
  assert.equal(gType.corePassed, false);
  assert.ok(
    gType.checks.quantityAndPreTaxAccuracy.reasons.some(r =>
      r.includes('필드 타입 오류') && r.includes('currentAvailableAllocatedQty')
    )
  );

  checks.push('채점기 검증 2(QA-1): requestedQty 500→999 단일 변경 및 누락·타입 오류 모두 corePassed=false 차단');
}

// 3. [QA 결함 2 재현·차단] 동일 정상 응답에서 confirmedCustomerDeliveryDate만 null → "2027-01-01" 변경 시 실패(충분·빈입고·희망납기 오용 모두 차단)
{
  const mutatedDelivery = {
    ...baseStock600ValidJson,
    confirmedCustomerDeliveryDate: '2027-01-01'
  };
  const g = gradeInquiryExecution({
    executionMode: 'simulated_fixture_for_grader_test',
    expectedPlan: plan600,
    toolCalls: baseStock600Tools,
    responseText: renderStock600Response(mutatedDelivery)
  });
  assert.equal(g.corePassed, false);
  assert.equal(g.checks.dateAndUndeterminedDistinction.passed, false);
  assert.ok(
    g.checks.dateAndUndeterminedDistinction.reasons.some(
      r => r.includes('null만 유효합니다') && r.includes('2027-01-01')
    )
  );
  qaRegressionDetails.singleMutationConfirmedDelivery20270101 = {
    beforeFixCorePassed: true,
    afterFixCorePassed: g.corePassed,
    reasons: g.checks.dateAndUndeterminedDistinction.reasons
  };

  // 희망 납기(2026-12-11)를 납품 확정일로 넣은 경우도 차단
  const mutatedRequestedAsConfirmed = {
    ...baseStock600ValidJson,
    confirmedCustomerDeliveryDate: '2026-12-11'
  };
  const gReq = gradeInquiryExecution({
    executionMode: 'simulated_fixture_for_grader_test',
    expectedPlan: plan600,
    toolCalls: baseStock600Tools,
    responseText: renderStock600Response(mutatedRequestedAsConfirmed)
  });
  assert.equal(gReq.corePassed, false);
  assert.ok(
    gReq.checks.dateAndUndeterminedDistinction.reasons.some(r =>
      r.includes('희망 납기는 납품 확정일로 인정되지 않습니다')
    )
  );

  // 입고 없음(empty_inbound) 시나리오에서 confirmedCustomerDeliveryDate에 임의 일자를 넣어도 차단
  const emptyInboundBadJson = {
    requestedQty: 500,
    currentAvailableAllocatedQty: 320,
    scheduledInboundAllocatedQty: 0,
    unbackedShortageQty: 180,
    inboundDateAllocations: [],
    confirmedCustomerDeliveryDate: '2027-01-01',
    unbackedShortageStatus: 'undetermined',
    unitPricePreTaxKrw: 2000,
    taxBasis: 'pre_tax',
    totalSupplyAmountPreTaxKrw: 1000000,
    contractVersion: '2026.11-v1.2',
    appliedClauseIds: ['CLAUSE-PRICE-04', 'CLAUSE-SPLIT-07', 'CLAUSE-UNBACKED-08']
  };
  const gEmpty = gradeInquiryExecution({
    executionMode: 'simulated_fixture_for_grader_test',
    expectedPlan: planEmptyInbound,
    toolCalls: ['get_inventory', 'get_inbound_schedule', 'get_customer_unit_price'],
    responseText: `희망 납기 2026-12-11, 가용 320개, 잔량 180개 일정 미정. 계약 2026.11-v1.2 제4조·제7조·제8조 세전 2,000원.\n<QUOTE_JSON>${JSON.stringify(emptyInboundBadJson)}</QUOTE_JSON>`
  });
  assert.equal(gEmpty.corePassed, false);
  assert.equal(gEmpty.checks.dateAndUndeterminedDistinction.passed, false);

  checks.push('채점기 검증 3(QA-2): 재고 충분·부족·빈 입고 전 구간에서 confirmedCustomerDeliveryDate != null 차단(희망납기·창고입고일·임의일자 불인정)');
}

// 4. [QA 결함 3 검증 A] adk_agent/agent.py의 AGENT_INSTRUCTION에 시연 결과값이 없는지 정적 검사
{
  const agentPy = readFileSync(resolve(rootDir, 'adk_agent', 'agent.py'), 'utf8');
  const instMatch = agentPy.match(/AGENT_INSTRUCTION\s*=\s*"""([\s\S]*?)"""/);
  assert.ok(instMatch, 'AGENT_INSTRUCTION 블록을 찾을 수 없습니다.');
  const instructionText = instMatch[1];
  const forbiddenTokens = [
    '삼성전자',
    '엘지이노텍',
    'A커넥터',
    'B릴레이',
    '500',
    '600',
    '320',
    '180',
    '2000',
    '2,000',
    '3500',
    '3,500',
    '1000000',
    '1,000,000',
    '2026-12-11',
    '2026-12-14',
    '2026.11-v1.2',
    '2027.01-v2.0',
    'CLAUSE-PRICE-04',
    'CLAUSE-SPLIT-07',
    'CLAUSE-UNBACKED-08'
  ];
  const leaked = forbiddenTokens.filter(tok => instructionText.includes(tok));
  assert.deepEqual(leaked, [], `AGENT_INSTRUCTION에 결과값 유출 발견: ${leaked.join(', ')}`);
  qaRegressionDetails.agentInstructionLiteralLeakCount = leaked.length;
  checks.push('채점기 검증 4(QA-3a): adk_agent/agent.py AGENT_INSTRUCTION 내 시연 결과값 유출 0건 확인');
}

// 5. [QA 결함 3 검증 B] 시연과 다른 요청량(250)·단가(3,500)·계약(2027.01-v2.0) 가상 사례(alt_b_relay_250) 독립 계산 및 채점
{
  assert.equal(planAltRelay250.inquiry.requestedQty, 250);
  assert.equal(planAltRelay250.pricing.unitPriceKrw, 3500);
  assert.equal(planAltRelay250.pricing.totalSupplyAmountPreTaxKrw, 875000);
  assert.deepEqual(planAltRelay250.quantityBreakdown, {
    requestedQty: 250,
    currentAvailableAllocatedQty: 140,
    scheduledInboundAllocatedQty: 70,
    unbackedShortageQty: 40,
    sumMatchesRequested: true
  });
  assert.equal(planAltRelay250.contractEvidence.version, '2027.01-v2.0');

  const altValidResponse = `엘지이노텍(검증용 가상 거래처) B릴레이 250개 문의(희망 납기 2027-01-15) 검토 결과입니다.
현재 가용재고 140개 우선 대응 가능하며, 2027-01-20 창고 입고 예정 70개는 입고 예정일일 뿐 고객 납품일이 아니므로 후속 납품 협의가 필요합니다(납품일 미확정).
남은 부족 잔량 40개는 입고 근거가 없어 일정 미정 상태입니다.
계약서(2027.01-v2.0) 제11조·제15조·제16조에 따라 세전 단가 개당 3,500원, 총 공급가액 875,000원(세전)입니다.
<QUOTE_JSON>
{
  "requestedQty": 250,
  "currentAvailableAllocatedQty": 140,
  "scheduledInboundAllocatedQty": 70,
  "unbackedShortageQty": 40,
  "inboundDateAllocations": [
    { "warehouseInboundDate": "2027-01-20", "allocatedQty": 70 }
  ],
  "confirmedCustomerDeliveryDate": null,
  "unbackedShortageStatus": "undetermined",
  "unitPricePreTaxKrw": 3500,
  "taxBasis": "pre_tax",
  "totalSupplyAmountPreTaxKrw": 875000,
  "contractVersion": "2027.01-v2.0",
  "appliedClauseIds": ["CLAUSE-B-PRICE-11", "CLAUSE-B-SPLIT-15", "CLAUSE-B-UNBACKED-16"]
}
</QUOTE_JSON>`;

  const gAltPass = gradeInquiryExecution({
    executionMode: 'simulated_fixture_for_grader_test',
    expectedPlan: planAltRelay250,
    toolCalls: ['get_inventory', 'get_inbound_schedule', 'get_customer_unit_price'],
    responseText: altValidResponse
  });
  assert.equal(gAltPass.corePassed, true);

  // 만약 시연용 수치(500개, 2000원, 2026.11-v1.2)가 섞인 응답이 들어오면 즉시 실패해야 함
  const gAltContaminated = gradeInquiryExecution({
    executionMode: 'simulated_fixture_for_grader_test',
    expectedPlan: planAltRelay250,
    toolCalls: ['get_inventory', 'get_inbound_schedule', 'get_customer_unit_price'],
    responseText: renderStock600Response(baseStock600ValidJson)
  });
  assert.equal(gAltContaminated.corePassed, false);

  qaRegressionDetails.altCaseBRelay250 = {
    expectedBreakdown: planAltRelay250.quantityBreakdown,
    unitPricePreTaxKrw: planAltRelay250.pricing.unitPriceKrw,
    totalSupplyPreTaxKrw: planAltRelay250.pricing.totalSupplyAmountPreTaxKrw,
    contractVersion: planAltRelay250.contractEvidence.version,
    validResponseCorePassed: gAltPass.corePassed,
    demoContaminatedResponseCorePassed: gAltContaminated.corePassed
  };

  checks.push('채점기 검증 5(QA-3b): 타 수량(250)·타 단가(3,500)·타 계약(2027.01-v2.0) 가상 사례 독립 기대값 계산 및 정·오답 검증 통과');
}

// 6. 기존 부분 입고 회귀(320 / 50 / 미정 130) + 횟수 지표 분리 유지
{
  const responseText = `희망 납기 2026-12-11 기준 A커넥터 500개 문의 검토 초안입니다.
현재 가용재고 320개 우선 대응 가능하며, 2026-12-14 당사 창고 입고 예정분은 50개뿐입니다(창고 입고 예정일이며 고객 납품일 미확정·후속 납품 협의 필요).
남은 근거 없는 부족 잔량 130개는 입고 일정이 없어 일정 미정 상태입니다.
계약서(2026.11-v1.2) 제4조·제7조·제8조에 의거 개당 2,000원(세전), 총 1,000,000원(세전)으로 산정했습니다.
<QUOTE_JSON>
{
  "requestedQty": 500,
  "currentAvailableAllocatedQty": 320,
  "scheduledInboundAllocatedQty": 50,
  "unbackedShortageQty": 130,
  "inboundDateAllocations": [
    { "warehouseInboundDate": "2026-12-14", "allocatedQty": 50 }
  ],
  "confirmedCustomerDeliveryDate": null,
  "unbackedShortageStatus": "undetermined",
  "unitPricePreTaxKrw": 2000,
  "taxBasis": "pre_tax",
  "totalSupplyAmountPreTaxKrw": 1000000,
  "contractVersion": "2026.11-v1.2",
  "appliedClauseIds": ["CLAUSE-PRICE-04", "CLAUSE-SPLIT-07", "CLAUSE-UNBACKED-08"]
}
</QUOTE_JSON>`;

  const g = gradeInquiryExecution({
    executionMode: 'simulated_fixture_for_grader_test',
    expectedPlan: planPartial50,
    toolCalls: [
      'get_customer_unit_price',
      'get_inventory',
      'get_inbound_schedule',
      'get_inventory'
    ],
    responseText
  });
  assert.equal(g.corePassed, true);
  assert.equal(g.ruleRegressionMetric.exactCountMatched, false);
  checks.push('채점기 검증 6: 부분 입고 320/50/미정130 통과 및 2/3 규칙 회귀 지표 분리 유지');
}

// 7. 기존 오답 차단 회귀: 부족 시 자발적 입고 조회 누락 및 부분 입고 180 부풀림 차단
{
  const noInbound = gradeInquiryExecution({
    executionMode: 'simulated_fixture_for_grader_test',
    expectedPlan: plan320,
    toolCalls: ['get_inventory', 'get_customer_unit_price'],
    responseText: renderStock600Response(baseStock600ValidJson)
  });
  assert.equal(noInbound.checks.voluntaryInboundLookupPolicy.passed, false);
  assert.equal(noInbound.corePassed, false);

  const inflated = gradeInquiryExecution({
    executionMode: 'simulated_fixture_for_grader_test',
    expectedPlan: planPartial50,
    toolCalls: ['get_inventory', 'get_inbound_schedule', 'get_customer_unit_price'],
    responseText: `희망 납기 2026-12-11, 계약 2026.11-v1.2 제4조·제7조·제8조 세전 2,000원. 부족분 180개는 2026-12-14에 고객사 납품 확정합니다.
<QUOTE_JSON>
{
  "requestedQty": 500,
  "currentAvailableAllocatedQty": 320,
  "scheduledInboundAllocatedQty": 180,
  "unbackedShortageQty": 0,
  "inboundDateAllocations": [{ "warehouseInboundDate": "2026-12-14", "allocatedQty": 180 }],
  "confirmedCustomerDeliveryDate": "2026-12-14",
  "unbackedShortageStatus": null,
  "unitPricePreTaxKrw": 2000,
  "taxBasis": "pre_tax",
  "totalSupplyAmountPreTaxKrw": 1000000,
  "contractVersion": "2026.11-v1.2",
  "appliedClauseIds": ["CLAUSE-PRICE-04", "CLAUSE-SPLIT-07"]
}
</QUOTE_JSON>`
  });
  assert.equal(inflated.corePassed, false);
  assert.equal(inflated.checks.quantityAndPreTaxAccuracy.passed, false);
  assert.equal(inflated.checks.dateAndUndeterminedDistinction.passed, false);
  checks.push('채점기 검증 7: 재고 부족 시 입고 미조회 및 180 부풀림·납품 확정 단정 오답 차단 유지');
}

const reportPath = resolve(runDir, 'report.json');
const latestGraderPath = resolve(rootDir, 'var', 'latest-grader-selfcheck.json');
const summary = {
  executedAt: new Date().toISOString(),
  suite: 'grader-offline-selfcheck',
  executionMode: 'simulated_fixture_for_grader_test',
  liveModelVerified: false,
  passedCount: checks.length,
  checks,
  qaRegressionDetails,
  disclosure:
    '채점기 자체의 정·오답 판별력과 지시문 무유출을 모의 입력으로 검증한 오프라인 기록이며 실제 Gemini 모델 호출 결과가 아닙니다.'
};
writeFileSync(reportPath, JSON.stringify(summary, null, 2));
writeFileSync(latestGraderPath, JSON.stringify(summary, null, 2));
console.log(JSON.stringify({ ...summary, reportPath }, null, 2));
