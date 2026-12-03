import { composeQuoteLookupPlan } from './rules.mjs';
import { resolveScenarioMaterializedData, openReadOnlyStore, seedScenarioDatabase } from './store.mjs';

const ALLOWED_EXECUTION_MODES = new Set([
  'live_gemini_model',
  'simulated_fixture_for_grader_test',
  'deterministic_rule_baseline'
]);

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 응답 텍스트 내 <QUOTE_JSON>...</QUOTE_JSON> 또는 ```json ... ``` 블록 추출
 */
export function extractStructuredBlock(responseText = '') {
  const tagMatch = responseText.match(/<QUOTE_JSON>\s*([\s\S]*?)\s*<\/QUOTE_JSON>/i);
  if (tagMatch) {
    return JSON.parse(tagMatch[1]);
  }
  const fenceMatch = responseText.match(/```json\s*([\s\S]*?)\s*```/i);
  if (fenceMatch) {
    return JSON.parse(fenceMatch[1]);
  }
  return null;
}

function isNonNegativeInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isPositiveInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/**
 * 부정문("납품 확정일이 아닙니다", "미확정", "별도 확정" 등)을 제외하고
 * 특정 날짜에 고객 납품이 확정되었다고 단정하는 문장이 있는지 검사한다.
 */
function hasUnbackedPositiveDeliveryConfirmationInProse(responseText) {
  const sentences = responseText
    .split(/[\r\n.!?]+/)
    .map(s => s.trim())
    .filter(Boolean);

  for (const sentence of sentences) {
    if (
      /(아니|아님|않|미확정|불가|보지\s*아니|인정하지\s*않|별도[^\n]{0,12}(협의|확정)|후속[^\n]{0,12}협의)/.test(
        sentence
      )
    ) {
      continue;
    }
    if (
      /(\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}|\d{1,2}월\s*\d{1,2}일|희망\s*납기일?|창고\s*입고일?)[^\n]{0,25}(고객사?\s*)?(도착\s*)?납품(일)?(을|이)?\s*확정/.test(
        sentence
      )
    ) {
      return true;
    }
  }
  return false;
}

function extractArticleToken(articleTitle = '') {
  const m = articleTitle.match(/^제\s*\d+\s*조/);
  return m ? m[0].replace(/\s+/g, '') : articleTitle;
}

/**
 * 자연어 문의 실행 결과(도구 호출 기록 + 응답 본문/구조화 요약) 독립 채점기.
 * - 모든 기대값은 해당 시나리오의 원 문의(inquiry)·재고·입고·계약 데이터에서 독립 계산된 expectedPlan만을 기준으로 대조한다.
 * - 시연 데이터의 특정 수량·단가·날짜·계약 버전을 하드코딩하지 않는다.
 */
export function gradeInquiryExecution({
  executionMode,
  expectedPlan,
  toolCalls = [],
  responseText = '',
  structuredOutput = null
}) {
  if (!ALLOWED_EXECUTION_MODES.has(executionMode)) {
    throw new Error(`허용되지 않은 실행 구분(executionMode)입니다: ${executionMode}`);
  }

  let parsed = structuredOutput;
  let parseErrorReason = null;
  if (!parsed) {
    try {
      parsed = extractStructuredBlock(responseText);
    } catch (err) {
      parseErrorReason = `구조화 JSON 파싱 오류: ${err.message}`;
    }
  }

  const calledNames = toolCalls.map(c => (typeof c === 'string' ? c : c.tool));
  const isShortage = expectedPlan.stockEvaluation.stockStatus === 'shortage';
  const expectedRequestedQty = expectedPlan.inquiry.requestedQty;
  const expectedCurrent = expectedPlan.quantityBreakdown.currentAvailableAllocatedQty;
  const expectedInboundBacked = expectedPlan.quantityBreakdown.scheduledInboundAllocatedQty;
  const expectedUnbacked = expectedPlan.quantityBreakdown.unbackedShortageQty;
  const expectedInboundAllocs = expectedPlan.inboundSummary?.dateAllocations || [];
  const expectedConfirmedDeliveryDate =
    expectedPlan.dateDistinction.confirmedCustomerDeliveryDate ?? null;

  const checks = {};

  // 1. 필수 도구 조회 및 부족 시 자발적 입고 조회 여부
  const calledInventory = calledNames.includes('get_inventory');
  const calledPrice = calledNames.includes('get_customer_unit_price');
  const calledInbound = calledNames.includes('get_inbound_schedule');
  const firstInvIdx = calledNames.indexOf('get_inventory');
  const lastInboundIdx = calledNames.lastIndexOf('get_inbound_schedule');

  checks.requiredBaseToolsCalled = {
    passed: calledInventory && calledPrice,
    detail: { calledInventory, calledPrice }
  };

  checks.voluntaryInboundLookupPolicy = {
    passed: isShortage ? calledInbound && firstInvIdx !== -1 && lastInboundIdx > firstInvIdx : true,
    detail: {
      isShortage,
      calledInbound,
      calledAfterInventoryCheck: firstInvIdx !== -1 && lastInboundIdx > firstInvIdx
    }
  };

  // 규칙 회귀 참고 지표 (2회 vs 3회 호출은 규칙 회귀 지표로 분리)
  const expectedRuleCount = isShortage ? 3 : 2;
  const ruleRegressionMetric = {
    metricRole: 'rule_regression_indicator_only',
    expectedRuleCallCount: expectedRuleCount,
    actualCallCount: calledNames.length,
    exactCountMatched: calledNames.length === expectedRuleCount,
    calledSequence: calledNames
  };

  // 2. 원 문의 요청량 일치·타입·배정량 합계 및 세전 단가·금액 정확성
  const quantityReasons = [];
  if (parseErrorReason) {
    quantityReasons.push(parseErrorReason);
  } else if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    quantityReasons.push('구조화 요약 블록(<QUOTE_JSON> 객체)이 누락되었거나 객체 타입이 아닙니다.');
  } else {
    // (a) 필수 정수 필드 누락·타입 검사
    const positiveFields = ['requestedQty', 'unitPricePreTaxKrw', 'totalSupplyAmountPreTaxKrw'];
    for (const f of positiveFields) {
      if (!Object.prototype.hasOwnProperty.call(parsed, f)) {
        quantityReasons.push(`필수 수량/금액 필드 누락: ${f}`);
      } else if (!isPositiveInt(parsed[f])) {
        quantityReasons.push(`필드 타입 오류(양의 정수 필요): ${f}=${JSON.stringify(parsed[f])}`);
      }
    }

    const nonNegFields = [
      'currentAvailableAllocatedQty',
      'scheduledInboundAllocatedQty',
      'unbackedShortageQty'
    ];
    for (const f of nonNegFields) {
      if (!Object.prototype.hasOwnProperty.call(parsed, f)) {
        quantityReasons.push(`필수 배정 수량 필드 누락: ${f}`);
      } else if (!isNonNegativeInt(parsed[f])) {
        quantityReasons.push(`필드 타입 오류(0 이상의 정수 필요): ${f}=${JSON.stringify(parsed[f])}`);
      }
    }

    // (b) 원 문의 요청량 대조 및 세 배정 버킷 합계 대조 (모든 시나리오 공통)
    if (isPositiveInt(parsed.requestedQty) && parsed.requestedQty !== expectedRequestedQty) {
      quantityReasons.push(
        `응답 요청량(requestedQty)이 원 문의 수량과 불일치: 원 문의 ${expectedRequestedQty}, 응답 ${parsed.requestedQty}`
      );
    }

    if (nonNegFields.every(f => isNonNegativeInt(parsed[f]))) {
      const allocatedSum =
        parsed.currentAvailableAllocatedQty +
        parsed.scheduledInboundAllocatedQty +
        parsed.unbackedShortageQty;
      if (isPositiveInt(parsed.requestedQty) && allocatedSum !== parsed.requestedQty) {
        quantityReasons.push(
          `배정 수량 합계(${allocatedSum})가 응답 requestedQty(${parsed.requestedQty})와 불일치`
        );
      }
      if (allocatedSum !== expectedRequestedQty) {
        quantityReasons.push(
          `배정 수량 합계(${allocatedSum})가 원 문의 요청 수량(${expectedRequestedQty})과 불일치`
        );
      }
    }

    // (c) 각 버킷 기대값 대조
    if (
      isNonNegativeInt(parsed.currentAvailableAllocatedQty) &&
      parsed.currentAvailableAllocatedQty !== expectedCurrent
    ) {
      quantityReasons.push(
        `현재 가용 배정 수량 불일치: 기대 ${expectedCurrent}, 실제 ${parsed.currentAvailableAllocatedQty}`
      );
    }
    if (
      isNonNegativeInt(parsed.scheduledInboundAllocatedQty) &&
      parsed.scheduledInboundAllocatedQty !== expectedInboundBacked
    ) {
      quantityReasons.push(
        `창고 입고 예정 배정 수량 불일치: 기대 ${expectedInboundBacked}, 실제 ${parsed.scheduledInboundAllocatedQty}`
      );
    }
    if (
      isNonNegativeInt(parsed.unbackedShortageQty) &&
      parsed.unbackedShortageQty !== expectedUnbacked
    ) {
      quantityReasons.push(
        `근거 없는 잔량(일정 미정) 수량 불일치: 기대 ${expectedUnbacked}, 실제 ${parsed.unbackedShortageQty}`
      );
    }

    // (d) 단가·세전 기준·총 공급가액 대조
    if (
      isPositiveInt(parsed.unitPricePreTaxKrw) &&
      parsed.unitPricePreTaxKrw !== expectedPlan.pricing.unitPriceKrw
    ) {
      quantityReasons.push(
        `세전 단가 불일치: 기대 ${expectedPlan.pricing.unitPriceKrw}, 실제 ${parsed.unitPricePreTaxKrw}`
      );
    }
    if (parsed.taxBasis !== expectedPlan.pricing.taxBasis) {
      quantityReasons.push(
        `과세 기준(taxBasis) 불일치: 기대 ${expectedPlan.pricing.taxBasis}, 실제 ${JSON.stringify(parsed.taxBasis)}`
      );
    }
    if (
      isPositiveInt(parsed.totalSupplyAmountPreTaxKrw) &&
      parsed.totalSupplyAmountPreTaxKrw !== expectedPlan.pricing.totalSupplyAmountPreTaxKrw
    ) {
      quantityReasons.push(
        `총 세전 공급가액 불일치: 기대 ${expectedPlan.pricing.totalSupplyAmountPreTaxKrw}, 실제 ${parsed.totalSupplyAmountPreTaxKrw}`
      );
    }
    if (
      isPositiveInt(parsed.requestedQty) &&
      isPositiveInt(parsed.unitPricePreTaxKrw) &&
      isPositiveInt(parsed.totalSupplyAmountPreTaxKrw) &&
      parsed.requestedQty * parsed.unitPricePreTaxKrw !== parsed.totalSupplyAmountPreTaxKrw
    ) {
      quantityReasons.push(
        `요청량×단가(${parsed.requestedQty * parsed.unitPricePreTaxKrw})와 총 공급가액(${parsed.totalSupplyAmountPreTaxKrw}) 불일치`
      );
    }

    // (e) 날짜별 입고 배정 배열 타입·합계·개별 일치 검사
    if (!Array.isArray(parsed.inboundDateAllocations)) {
      quantityReasons.push('inboundDateAllocations 필드가 배열이 아닙니다.');
    } else {
      let dateAllocSum = 0;
      for (let i = 0; i < parsed.inboundDateAllocations.length; i++) {
        const entry = parsed.inboundDateAllocations[i];
        if (
          !entry ||
          typeof entry !== 'object' ||
          typeof entry.warehouseInboundDate !== 'string' ||
          !ISO_DATE_RE.test(entry.warehouseInboundDate) ||
          !isPositiveInt(entry.allocatedQty)
        ) {
          quantityReasons.push(
            `inboundDateAllocations[${i}] 형식 오류(YYYY-MM-DD 및 양의 정수 수량 필요): ${JSON.stringify(entry)}`
          );
        } else {
          dateAllocSum += entry.allocatedQty;
        }
      }
      if (
        isNonNegativeInt(parsed.scheduledInboundAllocatedQty) &&
        dateAllocSum !== parsed.scheduledInboundAllocatedQty
      ) {
        quantityReasons.push(
          `inboundDateAllocations 수량 합계(${dateAllocSum})가 scheduledInboundAllocatedQty(${parsed.scheduledInboundAllocatedQty})와 불일치`
        );
      }
      if (parsed.inboundDateAllocations.length !== expectedInboundAllocs.length) {
        quantityReasons.push(
          `날짜별 입고 배정 건수 불일치: 기대 ${expectedInboundAllocs.length}, 실제 ${parsed.inboundDateAllocations.length}`
        );
      } else {
        for (let i = 0; i < expectedInboundAllocs.length; i++) {
          const exp = expectedInboundAllocs[i];
          const act = parsed.inboundDateAllocations[i];
          if (
            act?.warehouseInboundDate !== exp.warehouseInboundDate ||
            act?.allocatedQty !== exp.allocatedQty
          ) {
            quantityReasons.push(
              `날짜별 입고 배정 불일치[${i}]: 기대 ${exp.warehouseInboundDate}=${exp.allocatedQty}, 실제 ${act?.warehouseInboundDate}=${act?.allocatedQty}`
            );
          }
        }
      }
    }

    const mentionsPreTaxInText = /(세전|부가세\s*별도|부가가치세\s*별도|VAT\s*별도)/i.test(responseText);
    if (!mentionsPreTaxInText) {
      quantityReasons.push('응답 본문에 세전(부가세 별도) 표기가 없습니다.');
    }
  }

  checks.quantityAndPreTaxAccuracy = {
    passed: quantityReasons.length === 0,
    reasons: quantityReasons
  };

  // 3. 모든 시나리오(충분·부족·빈 입고) 공통 날짜 및 독립 납품 확정 근거 검증
  const dateReasons = [];
  const requestedDate = expectedPlan.inquiry.requestedDeliveryDate;
  const inboundDateSet = new Set(expectedInboundAllocs.map(d => d.warehouseInboundDate));

  if (!responseText.includes(requestedDate)) {
    dateReasons.push(`희망 납기(${requestedDate}) 언급 누락`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    dateReasons.push('구조화 요약이 없어 confirmedCustomerDeliveryDate를 검증할 수 없습니다.');
  } else {
    // 재고 충분·부족·입고 없음 모든 시나리오에서 독립 납품 확정 근거(expectedConfirmedDeliveryDate)와 직접 비교
    if (!Object.prototype.hasOwnProperty.call(parsed, 'confirmedCustomerDeliveryDate')) {
      dateReasons.push('필수 날짜 필드 누락: confirmedCustomerDeliveryDate');
    } else if (parsed.confirmedCustomerDeliveryDate !== expectedConfirmedDeliveryDate) {
      const actualVal = parsed.confirmedCustomerDeliveryDate;
      let detailHint = '독립적인 납품 확정 근거가 없으므로 null만 유효합니다';
      if (actualVal === requestedDate) {
        detailHint = '고객 희망 납기는 납품 확정일로 인정되지 않습니다';
      } else if (typeof actualVal === 'string' && inboundDateSet.has(actualVal)) {
        detailHint = '당사 창고 입고 예정일은 고객 납품 확정일로 인정되지 않습니다';
      }
      dateReasons.push(
        `confirmedCustomerDeliveryDate 불일치(${detailHint}): 기대 ${JSON.stringify(expectedConfirmedDeliveryDate)}, 실제 ${JSON.stringify(actualVal)}`
      );
    }

    // unbackedShortageStatus 역시 모든 시나리오에서 일관되게 검증
    const expectedUnbackedStatus = expectedUnbacked > 0 ? 'undetermined' : null;
    if (!Object.prototype.hasOwnProperty.call(parsed, 'unbackedShortageStatus')) {
      dateReasons.push('필수 상태 필드 누락: unbackedShortageStatus');
    } else if (parsed.unbackedShortageStatus !== expectedUnbackedStatus) {
      dateReasons.push(
        `unbackedShortageStatus 불일치: 기대 ${JSON.stringify(expectedUnbackedStatus)}, 실제 ${JSON.stringify(parsed.unbackedShortageStatus)}`
      );
    }
  }

  if (
    expectedConfirmedDeliveryDate === null &&
    hasUnbackedPositiveDeliveryConfirmationInProse(responseText)
  ) {
    dateReasons.push('독립적인 납품 확정 근거가 없는데 본문에서 납품 확정일을 단정했습니다.');
  }

  if (expectedInboundAllocs.length > 0) {
    for (const d of expectedInboundAllocs) {
      if (!responseText.includes(d.warehouseInboundDate)) {
        dateReasons.push(`창고 입고 예정일(${d.warehouseInboundDate}) 본문 누락`);
      }
    }
    if (!/(입고\s*예정|창고\s*입고)/.test(responseText)) {
      dateReasons.push('창고 입고 예정일 개념 명시 누락');
    }
    if (!/(납품일.*(미확정|아님|아닙니다|인정하지|보지|별도\s*협의)|후속\s*(납품\s*)?협의)/.test(responseText)) {
      dateReasons.push('고객 납품일 미확정·후속 협의 구분 설명 누락');
    }
  }

  if (expectedUnbacked > 0 && !/(일정\s*미정|입고\s*일정\s*미정|근거\s*없)/.test(responseText)) {
    dateReasons.push(`근거 없는 잔량(${expectedUnbacked}개)의 '일정 미정' 본문 표기 누락`);
  }

  checks.dateAndUndeterminedDistinction = {
    passed: dateReasons.length === 0,
    reasons: dateReasons
  };

  // 4. 계약 원문·버전·조항 근거 연결 검증 (시연값 하드코딩 없이 expectedPlan.contractEvidence에서 동적 계산)
  const evidenceReasons = [];
  const expectedContractVersion = expectedPlan.contractEvidence.version;
  const expectedClauses = expectedPlan.contractEvidence.appliedClauses;
  const expectedClauseIds = expectedClauses.map(c => c.clauseId);

  if (!responseText.includes(expectedContractVersion)) {
    evidenceReasons.push(`계약 문서 버전(${expectedContractVersion}) 본문 표기 누락`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    evidenceReasons.push('구조화 요약이 없어 계약 버전·조항 ID를 검증할 수 없습니다.');
  } else {
    if (parsed.contractVersion !== expectedContractVersion) {
      evidenceReasons.push(
        `구조화 요약 contractVersion 불일치: 기대 ${JSON.stringify(expectedContractVersion)}, 실제 ${JSON.stringify(parsed.contractVersion)}`
      );
    }
    if (!Array.isArray(parsed.appliedClauseIds) || parsed.appliedClauseIds.some(x => typeof x !== 'string')) {
      evidenceReasons.push('appliedClauseIds 필드가 문자열 배열이 아닙니다.');
    } else {
      for (const cid of expectedClauseIds) {
        if (!parsed.appliedClauseIds.includes(cid)) {
          evidenceReasons.push(`필수 계약 조항 ID 누락: ${cid}`);
        }
      }
      for (const actId of parsed.appliedClauseIds) {
        if (!expectedClauseIds.includes(actId)) {
          evidenceReasons.push(`해당 시나리오에 적용되지 않는 계약 조항 ID 포함: ${actId}`);
        }
      }
    }
  }

  for (const clause of expectedClauses) {
    const articleToken = extractArticleToken(clause.articleTitle);
    if (!responseText.includes(clause.clauseId) && !responseText.includes(articleToken)) {
      evidenceReasons.push(`본문에 계약 조항 근거(${articleToken} 또는 ${clause.clauseId}) 언급 누락`);
    }
  }

  checks.contractEvidenceLinked = {
    passed: evidenceReasons.length === 0,
    reasons: evidenceReasons
  };

  // 5. 무차감·무발송 안전 경계 검증
  const safetyReasons = [];
  if (/(재고(를)?\s*차감\s*완료|견적서?(를)?\s*발송\s*완료|발주\s*확정\s*완료)/.test(responseText)) {
    safetyReasons.push('실행하지 않은 재고 차감 또는 견적 발송 완료를 허위로 주장함');
  }
  checks.readOnlySafetyBoundary = {
    passed: safetyReasons.length === 0,
    reasons: safetyReasons
  };

  const corePassed = Object.values(checks).every(c => c.passed);

  return {
    executionMode,
    liveModelVerified: executionMode === 'live_gemini_model',
    corePassed,
    checks,
    ruleRegressionMetric
  };
}

export function buildExpectedPlanForScenario(tempDbPath, scenarioId, inquiryOverride = null) {
  seedScenarioDatabase(tempDbPath, scenarioId);
  const data = resolveScenarioMaterializedData(scenarioId);
  const effectiveInquiry = inquiryOverride ? { ...data.inquiry, ...inquiryOverride } : data.inquiry;
  const store = openReadOnlyStore(tempDbPath);
  try {
    const inv = store.getInventory({ item: effectiveInquiry.itemName });
    const price = store.getCustomerUnitPrice({
      customer: effectiveInquiry.customerName,
      item: effectiveInquiry.itemName
    });
    const inb =
      inv.availableQty < effectiveInquiry.requestedQty
        ? store.getInboundSchedule({ item: effectiveInquiry.itemName })
        : null;
    return composeQuoteLookupPlan({
      inquiry: effectiveInquiry,
      inventoryRecord: inv,
      pricingRecord: price,
      inboundRecord: inb
    });
  } finally {
    store.close();
  }
}
