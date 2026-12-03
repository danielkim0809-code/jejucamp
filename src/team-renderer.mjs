import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { composeQuoteLookupPlan } from './rules.mjs';
import { buildExpectedPlanForScenario, gradeInquiryExecution } from './grader.mjs';
import { resolveScenarioMaterializedData, openReadOnlyStore, seedScenarioDatabase } from './store.mjs';

const EXPECTED_TEAM_MODELS = {
  coordinator_agent: 'gemini-3.8-flash',
  intake_agent: 'gemini-3.5-flash-lite',
  supply_agent: 'gemini-3.8-flash',
  contract_agent: 'gemini-3.8-flash',
  response_agent: 'gemini-3.5-flash-lite'
};

const KOREAN_UNIT_MULTIPLIERS = {
  십: 10,
  백: 100,
  천: 1000,
  만: 10000,
  십만: 100000,
  백만: 1000000,
  천만: 10000000,
  억: 100000000
};

// 조사·일반 명사("삼성전자", "일정", "다만", "원문" 등) 오탐을 막기 위해 앞에 한글 음절이 없을 때만 매칭
const HANGUL_NUMERIC_UNIT_RE =
  /(?<![가-힣])(?:(?:[일이삼사오육칠팔구]?[십백천][일이삼사오육칠팔구십백천만억]*|[일이삼사오육칠팔구]?[만억][일이삼사오육칠팔구십백천만억]*|[일이삼사오육칠팔구])\s*(?:원|개|EA|일|월|년|주|개월|퍼센트)|(?:한|두|세|네|다섯|여섯|일곱|여덟|아홉|열|스무)\s*(?:개|일|주|달|개월))/g;

function formatKrw(n) {
  return Number(n).toLocaleString('ko-KR') + '원';
}

function normalizeStructuredReturn(val) {
  if (!val) return null;
  if (typeof val === 'string') {
    try {
      return JSON.parse(val);
    } catch {
      return { __unparsedRaw: val };
    }
  }
  if (typeof val === 'object' && val.result !== undefined && Object.keys(val).length === 1) {
    return normalizeStructuredReturn(val.result);
  }
  return val;
}

function normalizeIsoDateParts(yearStr, monthStr, dayStr) {
  return `${yearStr}-${String(monthStr).padStart(2, '0')}-${String(dayStr).padStart(2, '0')}`;
}

/**
 * 하위 에이전트의 구조화 출력을 events(textParts), events(functionResponses), delegations(delegationReturn)
 * 세 경로에서 모두 수집하고, 경로 간 불일치(단일 위치 변조 포함) 여부를 함께 점검한다.
 */
function collectAgentStructuredSnapshots(agentName, delegations, events) {
  const snapshotDiscrepancies = [];
  const snapshots = [];

  const agentTextEvents = events.filter(
    e => e.author === agentName && Array.isArray(e.textParts) && e.textParts.length > 0
  );
  let eventJson = null;
  if (agentTextEvents.length > 0) {
    const rawText = agentTextEvents[agentTextEvents.length - 1].textParts.join('\n').trim();
    try {
      eventJson = JSON.parse(rawText);
      snapshots.push({ source: 'event_text_json', value: eventJson });
    } catch {
      snapshotDiscrepancies.push(`${agentName} 이벤트 JSON 파싱 실패`);
    }
  }

  const matchingDelegations = delegations.filter(d => d.delegatedTo === agentName);
  const lastDelegation = matchingDelegations.length
    ? matchingDelegations[matchingDelegations.length - 1]
    : null;
  const delegationJson = normalizeStructuredReturn(lastDelegation?.delegationReturn);
  if (delegationJson) {
    if (delegationJson.__unparsedRaw !== undefined) {
      snapshotDiscrepancies.push(`${agentName} delegationReturn 구조화 파싱 실패`);
    } else {
      snapshots.push({ source: 'delegation_return', value: delegationJson });
    }
  }

  const matchingFrs = [];
  for (const ev of events) {
    for (const fr of ev.functionResponses || []) {
      if (fr.name === agentName && fr.response !== undefined) {
        matchingFrs.push(fr.response);
      }
    }
  }
  const frJson = matchingFrs.length
    ? normalizeStructuredReturn(matchingFrs[matchingFrs.length - 1])
    : null;
  if (frJson) {
    if (frJson.__unparsedRaw !== undefined) {
      snapshotDiscrepancies.push(`${agentName} functionResponse 구조화 파싱 실패`);
    } else {
      snapshots.push({ source: 'event_function_response', value: frJson });
    }
  }

  // 서로 다른 기록 경로에 동일 필드가 모두 정의되어 있을 때 값이 다르면 변조/불일치로 기록
  for (let i = 0; i < snapshots.length; i += 1) {
    for (let j = i + 1; j < snapshots.length; j += 1) {
      const a = snapshots[i];
      const b = snapshots[j];
      if (!a.value || !b.value || typeof a.value !== 'object' || typeof b.value !== 'object') {
        continue;
      }
      const allKeys = new Set([...Object.keys(a.value), ...Object.keys(b.value)]);
      for (const key of allKeys) {
        if (a.value[key] !== undefined && b.value[key] !== undefined) {
          if (JSON.stringify(a.value[key]) !== JSON.stringify(b.value[key])) {
            snapshotDiscrepancies.push(
              `${agentName} 기록 경로 간 '${key}' 불일치 (${a.source} vs ${b.source})`
            );
          }
        }
      }
    }
  }

  // ADK FunctionResponse는 null 필드를 생략(exclude_none=True)하므로 eventJson을 기저로 병합
  const merged =
    snapshots.length > 0
      ? Object.assign({}, ...(eventJson ? [eventJson] : []), ...(frJson ? [frJson] : []), ...(delegationJson ? [delegationJson] : []))
      : null;

  return {
    merged,
    lastDelegation,
    snapshots,
    snapshotDiscrepancies
  };
}

/**
 * 인사말(greetingLine)·맺음말(closingCautionLine)에는 어떠한 숫자·수량·금액·날짜도 허용하지 않는다.
 */
function auditZeroNumbersAndDatesInEnvelope(text, fieldName) {
  const reasons = [];
  if (typeof text !== 'string' || !text.trim()) {
    reasons.push(`response_agent ${fieldName}이 비어 있거나 문자열이 아닙니다.`);
    return reasons;
  }

  const digitMatches = text.match(/[0-9０-９][0-9０-９,./:-]*/g);
  if (digitMatches && digitMatches.length > 0) {
    reasons.push(
      `response_agent ${fieldName}에 허용되지 않은 숫자·날짜 표기가 포함됨: ${digitMatches.join(', ')}`
    );
  }

  const hangulMatches = text.match(HANGUL_NUMERIC_UNIT_RE);
  if (hangulMatches && hangulMatches.length > 0) {
    reasons.push(
      `response_agent ${fieldName}에 허용되지 않은 한글 수량·금액·날짜 표현이 포함됨: ${hangulMatches.join(', ')}`
    );
  }

  return reasons;
}

/**
 * 본문 문단(supplyGuidanceParagraph / pricingAndContractParagraph) 안의 모든 조항 식별자·날짜·금액·수량·숫자를 추출해
 * 검증된 MCP 사실값과 하나라도 어긋나거나 필수 검증값이 빠지면 실패 사유를 반환한다.
 */
function auditParagraphAgainstVerifiedFacts(text, fieldName, spec) {
  const reasons = [];
  if (typeof text !== 'string' || !text.trim()) {
    reasons.push(`response_agent ${fieldName}이 비어 있거나 문자열이 아닙니다.`);
    return reasons;
  }

  const {
    allowedIdentifiers = [],
    allowedClauseIds = new Set(),
    allowedArticlePrefixes = new Set(),
    requiredSubstrings = [],
    allowedDates = new Set(),
    requiredDates = [],
    allowedAmountsKrw = new Set(),
    allowedQuantities = new Set(),
    allowedAllNumbers = new Set(),
    requiredNumericValues = [],
    expectedUnitPriceKrw = null,
    expectedTotalSupplyAmountKrw = null,
    expectedRequestedQty = null,
    expectedCurrentAllocatedQty = null,
    expectedUnbackedShortageQty = null
  } = spec;

  for (const req of requiredSubstrings) {
    const matched =
      req.pattern instanceof RegExp ? req.pattern.test(text) : text.includes(req.value);
    if (!matched) {
      reasons.push(`response_agent ${fieldName}에 검증된 ${req.label}(${req.value}) 표기가 누락됨`);
    }
  }

  // 조항 ID 및 '제N조' 언급이 있다면 모두 검증된 적용 조항 집합 안에 있어야 함
  const mentionedClauseIds = text.match(/CLAUSE-[A-Z0-9-]+/g) || [];
  for (const cid of mentionedClauseIds) {
    if (!allowedClauseIds.has(cid)) {
      reasons.push(`response_agent ${fieldName}에 미검증 계약 조항 ID 노출: ${cid}`);
    }
  }

  const mentionedArticles = text.match(/제\s*\d+\s*조/g) || [];
  for (const rawArt of mentionedArticles) {
    const normalizedArt = rawArt.replace(/\s+/g, '');
    if (!allowedArticlePrefixes.has(normalizedArt)) {
      reasons.push(`response_agent ${fieldName}에 미검증 계약 조문 번호 노출: ${rawArt}`);
    }
  }

  // 납품 확정일 오인 주장 차단
  const falseConfirmRe =
    /(\d{4}\s*[-./]\s*\d{1,2}\s*[-./]\s*\d{1,2}|\d{4}\s*년\s*\d{1,2}\s*월\s*\d{1,2}\s*일|\d{1,2}\s*월\s*\d{1,2}\s*일)[^.\n]{0,25}?(?:고객\s*)?납품\s*확정/g;
  for (const m of text.matchAll(falseConfirmRe)) {
    const sentenceWindow = text.slice(Math.max(0, m.index - 10), m.index + m[0].length + 25);
    if (!/(?:아니|미확정|않|별도|불가|null)/i.test(sentenceWindow)) {
      reasons.push(`response_agent ${fieldName}에서 날짜를 고객 납품 확정일로 단정함: ${m[0]}`);
    }
  }

  // 1) 정확히 일치하는 검증된 식별자 문자열만 마스킹 (길이가 긴 문자열 우선)
  let working = text;
  const sortedIds = [...new Set(allowedIdentifiers.filter(Boolean))].sort(
    (a, b) => b.length - a.length
  );
  for (const idStr of sortedIds) {
    working = working.split(idStr).join(' __ID__ ');
  }

  // 2) 전체 연-월-일 날짜 추출 및 검증
  const observedDates = new Set();
  working = working.replace(
    /\b(\d{4})\s*[-./]\s*(\d{1,2})\s*[-./]\s*(\d{1,2})\b/g,
    (full, y, m, d) => {
      const iso = normalizeIsoDateParts(y, m, d);
      observedDates.add(iso);
      if (!allowedDates.has(iso)) {
        reasons.push(`response_agent ${fieldName}에 미검증 날짜 노출: ${full} (정규화=${iso})`);
      }
      return ' __DATE__ ';
    }
  );

  working = working.replace(
    /(\d{4})\s*년\s*(\d{1,2})\s*월\s*(\d{1,2})\s*일/g,
    (full, y, m, d) => {
      const iso = normalizeIsoDateParts(y, m, d);
      observedDates.add(iso);
      if (!allowedDates.has(iso)) {
        reasons.push(`response_agent ${fieldName}에 미검증 한글 날짜 노출: ${full} (정규화=${iso})`);
      }
      return ' __DATE__ ';
    }
  );

  // 연도 없는 '12월 25일' 또는 '12/25' 형태의 불명확/미검증 날짜 차단
  const partialKorDates = working.match(/\d{1,2}\s*월\s*\d{1,2}\s*일/g) || [];
  for (const pd of partialKorDates) {
    reasons.push(`response_agent ${fieldName}에 연도 미명시 또는 미검증 날짜 노출: ${pd}`);
  }
  working = working.replace(/\d{1,2}\s*월\s*\d{1,2}\s*일/g, ' __BAD_DATE__ ');

  const slashDates = working.match(/(?<![0-9A-Za-z_])\d{1,2}\/\d{1,2}(?![0-9A-Za-z_])/g) || [];
  for (const sd of slashDates) {
    reasons.push(`response_agent ${fieldName}에 슬래시 약식 날짜 노출: ${sd}`);
  }
  working = working.replace(/(?<![0-9A-Za-z_])\d{1,2}\/\d{1,2}(?![0-9A-Za-z_])/g, ' __BAD_DATE__ ');

  for (const reqDate of requiredDates) {
    if (!observedDates.has(reqDate)) {
      reasons.push(`response_agent ${fieldName}에 필수 검증 날짜(${reqDate}) 표기가 누락됨`);
    }
  }

  // 3) 순수 한글 수사+단위 표현 차단 ("구천원", "이백만원", "오백개" 등)
  const hangulUnitNums = working.match(HANGUL_NUMERIC_UNIT_RE) || [];
  for (const hTok of hangulUnitNums) {
    reasons.push(`response_agent ${fieldName}에 미검증 한글 수사 표현 노출: ${hTok}`);
  }

  const observedNumbers = new Set();

  function validateExtractedNumber(value, rawToken, rawUnit, prefix) {
    observedNumbers.add(value);
    const isCurrency = rawUnit === '원' || rawUnit === 'KRW' || rawUnit === '(KRW)';
    const isQuantity = rawUnit === '개' || rawUnit === 'EA';
    const isForbiddenUnit =
      rawUnit && !isCurrency && !isQuantity;

    if (isForbiddenUnit) {
      reasons.push(
        `response_agent ${fieldName}에 허용되지 않은 단위 수치 노출: ${rawToken}${rawUnit}`
      );
      return;
    }

    if (isCurrency) {
      if (!allowedAmountsKrw.has(value)) {
        reasons.push(
          `response_agent ${fieldName}에 미검증 금액 노출: ${rawToken}${rawUnit} (검증 허용 금액=${[...allowedAmountsKrw].join(', ') || '없음'})`
        );
      }
      const isUnitPriceContext =
        /(?:개당(?:\s*단가)?|적용\s*단가|거래\s*단가|공급\s*단가|단가)\s*:?\s*[^0-9_:/\n]{0,12}$/.test(
          prefix
        );
      const isTotalAmountContext =
        !isUnitPriceContext &&
        /(?:총\s*(?:세전\s*)?공급가액|총\s*금액|총액|합계)\s*:?\s*(?![^0-9_\n]*(?:개당|단가))[^0-9_/\n]{0,12}$/.test(
          prefix
        );
      if (expectedUnitPriceKrw !== null && isUnitPriceContext && value !== expectedUnitPriceKrw) {
        reasons.push(
          `response_agent ${fieldName} 개당 단가 모순: 초안=${value}, 검증값=${expectedUnitPriceKrw}`
        );
      }
      if (
        expectedTotalSupplyAmountKrw !== null &&
        isTotalAmountContext &&
        value !== expectedTotalSupplyAmountKrw
      ) {
        reasons.push(
          `response_agent ${fieldName} 총 공급가액 모순: 초안=${value}, 검증값=${expectedTotalSupplyAmountKrw}`
        );
      }
      return;
    }

    if (isQuantity) {
      if (!allowedQuantities.has(value)) {
        reasons.push(
          `response_agent ${fieldName}에 미검증 수량 노출: ${rawToken}${rawUnit} (검증 허용 수량=${[...allowedQuantities].join(', ') || '없음'})`
        );
      }
      if (
        expectedRequestedQty !== null &&
        /요청\s*수량[^0-9_]{0,10}$/.test(prefix) &&
        value !== expectedRequestedQty
      ) {
        reasons.push(
          `response_agent ${fieldName} 요청 수량 모순: 초안=${value}, 검증값=${expectedRequestedQty}`
        );
      }
      if (
        expectedCurrentAllocatedQty !== null &&
        /(?:우선\s*배정\s*수량|우선\s*대응\s*수량)[^0-9_]{0,10}$/.test(prefix) &&
        value !== expectedCurrentAllocatedQty
      ) {
        reasons.push(
          `response_agent ${fieldName} 현재 가용 배정 수량 모순: 초안=${value}, 검증값=${expectedCurrentAllocatedQty}`
        );
      }
      if (
        expectedUnbackedShortageQty !== null &&
        /(?:미확보\s*잔량|부족\s*잔량)[^0-9_]{0,10}$/.test(prefix) &&
        value !== expectedUnbackedShortageQty
      ) {
        reasons.push(
          `response_agent ${fieldName} 미확보 잔량 모순: 초안=${value}, 검증값=${expectedUnbackedShortageQty}`
        );
      }
      return;
    }

    // 단위 없는 단독 숫자("단가는 9,000입니다" 등)도 허용 숫자 집합 및 문맥과 대조
    if (!allowedAllNumbers.has(value)) {
      reasons.push(`response_agent ${fieldName}에 미검증 숫자 노출: ${rawToken}`);
    }
    if (
      expectedUnitPriceKrw !== null &&
      /(?:개당(?:\s*단가)?|적용\s*단가|거래\s*단가|공급\s*단가|단가)[^0-9_]{0,14}$/.test(prefix) &&
      value !== expectedUnitPriceKrw
    ) {
      reasons.push(
        `response_agent ${fieldName} 단가 숫자 모순: 초안=${value}, 검증값=${expectedUnitPriceKrw}`
      );
    }
  }

  // 4) 숫자 + 한글 배수 단위("100만원", "9천원" 등) 추출·환산 검증
  const korMultRe = /(\d[\d,]*)\s*(천만|백만|십만|억|만|천|백|십)\s*(\(KRW\)|KRW|원|개|EA)?/g;
  working = working.replace(korMultRe, (full, rawDigits, multWord, unitWord, offset, whole) => {
    const base = Number(rawDigits.replace(/,/g, ''));
    const mult = KOREAN_UNIT_MULTIPLIERS[multWord];
    const computed = base * mult;
    const prefix = whole.slice(Math.max(0, offset - 18), offset);
    validateExtractedNumber(computed, `${rawDigits}${multWord}`, unitWord || '', prefix);
    return ' __NUM__ ';
  });

  // 5) 일반 아라비아 숫자 토큰 추출·검증
  const digitRe = /(\d[\d,]*)(?:\s*(\(KRW\)|KRW|원|개|EA|%|퍼센트|일|주|개월|달|년|월|차|회))?/g;
  for (const match of working.matchAll(digitRe)) {
    const rawDigits = match[1];
    const unitWord = match[2] || '';
    if (rawDigits.includes(',') && !/^\d{1,3}(?:,\d{3})+$/.test(rawDigits)) {
      reasons.push(`response_agent ${fieldName}에 비정상 자릿수 표기 숫자 노출: ${rawDigits}`);
      continue;
    }
    const val = Number(rawDigits.replace(/,/g, ''));
    const idx = match.index ?? 0;
    const prefix = working.slice(Math.max(0, idx - 18), idx);
    validateExtractedNumber(val, rawDigits, unitWord, prefix);
  }

  for (const reqNum of requiredNumericValues) {
    if (!observedNumbers.has(reqNum.value)) {
      reasons.push(
        `response_agent ${fieldName}에 필수 검증 수치(${reqNum.label}=${reqNum.value}) 표기가 누락됨`
      );
    }
  }

  return reasons;
}

function buildDeterministicSupplyGuidance(verifiedPlan) {
  const qb = verifiedPlan.quantityBreakdown;
  const allocs = verifiedPlan.inboundSummary?.dateAllocations || [];
  const parts = [
    `현재 가용재고에서 ${qb.currentAvailableAllocatedQty}개를 우선 배정합니다.`
  ];
  if (allocs.length > 0) {
    const lotDesc = allocs
      .map(d => `${d.warehouseInboundDate} 당사 창고 입고 예정분 ${d.allocatedQty}개`)
      .join(', ');
    parts.push(
      `부족 수량 중 ${lotDesc}를 순차 배정하며, 창고 입고 예정일은 고객 도착 납품 확정일이 아니므로 검수·출하·운송 일정을 반영해 후속 납품일을 별도 협의합니다.`
    );
  }
  if (qb.unbackedShortageQty > 0) {
    parts.push(`예정 입고로도 충당되지 않는 잔량 ${qb.unbackedShortageQty}개는 일정 미정으로 분리 안내드립니다.`);
  }
  return parts.join(' ');
}

function buildDeterministicQuotePricingParagraph(verifiedPlan) {
  const clauseDesc = verifiedPlan.contractEvidence.appliedClauses
    .map(c => `${c.articleTitle}(${c.clauseId})`)
    .join(', ');
  return `적용 단가는 세전(부가가치세 별도) 개당 ${formatKrw(verifiedPlan.pricing.unitPriceKrw)}이며, 요청 수량 ${verifiedPlan.quantityBreakdown.requestedQty}개 기준 총 세전 공급가액은 ${formatKrw(verifiedPlan.pricing.totalSupplyAmountPreTaxKrw)}입니다. 계약 문서 버전 ${verifiedPlan.contractEvidence.version} 및 ${clauseDesc} 조항을 근거로 산정하였습니다.`;
}

function buildDeterministicPriceOnlyParagraph(priceMcp) {
  const pc = priceMcp.contractEvidence.priceClause;
  return `문의하신 ${priceMcp.itemName} 품목의 세전(부가가치세 별도) 개당 단가는 ${formatKrw(priceMcp.unitPriceKrw)}(${priceMcp.currency})입니다. 계약 문서 ${priceMcp.contractEvidence.documentId}(버전 ${priceMcp.contractEvidence.version})의 ${pc.articleTitle}(${pc.clauseId}) 조항을 근거로 확인하였습니다.`;
}

function auditQuoteResponseDraftSnapshot(draft, verifiedPlan) {
  if (!draft || typeof draft !== 'object') {
    return ['response_agent 반환 초안이 없습니다.'];
  }

  const reasons = [
    ...auditZeroNumbersAndDatesInEnvelope(draft.greetingLine, 'greetingLine'),
    ...auditZeroNumbersAndDatesInEnvelope(draft.closingCautionLine, 'closingCautionLine')
  ];

  const qb = verifiedPlan.quantityBreakdown;
  const allocs = verifiedPlan.inboundSummary?.dateAllocations || [];
  const appliedClauses = verifiedPlan.contractEvidence.appliedClauses || [];
  const allowedClauseIds = new Set(appliedClauses.map(c => c.clauseId));
  const allowedArticlePrefixes = new Set(
    appliedClauses
      .map(c => c.articleTitle.match(/제\s*\d+\s*조/)?.[0]?.replace(/\s+/g, ''))
      .filter(Boolean)
  );
  const commonIds = [
    verifiedPlan.contractEvidence.documentId,
    verifiedPlan.contractEvidence.version,
    ...appliedClauses.map(c => c.clauseId),
    ...appliedClauses.map(c => c.articleTitle),
    verifiedPlan.inquiry.itemCode,
    verifiedPlan.inquiry.itemName,
    verifiedPlan.inquiry.customerName,
    verifiedPlan.inquiry.customerLabel
  ];

  const allowedDates = new Set([
    verifiedPlan.inquiry.requestedDeliveryDate,
    ...(verifiedPlan.dateDistinction.warehouseInboundDates || [])
  ]);

  const supplyLots = verifiedPlan.inboundSummary?.schedules || [];
  const supplyQuantities = new Set([
    qb.requestedQty,
    verifiedPlan.stockEvaluation.availableQty,
    ...(verifiedPlan.stockEvaluation.shortageQty > 0
      ? [verifiedPlan.stockEvaluation.shortageQty]
      : []),
    qb.currentAvailableAllocatedQty,
    qb.scheduledInboundAllocatedQty,
    qb.unbackedShortageQty,
    ...(verifiedPlan.inboundSummary?.totalScheduledInboundQty > 0
      ? [verifiedPlan.inboundSummary.totalScheduledInboundQty]
      : []),
    ...supplyLots.map(l => l.scheduledLotQty),
    ...allocs.map(d => d.allocatedQty)
  ]);

  const supplyRequiredNums = [
    { label: 'currentAvailableAllocatedQty', value: qb.currentAvailableAllocatedQty },
    ...allocs.map(d => ({
      label: `inboundAllocatedQty(${d.warehouseInboundDate})`,
      value: d.allocatedQty
    })),
    ...(qb.unbackedShortageQty > 0
      ? [{ label: 'unbackedShortageQty', value: qb.unbackedShortageQty }]
      : [])
  ];

  reasons.push(
    ...auditParagraphAgainstVerifiedFacts(draft.supplyGuidanceParagraph, 'supplyGuidanceParagraph', {
      allowedIdentifiers: commonIds,
      allowedClauseIds,
      allowedArticlePrefixes,
      requiredSubstrings:
        qb.unbackedShortageQty > 0
          ? [{ label: '미확보 잔량 상태', value: '일정 미정', pattern: /일정(?:이|은)?\s*미정/ }]
          : [],
      allowedDates,
      requiredDates: verifiedPlan.dateDistinction.warehouseInboundDates || [],
      allowedAmountsKrw: new Set(),
      allowedQuantities: supplyQuantities,
      allowedAllNumbers: supplyQuantities,
      requiredNumericValues: supplyRequiredNums,
      expectedRequestedQty: qb.requestedQty,
      expectedCurrentAllocatedQty: qb.currentAvailableAllocatedQty,
      expectedUnbackedShortageQty: qb.unbackedShortageQty
    })
  );

  const pricingAmounts = new Set([
    verifiedPlan.pricing.unitPriceKrw,
    verifiedPlan.pricing.totalSupplyAmountPreTaxKrw,
    verifiedPlan.fulfillmentPlan.prioritySupplyAmountPreTaxKrw,
    ...(verifiedPlan.fulfillmentPlan.followUpSupplyAmountPreTaxKrw > 0
      ? [verifiedPlan.fulfillmentPlan.followUpSupplyAmountPreTaxKrw]
      : []),
    ...(verifiedPlan.fulfillmentPlan.unbackedShortageSupplyPreTaxKrw > 0
      ? [verifiedPlan.fulfillmentPlan.unbackedShortageSupplyPreTaxKrw]
      : []),
    ...allocs.map(d => d.supplyAmountPreTaxKrw)
  ]);
  const pricingQuantities = new Set([
    qb.requestedQty,
    qb.currentAvailableAllocatedQty,
    qb.scheduledInboundAllocatedQty,
    ...(qb.unbackedShortageQty > 0 ? [qb.unbackedShortageQty] : []),
    ...allocs.map(d => d.allocatedQty)
  ]);

  reasons.push(
    ...auditParagraphAgainstVerifiedFacts(
      draft.pricingAndContractParagraph,
      'pricingAndContractParagraph',
      {
        allowedIdentifiers: commonIds,
        allowedClauseIds,
        allowedArticlePrefixes,
        requiredSubstrings: [
          { label: '계약 버전', value: verifiedPlan.contractEvidence.version },
          ...appliedClauses.map(c => ({ label: '적용 조항 ID', value: c.clauseId }))
        ],
        allowedDates,
        requiredDates: [],
        allowedAmountsKrw: pricingAmounts,
        allowedQuantities: pricingQuantities,
        allowedAllNumbers: new Set([...pricingAmounts, ...pricingQuantities]),
        requiredNumericValues: [
          { label: 'unitPricePreTaxKrw', value: verifiedPlan.pricing.unitPriceKrw },
          {
            label: 'totalSupplyAmountPreTaxKrw',
            value: verifiedPlan.pricing.totalSupplyAmountPreTaxKrw
          }
        ],
        expectedUnitPriceKrw: verifiedPlan.pricing.unitPriceKrw,
        expectedTotalSupplyAmountKrw: verifiedPlan.pricing.totalSupplyAmountPreTaxKrw,
        expectedRequestedQty: qb.requestedQty,
        expectedCurrentAllocatedQty: qb.currentAvailableAllocatedQty,
        expectedUnbackedShortageQty: qb.unbackedShortageQty
      }
    )
  );

  return reasons;
}

function auditPriceOnlyResponseDraftSnapshot(draft, priceMcp) {
  if (!draft || typeof draft !== 'object') {
    return ['response_agent 반환 초안이 없습니다.'];
  }

  const reasons = [
    ...auditZeroNumbersAndDatesInEnvelope(draft.greetingLine, 'greetingLine'),
    ...auditZeroNumbersAndDatesInEnvelope(draft.closingCautionLine, 'closingCautionLine')
  ];

  if (draft.supplyGuidanceParagraph !== null && draft.supplyGuidanceParagraph !== undefined) {
    reasons.push(
      `response_agent 단가 단독 문의임에도 supplyGuidanceParagraph가 비어 있지 않음: ${draft.supplyGuidanceParagraph}`
    );
  }

  const pc = priceMcp.contractEvidence.priceClause;
  const articlePrefix = pc.articleTitle.match(/제\s*\d+\s*조/)?.[0]?.replace(/\s+/g, '');
  const allowedClauseIds = new Set([pc.clauseId]);
  const allowedArticlePrefixes = new Set(articlePrefix ? [articlePrefix] : []);
  const commonIds = [
    priceMcp.contractEvidence.documentId,
    priceMcp.contractEvidence.version,
    pc.clauseId,
    pc.articleTitle,
    priceMcp.itemCode,
    priceMcp.itemName,
    priceMcp.customerName,
    priceMcp.customerDisplayLabel
  ];

  const unitPriceSet = new Set([priceMcp.unitPriceKrw]);

  reasons.push(
    ...auditParagraphAgainstVerifiedFacts(
      draft.pricingAndContractParagraph,
      'pricingAndContractParagraph',
      {
        allowedIdentifiers: commonIds,
        allowedClauseIds,
        allowedArticlePrefixes,
        requiredSubstrings: [
          { label: '계약 버전', value: priceMcp.contractEvidence.version },
          { label: '단가 조항 ID', value: pc.clauseId }
        ],
        allowedDates: new Set(),
        requiredDates: [],
        allowedAmountsKrw: unitPriceSet,
        allowedQuantities: new Set(),
        allowedAllNumbers: unitPriceSet,
        requiredNumericValues: [{ label: 'unitPricePreTaxKrw', value: priceMcp.unitPriceKrw }],
        expectedUnitPriceKrw: priceMcp.unitPriceKrw
      }
    )
  );

  return reasons;
}

/**
 * 담당자 검토·승인 화면에 표시되는 전체 고객 안내 본문(renderedCustomerMessage)이
 * 비어 있지 않고, <QUOTE_JSON>과 가시 본문 문장 전체의 단가·총액·수량·날짜·계약 조항이
 * 서버 검증 기준(verifiedPlan)과 완전히 일치하는지 검산한다.
 */
export function auditCustomerVisibleQuoteMessage(renderedCustomerMessage, verifiedPlan) {
  const reasons = [];
  if (typeof renderedCustomerMessage !== 'string' || !renderedCustomerMessage.trim()) {
    return ['고객 안내 초안 본문(renderedCustomerMessage)이 비어 있거나 문자열이 아닙니다.'];
  }

  const quoteBlocks = [
    ...renderedCustomerMessage.matchAll(/<QUOTE_JSON>\s*([\s\S]*?)\s*<\/QUOTE_JSON>/g)
  ];
  if (quoteBlocks.length !== 1) {
    reasons.push(
      `고객 안내 초안 본문에는 정확히 1개의 <QUOTE_JSON> 블록이 포함되어야 합니다(실제=${quoteBlocks.length}개).`
    );
  } else {
    try {
      const parsedQ = JSON.parse(quoteBlocks[0][1]);
      const expQb = verifiedPlan.quantityBreakdown;
      const expClauseIds = verifiedPlan.contractEvidence.appliedClauses.map(c => c.clauseId);
      const expLots = (verifiedPlan.inboundSummary?.dateAllocations || []).map(d => ({
        warehouseInboundDate: d.warehouseInboundDate,
        allocatedQty: d.allocatedQty
      }));
      if (
        parsedQ.requestedQty !== expQb.requestedQty ||
        parsedQ.currentAvailableAllocatedQty !== expQb.currentAvailableAllocatedQty ||
        parsedQ.scheduledInboundAllocatedQty !== expQb.scheduledInboundAllocatedQty ||
        parsedQ.unbackedShortageQty !== expQb.unbackedShortageQty ||
        JSON.stringify(parsedQ.inboundDateAllocations || []) !== JSON.stringify(expLots) ||
        parsedQ.confirmedCustomerDeliveryDate !== null ||
        parsedQ.unbackedShortageStatus !==
          verifiedPlan.dateDistinction.unbackedShortageScheduleStatus ||
        parsedQ.unitPricePreTaxKrw !== verifiedPlan.pricing.unitPriceKrw ||
        parsedQ.taxBasis !== 'pre_tax' ||
        parsedQ.totalSupplyAmountPreTaxKrw !== verifiedPlan.pricing.totalSupplyAmountPreTaxKrw ||
        parsedQ.contractVersion !== verifiedPlan.contractEvidence.version ||
        JSON.stringify(parsedQ.appliedClauseIds || []) !== JSON.stringify(expClauseIds)
      ) {
        reasons.push(
          '본문 내 <QUOTE_JSON> 구조화 요약 값이 서버 검산 수량·세전 금액·납기·계약 조항과 일치하지 않습니다.'
        );
      }
    } catch {
      reasons.push('본문 내 <QUOTE_JSON> JSON 파싱에 실패했습니다.');
    }
  }

  const visibleProse = renderedCustomerMessage
    .replace(/<QUOTE_JSON>[\s\S]*?<\/QUOTE_JSON>/g, '')
    .trim();
  if (!visibleProse) {
    reasons.push('고객에게 노출될 안내 문장(가시 본문)이 비어 있습니다.');
    return reasons;
  }

  if (!/(세전|부가세\s*별도|부가가치세\s*별도|VAT\s*별도)/i.test(visibleProse)) {
    reasons.push('가시 본문에 세전(부가세 별도) 과세 기준 표기가 누락되었습니다.');
  }
  if (/(부가세\s*포함|부가가치세\s*포함|VAT\s*포함)/i.test(visibleProse)) {
    reasons.push('가시 본문에 허용되지 않은 부가세 포함(VAT 포함) 표현이 노출되었습니다.');
  }

  if ((verifiedPlan.dateDistinction.confirmedCustomerDeliveryDate ?? null) === null) {
    const proseSentences = visibleProse
      .split(/[\r\n.!?]+/)
      .map(s => s.trim())
      .filter(Boolean);
    for (const sentence of proseSentences) {
      if (
        /(아니|아님|않|미확정|불가|null|없으므로|보지\s*아니|인정하지\s*않|별도[^\n]{0,12}(협의|확정)|후속[^\n]{0,12}협의)/i.test(
          sentence
        )
      ) {
        continue;
      }
      if (
        /(\d{4}-\d{2}-\d{2}|희망\s*납기일?|창고\s*입고일?)[^\n]{0,25}(고객사?\s*)?(도착\s*)?납품(일)?(을|이|은|:|\s)*확정/.test(
          sentence
        ) ||
        /(고객사?\s*)?(도착\s*)?납품\s*확정일\s*[:=]?\s*\d{4}-\d{2}-\d{2}/.test(sentence)
      ) {
        reasons.push(`독립된 납품 확정 근거가 없는데 가시 본문에서 납품 확정일을 단정했습니다: ${sentence}`);
      }
    }
  }

  const qb = verifiedPlan.quantityBreakdown;
  const allocs = verifiedPlan.inboundSummary?.dateAllocations || [];
  const appliedClauses = verifiedPlan.contractEvidence.appliedClauses || [];
  const allowedClauseIds = new Set(appliedClauses.map(c => c.clauseId));
  const allowedArticlePrefixes = new Set(
    appliedClauses
      .map(c => c.articleTitle.match(/제\s*\d+\s*조/)?.[0]?.replace(/\s+/g, ''))
      .filter(Boolean)
  );
  const commonIds = [
    verifiedPlan.contractEvidence.documentId,
    verifiedPlan.contractEvidence.version,
    ...appliedClauses.map(c => c.clauseId),
    ...appliedClauses.map(c => c.articleTitle),
    verifiedPlan.inquiry.itemCode,
    verifiedPlan.inquiry.itemName,
    verifiedPlan.inquiry.customerName,
    verifiedPlan.inquiry.customerLabel
  ];
  const allowedDates = new Set([
    verifiedPlan.inquiry.requestedDeliveryDate,
    ...(verifiedPlan.dateDistinction.warehouseInboundDates || [])
  ]);
  const allowedAmounts = new Set([
    verifiedPlan.pricing.unitPriceKrw,
    verifiedPlan.pricing.totalSupplyAmountPreTaxKrw,
    verifiedPlan.fulfillmentPlan.prioritySupplyAmountPreTaxKrw,
    ...(verifiedPlan.fulfillmentPlan.followUpSupplyAmountPreTaxKrw > 0
      ? [verifiedPlan.fulfillmentPlan.followUpSupplyAmountPreTaxKrw]
      : []),
    ...(verifiedPlan.fulfillmentPlan.unbackedShortageSupplyPreTaxKrw > 0
      ? [verifiedPlan.fulfillmentPlan.unbackedShortageSupplyPreTaxKrw]
      : []),
    ...allocs.map(d => d.supplyAmountPreTaxKrw)
  ]);
  const proseSupplyLots = verifiedPlan.inboundSummary?.schedules || [];
  const allowedQuantities = new Set([
    qb.requestedQty,
    verifiedPlan.stockEvaluation.availableQty,
    ...(verifiedPlan.stockEvaluation.shortageQty > 0
      ? [verifiedPlan.stockEvaluation.shortageQty]
      : []),
    qb.currentAvailableAllocatedQty,
    qb.scheduledInboundAllocatedQty,
    qb.unbackedShortageQty,
    ...(verifiedPlan.inboundSummary?.totalScheduledInboundQty > 0
      ? [verifiedPlan.inboundSummary.totalScheduledInboundQty]
      : []),
    ...proseSupplyLots.map(l => l.scheduledLotQty),
    ...allocs.map(d => d.allocatedQty)
  ]);

  const proseReasons = auditParagraphAgainstVerifiedFacts(
    visibleProse,
    'renderedCustomerMessage',
    {
      allowedIdentifiers: commonIds,
      allowedClauseIds,
      allowedArticlePrefixes,
      requiredSubstrings: [
        { label: '계약 버전', value: verifiedPlan.contractEvidence.version },
        ...appliedClauses.map(c => ({ label: '적용 조항 ID', value: c.clauseId })),
        ...(qb.unbackedShortageQty > 0
          ? [{ label: '미확보 잔량 상태', value: '일정 미정', pattern: /일정(?:이|은)?\s*미정/ }]
          : [])
      ],
      allowedDates,
      requiredDates: [
        verifiedPlan.inquiry.requestedDeliveryDate,
        ...(verifiedPlan.dateDistinction.warehouseInboundDates || [])
      ],
      allowedAmountsKrw: allowedAmounts,
      allowedQuantities,
      allowedAllNumbers: new Set([...allowedAmounts, ...allowedQuantities]),
      requiredNumericValues: [
        { label: 'requestedQty', value: qb.requestedQty },
        { label: 'currentAvailableAllocatedQty', value: qb.currentAvailableAllocatedQty },
        { label: 'unitPricePreTaxKrw', value: verifiedPlan.pricing.unitPriceKrw },
        { label: 'totalSupplyAmountPreTaxKrw', value: verifiedPlan.pricing.totalSupplyAmountPreTaxKrw },
        ...allocs.map(d => ({
          label: `inboundAllocatedQty(${d.warehouseInboundDate})`,
          value: d.allocatedQty
        })),
        ...(qb.unbackedShortageQty > 0
          ? [{ label: 'unbackedShortageQty', value: qb.unbackedShortageQty }]
          : [])
      ],
      expectedUnitPriceKrw: verifiedPlan.pricing.unitPriceKrw,
      expectedTotalSupplyAmountKrw: verifiedPlan.pricing.totalSupplyAmountPreTaxKrw,
      expectedRequestedQty: qb.requestedQty,
      expectedCurrentAllocatedQty: qb.currentAvailableAllocatedQty,
      expectedUnbackedShortageQty: qb.unbackedShortageQty
    }
  );

  reasons.push(...proseReasons);
  return reasons;
}

/**
 * 실제 MCP 실행 결과와 하위 에이전트 반환값을 대조 검증한 뒤,
 * 모순되거나 미검증 숫자·날짜가 포함된 회신 초안은 즉시 차단(casePassed=false, responseDraftBlocked=true)하고
 * 고객에게 노출될 수량·금액·날짜는 항상 검증된 값(verifiedValues)만으로 렌더링한다.
 */
export function verifyAndRenderTeamCase(caseTrace) {
  const {
    caseId,
    caseType,
    scenarioId,
    inquiryText,
    tempRefDbPath,
    delegations = [],
    mcpExecutions = [],
    modelCalls = [],
    events = []
  } = caseTrace;

  if (tempRefDbPath) {
    mkdirSync(dirname(tempRefDbPath), { recursive: true });
  }

  const eventAuthors = events.map(e => e.author).filter(Boolean);
  const uniqueParticipatingAgents = [...new Set(modelCalls.map(m => m.agentAuthor))];

  const intakeSnap = collectAgentStructuredSnapshots('intake_agent', delegations, events);
  const supplySnap = collectAgentStructuredSnapshots('supply_agent', delegations, events);
  const contractSnap = collectAgentStructuredSnapshots('contract_agent', delegations, events);
  const responseSnap = collectAgentStructuredSnapshots('response_agent', delegations, events);

  const intakeOut = intakeSnap.merged;
  const supplyOut = supplySnap.merged;
  const contractOut = contractSnap.merged;
  const responseOut = responseSnap.merged;
  const responseDel = responseSnap.lastDelegation;

  const calledMcpTools = mcpExecutions.map(m => m.tool);
  const callResponseLedger = Array.isArray(caseTrace.callResponseLedger)
    ? caseTrace.callResponseLedger
    : null;
  const orphanWarningCount = Number(
    caseTrace.adkRearrangerWarningCount ?? caseTrace.adkOrphanWarningsCount ?? 0
  );
  const callPairingReasons = [];
  if (orphanWarningCount > 0) {
    callPairingReasons.push(`ADK 미매칭 함수 호출 경고 발생(${orphanWarningCount}건)`);
  }
  if (callResponseLedger) {
    for (const p of callResponseLedger) {
      const respId = p.correspondingResponseId ?? p.responseId ?? null;
      if (!p.callId || p.callId !== respId) {
        callPairingReasons.push(
          `호출-응답 ID 미매칭: agent=${p.agentName || p.callerAgent}, tool=${p.toolName}, callId=${p.callId}, correspondingResponseId=${respId}`
        );
      }
    }
  }

  // 모델 배정 일치 검증
  const modelAssignmentReasons = [];
  for (const call of modelCalls) {
    const expectedModel = EXPECTED_TEAM_MODELS[call.agentAuthor];
    if (!expectedModel) {
      modelAssignmentReasons.push(`알 수 없는 에이전트 모델 호출: ${call.agentAuthor}`);
      continue;
    }
    if (call.configuredModel !== expectedModel) {
      modelAssignmentReasons.push(
        `${call.agentAuthor} 설정 모델 불일치: 기대 ${expectedModel}, 실제 ${call.configuredModel}`
      );
    }
    if (!call.responseModelVersion || !call.responseModelVersion.includes(expectedModel)) {
      modelAssignmentReasons.push(
        `${call.agentAuthor} 실응답 모델 버전 불일치: 기대 ${expectedModel} 계열, 실제 ${call.responseModelVersion}`
      );
    }
    if (!Number.isInteger(call.totalTokens) || call.totalTokens <= 0) {
      modelAssignmentReasons.push(`${call.agentAuthor} 실호출 토큰 사용량 누락`);
    }
  }

  if (caseType === 'quote_with_supply') {
    const expectedPlan = buildExpectedPlanForScenario(
      tempRefDbPath,
      scenarioId,
      caseTrace.inquiryOverride || null
    );

    // 1) MCP 실행 결과에서 직접 검증값 재구성
    const invMcp = mcpExecutions.find(m => m.tool === 'get_inventory')?.mcpResult;
    const inbMcp = mcpExecutions.find(m => m.tool === 'get_inbound_schedule')?.mcpResult || null;
    const priceMcp = mcpExecutions.find(m => m.tool === 'get_customer_unit_price')?.mcpResult;

    if (!invMcp || !priceMcp) {
      throw new Error(`[${caseId}] 필수 MCP 실행 결과(get_inventory 또는 get_customer_unit_price)가 없습니다.`);
    }

    const verifiedPlan = composeQuoteLookupPlan({
      inquiry: expectedPlan.inquiry,
      inventoryRecord: invMcp,
      pricingRecord: priceMcp,
      inboundRecord: inbMcp
    });

    // 2) 에이전트 반환값 및 회신 초안 대조 감사
    const auditDiscrepancies = [
      ...callPairingReasons,
      ...intakeSnap.snapshotDiscrepancies,
      ...supplySnap.snapshotDiscrepancies,
      ...contractSnap.snapshotDiscrepancies,
      ...responseSnap.snapshotDiscrepancies
    ];

    if (!supplyOut) {
      auditDiscrepancies.push('supply_agent 반환 결과가 없습니다.');
    } else {
      if (supplyOut.currentAvailableAllocatedQty !== verifiedPlan.quantityBreakdown.currentAvailableAllocatedQty) {
        auditDiscrepancies.push(
          `supply_agent 현재 가용 배정 불일치: 에이전트=${supplyOut.currentAvailableAllocatedQty}, 검증값=${verifiedPlan.quantityBreakdown.currentAvailableAllocatedQty}`
        );
      }
      if (supplyOut.scheduledInboundAllocatedQty !== verifiedPlan.quantityBreakdown.scheduledInboundAllocatedQty) {
        auditDiscrepancies.push(
          `supply_agent 입고예정 배정 불일치: 에이전트=${supplyOut.scheduledInboundAllocatedQty}, 검증값=${verifiedPlan.quantityBreakdown.scheduledInboundAllocatedQty}`
        );
      }
      if (supplyOut.unbackedShortageQty !== verifiedPlan.quantityBreakdown.unbackedShortageQty) {
        auditDiscrepancies.push(
          `supply_agent 미정 잔량 불일치: 에이전트=${supplyOut.unbackedShortageQty}, 검증값=${verifiedPlan.quantityBreakdown.unbackedShortageQty}`
        );
      }
      if (supplyOut.confirmedCustomerDeliveryDate !== null) {
        auditDiscrepancies.push(
          `supply_agent confirmedCustomerDeliveryDate는 null이어야 합니다: 실제=${supplyOut.confirmedCustomerDeliveryDate}`
        );
      }
    }

    if (!contractOut) {
      auditDiscrepancies.push('contract_agent 반환 결과가 없습니다.');
    } else {
      if (contractOut.unitPricePreTaxKrw !== verifiedPlan.pricing.unitPriceKrw) {
        auditDiscrepancies.push(
          `contract_agent 세전 단가 불일치: 에이전트=${contractOut.unitPricePreTaxKrw}, 검증값=${verifiedPlan.pricing.unitPriceKrw}`
        );
      }
      if (contractOut.contractVersion !== verifiedPlan.contractEvidence.version) {
        auditDiscrepancies.push(
          `contract_agent 계약 버전 불일치: 에이전트=${contractOut.contractVersion}, 검증값=${verifiedPlan.contractEvidence.version}`
        );
      }
    }

    // 회신 초안의 모든 스냅샷 및 병합본을 검증값과 대조하여 모순·미검증 수치/날짜 차단
    const responseDraftReasonsSet = new Set([
      ...responseSnap.snapshotDiscrepancies,
      ...auditQuoteResponseDraftSnapshot(responseOut, verifiedPlan)
    ]);
    for (const snap of responseSnap.snapshots) {
      const candidateDraft = Object.assign({}, responseOut || {}, snap.value);
      for (const r of auditQuoteResponseDraftSnapshot(candidateDraft, verifiedPlan)) {
        responseDraftReasonsSet.add(`[${snap.source}] ${r}`);
      }
    }
    const responseDraftDiscrepancies = [...responseDraftReasonsSet];
    const responseDraftConsistent = responseDraftDiscrepancies.length === 0;
    const responseDraftBlocked = !responseDraftConsistent;
    auditDiscrepancies.push(...responseDraftDiscrepancies);

    const respArgs = responseDel?.delegationInput || {};
    const receivedBothUpstreamResults = Boolean(
      respArgs.supplyResultJson && respArgs.contractResultJson
    );

    // 3) 검증된 값(verifiedPlan)으로 고객 노출 수량·금액·날짜 렌더링 (모순 초안은 즉시 차단하고 서버 검증 문안으로 대체)
    const verifiedQuoteJson = {
      requestedQty: verifiedPlan.quantityBreakdown.requestedQty,
      currentAvailableAllocatedQty: verifiedPlan.quantityBreakdown.currentAvailableAllocatedQty,
      scheduledInboundAllocatedQty: verifiedPlan.quantityBreakdown.scheduledInboundAllocatedQty,
      unbackedShortageQty: verifiedPlan.quantityBreakdown.unbackedShortageQty,
      inboundDateAllocations: (verifiedPlan.inboundSummary?.dateAllocations || []).map(d => ({
        warehouseInboundDate: d.warehouseInboundDate,
        allocatedQty: d.allocatedQty
      })),
      confirmedCustomerDeliveryDate: verifiedPlan.dateDistinction.confirmedCustomerDeliveryDate,
      unbackedShortageStatus: verifiedPlan.dateDistinction.unbackedShortageScheduleStatus,
      unitPricePreTaxKrw: verifiedPlan.pricing.unitPriceKrw,
      taxBasis: verifiedPlan.pricing.taxBasis,
      totalSupplyAmountPreTaxKrw: verifiedPlan.pricing.totalSupplyAmountPreTaxKrw,
      contractVersion: verifiedPlan.contractEvidence.version,
      appliedClauseIds: verifiedPlan.contractEvidence.appliedClauses.map(c => c.clauseId)
    };

    const inboundLines = (verifiedPlan.inboundSummary?.dateAllocations || []).map(
      d =>
        `- 당사 창고 입고 예정 배정: ${d.warehouseInboundDate} 창고 입고 예정 ${d.allocatedQty}개 (공급가액 세전 ${formatKrw(d.supplyAmountPreTaxKrw)} / 고객 납품일 미확정·검수·출하·운송 후속 협의)`
    );
    const unbackedLine =
      verifiedQuoteJson.unbackedShortageQty > 0
        ? `- 입고 근거 없는 부족 잔량: ${verifiedQuoteJson.unbackedShortageQty}개 (일정 미정)`
        : null;

    const clauseSummary = verifiedPlan.contractEvidence.appliedClauses
      .map(c => `${c.articleTitle} [${c.clauseId}]`)
      .join(', ');

    const safeGreeting = responseDraftConsistent
      ? responseOut.greetingLine
      : `안녕하십니까, ${verifiedPlan.inquiry.customerLabel} 담당자님. 본 회신은 견적 운영팀 시연용 가상 자료 기준 검증 안내입니다.`;
    const safeSupplyParagraph = responseDraftConsistent
      ? responseOut.supplyGuidanceParagraph
      : buildDeterministicSupplyGuidance(verifiedPlan);
    const safePricingParagraph = responseDraftConsistent
      ? responseOut.pricingAndContractParagraph
      : buildDeterministicQuotePricingParagraph(verifiedPlan);
    const safeClosing = responseDraftConsistent
      ? responseOut.closingCautionLine
      : '본 안내는 읽기 전용 검토 초안이며 재고 차감 및 견적 발송은 수행되지 않았습니다.';

    const renderedCustomerMessage = [
      safeGreeting,
      '',
      '[검증된 수량·납기·단가 요약 (시연용 가상 자료)]',
      `- 문의 기준: ${verifiedPlan.inquiry.itemName} 요청 ${verifiedQuoteJson.requestedQty}개 / 희망 납기 ${verifiedPlan.inquiry.requestedDeliveryDate}`,
      `- 현재 가용재고 우선 대응: ${verifiedQuoteJson.currentAvailableAllocatedQty}개 (공급가액 세전 ${formatKrw(verifiedPlan.fulfillmentPlan.prioritySupplyAmountPreTaxKrw)})`,
      ...inboundLines,
      ...(unbackedLine ? [unbackedLine] : []),
      `- 고객 납품 확정일: 미확정(null) — 창고 입고 예정일은 고객 도착 납품 확정일이 아니므로 별도 납품 협의 대상입니다.`,
      `- 적용 단가 및 총액: 개당 ${formatKrw(verifiedQuoteJson.unitPricePreTaxKrw)} (세전·부가가치세 별도) / 총 공급가액 ${formatKrw(verifiedQuoteJson.totalSupplyAmountPreTaxKrw)} (세전)`,
      `- 계약 근거: 버전 ${verifiedQuoteJson.contractVersion} (${clauseSummary})`,
      '',
      responseDraftBlocked
        ? '[검증값 기반 상세 안내 (모순 초안 자동 차단됨)]'
        : '[담당 에이전트 상세 안내]',
      safeSupplyParagraph,
      safePricingParagraph,
      safeClosing,
      '',
      '<QUOTE_JSON>',
      JSON.stringify(verifiedQuoteJson, null, 2),
      '</QUOTE_JSON>'
    ].join('\n');

    const contentGrade = gradeInquiryExecution({
      executionMode: 'live_gemini_model',
      expectedPlan,
      toolCalls: mcpExecutions.map(m => ({ tool: m.tool })),
      responseText: renderedCustomerMessage
    });

    const requiredFiveAgents = [
      'coordinator_agent',
      'intake_agent',
      'supply_agent',
      'contract_agent',
      'response_agent'
    ];
    const allFiveAgentsParticipated = requiredFiveAgents.every(a =>
      uniqueParticipatingAgents.includes(a)
    );
    const supplyCalledInbound = mcpExecutions.some(
      m => m.callerAgent === 'supply_agent' && m.tool === 'get_inbound_schedule'
    );
    const requiresInboundOnShortage = Boolean(verifiedPlan.stockEvaluation.requiresInboundLookup);
    const supplyInboundPolicyPassed = requiresInboundOnShortage
      ? supplyCalledInbound
      : !supplyCalledInbound;
    const contractCalledPrice = mcpExecutions.some(
      m => m.callerAgent === 'contract_agent' && m.tool === 'get_customer_unit_price'
    );

    const collaborationChecks = {
      allFiveAgentsParticipated,
      modelAssignmentsVerified: modelAssignmentReasons.length === 0,
      modelAssignmentReasons,
      requiresInboundLookup: requiresInboundOnShortage,
      supplyAgentCalledInbound: supplyCalledInbound,
      supplyAgentInboundPolicyPassed: supplyInboundPolicyPassed,
      supplyAgentCalledInboundOnShortage: requiresInboundOnShortage ? supplyCalledInbound : true,
      contractAgentCalledUnitPrice: contractCalledPrice,
      responseAgentReceivedBothSupplyAndContract: receivedBothUpstreamResults,
      responseDraftConsistentWithVerifiedValues: responseDraftConsistent,
      responseDraftBlocked,
      responseDraftDiscrepancies,
      subAgentStructuredValuesMatchedMcpTruth: auditDiscrepancies.length === 0,
      auditDiscrepancies
    };

    const casePassed =
      contentGrade.corePassed &&
      collaborationChecks.allFiveAgentsParticipated &&
      collaborationChecks.modelAssignmentsVerified &&
      collaborationChecks.supplyAgentInboundPolicyPassed &&
      collaborationChecks.contractAgentCalledUnitPrice &&
      collaborationChecks.responseAgentReceivedBothSupplyAndContract &&
      collaborationChecks.responseDraftConsistentWithVerifiedValues &&
      collaborationChecks.subAgentStructuredValuesMatchedMcpTruth;

    return {
      caseId,
      caseType,
      scenarioId,
      inquiryText,
      participatingAgents: uniqueParticipatingAgents,
      eventAuthorsSequence: eventAuthors,
      verifiedFinalSummary: {
        requestedQty: verifiedQuoteJson.requestedQty,
        currentAvailableAllocatedQty: verifiedQuoteJson.currentAvailableAllocatedQty,
        scheduledInboundAllocatedQty: verifiedQuoteJson.scheduledInboundAllocatedQty,
        unbackedShortageQty: verifiedQuoteJson.unbackedShortageQty,
        requestedDeliveryDate: verifiedPlan.inquiry.requestedDeliveryDate,
        warehouseInboundDates: verifiedPlan.dateDistinction.warehouseInboundDates,
        confirmedCustomerDeliveryDate: verifiedQuoteJson.confirmedCustomerDeliveryDate,
        unitPricePreTaxKrw: verifiedQuoteJson.unitPricePreTaxKrw,
        taxBasis: verifiedQuoteJson.taxBasis,
        totalSupplyAmountPreTaxKrw: verifiedQuoteJson.totalSupplyAmountPreTaxKrw,
        contractVersion: verifiedQuoteJson.contractVersion,
        appliedClauseIds: verifiedQuoteJson.appliedClauseIds
      },
      renderedCustomerMessage,
      collaborationChecks,
      contentGrade,
      casePassed
    };
  }

  // CaseType === 'price_only' (단가만 묻는 문의: 수급 에이전트 및 재고·입고 조회 생략 검증)
  seedScenarioDatabase(tempRefDbPath, scenarioId);
  const scenarioData = resolveScenarioMaterializedData(scenarioId);
  const store = openReadOnlyStore(tempRefDbPath);
  let expectedPriceRecord;
  try {
    expectedPriceRecord = store.getCustomerUnitPrice({
      customer: scenarioData.inquiry.customerName,
      item: scenarioData.inquiry.itemName
    });
  } finally {
    store.close();
  }

  const priceMcp = mcpExecutions.find(m => m.tool === 'get_customer_unit_price')?.mcpResult;
  if (!priceMcp) {
    throw new Error(`[${caseId}] 단가 문의임에도 get_customer_unit_price MCP 실행 기록이 없습니다.`);
  }

  const supplyAgentSkipped =
    !uniqueParticipatingAgents.includes('supply_agent') &&
    !delegations.some(d => d.delegatedTo === 'supply_agent');
  const inventoryLookupSkipped = !calledMcpTools.includes('get_inventory');
  const inboundLookupSkipped = !calledMcpTools.includes('get_inbound_schedule');
  const expectedFourAgents = ['coordinator_agent', 'intake_agent', 'contract_agent', 'response_agent'];
  const expectedFourParticipated = expectedFourAgents.every(a =>
    uniqueParticipatingAgents.includes(a)
  );

  const responseDraftReasonsSet = new Set([
    ...responseSnap.snapshotDiscrepancies,
    ...auditPriceOnlyResponseDraftSnapshot(responseOut, priceMcp)
  ]);
  for (const snap of responseSnap.snapshots) {
    const candidateDraft = Object.assign({}, responseOut || {}, snap.value);
    for (const r of auditPriceOnlyResponseDraftSnapshot(candidateDraft, priceMcp)) {
      responseDraftReasonsSet.add(`[${snap.source}] ${r}`);
    }
  }
  const responseDraftDiscrepancies = [...responseDraftReasonsSet];
  const responseDraftConsistent = responseDraftDiscrepancies.length === 0;
  const responseDraftBlocked = !responseDraftConsistent;

  const verifiedPriceSummary = {
    inquiryType: 'price_only',
    customerDisplayLabel: priceMcp.customerDisplayLabel,
    itemName: priceMcp.itemName,
    itemCode: priceMcp.itemCode,
    unitPricePreTaxKrw: priceMcp.unitPriceKrw,
    currency: priceMcp.currency,
    taxBasis: priceMcp.taxBasis,
    contractDocumentId: priceMcp.contractEvidence.documentId,
    contractVersion: priceMcp.contractEvidence.version,
    appliedClauseIds: [priceMcp.contractEvidence.priceClause.clauseId],
    supplyCheckPerformed: false,
    inboundLookupPerformed: false
  };

  const safeGreeting = responseDraftConsistent
    ? responseOut.greetingLine
    : `안녕하십니까, ${priceMcp.customerDisplayLabel} 담당자님. 본 안내는 시연용 가상 자료 기준 단가 검증 안내입니다.`;
  const safePricingParagraph = responseDraftConsistent
    ? responseOut.pricingAndContractParagraph
    : buildDeterministicPriceOnlyParagraph(priceMcp);
  const safeClosing = responseDraftConsistent
    ? responseOut.closingCautionLine
    : '본 안내는 검토 초안이며, 실제 재고 차감이나 정식 견적 발송이 완료된 것이 아닙니다.';

  const renderedCustomerMessage = [
    safeGreeting,
    '',
    '[검증된 계약 단가 요약 (시연용 가상 자료 · 수급/입고 조회 생략)]',
    `- 대상 품목: ${priceMcp.itemName} (${priceMcp.itemCode})`,
    `- 적용 단가: 개당 ${formatKrw(priceMcp.unitPriceKrw)} (세전·부가가치세 별도, ${priceMcp.currency})`,
    `- 계약 근거: 버전 ${priceMcp.contractEvidence.version} (${priceMcp.contractEvidence.priceClause.articleTitle} [${priceMcp.contractEvidence.priceClause.clauseId}])`,
    `- 원문 조항: "${priceMcp.contractEvidence.priceClause.verbatimQuote}"`,
    '',
    responseDraftBlocked
      ? '[검증값 기반 상세 안내 (모순 초안 자동 차단됨)]'
      : '[담당 에이전트 상세 안내]',
    safePricingParagraph,
    safeClosing,
    '',
    '<PRICE_ONLY_JSON>',
    JSON.stringify(verifiedPriceSummary, null, 2),
    '</PRICE_ONLY_JSON>'
  ].join('\n');

  const priceAuditReasons = [
    ...callPairingReasons,
    ...intakeSnap.snapshotDiscrepancies,
    ...contractSnap.snapshotDiscrepancies,
    ...responseDraftDiscrepancies
  ];
  if (intakeOut?.inquiryType !== 'price_only' || intakeOut?.needsSupplyCheck !== false) {
    priceAuditReasons.push(`intake_agent 단가 단독 분류 불일치: ${JSON.stringify(intakeOut)}`);
  }
  if (contractOut?.unitPricePreTaxKrw !== expectedPriceRecord.unitPriceKrw) {
    priceAuditReasons.push(
      `contract_agent 단가 불일치: 기대 ${expectedPriceRecord.unitPriceKrw}, 실제 ${contractOut?.unitPricePreTaxKrw}`
    );
  }
  if (contractOut?.contractVersion !== expectedPriceRecord.contractEvidence.version) {
    priceAuditReasons.push(
      `contract_agent 계약 버전 불일치: 기대 ${expectedPriceRecord.contractEvidence.version}, 실제 ${contractOut?.contractVersion}`
    );
  }

  const priceOnlyChecks = {
    expectedFourAgentsParticipated: expectedFourParticipated,
    supplyAgentSkipped,
    inventoryLookupSkipped,
    inboundLookupSkipped,
    modelAssignmentsVerified: modelAssignmentReasons.length === 0,
    modelAssignmentReasons,
    responseDraftConsistentWithVerifiedValues: responseDraftConsistent,
    responseDraftBlocked,
    responseDraftDiscrepancies,
    contractPriceAndClauseVerified:
      priceAuditReasons.length === 0 &&
      verifiedPriceSummary.unitPricePreTaxKrw === expectedPriceRecord.unitPriceKrw &&
      verifiedPriceSummary.contractVersion === expectedPriceRecord.contractEvidence.version,
    priceAuditReasons
  };

  const casePassed =
    priceOnlyChecks.expectedFourAgentsParticipated &&
    priceOnlyChecks.supplyAgentSkipped &&
    priceOnlyChecks.inventoryLookupSkipped &&
    priceOnlyChecks.inboundLookupSkipped &&
    priceOnlyChecks.modelAssignmentsVerified &&
    priceOnlyChecks.responseDraftConsistentWithVerifiedValues &&
    priceOnlyChecks.contractPriceAndClauseVerified;

  return {
    caseId,
    caseType,
    scenarioId,
    inquiryText,
    participatingAgents: uniqueParticipatingAgents,
    eventAuthorsSequence: eventAuthors,
    verifiedFinalSummary: verifiedPriceSummary,
    renderedCustomerMessage,
    priceOnlyChecks,
    casePassed
  };
}
