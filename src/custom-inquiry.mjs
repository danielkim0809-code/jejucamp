import { randomUUID } from 'node:crypto';
import { fixtures } from './store.mjs';

const ISO_DATE_PARTS_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
export const ALLOWED_SAMSUNG_SCENARIOS = new Set([
  'stock_320',
  'stock_600',
  'partial_inbound_50',
  'empty_inbound',
  'multi_inbound'
]);

/**
 * 기준 데이터(data/synthetic-fixtures.json)에 명시적으로 등록된
 * 거래처 ↔ 품목 ↔ 계약 조합 레지스트리.
 * 이 조합에 명시적으로 일치하지 않는 미등록/누락/불일치 건은 절대 기본 거래처(삼성전자)로 귀속하지 않는다.
 */
export const REGISTERED_CUSTOMER_ITEM_CONTRACTS = Object.freeze([
  {
    pairKey: 'CUST-SAMSUNG-SYNTH::PART-A-CONN',
    customerId: 'CUST-SAMSUNG-SYNTH',
    customerName: '삼성전자',
    customerLabel: '삼성전자 (시연용 가상 고객)',
    customerAliases: Object.freeze([
      'CUST-SAMSUNG-SYNTH',
      '삼성전자',
      '삼성전자 (시연용 가상 고객)',
      '삼성전자(시연용 가상 고객)',
      '삼성전자 (시연용 가상 거래처)',
      '삼성전자(시연용 가상 거래처)',
      '삼성전자 (가상 고객)',
      '삼성전자(가상 고객)',
      '삼성전자 (가상)',
      '삼성전자(가상)'
    ]),
    customerCodePattern: /(?<![A-Za-z0-9_-])CUST-SAMSUNG-SYNTH(?![A-Za-z0-9_-])/i,
    itemCode: 'PART-A-CONN',
    itemName: 'A커넥터',
    itemAliases: Object.freeze(['PART-A-CONN', 'A커넥터', 'A-커넥터']),
    itemCodePattern: /(?<![A-Za-z0-9_-])PART-A-CONN(?![A-Za-z0-9_-])/i,
    itemNameAliasesForProse: Object.freeze(['A커넥터', 'A-커넥터']),
    contractDocumentId: 'CONTRACT-SAMSUNG-SYNTH-2026',
    contractVersion: '2026.11-v1.2',
    unitPricePreTaxKrw: 2000,
    defaultScenarioId: 'stock_320',
    allowedScenarios: ALLOWED_SAMSUNG_SCENARIOS
  },
  {
    pairKey: 'CUST-LGINNOTEK-SYNTH::PART-B-RELAY',
    customerId: 'CUST-LGINNOTEK-SYNTH',
    customerName: '엘지이노텍',
    customerLabel: '엘지이노텍 (검증용 가상 고객)',
    customerAliases: Object.freeze([
      'CUST-LGINNOTEK-SYNTH',
      '엘지이노텍',
      'LG이노텍',
      'LG 이노텍',
      'LG Innotek',
      '엘지이노텍 (시연용 가상 고객)',
      '엘지이노텍(시연용 가상 고객)',
      '엘지이노텍 (검증용 가상 고객)',
      '엘지이노텍(검증용 가상 고객)',
      '엘지이노텍 (가상 고객)',
      '엘지이노텍(가상 고객)',
      '엘지이노텍 (가상)',
      '엘지이노텍(가상)'
    ]),
    customerCodePattern: /(?<![A-Za-z0-9_-])CUST-LGINNOTEK-SYNTH(?![A-Za-z0-9_-])/i,
    itemCode: 'PART-B-RELAY',
    itemName: 'B릴레이',
    itemAliases: Object.freeze(['PART-B-RELAY', 'B릴레이', 'B-릴레이']),
    itemCodePattern: /(?<![A-Za-z0-9_-])PART-B-RELAY(?![A-Za-z0-9_-])/i,
    itemNameAliasesForProse: Object.freeze(['B릴레이', 'B-릴레이']),
    contractDocumentId: 'CONTRACT-LGINNOTEK-SYNTH-2027',
    contractVersion: '2027.01-v2.0',
    unitPricePreTaxKrw: 3500,
    defaultScenarioId: 'alt_b_relay_250',
    allowedScenarios: new Set(['alt_b_relay_250'])
  }
]);

export function findRegisteredContractPair(customerId, itemCode) {
  if (!customerId || !itemCode) return null;
  return (
    REGISTERED_CUSTOMER_ITEM_CONTRACTS.find(
      p => p.customerId === String(customerId).trim() && p.itemCode === String(itemCode).trim()
    ) || null
  );
}

const BASE_FIXED_INQUIRY_IDS = new Set([
  fixtures.inquiry?.inquiryId,
  ...Object.values(fixtures.scenarioOverrides || {})
    .map(s => s?.inquiry?.inquiryId)
    .filter(Boolean)
]);

export function isFixedFixtureInquiryId(inquiryId) {
  return Boolean(inquiryId && BASE_FIXED_INQUIRY_IDS.has(inquiryId));
}

export function isValidCalendarIsoDate(dateStr) {
  if (typeof dateStr !== 'string') return false;
  const m = dateStr.trim().match(ISO_DATE_PARTS_RE);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 2020 || year > 2100) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const utc = new Date(Date.UTC(year, month - 1, day));
  return (
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() === month - 1 &&
    utc.getUTCDate() === day
  );
}

export function buildCustomerItemInquiryText({
  customerName = '삼성전자',
  itemName = 'A커넥터',
  requestedQty,
  requestedDeliveryDate
}) {
  return `${customerName}(시연용 가상 거래처) 구매담당입니다. ${itemName} ${requestedQty}개를 ${requestedDeliveryDate} 희망 납기로 발주 검토 중입니다. 현재 가용재고로 납기 대응이 가능한지, 적용 단가(세전 기준) 및 부족 시 입고 예정일·분할 협의 방안을 계약 근거와 함께 알려주세요.`;
}

export function buildSamsungAConnectorInquiryText({ requestedQty, requestedDeliveryDate }) {
  return buildCustomerItemInquiryText({
    customerName: '삼성전자',
    itemName: 'A커넥터',
    requestedQty,
    requestedDeliveryDate
  });
}

/**
 * 웹/CLI/문서접수에서 전달된 가상 거래처·품목 견적 요청(수량·희망 납기)을 검증한다.
 * - 수량이나 날짜가 누락되었거나 형식이 잘못되면 기본값(500개·2026-12-11)으로 절대 채우지 않는다.
 * - requireExplicitCustomerAndItem=true(거래문서 접수 경로)이거나 customerId/itemCode가 전달된 경우,
 *   등록된 거래처↔품목↔계약 조합에 명시적으로 일치할 때만 통과시키고 미등록/빈값/불일치는 차단한다.
 */
export function validateAndBuildCustomInquiryInput(
  rawInput = {},
  { customInquiryId = null, now = null, requireExplicitCustomerAndItem = false } = {}
) {
  const fieldErrors = {};
  const missingOrInvalidFields = [];

  // 1) 요청 수량 검증 (기본값 500 대체 절대 금지)
  const rawQty = rawInput?.requestedQty;
  let parsedQty = null;
  if (
    rawQty === undefined ||
    rawQty === null ||
    (typeof rawQty === 'string' && rawQty.trim() === '')
  ) {
    fieldErrors.requestedQty = '요청 수량(개)을 입력해 주세요. (기본값 500개로 자동 채우지 않습니다.)';
    missingOrInvalidFields.push('requestedQty');
  } else if (typeof rawQty === 'boolean' || Array.isArray(rawQty) || typeof rawQty === 'object') {
    fieldErrors.requestedQty = '요청 수량은 1개 이상의 양의 정수여야 합니다.';
    missingOrInvalidFields.push('requestedQty');
  } else if (typeof rawQty === 'string') {
    const trimmed = rawQty.trim();
    if (!/^\d+$/.test(trimmed)) {
      fieldErrors.requestedQty = '요청 수량은 소수점이나 문자가 없는 양의 정수(1 이상)로 입력해 주세요.';
      missingOrInvalidFields.push('requestedQty');
    } else {
      parsedQty = Number(trimmed);
    }
  } else if (typeof rawQty === 'number') {
    if (!Number.isInteger(rawQty)) {
      fieldErrors.requestedQty = '요청 수량은 정수(1개 이상)여야 합니다.';
      missingOrInvalidFields.push('requestedQty');
    } else {
      parsedQty = rawQty;
    }
  }

  if (parsedQty !== null && (parsedQty <= 0 || parsedQty > 1000000)) {
    fieldErrors.requestedQty =
      '요청 수량은 1개 이상 1,000,000개 이하의 양의 정수여야 합니다.';
    if (!missingOrInvalidFields.includes('requestedQty')) {
      missingOrInvalidFields.push('requestedQty');
    }
    parsedQty = null;
  }

  // 2) 희망 납기일 검증 (기본값 2026-12-11 대체 절대 금지)
  const rawDate = rawInput?.requestedDeliveryDate;
  let parsedDate = null;
  if (
    rawDate === undefined ||
    rawDate === null ||
    (typeof rawDate === 'string' && rawDate.trim() === '')
  ) {
    fieldErrors.requestedDeliveryDate =
      '희망 납기일(YYYY-MM-DD)을 입력해 주세요. (기본 날짜로 자동 채우지 않습니다.)';
    missingOrInvalidFields.push('requestedDeliveryDate');
  } else if (typeof rawDate !== 'string' || !isValidCalendarIsoDate(rawDate)) {
    fieldErrors.requestedDeliveryDate =
      '유효한 달력 날짜를 YYYY-MM-DD 형식(예: 2026-12-18)으로 입력해 주세요.';
    missingOrInvalidFields.push('requestedDeliveryDate');
  } else {
    parsedDate = rawDate.trim();
  }

  // 3) 거래처·품목·계약 조합 검증
  const hasCustomerField = Object.prototype.hasOwnProperty.call(rawInput || {}, 'customerId');
  const hasItemField = Object.prototype.hasOwnProperty.call(rawInput || {}, 'itemCode');
  const effectiveCustomerId =
    requireExplicitCustomerAndItem || hasCustomerField
      ? String(rawInput?.customerId ?? '').trim()
      : 'CUST-SAMSUNG-SYNTH';
  const effectiveItemCode =
    requireExplicitCustomerAndItem || hasItemField
      ? String(rawInput?.itemCode ?? '').trim()
      : 'PART-A-CONN';

  if (!effectiveCustomerId) {
    fieldErrors.customerId = '등록된 거래처 ID(customerId)가 누락되어 있습니다. 기본 거래처로 자동 채우지 않습니다.';
    missingOrInvalidFields.push('customerId');
  }
  if (!effectiveItemCode) {
    fieldErrors.itemCode = '등록된 품목코드(itemCode)가 누락되어 있습니다.';
    missingOrInvalidFields.push('itemCode');
  }

  const matchedPair =
    effectiveCustomerId && effectiveItemCode
      ? findRegisteredContractPair(effectiveCustomerId, effectiveItemCode)
      : null;

  if (effectiveCustomerId && effectiveItemCode && !matchedPair) {
    fieldErrors.customerId = `등록된 거래처·품목 계약 조합과 일치하지 않습니다(${effectiveCustomerId} / ${effectiveItemCode}).`;
    missingOrInvalidFields.push('customerId');
  }

  // 4) 재고·입고 기준 시나리오 검증
  const rawScenario =
    rawInput?.scenarioId === undefined || rawInput?.scenarioId === null || rawInput?.scenarioId === ''
      ? matchedPair?.defaultScenarioId || 'stock_320'
      : String(rawInput.scenarioId).trim();

  if (matchedPair && !matchedPair.allowedScenarios.has(rawScenario)) {
    fieldErrors.scenarioId = `선택한 재고 시나리오(${rawScenario})가 해당 계약 조합(${matchedPair.pairKey})과 일치하지 않습니다.`;
    missingOrInvalidFields.push('scenarioId');
  } else if (!matchedPair && !ALLOWED_SAMSUNG_SCENARIOS.has(rawScenario) && rawScenario !== 'alt_b_relay_250') {
    fieldErrors.scenarioId = `지원하지 않는 재고 조건 시나리오입니다: ${rawScenario}`;
    missingOrInvalidFields.push('scenarioId');
  }

  if (missingOrInvalidFields.length > 0 || !matchedPair) {
    return {
      valid: false,
      code: 'INVALID_INQUIRY_INPUT',
      missingOrInvalidFields,
      fieldErrors,
      error: Object.values(fieldErrors).join(' ')
    };
  }

  const nowIso = now
    ? now instanceof Date
      ? now.toISOString()
      : new Date(now).toISOString()
    : new Date().toISOString();
  const ymd = nowIso.slice(0, 10).replace(/-/g, '');
  const inquiryId =
    customInquiryId || `INQ-CUSTOM-${ymd}-${randomUUID().slice(0, 8).toUpperCase()}`;

  return {
    valid: true,
    code: 'VALID_CUSTOM_INQUIRY',
    inquiryRecord: {
      inquiryId,
      isCustomInquiry: true,
      isSynthetic: true,
      scenarioId: rawScenario,
      customerId: matchedPair.customerId,
      customerName: matchedPair.customerName,
      customerLabel: matchedPair.customerLabel,
      itemCode: matchedPair.itemCode,
      itemName: matchedPair.itemName,
      requestedQty: parsedQty,
      requestedDeliveryDate: parsedDate,
      inquiryText: buildCustomerItemInquiryText({
        customerName: matchedPair.customerName,
        itemName: matchedPair.itemName,
        requestedQty: parsedQty,
        requestedDeliveryDate: parsedDate
      }),
      createdAt: nowIso,
      updatedAt: nowIso,
      latestDeterministicDraftId: null,
      latestLiveRunId: null,
      latestLiveDraftId: null
    }
  };
}
