import { createHash, createHmac, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { composeQuoteLookupPlan } from './rules.mjs';
import { assertPublicRunSummarySafe } from './agent-run-sanitizer.mjs';
import { isFixedFixtureInquiryId, validateAndBuildCustomInquiryInput } from './custom-inquiry.mjs';
import { redactSecretsForPublicOutput } from './demo-auth.mjs';
import {
  SYNTHETIC_REFERENCE_QUOTES,
  classifyAndExtractBusinessDocument,
  comparePurchaseOrderAgainstQuote,
  normalizeAndReconcileModelPoComparison,
  sanitizeDocumentIntakeRecordForOutput,
  verifyAndBuildModelDrivenIntakeDecision
} from './document-intake.mjs';
import {
  annotatePlanWithCapacityHealth,
  buildTentativeProductionPlanSpec,
  evaluateApprovalRequirementFromVerifiedAmount,
  summarizeWorkdayCapacityLedger
} from './erp-planning.mjs';
import { auditCustomerVisibleQuoteMessage } from './team-renderer.mjs';
import {
  rootDir,
  openReadOnlyStore,
  resolveScenarioGroundTruthRecords,
  resolveScenarioMaterializedData,
  seedScenarioDatabase,
  verifiedContracts
} from './store.mjs';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_LOCAL_HMAC_FALLBACK = 'quote-ops-local-human-approval-binding-v1';

export function resolveApprovalHmacKey() {
  const configured = process.env.QUOTE_OPS_APPROVAL_HMAC_KEY;
  if (typeof configured === 'string' && configured.trim().length >= 16) {
    return configured.trim();
  }
  if (process.env.K_SERVICE || process.env.QUOTE_OPS_STORAGE_BACKEND === 'firestore') {
    throw new Error(
      '클라우드 실행 환경에서는 Secret Manager 등을 통한 QUOTE_OPS_APPROVAL_HMAC_KEY(16자 이상) 주입이 필수입니다.'
    );
  }
  return DEFAULT_LOCAL_HMAC_FALLBACK;
}

function sortKeysDeep(value) {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map(k => [k, sortKeysDeep(value[k])])
    );
  }
  return value;
}

export function extractCanonicalDraftPayload(draft) {
  return sortKeysDeep({
    draftId: draft.draftId,
    draftVersion: draft.draftVersion,
    scenarioId: draft.scenarioId,
    sourceRunId: draft.sourceRunId || null,
    customer: {
      customerId: draft.customer?.customerId ?? null,
      customerName: draft.customer?.customerName ?? null,
      customerLabel: draft.customer?.customerLabel ?? null
    },
    item: {
      itemCode: draft.item?.itemCode ?? null,
      itemName: draft.item?.itemName ?? null,
      unit: draft.item?.unit ?? 'EA'
    },
    inquiry: {
      inquiryId: draft.inquiry?.inquiryId ?? null,
      requestedQty: draft.inquiry?.requestedQty ?? null,
      requestedDeliveryDate: draft.inquiry?.requestedDeliveryDate ?? null
    },
    quantityBreakdown: {
      requestedQty: draft.quantityBreakdown?.requestedQty ?? null,
      currentAvailableAllocatedQty: draft.quantityBreakdown?.currentAvailableAllocatedQty ?? null,
      scheduledInboundAllocatedQty: draft.quantityBreakdown?.scheduledInboundAllocatedQty ?? null,
      unbackedShortageQty: draft.quantityBreakdown?.unbackedShortageQty ?? null,
      inboundDateAllocations: (draft.quantityBreakdown?.inboundDateAllocations || []).map(lot => ({
        warehouseInboundDate: lot.warehouseInboundDate ?? null,
        allocatedQty: lot.allocatedQty ?? null,
        supplyAmountPreTaxKrw: lot.supplyAmountPreTaxKrw ?? null
      }))
    },
    pricing: {
      currency: draft.pricing?.currency ?? null,
      taxBasis: draft.pricing?.taxBasis ?? null,
      unitPricePreTaxKrw: draft.pricing?.unitPricePreTaxKrw ?? null,
      prioritySupplyAmountPreTaxKrw: draft.pricing?.prioritySupplyAmountPreTaxKrw ?? null,
      inboundSupplyAmountPreTaxKrw: draft.pricing?.inboundSupplyAmountPreTaxKrw ?? null,
      unbackedSupplyAmountPreTaxKrw: draft.pricing?.unbackedSupplyAmountPreTaxKrw ?? null,
      totalSupplyAmountPreTaxKrw: draft.pricing?.totalSupplyAmountPreTaxKrw ?? null
    },
    dateDistinction: {
      requestedCustomerDeliveryDate: draft.dateDistinction?.requestedCustomerDeliveryDate ?? null,
      warehouseInboundDates: draft.dateDistinction?.warehouseInboundDates || [],
      confirmedCustomerDeliveryDate:
        draft.dateDistinction?.confirmedCustomerDeliveryDate === undefined
          ? null
          : draft.dateDistinction.confirmedCustomerDeliveryDate,
      unbackedShortageStatus:
        draft.dateDistinction?.unbackedShortageStatus === undefined
          ? null
          : draft.dateDistinction.unbackedShortageStatus,
      inboundEqualsCustomerDelivery: draft.dateDistinction?.inboundEqualsCustomerDelivery ?? null
    },
    contractEvidence: {
      documentId: draft.contractEvidence?.documentId ?? null,
      version: draft.contractEvidence?.version ?? null,
      documentSha256: draft.contractEvidence?.documentSha256 ?? null,
      appliedClauseIds: draft.contractEvidence?.appliedClauseIds || [],
      appliedClauses: (draft.contractEvidence?.appliedClauses || []).map(c => ({
        clauseId: c.clauseId ?? null,
        articleTitle: c.articleTitle ?? null,
        verbatimQuote: c.verbatimQuote ?? null
      }))
    },
    renderedCustomerMessage: draft.renderedCustomerMessage ?? null
  });
}

export function computeCanonicalDraftHash(draft) {
  const canonicalJson = JSON.stringify(extractCanonicalDraftPayload(draft));
  return createHash('sha256').update(canonicalJson, 'utf8').digest('hex');
}

export function signApprovalPayload({
  approvalId,
  draftId,
  approvedDraftVersion,
  approvedDraftSha256,
  approverId,
  approverRole = null,
  approvedAt,
  expiresAt
}) {
  const parts = [
    approvalId,
    draftId,
    String(approvedDraftVersion),
    approvedDraftSha256,
    approverId
  ];
  if (approverRole) {
    parts.push(`role:${approverRole}`);
  }
  parts.push(approvedAt, expiresAt);
  const message = parts.join('|');
  return createHmac('sha256', resolveApprovalHmacKey()).update(message, 'utf8').digest('hex');
}

function loadServerGroundTruthForScenario(scenarioId, referenceDbPath, inquiryOverride = null) {
  if (!referenceDbPath) {
    const { scenarioData, inventoryRecord, pricingRecord, inboundRecord } =
      resolveScenarioGroundTruthRecords(scenarioId, inquiryOverride);
    const expectedPlan = composeQuoteLookupPlan({
      inquiry: scenarioData.inquiry,
      inventoryRecord,
      pricingRecord,
      inboundRecord
    });
    return {
      scenarioData,
      inventoryRecord,
      pricingRecord,
      inboundRecord,
      expectedPlan
    };
  }
  seedScenarioDatabase(referenceDbPath, scenarioId);
  const rawScenarioData = resolveScenarioMaterializedData(scenarioId);
  const effectiveInquiry = inquiryOverride
    ? { ...rawScenarioData.inquiry, ...inquiryOverride }
    : rawScenarioData.inquiry;
  const scenarioData = {
    ...rawScenarioData,
    inquiry: effectiveInquiry
  };
  const store = openReadOnlyStore(referenceDbPath);
  try {
    const inv = store.getInventory({ item: effectiveInquiry.itemCode });
    const price = store.getCustomerUnitPrice({
      customer: effectiveInquiry.customerId,
      item: effectiveInquiry.itemCode
    });
    const inb =
      inv.availableQty < effectiveInquiry.requestedQty
        ? store.getInboundSchedule({ item: effectiveInquiry.itemCode })
        : null;
    const expectedPlan = composeQuoteLookupPlan({
      inquiry: effectiveInquiry,
      inventoryRecord: inv,
      pricingRecord: price,
      inboundRecord: inb
    });
    return {
      scenarioData,
      inventoryRecord: inv,
      pricingRecord: price,
      inboundRecord: inb,
      expectedPlan
    };
  } finally {
    store.close();
  }
}

function renderDefaultDraftCustomerMessage(plan) {
  const fmtKrw = n => `${Number(n).toLocaleString('ko-KR')}원`;
  const qb = plan.quantityBreakdown;
  const allocs = plan.inboundSummary?.dateAllocations || [];
  const quoteJson = {
    requestedQty: qb.requestedQty,
    currentAvailableAllocatedQty: qb.currentAvailableAllocatedQty,
    scheduledInboundAllocatedQty: qb.scheduledInboundAllocatedQty,
    unbackedShortageQty: qb.unbackedShortageQty,
    inboundDateAllocations: allocs.map(d => ({
      warehouseInboundDate: d.warehouseInboundDate,
      allocatedQty: d.allocatedQty
    })),
    confirmedCustomerDeliveryDate: null,
    unbackedShortageStatus: plan.dateDistinction.unbackedShortageScheduleStatus,
    unitPricePreTaxKrw: plan.pricing.unitPriceKrw,
    taxBasis: plan.pricing.taxBasis,
    totalSupplyAmountPreTaxKrw: plan.pricing.totalSupplyAmountPreTaxKrw,
    contractVersion: plan.contractEvidence.version,
    appliedClauseIds: plan.contractEvidence.appliedClauses.map(c => c.clauseId)
  };

  const clauseDesc = plan.contractEvidence.appliedClauses
    .map(c => `${c.articleTitle} [${c.clauseId}]`)
    .join(', ');

  const lines = [
    `${plan.inquiry.customerLabel} 귀하 — 시연용 가상 자료 기반 견적 검토 초안입니다.`,
    `- 품목/요청 수량/희망 납기: ${plan.inquiry.itemName} 요청 수량 ${qb.requestedQty}개 / 희망 납기 ${plan.inquiry.requestedDeliveryDate}`,
    `- 현재 가용재고 우선 배정 수량: ${qb.currentAvailableAllocatedQty}개 (세전 ${fmtKrw(plan.fulfillmentPlan.prioritySupplyAmountPreTaxKrw)})`
  ];
  for (const d of allocs) {
    lines.push(
      `- 당사 창고 입고 예정 배정: ${d.warehouseInboundDate} 창고 입고 예정 ${d.allocatedQty}개 (세전 ${fmtKrw(d.supplyAmountPreTaxKrw)} / 고객 납품 확정일 미확정(null)·후속 협의)`
    );
  }
  if (qb.unbackedShortageQty > 0) {
    lines.push(
      `- 근거 없는 부족 잔량: ${qb.unbackedShortageQty}개 (세전 ${fmtKrw(plan.fulfillmentPlan.unbackedShortageSupplyPreTaxKrw)} / 일정 미정)`
    );
  }
  lines.push(
    `- 세전 단가 및 총액: 개당 ${fmtKrw(plan.pricing.unitPriceKrw)} / 총 공급가액 ${fmtKrw(plan.pricing.totalSupplyAmountPreTaxKrw)} (세전)`
  );
  lines.push(
    `- 계약 근거: ${plan.contractEvidence.documentId} 버전 ${plan.contractEvidence.version} (${clauseDesc})`
  );
  lines.push('본 초안은 담당자 승인 전 검토 문서이며 재고 차감 및 외부 발송을 수행하지 않습니다.');
  lines.push('<QUOTE_JSON>', JSON.stringify(quoteJson, null, 2), '</QUOTE_JSON>');
  return lines.join('\n');
}

/**
 * 시나리오 기준 데이터(또는 저장된 실모델 실행 보고서)로부터 표준 견적 초안 객체를 생성한다.
 */
export function buildQuoteDraftFromScenario({
  scenarioId,
  inquiryOverride = null,
  draftId = null,
  draftVersion = 1,
  sourceRunId = 'local-synthetic-baseline',
  generationMode = null,
  liveModelUsed = null,
  renderedCustomerMessage = undefined,
  toolCallSummary = null,
  referenceDbPath = null
}) {
  const { scenarioData, pricingRecord, expectedPlan } = loadServerGroundTruthForScenario(
    scenarioId,
    referenceDbPath,
    inquiryOverride
  );
  const qb = expectedPlan.quantityBreakdown;
  const allocs = (expectedPlan.inboundSummary?.dateAllocations || []).map(d => ({
    warehouseInboundDate: d.warehouseInboundDate,
    allocatedQty: d.allocatedQty,
    supplyAmountPreTaxKrw: d.supplyAmountPreTaxKrw
  }));

  const inferredLive =
    liveModelUsed !== null
      ? Boolean(liveModelUsed)
      : /^(team-vertex-|team-live-)/.test(String(sourceRunId || ''));
  const resolvedGenMode =
    generationMode || (inferredLive ? 'live_adk_mcp_verified' : 'deterministic_server_rule');

  const draft = {
    draftId: draftId || `DRAFT-${scenarioId.toUpperCase()}-${Date.now()}-${randomUUID().slice(0, 6)}`,
    draftVersion,
    isSynthetic: true,
    scenarioId,
    sourceRunId,
    generationMode: resolvedGenMode,
    liveModelUsed: inferredLive,
    inboundLookupPerformed: Boolean(expectedPlan.inboundLookupPerformed),
    customer: {
      customerId: pricingRecord.customerId,
      customerName: pricingRecord.customerName,
      customerLabel: pricingRecord.customerDisplayLabel
    },
    item: {
      itemCode: pricingRecord.itemCode,
      itemName: pricingRecord.itemName,
      unit: pricingRecord.unit
    },
    inquiry: {
      inquiryId: scenarioData.inquiry.inquiryId,
      requestedQty: scenarioData.inquiry.requestedQty,
      requestedDeliveryDate: scenarioData.inquiry.requestedDeliveryDate
    },
    quantityBreakdown: {
      requestedQty: qb.requestedQty,
      currentAvailableAllocatedQty: qb.currentAvailableAllocatedQty,
      scheduledInboundAllocatedQty: qb.scheduledInboundAllocatedQty,
      unbackedShortageQty: qb.unbackedShortageQty,
      inboundDateAllocations: allocs
    },
    pricing: {
      currency: expectedPlan.pricing.currency,
      taxBasis: expectedPlan.pricing.taxBasis,
      unitPricePreTaxKrw: expectedPlan.pricing.unitPriceKrw,
      prioritySupplyAmountPreTaxKrw: expectedPlan.fulfillmentPlan.prioritySupplyAmountPreTaxKrw,
      inboundSupplyAmountPreTaxKrw: expectedPlan.fulfillmentPlan.inboundBackedFollowUpSupplyPreTaxKrw,
      unbackedSupplyAmountPreTaxKrw: expectedPlan.fulfillmentPlan.unbackedShortageSupplyPreTaxKrw,
      totalSupplyAmountPreTaxKrw: expectedPlan.pricing.totalSupplyAmountPreTaxKrw
    },
    dateDistinction: {
      requestedCustomerDeliveryDate: expectedPlan.dateDistinction.requestedCustomerDeliveryDate,
      warehouseInboundDates: expectedPlan.dateDistinction.warehouseInboundDates,
      confirmedCustomerDeliveryDate: expectedPlan.dateDistinction.confirmedCustomerDeliveryDate,
      unbackedShortageStatus: expectedPlan.dateDistinction.unbackedShortageScheduleStatus,
      inboundEqualsCustomerDelivery: expectedPlan.dateDistinction.inboundEqualsDelivery
    },
    contractEvidence: {
      documentId: expectedPlan.contractEvidence.documentId,
      documentTitle: expectedPlan.contractEvidence.documentTitle,
      version: expectedPlan.contractEvidence.version,
      relativePath: expectedPlan.contractEvidence.relativePath,
      documentSha256: expectedPlan.contractEvidence.documentSha256,
      appliedClauseIds: expectedPlan.contractEvidence.appliedClauses.map(c => c.clauseId),
      appliedClauses: expectedPlan.contractEvidence.appliedClauses.map(c => ({
        clauseId: c.clauseId,
        articleTitle: c.articleTitle,
        verbatimQuote: c.verbatimQuote
      }))
    },
    safetyFlags: {
      inventoryDeducted: false,
      externalEmailSent: false,
      agentHasApprovalTool: false
    },
    toolCallSummary:
      toolCallSummary ||
      (expectedPlan.inboundLookupPerformed
        ? ['get_inventory', 'get_inbound_schedule', 'get_customer_unit_price']
        : ['get_inventory', 'get_customer_unit_price']),
    renderedCustomerMessage:
      renderedCustomerMessage !== undefined
        ? renderedCustomerMessage
        : renderDefaultDraftCustomerMessage(expectedPlan)
  };

  draft.draftSha256 = computeCanonicalDraftHash(draft);
  return draft;
}

export function buildQuoteDraftFromLiveReport({
  reportPath,
  caseIndex = 0,
  draftId = null,
  inquiryOverride = null,
  referenceDbPath = null
}) {
  const report = JSON.parse(readFileSync(resolve(reportPath), 'utf8'));
  const targetCase = (report.cases || [])[caseIndex];
  if (!targetCase || targetCase.caseType !== 'quote_with_supply') {
    throw new Error('지정한 보고서 케이스가 견적 초안(quote_with_supply) 유형이 아닙니다.');
  }
  if (report.liveModelVerified !== true) {
    throw new Error('실모델 검증 완료(liveModelVerified=true) 보고서만 검토 초안으로 가져올 수 있습니다.');
  }
  if (targetCase.casePassed !== true) {
    throw new Error(
      `채점 실패 케이스(casePassed=${JSON.stringify(targetCase.casePassed)}, caseId=${targetCase.caseId})는 검토·승인 초안으로 사용할 수 없습니다.`
    );
  }
  if (targetCase.contentGrade && targetCase.contentGrade.corePassed !== true) {
    throw new Error(
      `핵심 채점 미통과 케이스(corePassed=${JSON.stringify(targetCase.contentGrade.corePassed)})는 검토·승인 초안으로 사용할 수 없습니다.`
    );
  }
  if (targetCase.collaborationChecks?.responseDraftBlocked === true) {
    throw new Error(
      '모순으로 차단된 회신 초안(responseDraftBlocked=true) 케이스는 검토 초안으로 사용할 수 없습니다.'
    );
  }
  if (
    typeof targetCase.renderedCustomerMessage !== 'string' ||
    !targetCase.renderedCustomerMessage.trim()
  ) {
    throw new Error('보고서 케이스의 고객 안내 본문(renderedCustomerMessage)이 비어 있어 초안으로 사용할 수 없습니다.');
  }
  const rawInquiryOverride = inquiryOverride || targetCase.inquiryOverride || null;
  const effectiveInquiryOverride = rawInquiryOverride
    ? { scenarioId: targetCase.scenarioId, ...rawInquiryOverride }
    : null;
  const built = buildQuoteDraftFromScenario({
    scenarioId: targetCase.scenarioId,
    inquiryOverride: effectiveInquiryOverride,
    draftId: draftId || `DRAFT-LIVE-${targetCase.caseRunId || report.runId}`,
    draftVersion: 1,
    sourceRunId: targetCase.caseRunId || report.runId,
    generationMode: 'live_adk_mcp_verified',
    liveModelUsed: true,
    renderedCustomerMessage: targetCase.renderedCustomerMessage,
    toolCallSummary: (targetCase.mcpExecutions || []).map(m => `${m.callerAgent}:${m.tool}`),
    referenceDbPath
  });
  const check = validateDraftAgainstServerTruth(built, {
    referenceDbPath,
    serverInquiryRecord: effectiveInquiryOverride || undefined
  });
  if (!check.valid) {
    throw new Error(
      `실호출 보고서 본문/수치가 서버 기준 데이터 검산을 통과하지 못해 초안 생성을 거부했습니다: ${check.reasons.join(' / ')}`
    );
  }
  return built;
}

/**
 * 서버 기준 데이터(및 커스텀 요청인 경우 서버에 저장된 요청 원본 serverInquiryRecord)로 초안의
 * 거래처·품목·요청 수량·배정 합계·세전 금액·납기 구분·계약 원문을 독립 검산한다.
 */
export function validateDraftAgainstServerTruth(
  draft,
  { referenceDbPath = null, serverInquiryRecord = undefined } = {}
) {
  const checks = {
    customerAndItem: { passed: true, reasons: [] },
    quantitiesAndAllocationSum: { passed: true, reasons: [] },
    preTaxPricing: { passed: true, reasons: [] },
    deliveryAndScheduleDistinction: { passed: true, reasons: [] },
    contractOriginalAndClauses: { passed: true, reasons: [] },
    safetyAndRenderedConsistency: { passed: true, reasons: [] }
  };

  if (!draft || typeof draft !== 'object') {
    checks.customerAndItem.passed = false;
    checks.customerAndItem.reasons.push('초안 객체가 비어 있거나 형식이 올바르지 않습니다.');
    return { valid: false, draftSha256: null, checks, reasons: ['초안 객체 누락'] };
  }

  if (!Number.isInteger(draft.draftVersion) || draft.draftVersion <= 0) {
    checks.safetyAndRenderedConsistency.reasons.push(
      `초안 버전(draftVersion)은 양의 정수여야 합니다: 실제=${JSON.stringify(draft.draftVersion)}`
    );
  }

  const draftInquiryId = draft.inquiry?.inquiryId || null;
  let inquiryOverride = null;

  if (serverInquiryRecord !== undefined) {
    if (!serverInquiryRecord || typeof serverInquiryRecord !== 'object') {
      checks.customerAndItem.passed = false;
      checks.customerAndItem.reasons.push(
        `서버에 등록된 요청 원본(inquiryId=${JSON.stringify(draftInquiryId)})을 찾을 수 없습니다.`
      );
      return {
        valid: false,
        draftSha256: computeCanonicalDraftHash(draft),
        checks,
        reasons: checks.customerAndItem.reasons
      };
    }
    if (draftInquiryId !== serverInquiryRecord.inquiryId) {
      checks.customerAndItem.reasons.push(
        `요청 원본 ID 불일치: 서버 원본=${serverInquiryRecord.inquiryId}, 초안=${draftInquiryId}`
      );
    }
    if (serverInquiryRecord.scenarioId && draft.scenarioId !== serverInquiryRecord.scenarioId) {
      checks.customerAndItem.reasons.push(
        `요청 원본 시나리오 불일치: 서버 원본=${serverInquiryRecord.scenarioId}, 초안=${draft.scenarioId}`
      );
    }
    inquiryOverride = serverInquiryRecord;
  } else if (draftInquiryId && !isFixedFixtureInquiryId(draftInquiryId)) {
    checks.customerAndItem.passed = false;
    checks.customerAndItem.reasons.push(
      `커스텀 요청 초안(inquiryId=${draftInquiryId})은 반드시 서버에 저장된 요청 원본과 대조 검산해야 합니다.`
    );
    return {
      valid: false,
      draftSha256: computeCanonicalDraftHash(draft),
      checks,
      reasons: checks.customerAndItem.reasons
    };
  }

  let truth;
  try {
    truth = loadServerGroundTruthForScenario(draft.scenarioId, referenceDbPath, inquiryOverride);
  } catch (err) {
    checks.customerAndItem.passed = false;
    checks.customerAndItem.reasons.push(`기준 시나리오 조회 실패: ${err.message}`);
    return {
      valid: false,
      draftSha256: computeCanonicalDraftHash(draft),
      checks,
      reasons: checks.customerAndItem.reasons
    };
  }

  const { scenarioData, pricingRecord, expectedPlan } = truth;
  const expQb = expectedPlan.quantityBreakdown;
  const expAllocs = expectedPlan.inboundSummary?.dateAllocations || [];
  const expClauses = expectedPlan.contractEvidence.appliedClauses;

  // 1) 거래처·품목 검산
  if (draft.customer?.customerId !== pricingRecord.customerId) {
    checks.customerAndItem.reasons.push(
      `거래처 ID 불일치: 기대 ${pricingRecord.customerId}, 실제 ${draft.customer?.customerId}`
    );
  }
  if (draft.customer?.customerName !== pricingRecord.customerName) {
    checks.customerAndItem.reasons.push(
      `거래처명 불일치: 기대 ${pricingRecord.customerName}, 실제 ${draft.customer?.customerName}`
    );
  }
  if (draft.item?.itemCode !== pricingRecord.itemCode) {
    checks.customerAndItem.reasons.push(
      `품목 코드 불일치: 기대 ${pricingRecord.itemCode}, 실제 ${draft.item?.itemCode}`
    );
  }
  if (draft.item?.itemName !== pricingRecord.itemName) {
    checks.customerAndItem.reasons.push(
      `품목명 불일치: 기대 ${pricingRecord.itemName}, 실제 ${draft.item?.itemName}`
    );
  }

  // 2) 요청 수량 및 배정 합계 검산
  const qb = draft.quantityBreakdown || {};
  for (const key of [
    'requestedQty',
    'currentAvailableAllocatedQty',
    'scheduledInboundAllocatedQty',
    'unbackedShortageQty'
  ]) {
    if (!Number.isInteger(qb[key]) || qb[key] < 0) {
      checks.quantitiesAndAllocationSum.reasons.push(
        `수량 필드(${key})는 0 이상의 정수여야 합니다: 실제=${JSON.stringify(qb[key])}`
      );
    }
  }
  if (draft.inquiry?.requestedQty !== scenarioData.inquiry.requestedQty) {
    checks.quantitiesAndAllocationSum.reasons.push(
      `원 문의 요청 수량 불일치: 기준 ${scenarioData.inquiry.requestedQty}, 초안 inquiry=${draft.inquiry?.requestedQty}`
    );
  }
  if (qb.requestedQty !== expQb.requestedQty) {
    checks.quantitiesAndAllocationSum.reasons.push(
      `초안 requestedQty 불일치: 기준 ${expQb.requestedQty}, 실제 ${qb.requestedQty}`
    );
  }
  if (
    Number.isInteger(qb.requestedQty) &&
    Number.isInteger(qb.currentAvailableAllocatedQty) &&
    Number.isInteger(qb.scheduledInboundAllocatedQty) &&
    Number.isInteger(qb.unbackedShortageQty)
  ) {
    const bucketSum =
      qb.currentAvailableAllocatedQty + qb.scheduledInboundAllocatedQty + qb.unbackedShortageQty;
    if (bucketSum !== qb.requestedQty) {
      checks.quantitiesAndAllocationSum.reasons.push(
        `배정 수량 합계(${bucketSum})가 요청 수량(${qb.requestedQty})과 일치하지 않습니다.`
      );
    }
  }
  if (qb.currentAvailableAllocatedQty !== expQb.currentAvailableAllocatedQty) {
    checks.quantitiesAndAllocationSum.reasons.push(
      `현재 가용 배정 수량 불일치: 기준 ${expQb.currentAvailableAllocatedQty}, 실제 ${qb.currentAvailableAllocatedQty}`
    );
  }
  if (qb.scheduledInboundAllocatedQty !== expQb.scheduledInboundAllocatedQty) {
    checks.quantitiesAndAllocationSum.reasons.push(
      `창고 입고예정 배정 수량 불일치: 기준 ${expQb.scheduledInboundAllocatedQty}, 실제 ${qb.scheduledInboundAllocatedQty}`
    );
  }
  if (qb.unbackedShortageQty !== expQb.unbackedShortageQty) {
    checks.quantitiesAndAllocationSum.reasons.push(
      `미확보 부족 잔량 불일치: 기준 ${expQb.unbackedShortageQty}, 실제 ${qb.unbackedShortageQty}`
    );
  }

  const draftLots = Array.isArray(qb.inboundDateAllocations) ? qb.inboundDateAllocations : null;
  if (!draftLots) {
    checks.quantitiesAndAllocationSum.reasons.push('inboundDateAllocations 배열이 누락되었습니다.');
  } else {
    const lotSum = draftLots.reduce((acc, l) => acc + (Number.isInteger(l.allocatedQty) ? l.allocatedQty : 0), 0);
    if (lotSum !== qb.scheduledInboundAllocatedQty) {
      checks.quantitiesAndAllocationSum.reasons.push(
        `날짜별 입고 배정 합계(${lotSum})가 scheduledInboundAllocatedQty(${qb.scheduledInboundAllocatedQty})와 다릅니다.`
      );
    }
    const normExpLots = expAllocs.map(d => ({
      warehouseInboundDate: d.warehouseInboundDate,
      allocatedQty: d.allocatedQty
    }));
    const normDraftLots = draftLots.map(d => ({
      warehouseInboundDate: d.warehouseInboundDate,
      allocatedQty: d.allocatedQty
    }));
    if (JSON.stringify(normDraftLots) !== JSON.stringify(normExpLots)) {
      checks.quantitiesAndAllocationSum.reasons.push(
        `날짜별 창고 입고 배정 내역 불일치: 기준 ${JSON.stringify(normExpLots)}, 실제 ${JSON.stringify(normDraftLots)}`
      );
    }
  }

  // 3) 세전 금액 검산
  const pr = draft.pricing || {};
  if (pr.taxBasis !== 'pre_tax') {
    checks.preTaxPricing.reasons.push(`세금 기준은 'pre_tax'(세전)만 허용됩니다: 실제=${pr.taxBasis}`);
  }
  if (pr.currency !== expectedPlan.pricing.currency) {
    checks.preTaxPricing.reasons.push(
      `통화 코드 불일치: 기준 ${expectedPlan.pricing.currency}, 실제 ${pr.currency}`
    );
  }
  for (const pKey of [
    'unitPricePreTaxKrw',
    'prioritySupplyAmountPreTaxKrw',
    'inboundSupplyAmountPreTaxKrw',
    'unbackedSupplyAmountPreTaxKrw',
    'totalSupplyAmountPreTaxKrw'
  ]) {
    if (!Number.isInteger(pr[pKey]) || pr[pKey] < 0) {
      checks.preTaxPricing.reasons.push(
        `금액 필드(${pKey})는 0 이상의 정수여야 합니다: 실제=${JSON.stringify(pr[pKey])}`
      );
    }
  }
  if (pr.unitPricePreTaxKrw !== expectedPlan.pricing.unitPriceKrw) {
    checks.preTaxPricing.reasons.push(
      `세전 개당 단가 불일치: 기준 ${expectedPlan.pricing.unitPriceKrw}원, 실제 ${pr.unitPricePreTaxKrw}원`
    );
  }
  if (pr.totalSupplyAmountPreTaxKrw !== expectedPlan.pricing.totalSupplyAmountPreTaxKrw) {
    checks.preTaxPricing.reasons.push(
      `세전 총 공급가액 불일치: 기준 ${expectedPlan.pricing.totalSupplyAmountPreTaxKrw}원, 실제 ${pr.totalSupplyAmountPreTaxKrw}원`
    );
  }
  if (
    Number.isInteger(qb.requestedQty) &&
    Number.isInteger(pr.unitPricePreTaxKrw) &&
    pr.totalSupplyAmountPreTaxKrw !== qb.requestedQty * pr.unitPricePreTaxKrw
  ) {
    checks.preTaxPricing.reasons.push(
      `요청 수량(${qb.requestedQty}) × 단가(${pr.unitPricePreTaxKrw}) 검산 불일치: 총액=${pr.totalSupplyAmountPreTaxKrw}`
    );
  }
  if (pr.prioritySupplyAmountPreTaxKrw !== expectedPlan.fulfillmentPlan.prioritySupplyAmountPreTaxKrw) {
    checks.preTaxPricing.reasons.push(
      `현재 가용분 세전 금액 불일치: 기준 ${expectedPlan.fulfillmentPlan.prioritySupplyAmountPreTaxKrw}원, 실제 ${pr.prioritySupplyAmountPreTaxKrw}원`
    );
  }
  if (pr.inboundSupplyAmountPreTaxKrw !== expectedPlan.fulfillmentPlan.inboundBackedFollowUpSupplyPreTaxKrw) {
    checks.preTaxPricing.reasons.push(
      `입고예정분 세전 금액 불일치: 기준 ${expectedPlan.fulfillmentPlan.inboundBackedFollowUpSupplyPreTaxKrw}원, 실제 ${pr.inboundSupplyAmountPreTaxKrw}원`
    );
  }
  if (pr.unbackedSupplyAmountPreTaxKrw !== expectedPlan.fulfillmentPlan.unbackedShortageSupplyPreTaxKrw) {
    checks.preTaxPricing.reasons.push(
      `미정 잔량분 세전 금액 불일치: 기준 ${expectedPlan.fulfillmentPlan.unbackedShortageSupplyPreTaxKrw}원, 실제 ${pr.unbackedSupplyAmountPreTaxKrw}원`
    );
  }
  if (
    Number.isInteger(pr.prioritySupplyAmountPreTaxKrw) &&
    Number.isInteger(pr.inboundSupplyAmountPreTaxKrw) &&
    Number.isInteger(pr.unbackedSupplyAmountPreTaxKrw) &&
    pr.prioritySupplyAmountPreTaxKrw +
      pr.inboundSupplyAmountPreTaxKrw +
      pr.unbackedSupplyAmountPreTaxKrw !==
      pr.totalSupplyAmountPreTaxKrw
  ) {
    checks.preTaxPricing.reasons.push('구간별 세전 공급가액 합계가 총 공급가액과 일치하지 않습니다.');
  }

  // 4) 납기 구분 · 입고일≠납품일 · 미정 잔량 상태 검산
  const dd = draft.dateDistinction || {};
  if (
    dd.requestedCustomerDeliveryDate !== expectedPlan.inquiry.requestedDeliveryDate ||
    draft.inquiry?.requestedDeliveryDate !== expectedPlan.inquiry.requestedDeliveryDate
  ) {
    checks.deliveryAndScheduleDistinction.reasons.push(
      `고객 희망 납기일 불일치: 기준 ${expectedPlan.inquiry.requestedDeliveryDate}, 실제 ${dd.requestedCustomerDeliveryDate}`
    );
  }
  if (dd.confirmedCustomerDeliveryDate !== null) {
    checks.deliveryAndScheduleDistinction.reasons.push(
      `독립된 납품 확정 근거가 없으므로 confirmedCustomerDeliveryDate는 null이어야 합니다: 실제=${JSON.stringify(dd.confirmedCustomerDeliveryDate)}`
    );
  }
  if (dd.inboundEqualsCustomerDelivery !== false) {
    checks.deliveryAndScheduleDistinction.reasons.push(
      '창고 입고 예정일을 고객 납품일과 동일하게 취급할 수 없습니다(inboundEqualsCustomerDelivery !== false).'
    );
  }
  const expInboundDates = expectedPlan.dateDistinction.warehouseInboundDates || [];
  if (JSON.stringify(dd.warehouseInboundDates || []) !== JSON.stringify(expInboundDates)) {
    checks.deliveryAndScheduleDistinction.reasons.push(
      `창고 입고 예정일 목록 불일치: 기준 ${JSON.stringify(expInboundDates)}, 실제 ${JSON.stringify(dd.warehouseInboundDates)}`
    );
  }
  for (const dt of dd.warehouseInboundDates || []) {
    if (!ISO_DATE_RE.test(dt)) {
      checks.deliveryAndScheduleDistinction.reasons.push(`잘못된 창고 입고일 형식: ${dt}`);
    }
  }
  const expectedUnbackedStatus = expQb.unbackedShortageQty > 0 ? 'undetermined' : null;
  if (dd.unbackedShortageStatus !== expectedUnbackedStatus) {
    checks.deliveryAndScheduleDistinction.reasons.push(
      `미확보 잔량 일정 상태(unbackedShortageStatus) 불일치: 기준 ${JSON.stringify(expectedUnbackedStatus)}, 실제 ${JSON.stringify(dd.unbackedShortageStatus)}`
    );
  }

  // 5) 계약 원문(마크다운 SHA-256 · 버전 · 조항 원문) 직접 대조 검산
  const ce = draft.contractEvidence || {};
  const verifiedDoc = verifiedContracts.get(expectedPlan.contractEvidence.documentId);
  if (!verifiedDoc) {
    checks.contractOriginalAndClauses.reasons.push(
      `서버에 등록된 기준 계약 원문이 없습니다: ${expectedPlan.contractEvidence.documentId}`
    );
  } else {
    const rawMdOnDisk = readFileSync(resolve(rootDir, verifiedDoc.relativePath), 'utf8');
    const diskSha256 = createHash('sha256').update(rawMdOnDisk, 'utf8').digest('hex');

    if (ce.documentId !== verifiedDoc.documentId) {
      checks.contractOriginalAndClauses.reasons.push(
        `계약 문서 ID 불일치: 기준 ${verifiedDoc.documentId}, 실제 ${ce.documentId}`
      );
    }
    if (ce.version !== verifiedDoc.version) {
      checks.contractOriginalAndClauses.reasons.push(
        `계약 버전 불일치: 기준 ${verifiedDoc.version}, 실제 ${ce.version}`
      );
    }
    if (ce.documentSha256 !== diskSha256) {
      checks.contractOriginalAndClauses.reasons.push(
        `계약 마크다운 SHA-256 불일치: 디스크=${diskSha256}, 초안=${ce.documentSha256}`
      );
    }

    const expClauseIds = expClauses.map(c => c.clauseId);
    if (JSON.stringify(ce.appliedClauseIds || []) !== JSON.stringify(expClauseIds)) {
      checks.contractOriginalAndClauses.reasons.push(
        `적용 계약 조항 ID 목록 불일치: 기준 ${JSON.stringify(expClauseIds)}, 실제 ${JSON.stringify(ce.appliedClauseIds)}`
      );
    }

    const draftClauses = Array.isArray(ce.appliedClauses) ? ce.appliedClauses : [];
    if (draftClauses.length !== expClauses.length) {
      checks.contractOriginalAndClauses.reasons.push(
        `적용 조항 상세 개수 불일치: 기준 ${expClauses.length}건, 실제 ${draftClauses.length}건`
      );
    } else {
      for (let i = 0; i < expClauses.length; i += 1) {
        const expC = expClauses[i];
        const gotC = draftClauses[i];
        if (
          gotC?.clauseId !== expC.clauseId ||
          gotC?.articleTitle !== expC.articleTitle ||
          gotC?.verbatimQuote !== expC.verbatimQuote
        ) {
          checks.contractOriginalAndClauses.reasons.push(
            `조항 원문 대조 불일치(${expC.clauseId}): 기준 인용구와 초안 인용구가 다릅니다.`
          );
        } else if (!rawMdOnDisk.includes(gotC.verbatimQuote)) {
          checks.contractOriginalAndClauses.reasons.push(
            `디스크 계약 마크다운 원문에서 조항 인용구를 찾을 수 없습니다: ${gotC.clauseId}`
          );
        }
      }
    }
  }

  // 6) 안전 경계 및 담당자 승인 대상 고객 본문(renderedCustomerMessage) 전 구간 정합성 검산
  if (draft.safetyFlags?.inventoryDeducted === true) {
    checks.safetyAndRenderedConsistency.reasons.push('검토/승인 단계에서 재고 차감은 금지됩니다.');
  }
  if (draft.safetyFlags?.externalEmailSent === true) {
    checks.safetyAndRenderedConsistency.reasons.push('실제 고객 및 외부 메일 발송은 범위 밖입니다.');
  }
  const messageAuditReasons = auditCustomerVisibleQuoteMessage(
    draft.renderedCustomerMessage,
    expectedPlan
  );
  checks.safetyAndRenderedConsistency.reasons.push(...messageAuditReasons);

  const allReasons = [];
  for (const group of Object.values(checks)) {
    group.passed = group.reasons.length === 0;
    allReasons.push(...group.reasons);
  }

  const approvalPolicy = evaluateApprovalRequirementFromVerifiedAmount(
    expectedPlan.pricing.totalSupplyAmountPreTaxKrw
  );

  return {
    valid: allReasons.length === 0,
    draftSha256: computeCanonicalDraftHash(draft),
    serverVerifiedTotalPreTaxKrw: expectedPlan.pricing.totalSupplyAmountPreTaxKrw,
    approvalPolicy,
    checks,
    reasons: allReasons
  };
}

/**
 * 읽기 전용 기준 DB와 물리적으로 분리된 로컬 승인 워크플로 저장소(SQLite).
 * 에이전트(MCP/ADK)에는 이 모듈의 쓰기·승인 함수가 일절 노출되지 않는다.
 */
export function openApprovalWorkflowStore(
  workflowDbPath = resolve(rootDir, 'var', 'approval-workflow.sqlite'),
  { referenceDbPath = null } = {}
) {
  mkdirSync(dirname(workflowDbPath), { recursive: true });
  const db = new DatabaseSync(workflowDbPath);
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    PRAGMA busy_timeout=5000;

    CREATE TABLE IF NOT EXISTS quote_drafts (
      draft_id TEXT PRIMARY KEY,
      draft_version INTEGER NOT NULL,
      scenario_id TEXT NOT NULL,
      source_run_id TEXT,
      draft_json TEXT NOT NULL,
      draft_sha256 TEXT NOT NULL,
      validation_valid INTEGER NOT NULL,
      validation_json TEXT NOT NULL,
      workflow_status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS human_approvals (
      approval_id TEXT PRIMARY KEY,
      draft_id TEXT NOT NULL,
      approved_draft_version INTEGER NOT NULL,
      approved_draft_sha256 TEXT NOT NULL,
      approver_id TEXT NOT NULL,
      approver_name TEXT NOT NULL,
      approver_role TEXT,
      authenticated_session_id TEXT,
      approval_stage TEXT,
      approval_note TEXT,
      approved_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      approval_token TEXT NOT NULL UNIQUE,
      token_hmac_sha256 TEXT NOT NULL,
      invalidated_reason TEXT
    );

    CREATE TABLE IF NOT EXISTS ceo_approval_requests (
      request_id TEXT PRIMARY KEY,
      draft_id TEXT NOT NULL,
      draft_version INTEGER NOT NULL,
      draft_sha256 TEXT NOT NULL,
      status TEXT NOT NULL,
      request_json TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ceo_decisions (
      decision_id TEXT PRIMARY KEY,
      draft_id TEXT NOT NULL,
      request_id TEXT,
      decision TEXT NOT NULL,
      approved_draft_version INTEGER NOT NULL,
      approved_draft_sha256 TEXT NOT NULL,
      ceo_user_id TEXT NOT NULL,
      ceo_user_name TEXT NOT NULL,
      authenticated_session_id TEXT,
      decision_note TEXT,
      decided_at TEXT NOT NULL,
      expires_at TEXT,
      ceo_approval_token TEXT UNIQUE,
      ceo_token_hmac_sha256 TEXT,
      invalidated_reason TEXT
    );

    CREATE TABLE IF NOT EXISTS erp_execution_bindings (
      idempotency_key TEXT PRIMARY KEY,
      draft_id TEXT NOT NULL,
      approved_draft_version INTEGER NOT NULL,
      approved_draft_sha256 TEXT NOT NULL,
      quote_number TEXT NOT NULL,
      plan_number TEXT,
      receipt_number TEXT NOT NULL,
      committed_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS erp_quote_ledger (
      quote_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      quote_number TEXT NOT NULL UNIQUE,
      idempotency_key TEXT NOT NULL UNIQUE,
      draft_id TEXT NOT NULL,
      inquiry_id TEXT,
      item_code TEXT NOT NULL,
      requested_qty INTEGER NOT NULL,
      total_supply_pre_tax_krw INTEGER NOT NULL,
      quote_status TEXT NOT NULL,
      linked_plan_number TEXT,
      linked_receipt_number TEXT NOT NULL,
      quote_json TEXT NOT NULL,
      confirmed_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS erp_production_plans (
      plan_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      plan_number TEXT NOT NULL UNIQUE,
      idempotency_key TEXT NOT NULL UNIQUE,
      quote_number TEXT NOT NULL,
      draft_id TEXT NOT NULL,
      item_code TEXT NOT NULL,
      unbacked_shortage_qty INTEGER NOT NULL,
      tentative_planned_qty INTEGER NOT NULL,
      undecided_shortage_qty INTEGER NOT NULL,
      planned_work_date_range TEXT,
      plan_status TEXT NOT NULL,
      plan_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS security_audit_logs (
      audit_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      audit_id TEXT NOT NULL UNIQUE,
      event_at TEXT NOT NULL,
      category TEXT NOT NULL,
      severity TEXT NOT NULL,
      outcome TEXT NOT NULL,
      event_type TEXT NOT NULL,
      actor_user_id TEXT,
      actor_role TEXT,
      draft_id TEXT,
      detail_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS approval_audit_logs (
      log_id INTEGER PRIMARY KEY AUTOINCREMENT,
      draft_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      event_at TEXT NOT NULL,
      detail_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agent_run_traces (
      run_id TEXT PRIMARY KEY,
      scenario_id TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      summary_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS custom_inquiries (
      inquiry_id TEXT PRIMARY KEY,
      scenario_id TEXT NOT NULL,
      requested_qty INTEGER NOT NULL,
      requested_delivery_date TEXT NOT NULL,
      inquiry_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS doc_intake_records (
      intake_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      intake_receipt_number TEXT NOT NULL UNIQUE,
      idempotency_key TEXT NOT NULL UNIQUE,
      file_sha256 TEXT NOT NULL,
      format_code TEXT NOT NULL,
      task_category TEXT NOT NULL,
      intake_status TEXT NOT NULL,
      linked_target_type TEXT,
      linked_target_id TEXT,
      record_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS po_order_reviews (
      po_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      po_review_id TEXT NOT NULL UNIQUE,
      intake_receipt_number TEXT NOT NULL,
      reference_quote_number TEXT NOT NULL,
      item_code TEXT NOT NULL,
      difference_count INTEGER NOT NULL,
      order_status TEXT NOT NULL,
      review_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS partnership_reviews (
      partner_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      partnership_review_id TEXT NOT NULL UNIQUE,
      intake_receipt_number TEXT NOT NULL,
      consultation_deadline TEXT NOT NULL,
      review_status TEXT NOT NULL,
      review_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  for (const colDef of [
    'ALTER TABLE human_approvals ADD COLUMN approver_role TEXT',
    'ALTER TABLE human_approvals ADD COLUMN authenticated_session_id TEXT',
    'ALTER TABLE human_approvals ADD COLUMN approval_stage TEXT'
  ]) {
    try {
      db.exec(colDef);
    } catch {}
  }

  function runImmediateWithRetry(fn, maxRetries = 12) {
    let lastErr = null;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      let begun = false;
      try {
        db.exec('BEGIN IMMEDIATE TRANSACTION');
        begun = true;
        const out = fn();
        db.exec('COMMIT');
        return out;
      } catch (err) {
        if (begun) {
          try {
            db.exec('ROLLBACK');
          } catch {}
        }
        lastErr = err;
        if (/SQLITE_BUSY|database is locked/i.test(String(err?.message || '')) && attempt < maxRetries) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }

  const getDraftStmt = db.prepare('SELECT * FROM quote_drafts WHERE draft_id = ?');
  const listDraftsStmt = db.prepare('SELECT * FROM quote_drafts ORDER BY updated_at DESC, rowid DESC');
  const upsertDraftStmt = db.prepare(`
    INSERT INTO quote_drafts
      (draft_id, draft_version, scenario_id, source_run_id, draft_json, draft_sha256, validation_valid, validation_json, workflow_status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(draft_id) DO UPDATE SET
      draft_version = excluded.draft_version,
      scenario_id = excluded.scenario_id,
      source_run_id = excluded.source_run_id,
      draft_json = excluded.draft_json,
      draft_sha256 = excluded.draft_sha256,
      validation_valid = excluded.validation_valid,
      validation_json = excluded.validation_json,
      workflow_status = excluded.workflow_status,
      updated_at = excluded.updated_at
  `);
  const insertApprovalStmt = db.prepare(`
    INSERT INTO human_approvals
      (approval_id, draft_id, approved_draft_version, approved_draft_sha256, approver_id, approver_name, approver_role, authenticated_session_id, approval_stage, approval_note, approved_at, expires_at, approval_token, token_hmac_sha256, invalidated_reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
  `);
  const getLatestApprovalStmt = db.prepare(
    'SELECT * FROM human_approvals WHERE draft_id = ? ORDER BY rowid DESC LIMIT 1'
  );
  const markApprovalInvalidatedStmt = db.prepare(
    'UPDATE human_approvals SET invalidated_reason = ? WHERE approval_id = ? AND invalidated_reason IS NULL'
  );
  const upsertCeoRequestStmt = db.prepare(`
    INSERT INTO ceo_approval_requests
      (request_id, draft_id, draft_version, draft_sha256, status, request_json, requested_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(request_id) DO UPDATE SET
      status = excluded.status,
      request_json = excluded.request_json,
      updated_at = excluded.updated_at
  `);
  const getLatestCeoRequestForDraftStmt = db.prepare(
    'SELECT * FROM ceo_approval_requests WHERE draft_id = ? ORDER BY rowid DESC LIMIT 1'
  );
  const getCeoRequestByIdStmt = db.prepare(
    'SELECT * FROM ceo_approval_requests WHERE request_id = ?'
  );
  const listCeoRequestsStmt = db.prepare(
    'SELECT * FROM ceo_approval_requests ORDER BY requested_at DESC, rowid DESC LIMIT ?'
  );
  const insertCeoDecisionStmt = db.prepare(`
    INSERT INTO ceo_decisions
      (decision_id, draft_id, request_id, decision, approved_draft_version, approved_draft_sha256, ceo_user_id, ceo_user_name, authenticated_session_id, decision_note, decided_at, expires_at, ceo_approval_token, ceo_token_hmac_sha256, invalidated_reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
  `);
  const getLatestCeoDecisionStmt = db.prepare(
    'SELECT * FROM ceo_decisions WHERE draft_id = ? ORDER BY rowid DESC LIMIT 1'
  );
  const markCeoDecisionInvalidatedStmt = db.prepare(
    'UPDATE ceo_decisions SET invalidated_reason = ? WHERE decision_id = ? AND invalidated_reason IS NULL'
  );

  const getErpBindingStmt = db.prepare(
    'SELECT * FROM erp_execution_bindings WHERE idempotency_key = ? LIMIT 1'
  );
  const getLatestErpBindingForDraftStmt = db.prepare(
    'SELECT * FROM erp_execution_bindings WHERE draft_id = ? ORDER BY rowid DESC LIMIT 1'
  );
  const insertErpBindingStmt = db.prepare(`
    INSERT INTO erp_execution_bindings
      (idempotency_key, draft_id, approved_draft_version, approved_draft_sha256, quote_number, plan_number, receipt_number, committed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const nextQuoteSeqStmt = db.prepare(
    'SELECT COALESCE(MAX(quote_seq), 0) + 1 AS next_seq FROM erp_quote_ledger'
  );
  const insertQuoteLedgerStmt = db.prepare(`
    INSERT INTO erp_quote_ledger
      (quote_number, idempotency_key, draft_id, inquiry_id, item_code, requested_qty, total_supply_pre_tax_krw, quote_status, linked_plan_number, linked_receipt_number, quote_json, confirmed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const getQuoteByNumberStmt = db.prepare(
    'SELECT quote_json FROM erp_quote_ledger WHERE quote_number = ? LIMIT 1'
  );
  const listQuoteLedgerStmt = db.prepare(
    'SELECT quote_json FROM erp_quote_ledger ORDER BY quote_seq DESC LIMIT ?'
  );

  const nextPlanSeqStmt = db.prepare(
    'SELECT COALESCE(MAX(plan_seq), 0) + 1 AS next_seq FROM erp_production_plans'
  );
  const insertProductionPlanStmt = db.prepare(`
    INSERT INTO erp_production_plans
      (plan_number, idempotency_key, quote_number, draft_id, item_code, unbacked_shortage_qty, tentative_planned_qty, undecided_shortage_qty, planned_work_date_range, plan_status, plan_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const getPlanByNumberStmt = db.prepare(
    'SELECT plan_json FROM erp_production_plans WHERE plan_number = ? LIMIT 1'
  );
  const listProductionPlansStmt = db.prepare(
    'SELECT plan_json FROM erp_production_plans ORDER BY plan_seq DESC LIMIT ?'
  );
  const selectAllProductionPlansStmt = db.prepare(
    'SELECT plan_json FROM erp_production_plans ORDER BY plan_seq ASC'
  );
  const selectProductionPlansByItemStmt = db.prepare(
    'SELECT plan_json FROM erp_production_plans WHERE item_code = ? ORDER BY plan_seq ASC'
  );

  const insertSecurityAuditStmt = db.prepare(`
    INSERT INTO security_audit_logs
      (audit_id, event_at, category, severity, outcome, event_type, actor_user_id, actor_role, draft_id, detail_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const listSecurityAuditStmt = db.prepare(
    'SELECT * FROM security_audit_logs ORDER BY audit_seq DESC LIMIT ?'
  );

  const updateDraftStatusStmt = db.prepare(
    'UPDATE quote_drafts SET workflow_status = ?, updated_at = ? WHERE draft_id = ?'
  );
  const insertAuditStmt = db.prepare(
    'INSERT INTO approval_audit_logs (draft_id, event_type, event_at, detail_json) VALUES (?, ?, ?, ?)'
  );
  const listAuditStmt = db.prepare(
    'SELECT * FROM approval_audit_logs WHERE draft_id = ? ORDER BY log_id ASC'
  );
  const upsertAgentRunStmt = db.prepare(`
    INSERT INTO agent_run_traces (run_id, scenario_id, status, started_at, updated_at, summary_json)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id) DO UPDATE SET
      scenario_id = excluded.scenario_id,
      status = excluded.status,
      started_at = excluded.started_at,
      updated_at = excluded.updated_at,
      summary_json = excluded.summary_json
  `);
  const getAgentRunStmt = db.prepare('SELECT summary_json FROM agent_run_traces WHERE run_id = ?');
  const listAgentRunsStmt = db.prepare(
    'SELECT summary_json FROM agent_run_traces ORDER BY started_at DESC, updated_at DESC LIMIT ?'
  );
  const upsertCustomInquiryStmt = db.prepare(`
    INSERT INTO custom_inquiries (inquiry_id, scenario_id, requested_qty, requested_delivery_date, inquiry_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(inquiry_id) DO UPDATE SET
      scenario_id = excluded.scenario_id,
      requested_qty = excluded.requested_qty,
      requested_delivery_date = excluded.requested_delivery_date,
      inquiry_json = excluded.inquiry_json,
      updated_at = excluded.updated_at
  `);
  const nextDocIntakeSeqStmt = db.prepare(
    'SELECT COALESCE(MAX(intake_seq), 0) + 1 AS next_seq FROM doc_intake_records'
  );
  const getDocIntakeByKeyStmt = db.prepare(
    'SELECT record_json FROM doc_intake_records WHERE idempotency_key = ? LIMIT 1'
  );
  const getDocIntakeByReceiptStmt = db.prepare(
    'SELECT record_json FROM doc_intake_records WHERE intake_receipt_number = ? LIMIT 1'
  );
  const insertDocIntakeStmt = db.prepare(`
    INSERT INTO doc_intake_records
      (intake_receipt_number, idempotency_key, file_sha256, format_code, task_category, intake_status, linked_target_type, linked_target_id, record_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const listDocIntakesStmt = db.prepare(
    'SELECT record_json FROM doc_intake_records ORDER BY intake_seq DESC LIMIT ?'
  );

  const nextPoReviewSeqStmt = db.prepare(
    'SELECT COALESCE(MAX(po_seq), 0) + 1 AS next_seq FROM po_order_reviews'
  );
  const insertPoReviewStmt = db.prepare(`
    INSERT INTO po_order_reviews
      (po_review_id, intake_receipt_number, reference_quote_number, item_code, difference_count, order_status, review_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const getPoReviewByIdStmt = db.prepare(
    'SELECT review_json FROM po_order_reviews WHERE po_review_id = ? LIMIT 1'
  );
  const listPoReviewsStmt = db.prepare(
    'SELECT review_json FROM po_order_reviews ORDER BY po_seq DESC LIMIT ?'
  );

  const nextPartnerSeqStmt = db.prepare(
    'SELECT COALESCE(MAX(partner_seq), 0) + 1 AS next_seq FROM partnership_reviews'
  );
  const insertPartnerReviewStmt = db.prepare(`
    INSERT INTO partnership_reviews
      (partnership_review_id, intake_receipt_number, consultation_deadline, review_status, review_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const getPartnerReviewByIdStmt = db.prepare(
    'SELECT review_json FROM partnership_reviews WHERE partnership_review_id = ? LIMIT 1'
  );
  const listPartnerReviewsStmt = db.prepare(
    'SELECT review_json FROM partnership_reviews ORDER BY partner_seq DESC LIMIT ?'
  );
  const getCustomInquiryStmt = db.prepare(
    'SELECT inquiry_json FROM custom_inquiries WHERE inquiry_id = ?'
  );
  const listCustomInquiriesStmt = db.prepare(
    'SELECT inquiry_json FROM custom_inquiries ORDER BY created_at DESC, updated_at DESC LIMIT ?'
  );

  function resolveServerInquiryForDraft(draftObj) {
    const inqId = draftObj?.inquiry?.inquiryId || null;
    if (!inqId || isFixedFixtureInquiryId(inqId)) {
      return undefined;
    }
    const row = getCustomInquiryStmt.get(inqId);
    return row ? JSON.parse(row.inquiry_json) : null;
  }

  function toIso(nowInput) {
    if (!nowInput) return new Date().toISOString();
    return nowInput instanceof Date ? nowInput.toISOString() : new Date(nowInput).toISOString();
  }

  function recordAudit(draftId, eventType, eventAt, detail) {
    const cleanDetail = redactSecretsForPublicOutput(detail || {});
    insertAuditStmt.run(draftId, eventType, eventAt, JSON.stringify(cleanDetail));
  }

  function recordSecurityAuditInternal({
    eventAt = null,
    category = 'SECURITY_GUARD',
    severity = 'INFO',
    outcome = 'ALLOWED',
    eventType,
    actorUserId = null,
    actorRole = null,
    draftId = null,
    detail = {}
  }) {
    const atIso = toIso(eventAt);
    const auditId = `AUD-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const cleanDetail = redactSecretsForPublicOutput(detail || {});
    insertSecurityAuditStmt.run(
      auditId,
      atIso,
      String(category),
      String(severity),
      String(outcome),
      String(eventType),
      actorUserId ? String(actorUserId) : null,
      actorRole ? String(actorRole) : null,
      draftId ? String(draftId) : null,
      JSON.stringify(cleanDetail)
    );
    return {
      auditId,
      eventAt: atIso,
      category,
      severity,
      outcome,
      eventType,
      actorUserId,
      actorRole,
      draftId,
      detail: cleanDetail
    };
  }

  function formatApprovalRow(row) {
    if (!row) return null;
    return {
      approvalId: row.approval_id,
      draftId: row.draft_id,
      approvedDraftVersion: row.approved_draft_version,
      approvedDraftSha256: row.approved_draft_sha256,
      approverId: row.approver_id,
      approverName: row.approver_name,
      approverRole: row.approver_role || null,
      authenticatedSessionId: row.authenticated_session_id || null,
      approvalStage: row.approval_stage || 'FINAL_APPROVED',
      approvalNote: row.approval_note,
      approvedAt: row.approved_at,
      expiresAt: row.expires_at,
      approvalToken: row.approval_token,
      tokenHmacSha256: row.token_hmac_sha256,
      invalidatedReason: row.invalidated_reason
    };
  }

  function formatCeoDecisionRow(row) {
    if (!row) return null;
    return {
      decisionId: row.decision_id,
      draftId: row.draft_id,
      requestId: row.request_id || null,
      decision: row.decision,
      approvedDraftVersion: row.approved_draft_version,
      approvedDraftSha256: row.approved_draft_sha256,
      ceoUserId: row.ceo_user_id,
      ceoUserName: row.ceo_user_name,
      approverRole: 'CEO',
      authenticatedSessionId: row.authenticated_session_id || null,
      decisionNote: row.decision_note || '',
      decidedAt: row.decided_at,
      approvedAt: row.decision === 'APPROVED' ? row.decided_at : null,
      expiresAt: row.expires_at || null,
      ceoApprovalToken: row.ceo_approval_token || null,
      ceoTokenHmacSha256: row.ceo_token_hmac_sha256 || null,
      invalidatedReason: row.invalidated_reason || null
    };
  }

  function resolvePolicyFromValidationOrDraft(validation, draft) {
    if (validation?.approvalPolicy) return validation.approvalPolicy;
    const fallbackTotal = Number(draft?.pricing?.totalSupplyAmountPreTaxKrw ?? 0);
    if (fallbackTotal > 0) {
      return evaluateApprovalRequirementFromVerifiedAmount(fallbackTotal);
    }
    return null;
  }

  function evaluateEffectiveStatus(draftRow, approvalRow, ceoDecisionRow, nowIso) {
    const draft = JSON.parse(draftRow.draft_json);
    const currentHash = computeCanonicalDraftHash(draft);
    const validation = JSON.parse(draftRow.validation_json);

    if (!validation.valid) {
      return { effectiveStatus: 'VALIDATION_REJECTED', activeApprovalValid: false };
    }
    if (!approvalRow) {
      return { effectiveStatus: 'PENDING_APPROVAL', activeApprovalValid: false };
    }
    if (
      approvalRow.approved_draft_version !== draft.draftVersion ||
      approvalRow.approved_draft_sha256 !== currentHash ||
      approvalRow.invalidated_reason
    ) {
      return { effectiveStatus: 'INVALIDATED_BY_DRAFT_CHANGE', activeApprovalValid: false };
    }
    if (Date.parse(nowIso) >= Date.parse(approvalRow.expires_at)) {
      return { effectiveStatus: 'EXPIRED', activeApprovalValid: false };
    }

    const policy = resolvePolicyFromValidationOrDraft(validation, draft);
    const requiresCeo = Boolean(policy?.requiresCeoApproval);
    if (!requiresCeo) {
      return { effectiveStatus: 'APPROVED', activeApprovalValid: true };
    }

    if (
      !ceoDecisionRow ||
      ceoDecisionRow.approved_draft_version !== draft.draftVersion ||
      ceoDecisionRow.approved_draft_sha256 !== currentHash
    ) {
      return { effectiveStatus: 'PENDING_CEO_APPROVAL', activeApprovalValid: false };
    }
    if (ceoDecisionRow.invalidated_reason) {
      return { effectiveStatus: 'INVALIDATED_BY_DRAFT_CHANGE', activeApprovalValid: false };
    }
    if (ceoDecisionRow.decision === 'REJECTED') {
      return { effectiveStatus: 'REJECTED_BY_CEO', activeApprovalValid: false };
    }
    if (ceoDecisionRow.expires_at && Date.parse(nowIso) >= Date.parse(ceoDecisionRow.expires_at)) {
      return { effectiveStatus: 'EXPIRED', activeApprovalValid: false };
    }
    return { effectiveStatus: 'APPROVED', activeApprovalValid: true };
  }

  return {
    workflowDbPath,

    registerOrUpdateDraft(rawDraft, { now = null } = {}) {
      const nowIso = toIso(now);
      const draftCopy = structuredClone(rawDraft);
      const serverInquiryRecord = resolveServerInquiryForDraft(draftCopy);
      const validation = validateDraftAgainstServerTruth(draftCopy, {
        referenceDbPath,
        serverInquiryRecord
      });
      draftCopy.draftSha256 = validation.draftSha256;

      const existing = getDraftStmt.get(draftCopy.draftId);
      const prevApproval = getLatestApprovalStmt.get(draftCopy.draftId);
      const prevCeoDecision = getLatestCeoDecisionStmt.get(draftCopy.draftId);
      const prevCeoReq = getLatestCeoRequestForDraftStmt.get(draftCopy.draftId);
      let nextStatus = validation.valid ? 'PENDING_APPROVAL' : 'VALIDATION_REJECTED';

      if (
        prevApproval &&
        (prevApproval.approved_draft_sha256 !== draftCopy.draftSha256 ||
          prevApproval.approved_draft_version !== draftCopy.draftVersion)
      ) {
        markApprovalInvalidatedStmt.run('DRAFT_MODIFIED_AFTER_APPROVAL', prevApproval.approval_id);
        if (prevCeoDecision) {
          markCeoDecisionInvalidatedStmt.run(
            'DRAFT_MODIFIED_AFTER_APPROVAL',
            prevCeoDecision.decision_id
          );
        }
        if (prevCeoReq && prevCeoReq.status === 'PENDING_CEO_DECISION') {
          const reqObj = JSON.parse(prevCeoReq.request_json);
          reqObj.status = 'INVALIDATED_BY_DRAFT_CHANGE';
          reqObj.invalidatedReason = 'DRAFT_MODIFIED_AFTER_APPROVAL';
          reqObj.updatedAt = nowIso;
          upsertCeoRequestStmt.run(
            reqObj.requestId,
            reqObj.draftId,
            reqObj.draftVersion,
            reqObj.draftSha256,
            reqObj.status,
            JSON.stringify(reqObj),
            reqObj.requestedAt,
            nowIso
          );
        }
        nextStatus = validation.valid ? 'INVALIDATED_BY_DRAFT_CHANGE' : 'VALIDATION_REJECTED';
        recordAudit(draftCopy.draftId, 'DRAFT_MUTATED_POST_APPROVAL', nowIso, {
          previousApprovedVersion: prevApproval.approved_draft_version,
          previousApprovedSha256: prevApproval.approved_draft_sha256,
          newDraftVersion: draftCopy.draftVersion,
          newDraftSha256: draftCopy.draftSha256,
          validationPassed: validation.valid
        });
        recordSecurityAuditInternal({
          eventAt: nowIso,
          category: 'SECURITY_GUARD',
          severity: 'WARN',
          outcome: 'BLOCKED',
          eventType: 'DRAFT_MODIFIED_INVALIDATED_APPROVALS',
          draftId: draftCopy.draftId,
          detail: {
            previousApprovedVersion: prevApproval.approved_draft_version,
            newDraftVersion: draftCopy.draftVersion,
            validationPassed: validation.valid
          }
        });
      }

      upsertDraftStmt.run(
        draftCopy.draftId,
        draftCopy.draftVersion,
        draftCopy.scenarioId,
        draftCopy.sourceRunId || null,
        JSON.stringify(draftCopy),
        draftCopy.draftSha256,
        validation.valid ? 1 : 0,
        JSON.stringify(validation),
        nextStatus,
        existing ? existing.created_at : nowIso,
        nowIso
      );

      recordAudit(
        draftCopy.draftId,
        validation.valid ? 'DRAFT_VALIDATED_PENDING_APPROVAL' : 'DRAFT_VALIDATION_REJECTED',
        nowIso,
        {
          draftVersion: draftCopy.draftVersion,
          draftSha256: draftCopy.draftSha256,
          valid: validation.valid,
          reasons: validation.reasons
        }
      );

      return this.getDraftDetail(draftCopy.draftId, { now: nowIso });
    },

    approveDraft({
      draftId,
      expectedDraftVersion,
      expectedDraftSha256,
      approverId,
      approverName,
      approverRole = 'OPERATOR',
      authenticatedSessionId = null,
      explicitHumanConfirm,
      approvalNote = '',
      ttlSeconds = 1800,
      now = null
    }) {
      const nowIso = toIso(now);
      const row = getDraftStmt.get(draftId);
      if (!row) {
        return {
          approved: false,
          code: 'DRAFT_NOT_FOUND',
          reasons: [`초안을 찾을 수 없습니다: ${draftId}`]
        };
      }

      if (approverRole && approverRole !== 'OPERATOR') {
        recordSecurityAuditInternal({
          eventAt: nowIso,
          category: 'AUTHORIZATION',
          severity: 'HIGH',
          outcome: 'BLOCKED',
          eventType: 'OPERATOR_STAGE_ROLE_MISMATCH',
          actorUserId: approverId,
          actorRole: approverRole,
          draftId,
          detail: { reason: '1차 검토·전결 단계는 OPERATOR 역할 전용입니다.' }
        });
        return {
          approved: false,
          code: 'OPERATOR_ROLE_REQUIRED',
          reasons: ['1차 검토·승인(또는 대표 상신)은 담당자(OPERATOR) 신원으로 수행해야 합니다.']
        };
      }

      if (explicitHumanConfirm !== true) {
        recordAudit(draftId, 'APPROVAL_BLOCKED_NO_EXPLICIT_CONFIRM', nowIso, { approverId });
        return {
          approved: false,
          code: 'EXPLICIT_HUMAN_CONFIRM_REQUIRED',
          reasons: ['명시적 담당자 승인 확인(explicitHumanConfirm=true)이 필요합니다.']
        };
      }

      if (
        typeof approverId !== 'string' ||
        !approverId.trim() ||
        typeof approverName !== 'string' ||
        !approverName.trim()
      ) {
        return {
          approved: false,
          code: 'APPROVER_IDENTITY_REQUIRED',
          reasons: ['승인 담당자 ID(approverId)와 이름(approverName)이 모두 필요합니다.']
        };
      }

      if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
        return {
          approved: false,
          code: 'INVALID_TTL',
          reasons: ['승인 유효기간(ttlSeconds)은 양수여야 합니다.']
        };
      }

      const storedDraft = JSON.parse(row.draft_json);
      const serverInquiryRecord = resolveServerInquiryForDraft(storedDraft);
      const liveValidation = validateDraftAgainstServerTruth(storedDraft, {
        referenceDbPath,
        serverInquiryRecord
      });

      if (!liveValidation.valid) {
        updateDraftStatusStmt.run('VALIDATION_REJECTED', nowIso, draftId);
        recordAudit(draftId, 'APPROVAL_BLOCKED_INVALID_DRAFT', nowIso, {
          approverId,
          reasons: liveValidation.reasons
        });
        recordSecurityAuditInternal({
          eventAt: nowIso,
          category: 'APPROVAL',
          severity: 'WARN',
          outcome: 'BLOCKED',
          eventType: 'APPROVAL_BLOCKED_INVALID_DRAFT',
          actorUserId: approverId,
          actorRole: 'OPERATOR',
          draftId,
          detail: { reasons: liveValidation.reasons }
        });
        return {
          approved: false,
          code: 'APPROVAL_BLOCKED_INVALID_DRAFT',
          reasons: liveValidation.reasons,
          validation: liveValidation
        };
      }

      if (
        expectedDraftVersion !== storedDraft.draftVersion ||
        expectedDraftSha256 !== liveValidation.draftSha256
      ) {
        recordAudit(draftId, 'APPROVAL_BLOCKED_VERSION_OR_HASH_MISMATCH', nowIso, {
          expectedDraftVersion,
          actualDraftVersion: storedDraft.draftVersion,
          expectedDraftSha256,
          actualDraftSha256: liveValidation.draftSha256
        });
        return {
          approved: false,
          code: 'DRAFT_VERSION_OR_HASH_MISMATCH',
          reasons: [
            `승인 대상 초안 버전·해시가 현재 저장된 초안과 일치하지 않습니다(기대 v${expectedDraftVersion}/${expectedDraftSha256}, 현재 v${storedDraft.draftVersion}/${liveValidation.draftSha256}).`
          ]
        };
      }

      const policy = liveValidation.approvalPolicy;
      const requiresCeo = Boolean(policy?.requiresCeoApproval);
      const approvalStage = requiresCeo ? 'ESCALATED_TO_CEO' : 'FINAL_APPROVED';

      const approvalId = `APPR-${Date.now()}-${randomUUID().slice(0, 8)}`;
      const expiresAt = new Date(Date.parse(nowIso) + Math.round(ttlSeconds * 1000)).toISOString();
      const effectiveRole = approverRole || null;
      const tokenHmacSha256 = signApprovalPayload({
        approvalId,
        draftId,
        approvedDraftVersion: storedDraft.draftVersion,
        approvedDraftSha256: liveValidation.draftSha256,
        approverId: approverId.trim(),
        approverRole: effectiveRole,
        approvedAt: nowIso,
        expiresAt
      });
      const approvalToken = `atok_${approvalId}_${tokenHmacSha256.slice(0, 24)}`;

      let ceoRequestObj = null;
      runImmediateWithRetry(() => {
        insertApprovalStmt.run(
          approvalId,
          draftId,
          storedDraft.draftVersion,
          liveValidation.draftSha256,
          approverId.trim(),
          approverName.trim(),
          effectiveRole,
          authenticatedSessionId,
          approvalStage,
          approvalNote,
          nowIso,
          expiresAt,
          approvalToken,
          tokenHmacSha256
        );

        if (requiresCeo) {
          const requestId = `CEO-REQ-${Date.now()}-${randomUUID().slice(0, 6).toUpperCase()}`;
          ceoRequestObj = {
            requestId,
            draftId,
            inquiryId: storedDraft.inquiry?.inquiryId || null,
            scenarioId: storedDraft.scenarioId,
            customerLabel: storedDraft.customer?.customerLabel,
            itemCode: storedDraft.item?.itemCode,
            itemName: storedDraft.item?.itemName,
            requestedQty: storedDraft.quantityBreakdown?.requestedQty,
            unbackedShortageQty: storedDraft.quantityBreakdown?.unbackedShortageQty ?? 0,
            serverVerifiedTotalPreTaxKrw: policy.serverVerifiedTotalPreTaxKrw,
            operatorFinalMaxAmountPreTaxKrw: policy.operatorFinalMaxAmountPreTaxKrw,
            draftVersion: storedDraft.draftVersion,
            draftSha256: liveValidation.draftSha256,
            operatorApprovalId: approvalId,
            escalatedByUserId: approverId.trim(),
            escalatedByName: approverName.trim(),
            escalationNote: approvalNote || '',
            status: 'PENDING_CEO_DECISION',
            requestedAt: nowIso,
            expiresAt,
            ceoDecision: null,
            ceoUserId: null,
            ceoUserName: null,
            ceoDecisionNote: null,
            decidedAt: null,
            updatedAt: nowIso
          };
          upsertCeoRequestStmt.run(
            requestId,
            draftId,
            storedDraft.draftVersion,
            liveValidation.draftSha256,
            'PENDING_CEO_DECISION',
            JSON.stringify(ceoRequestObj),
            nowIso,
            nowIso
          );
          updateDraftStatusStmt.run('PENDING_CEO_APPROVAL', nowIso, draftId);
        } else {
          updateDraftStatusStmt.run('APPROVED', nowIso, draftId);
        }
      });

      if (requiresCeo) {
        recordAudit(draftId, 'OPERATOR_REVIEWED_AND_ESCALATED_TO_CEO', nowIso, {
          approvalId,
          ceoRequestId: ceoRequestObj.requestId,
          approverId: approverId.trim(),
          approverName: approverName.trim(),
          serverVerifiedTotalPreTaxKrw: policy.serverVerifiedTotalPreTaxKrw,
          operatorFinalMaxAmountPreTaxKrw: policy.operatorFinalMaxAmountPreTaxKrw,
          approvedDraftVersion: storedDraft.draftVersion,
          approvedDraftSha256: liveValidation.draftSha256,
          expiresAt
        });
        recordSecurityAuditInternal({
          eventAt: nowIso,
          category: 'APPROVAL',
          severity: 'INFO',
          outcome: 'ALLOWED',
          eventType: 'OPERATOR_ESCALATED_TO_CEO_INBOX',
          actorUserId: approverId.trim(),
          actorRole: 'OPERATOR',
          draftId,
          detail: {
            ceoRequestId: ceoRequestObj.requestId,
            serverVerifiedTotalPreTaxKrw: policy.serverVerifiedTotalPreTaxKrw,
            thresholdPreTaxKrw: policy.operatorFinalMaxAmountPreTaxKrw,
            draftVersion: storedDraft.draftVersion
          }
        });
        return {
          approved: false,
          finalApproved: false,
          escalatedToCeo: true,
          code: 'PENDING_CEO_APPROVAL',
          ceoRequest: ceoRequestObj,
          detail: this.getDraftDetail(draftId, { now: nowIso })
        };
      }

      recordAudit(draftId, 'HUMAN_APPROVED', nowIso, {
        approvalId,
        approverId: approverId.trim(),
        approverName: approverName.trim(),
        approverRole: effectiveRole || 'OPERATOR',
        approvedDraftVersion: storedDraft.draftVersion,
        approvedDraftSha256: liveValidation.draftSha256,
        approvedAt: nowIso,
        expiresAt
      });
      recordSecurityAuditInternal({
        eventAt: nowIso,
        category: 'APPROVAL',
        severity: 'INFO',
        outcome: 'ALLOWED',
        eventType: 'OPERATOR_FINAL_APPROVED',
        actorUserId: approverId.trim(),
        actorRole: 'OPERATOR',
        draftId,
        detail: {
          approvalId,
          serverVerifiedTotalPreTaxKrw: policy.serverVerifiedTotalPreTaxKrw,
          thresholdPreTaxKrw: policy.operatorFinalMaxAmountPreTaxKrw,
          draftVersion: storedDraft.draftVersion
        }
      });

      return {
        approved: true,
        finalApproved: true,
        escalatedToCeo: false,
        code: 'APPROVED',
        detail: this.getDraftDetail(draftId, { now: nowIso })
      };
    },

    decideCeoApproval({
      draftId,
      decision,
      expectedDraftVersion,
      expectedDraftSha256,
      ceoUserId,
      ceoUserName,
      authenticatedSessionId = null,
      explicitHumanConfirm = false,
      decisionNote = '',
      ttlSeconds = 1800,
      now = null
    }) {
      const nowIso = toIso(now);
      const normalizedDecision = String(decision || '').toUpperCase();
      if (normalizedDecision !== 'APPROVED' && normalizedDecision !== 'REJECTED') {
        return {
          decided: false,
          approved: false,
          code: 'INVALID_CEO_DECISION',
          reasons: ['대표 결재 구분(decision)은 APPROVED 또는 REJECTED여야 합니다.']
        };
      }
      if (normalizedDecision === 'APPROVED' && explicitHumanConfirm !== true) {
        return {
          decided: false,
          approved: false,
          code: 'EXPLICIT_CEO_CONFIRM_REQUIRED',
          reasons: ['대표 최종 승인 시 명시적 확인(explicitHumanConfirm=true)이 필요합니다.']
        };
      }

      const row = getDraftStmt.get(draftId);
      if (!row) {
        return {
          decided: false,
          approved: false,
          code: 'DRAFT_NOT_FOUND',
          reasons: [`초안을 찾을 수 없습니다: ${draftId}`]
        };
      }

      const storedDraft = JSON.parse(row.draft_json);
      const serverInquiryRecord = resolveServerInquiryForDraft(storedDraft);
      const liveValidation = validateDraftAgainstServerTruth(storedDraft, {
        referenceDbPath,
        serverInquiryRecord
      });
      if (!liveValidation.valid) {
        updateDraftStatusStmt.run('VALIDATION_REJECTED', nowIso, draftId);
        return {
          decided: false,
          approved: false,
          code: 'APPROVAL_BLOCKED_INVALID_DRAFT',
          reasons: liveValidation.reasons
        };
      }

      const policy = liveValidation.approvalPolicy;
      if (!policy?.requiresCeoApproval) {
        return {
          decided: false,
          approved: false,
          code: 'CEO_APPROVAL_NOT_REQUIRED_FOR_TIER',
          reasons: [
            `세전 ${policy.serverVerifiedTotalPreTaxKrw.toLocaleString('ko-KR')}원 이하 견적은 담당자 전결 대상입니다.`
          ]
        };
      }

      if (
        expectedDraftVersion !== storedDraft.draftVersion ||
        expectedDraftSha256 !== liveValidation.draftSha256
      ) {
        return {
          decided: false,
          approved: false,
          code: 'DRAFT_VERSION_OR_HASH_MISMATCH',
          reasons: [
            `결재 요청 버전·해시가 현재 초안과 다릅니다(기대 v${expectedDraftVersion}/${expectedDraftSha256}, 현재 v${storedDraft.draftVersion}/${liveValidation.draftSha256}).`
          ]
        };
      }

      const latestOpRow = getLatestApprovalStmt.get(draftId);
      if (!latestOpRow) {
        recordSecurityAuditInternal({
          eventAt: nowIso,
          category: 'CEO_DECISION',
          severity: 'WARN',
          outcome: 'BLOCKED',
          eventType: 'CEO_DECISION_WITHOUT_OPERATOR_REVIEW',
          actorUserId: ceoUserId,
          actorRole: 'CEO',
          draftId,
          detail: { reason: '담당자 1차 검토·상신 이력이 없음' }
        });
        return {
          decided: false,
          approved: false,
          code: 'OPERATOR_REVIEW_REQUIRED_FIRST',
          reasons: ['세전 1,000,000원 초과 건은 담당자(OPERATOR) 검토·상신 완료 후에만 대표 결재가 가능합니다.']
        };
      }

      const opApproval = formatApprovalRow(latestOpRow);
      if (
        opApproval.approvedDraftVersion !== storedDraft.draftVersion ||
        opApproval.approvedDraftSha256 !== liveValidation.draftSha256 ||
        opApproval.invalidatedReason
      ) {
        return {
          decided: false,
          approved: false,
          code: 'DRAFT_MODIFIED_AFTER_APPROVAL',
          reasons: ['담당자 상신 이후 초안이 변경되어 재상신이 필요합니다.']
        };
      }
      if (Date.parse(nowIso) >= Date.parse(opApproval.expiresAt)) {
        updateDraftStatusStmt.run('EXPIRED', nowIso, draftId);
        return {
          decided: false,
          approved: false,
          code: 'APPROVAL_EXPIRED',
          reasons: ['담당자 검토·상신 유효시간이 만료되어 재상신이 필요합니다.']
        };
      }

      const latestReqRow = getLatestCeoRequestForDraftStmt.get(draftId);
      const reqObj = latestReqRow ? JSON.parse(latestReqRow.request_json) : null;
      const decisionId = `CEO-DEC-${Date.now()}-${randomUUID().slice(0, 8)}`;

      if (normalizedDecision === 'REJECTED') {
        runImmediateWithRetry(() => {
          insertCeoDecisionStmt.run(
            decisionId,
            draftId,
            reqObj?.requestId || null,
            'REJECTED',
            storedDraft.draftVersion,
            liveValidation.draftSha256,
            ceoUserId.trim(),
            ceoUserName.trim(),
            authenticatedSessionId,
            decisionNote || '대표 반려',
            nowIso,
            null,
            null,
            null
          );
          if (reqObj) {
            reqObj.status = 'REJECTED';
            reqObj.ceoDecision = 'REJECTED';
            reqObj.ceoUserId = ceoUserId.trim();
            reqObj.ceoUserName = ceoUserName.trim();
            reqObj.ceoDecisionNote = decisionNote || '대표 반려';
            reqObj.decidedAt = nowIso;
            reqObj.updatedAt = nowIso;
            upsertCeoRequestStmt.run(
              reqObj.requestId,
              draftId,
              reqObj.draftVersion,
              reqObj.draftSha256,
              'REJECTED',
              JSON.stringify(reqObj),
              reqObj.requestedAt,
              nowIso
            );
          }
          updateDraftStatusStmt.run('REJECTED_BY_CEO', nowIso, draftId);
        });

        recordAudit(draftId, 'CEO_REJECTED', nowIso, {
          decisionId,
          ceoRequestId: reqObj?.requestId || null,
          ceoUserId: ceoUserId.trim(),
          ceoUserName: ceoUserName.trim(),
          decisionNote: decisionNote || '대표 반려',
          draftVersion: storedDraft.draftVersion,
          draftSha256: liveValidation.draftSha256
        });
        recordSecurityAuditInternal({
          eventAt: nowIso,
          category: 'CEO_DECISION',
          severity: 'WARN',
          outcome: 'ALLOWED',
          eventType: 'CEO_REJECTED_HIGH_VALUE_QUOTE',
          actorUserId: ceoUserId.trim(),
          actorRole: 'CEO',
          draftId,
          detail: {
            decisionId,
            ceoRequestId: reqObj?.requestId || null,
            serverVerifiedTotalPreTaxKrw: policy.serverVerifiedTotalPreTaxKrw,
            decisionNote: decisionNote || '대표 반려'
          }
        });
        return {
          decided: true,
          approved: false,
          finalApproved: false,
          decision: 'REJECTED',
          code: 'REJECTED_BY_CEO',
          detail: this.getDraftDetail(draftId, { now: nowIso })
        };
      }

      const expiresAt = new Date(Date.parse(nowIso) + Math.round(ttlSeconds * 1000)).toISOString();
      const ceoHmac = signApprovalPayload({
        approvalId: decisionId,
        draftId,
        approvedDraftVersion: storedDraft.draftVersion,
        approvedDraftSha256: liveValidation.draftSha256,
        approverId: ceoUserId.trim(),
        approverRole: 'CEO',
        approvedAt: nowIso,
        expiresAt
      });
      const ceoApprovalToken = `atok_${decisionId}_${ceoHmac.slice(0, 24)}`;

      runImmediateWithRetry(() => {
        insertCeoDecisionStmt.run(
          decisionId,
          draftId,
          reqObj?.requestId || null,
          'APPROVED',
          storedDraft.draftVersion,
          liveValidation.draftSha256,
          ceoUserId.trim(),
          ceoUserName.trim(),
          authenticatedSessionId,
          decisionNote || '대표 최종 승인',
          nowIso,
          expiresAt,
          ceoApprovalToken,
          ceoHmac
        );
        if (reqObj) {
          reqObj.status = 'APPROVED';
          reqObj.ceoDecision = 'APPROVED';
          reqObj.ceoUserId = ceoUserId.trim();
          reqObj.ceoUserName = ceoUserName.trim();
          reqObj.ceoDecisionNote = decisionNote || '대표 최종 승인';
          reqObj.decidedAt = nowIso;
          reqObj.updatedAt = nowIso;
          upsertCeoRequestStmt.run(
            reqObj.requestId,
            draftId,
            reqObj.draftVersion,
            reqObj.draftSha256,
            'APPROVED',
            JSON.stringify(reqObj),
            reqObj.requestedAt,
            nowIso
          );
        }
        updateDraftStatusStmt.run('APPROVED', nowIso, draftId);
      });

      recordAudit(draftId, 'CEO_FINAL_APPROVED', nowIso, {
        decisionId,
        ceoRequestId: reqObj?.requestId || null,
        ceoUserId: ceoUserId.trim(),
        ceoUserName: ceoUserName.trim(),
        approvedDraftVersion: storedDraft.draftVersion,
        approvedDraftSha256: liveValidation.draftSha256,
        approvedAt: nowIso,
        expiresAt
      });
      recordSecurityAuditInternal({
        eventAt: nowIso,
        category: 'CEO_DECISION',
        severity: 'INFO',
        outcome: 'ALLOWED',
        eventType: 'CEO_FINAL_APPROVED_HIGH_VALUE_QUOTE',
        actorUserId: ceoUserId.trim(),
        actorRole: 'CEO',
        draftId,
        detail: {
          decisionId,
          ceoRequestId: reqObj?.requestId || null,
          serverVerifiedTotalPreTaxKrw: policy.serverVerifiedTotalPreTaxKrw,
          draftVersion: storedDraft.draftVersion
        }
      });

      return {
        decided: true,
        approved: true,
        finalApproved: true,
        decision: 'APPROVED',
        code: 'APPROVED',
        detail: this.getDraftDetail(draftId, { now: nowIso })
      };
    },

    verifyDraftApproval({ draftId, approvalToken = null, candidateDraft = null, now = null }) {
      const nowIso = toIso(now);
      const row = getDraftStmt.get(draftId);
      if (!row) {
        return {
          valid: false,
          code: 'DRAFT_NOT_FOUND',
          workflowStatus: null,
          reasons: [`초안을 찾을 수 없습니다: ${draftId}`]
        };
      }

      const targetDraft = candidateDraft ? structuredClone(candidateDraft) : JSON.parse(row.draft_json);
      const currentSha256 = computeCanonicalDraftHash(targetDraft);
      const latestApprovalRow = getLatestApprovalStmt.get(draftId);
      const latestCeoDecisionRow = getLatestCeoDecisionStmt.get(draftId);
      const serverInquiryRecord = resolveServerInquiryForDraft(targetDraft);

      const recheck = validateDraftAgainstServerTruth(targetDraft, {
        referenceDbPath,
        serverInquiryRecord
      });

      if (!latestApprovalRow) {
        return {
          valid: false,
          code: recheck.valid ? 'UNAPPROVED_DRAFT' : 'VALIDATION_REJECTED',
          workflowStatus: recheck.valid ? 'PENDING_APPROVAL' : 'VALIDATION_REJECTED',
          reasons: recheck.valid
            ? ['아직 담당자 승인이 기록되지 않은 초안(PENDING_APPROVAL)입니다.']
            : recheck.reasons
        };
      }

      const approval = formatApprovalRow(latestApprovalRow);
      const ceoDecision = formatCeoDecisionRow(latestCeoDecisionRow);

      // 1) 초안 버전·해시 결속 확인 (승인 후 초안이 조금이라도 변경되었으면 즉시 차단)
      if (
        targetDraft.draftVersion !== approval.approvedDraftVersion ||
        currentSha256 !== approval.approvedDraftSha256 ||
        approval.invalidatedReason
      ) {
        markApprovalInvalidatedStmt.run('DRAFT_MODIFIED_AFTER_APPROVAL', approval.approvalId);
        if (ceoDecision) {
          markCeoDecisionInvalidatedStmt.run('DRAFT_MODIFIED_AFTER_APPROVAL', ceoDecision.decisionId);
        }
        updateDraftStatusStmt.run('INVALIDATED_BY_DRAFT_CHANGE', nowIso, draftId);
        recordAudit(draftId, 'APPROVAL_INVALIDATED_DRAFT_CHANGED', nowIso, {
          approvalId: approval.approvalId,
          approvedDraftVersion: approval.approvedDraftVersion,
          currentDraftVersion: targetDraft.draftVersion,
          approvedDraftSha256: approval.approvedDraftSha256,
          currentDraftSha256: currentSha256
        });
        return {
          valid: false,
          code: 'DRAFT_MODIFIED_AFTER_APPROVAL',
          workflowStatus: 'INVALIDATED_BY_DRAFT_CHANGE',
          reasons: [
            `승인 당시 결속된 초안(v${approval.approvedDraftVersion}, sha256=${approval.approvedDraftSha256.slice(0, 12)}…)과 현재 초안(v${targetDraft.draftVersion}, sha256=${currentSha256.slice(0, 12)}…)이 달라 기존 승인이 무효화되었습니다.`
          ]
        };
      }

      // 2) 담당자 승인 만료 확인
      if (Date.parse(nowIso) >= Date.parse(approval.expiresAt)) {
        updateDraftStatusStmt.run('EXPIRED', nowIso, draftId);
        recordAudit(draftId, 'APPROVAL_EXPIRED_DETECTED', nowIso, {
          approvalId: approval.approvalId,
          expiresAt: approval.expiresAt,
          checkedAt: nowIso
        });
        return {
          valid: false,
          code: 'APPROVAL_EXPIRED',
          workflowStatus: 'EXPIRED',
          reasons: [
            `담당자 승인 유효시간이 만료되었습니다(만료시각=${approval.expiresAt}, 확인시각=${nowIso}).`
          ]
        };
      }

      // 3) 담당자 승인 토큰 및 HMAC 서명 일치 확인
      const expectedHmac = signApprovalPayload({
        approvalId: approval.approvalId,
        draftId: approval.draftId,
        approvedDraftVersion: approval.approvedDraftVersion,
        approvedDraftSha256: approval.approvedDraftSha256,
        approverId: approval.approverId,
        approverRole: approval.approverRole || null,
        approvedAt: approval.approvedAt,
        expiresAt: approval.expiresAt
      });
      if (
        (approvalToken !== null && approvalToken !== approval.approvalToken) ||
        expectedHmac !== approval.tokenHmacSha256
      ) {
        return {
          valid: false,
          code: 'INVALID_APPROVAL_TOKEN',
          workflowStatus: row.workflow_status,
          reasons: ['제시된 승인 토큰이 결속된 담당자 승인 기록과 일치하지 않습니다.']
        };
      }

      // 4) 기준 데이터 실시간 재검산
      if (!recheck.valid) {
        return {
          valid: false,
          code: 'SERVER_REVALIDATION_FAILED',
          workflowStatus: 'VALIDATION_REJECTED',
          reasons: recheck.reasons
        };
      }

      // 5) 서버 검산 세전 금액 기준 직급별 최종 결재 정책 확인 (> 1,000,000원 대표 결재 필수)
      const policy = recheck.approvalPolicy;
      if (policy?.requiresCeoApproval) {
        if (
          !ceoDecision ||
          ceoDecision.approvedDraftVersion !== targetDraft.draftVersion ||
          ceoDecision.approvedDraftSha256 !== currentSha256
        ) {
          return {
            valid: false,
            code: 'CEO_APPROVAL_REQUIRED',
            workflowStatus: 'PENDING_CEO_APPROVAL',
            reasons: [
              `서버 검산 세전 총액(${policy.serverVerifiedTotalPreTaxKrw.toLocaleString('ko-KR')}원)이 담당자 전결 한도(${policy.operatorFinalMaxAmountPreTaxKrw.toLocaleString('ko-KR')}원)를 초과하여 대표 승인 요청함의 최종 승인이 필요합니다.`
            ]
          };
        }
        if (ceoDecision.invalidatedReason) {
          return {
            valid: false,
            code: 'DRAFT_MODIFIED_AFTER_APPROVAL',
            workflowStatus: 'INVALIDATED_BY_DRAFT_CHANGE',
            reasons: ['대표 결재 이후 초안이 변경되어 결재가 무효화되었습니다.']
          };
        }
        if (ceoDecision.decision === 'REJECTED') {
          return {
            valid: false,
            code: 'DRAFT_REJECTED_BY_CEO',
            workflowStatus: 'REJECTED_BY_CEO',
            reasons: [
              `대표 결재에서 반려된 견적입니다(사유: ${ceoDecision.decisionNote || '대표 반려'}).`
            ]
          };
        }
        if (ceoDecision.expiresAt && Date.parse(nowIso) >= Date.parse(ceoDecision.expiresAt)) {
          updateDraftStatusStmt.run('EXPIRED', nowIso, draftId);
          return {
            valid: false,
            code: 'APPROVAL_EXPIRED',
            workflowStatus: 'EXPIRED',
            reasons: [`대표 최종 승인 유효시간이 만료되었습니다(만료시각=${ceoDecision.expiresAt}).`]
          };
        }
        const expectedCeoHmac = signApprovalPayload({
          approvalId: ceoDecision.decisionId,
          draftId: ceoDecision.draftId,
          approvedDraftVersion: ceoDecision.approvedDraftVersion,
          approvedDraftSha256: ceoDecision.approvedDraftSha256,
          approverId: ceoDecision.ceoUserId,
          approverRole: 'CEO',
          approvedAt: ceoDecision.approvedAt,
          expiresAt: ceoDecision.expiresAt
        });
        if (expectedCeoHmac !== ceoDecision.ceoTokenHmacSha256) {
          return {
            valid: false,
            code: 'INVALID_CEO_APPROVAL_SIGNATURE',
            workflowStatus: 'VALIDATION_REJECTED',
            reasons: ['대표 승인 서명(HMAC) 무결성 검증에 실패했습니다.']
          };
        }
      }

      recordAudit(draftId, 'APPROVAL_VERIFIED', nowIso, {
        approvalId: approval.approvalId,
        ceoDecisionId: ceoDecision?.decision === 'APPROVED' ? ceoDecision.decisionId : null,
        checkedAt: nowIso
      });

      return {
        valid: true,
        code: 'APPROVED_VALID',
        workflowStatus: 'APPROVED',
        approval,
        ceoDecision: ceoDecision?.decision === 'APPROVED' ? ceoDecision : null,
        approvalPolicy: policy,
        draftVersion: targetDraft.draftVersion,
        draftSha256: currentSha256,
        safetyConfirmation: {
          inventoryDeducted: false,
          externalEmailSent: false
        },
        reasons: []
      };
    },

    commitApprovedErpAndInboxBundle({
      inboxStore,
      draftId,
      approvalToken = null,
      expectedDraftVersion = undefined,
      expectedDraftSha256 = undefined,
      candidateDraft = null,
      capacityScheduleOverride = undefined,
      actorUserId = null,
      actorRole = null,
      invokedVia = 'internal_erp_mcp',
      simulateCrashBeforeErpCommit = false,
      now = null
    }) {
      const nowIso = toIso(now);
      const detail = this.getDraftDetail(draftId, { now: nowIso });
      if (!detail) {
        inboxStore?.recordBlockedAttempt?.({
          draftId,
          code: 'DRAFT_NOT_FOUND',
          reasons: [`초안을 찾을 수 없습니다: ${draftId}`],
          now: nowIso
        });
        return {
          published: false,
          newlyCreated: false,
          createdCount: 0,
          quoteCreatedCount: 0,
          planCreatedCount: 0,
          inboxCreatedCount: 0,
          idempotentReplay: false,
          httpStatus: 404,
          code: 'DRAFT_NOT_FOUND',
          workflowStatus: null,
          reasons: [`초안을 찾을 수 없습니다: ${draftId}`],
          inboxTotalCount: inboxStore ? inboxStore.countReceipts() : 0,
          draftReceiptCount: 0
        };
      }

      const verification = this.verifyDraftApproval({
        draftId,
        approvalToken,
        candidateDraft,
        now: nowIso
      });

      if (!verification.valid) {
        inboxStore?.recordBlockedAttempt?.({
          draftId,
          draftVersion: detail.draftVersion,
          draftSha256: detail.draftSha256,
          code: verification.code,
          reasons: verification.reasons,
          now: nowIso
        });
        recordSecurityAuditInternal({
          eventAt: nowIso,
          category: 'ERP_MCP_EXECUTION',
          severity: 'WARN',
          outcome: 'BLOCKED',
          eventType: 'ERP_AND_INBOX_COMMIT_BLOCKED',
          actorUserId,
          actorRole,
          draftId,
          detail: { code: verification.code, reasons: verification.reasons }
        });
        return {
          published: false,
          newlyCreated: false,
          createdCount: 0,
          quoteCreatedCount: 0,
          planCreatedCount: 0,
          inboxCreatedCount: 0,
          idempotentReplay: false,
          httpStatus: 422,
          code: verification.code,
          workflowStatus: verification.workflowStatus,
          reasons: verification.reasons,
          inboxTotalCount: inboxStore ? inboxStore.countReceipts() : 0,
          draftReceiptCount: inboxStore ? inboxStore.countReceiptsForDraft(draftId) : 0
        };
      }

      if (
        (expectedDraftVersion !== undefined &&
          expectedDraftVersion !== null &&
          expectedDraftVersion !== verification.draftVersion) ||
        (expectedDraftSha256 !== undefined &&
          expectedDraftSha256 !== null &&
          expectedDraftSha256 !== verification.draftSha256)
      ) {
        const mismatchReasons = [
          `발행 요청 버전·해시(v${expectedDraftVersion}/${expectedDraftSha256})가 현재 최종 승인 결속 초안(v${verification.draftVersion}/${verification.draftSha256})과 일치하지 않습니다.`
        ];
        inboxStore?.recordBlockedAttempt?.({
          draftId,
          draftVersion: detail.draftVersion,
          draftSha256: detail.draftSha256,
          code: 'DRAFT_VERSION_OR_HASH_MISMATCH',
          reasons: mismatchReasons,
          now: nowIso
        });
        return {
          published: false,
          newlyCreated: false,
          createdCount: 0,
          quoteCreatedCount: 0,
          planCreatedCount: 0,
          inboxCreatedCount: 0,
          idempotentReplay: false,
          httpStatus: 422,
          code: 'DRAFT_VERSION_OR_HASH_MISMATCH',
          workflowStatus: verification.workflowStatus,
          reasons: mismatchReasons,
          inboxTotalCount: inboxStore ? inboxStore.countReceipts() : 0,
          draftReceiptCount: inboxStore ? inboxStore.countReceiptsForDraft(draftId) : 0
        };
      }

      const targetApprovedDraft = candidateDraft
        ? structuredClone(candidateDraft)
        : structuredClone(detail.draft);
      const idempotencyKey = `${targetApprovedDraft.draftId}:v${verification.draftVersion}:${verification.draftSha256}`;

      // 1단계: 테스트 수신함 원자적 반영(이미 발행된 경우 idempotent replay로 기존 접수번호 반환)
      const inboxOut = inboxStore.publishApprovedDraft({
        draft: targetApprovedDraft,
        approval: verification.approval,
        now: nowIso
      });

      if (simulateCrashBeforeErpCommit === true) {
        throw new Error('SIMULATED_PARTIAL_FAILURE_BEFORE_ERP_COMMIT');
      }

      // 2단계: 사내 견적대장 + 생산 가계획 원자적 트랜잭션 및 부분 실패 멱등 복구
      const erpTxOut = runImmediateWithRetry(() => {
        const existingBinding = getErpBindingStmt.get(idempotencyKey);
        if (existingBinding) {
          const existingQuoteRow = getQuoteByNumberStmt.get(existingBinding.quote_number);
          const existingPlanRow = existingBinding.plan_number
            ? getPlanByNumberStmt.get(existingBinding.plan_number)
            : null;
          return {
            erpNewlyCreated: false,
            quoteCreatedCount: 0,
            planCreatedCount: 0,
            quoteNumber: existingBinding.quote_number,
            planNumber: existingBinding.plan_number || null,
            quoteRecord: existingQuoteRow ? JSON.parse(existingQuoteRow.quote_json) : null,
            productionPlanRecord: existingPlanRow ? JSON.parse(existingPlanRow.plan_json) : null
          };
        }

        const ymd = nowIso.slice(0, 10).replace(/-/g, '');
        const hashTag = verification.draftSha256.slice(0, 6).toUpperCase();
        const quoteSeq = Number(nextQuoteSeqStmt.get().next_seq);
        const quoteNumber = `QT-${ymd}-${String(quoteSeq).padStart(4, '0')}-${hashTag}`;

        const existingItemPlans = selectProductionPlansByItemStmt
          .all(targetApprovedDraft.item.itemCode)
          .map(r => JSON.parse(r.plan_json));

        const planSpec = buildTentativeProductionPlanSpec({
          draft: targetApprovedDraft,
          capacityScheduleOverride,
          existingPlans: existingItemPlans
        });

        let planNumber = null;
        let productionPlanRecord = null;
        if (planSpec.productionPlanRequired) {
          const planSeq = Number(nextPlanSeqStmt.get().next_seq);
          planNumber = `MP-${ymd}-${String(planSeq).padStart(4, '0')}-${hashTag}`;
          productionPlanRecord = {
            planNumber,
            quoteNumber,
            draftId: targetApprovedDraft.draftId,
            inquiryId: targetApprovedDraft.inquiry?.inquiryId || null,
            scenarioId: targetApprovedDraft.scenarioId,
            isSynthetic: true,
            ...planSpec,
            approvedDraftVersion: verification.draftVersion,
            approvedDraftSha256: verification.draftSha256,
            createdAt: nowIso
          };
          insertProductionPlanStmt.run(
            planNumber,
            idempotencyKey,
            quoteNumber,
            targetApprovedDraft.draftId,
            planSpec.itemCode,
            planSpec.targetUnbackedShortageQty,
            planSpec.tentativePlannedQty,
            planSpec.undecidedShortageQty,
            planSpec.plannedWorkDateRange,
            planSpec.planStatus,
            JSON.stringify(productionPlanRecord),
            nowIso
          );
        }

        const quoteRecord = {
          quoteNumber,
          idempotencyKey,
          isSynthetic: true,
          quoteStatus: 'CONFIRMED',
          quoteStatusLabelKo: '최종승인 확정 (사내 견적대장 등재)',
          draftId: targetApprovedDraft.draftId,
          inquiryId: targetApprovedDraft.inquiry?.inquiryId || null,
          scenarioId: targetApprovedDraft.scenarioId,
          approvedDraftVersion: verification.draftVersion,
          approvedDraftSha256: verification.draftSha256,
          customer: targetApprovedDraft.customer,
          item: targetApprovedDraft.item,
          quantityBreakdown: targetApprovedDraft.quantityBreakdown,
          pricing: targetApprovedDraft.pricing,
          dateDistinction: targetApprovedDraft.dateDistinction,
          contractEvidence: {
            documentId: targetApprovedDraft.contractEvidence?.documentId,
            version: targetApprovedDraft.contractEvidence?.version,
            appliedClauseIds: targetApprovedDraft.contractEvidence?.appliedClauseIds || []
          },
          approvalChain: {
            policyId: verification.approvalPolicy?.policyId,
            approvalTier: verification.approvalPolicy?.approvalTier,
            operatorApprovalId: verification.approval.approvalId,
            operatorUserId: verification.approval.approverId,
            operatorUserName: verification.approval.approverName,
            operatorApprovedAt: verification.approval.approvedAt,
            ceoDecisionId: verification.ceoDecision?.decisionId || null,
            ceoUserId: verification.ceoDecision?.ceoUserId || null,
            ceoUserName: verification.ceoDecision?.ceoUserName || null,
            ceoApprovedAt: verification.ceoDecision?.approvedAt || null
          },
          linkedPlanNumber: planNumber,
          linkedReceiptNumber: inboxOut.receiptNumber,
          executionBoundary: {
            mcpServer: 'quote-ops-internal-erp-execution-mcp',
            toolName: 'commit_final_approved_quote_bundle',
            invokedVia,
            externalCustomerSent: false,
            inventoryDeducted: false
          },
          confirmedAt: nowIso
        };

        insertQuoteLedgerStmt.run(
          quoteNumber,
          idempotencyKey,
          targetApprovedDraft.draftId,
          targetApprovedDraft.inquiry?.inquiryId || null,
          targetApprovedDraft.item.itemCode,
          targetApprovedDraft.quantityBreakdown.requestedQty,
          targetApprovedDraft.pricing.totalSupplyAmountPreTaxKrw,
          'CONFIRMED',
          planNumber,
          inboxOut.receiptNumber,
          JSON.stringify(quoteRecord),
          nowIso
        );

        insertErpBindingStmt.run(
          idempotencyKey,
          targetApprovedDraft.draftId,
          verification.draftVersion,
          verification.draftSha256,
          quoteNumber,
          planNumber,
          inboxOut.receiptNumber,
          nowIso
        );

        return {
          erpNewlyCreated: true,
          quoteCreatedCount: 1,
          planCreatedCount: planNumber ? 1 : 0,
          quoteNumber,
          planNumber,
          quoteRecord,
          productionPlanRecord
        };
      });

      const recoveredFromPartialFailure = !inboxOut.newlyCreated && erpTxOut.erpNewlyCreated;
      const anyCreated = inboxOut.newlyCreated || erpTxOut.erpNewlyCreated;

      recordAudit(
        draftId,
        anyCreated ? 'INTERNAL_MCP_ERP_AND_INBOX_COMMITTED' : 'INTERNAL_MCP_IDEMPOTENT_REPLAY',
        nowIso,
        {
          quoteNumber: erpTxOut.quoteNumber,
          planNumber: erpTxOut.planNumber,
          receiptNumber: inboxOut.receiptNumber,
          quoteCreatedCount: erpTxOut.quoteCreatedCount,
          planCreatedCount: erpTxOut.planCreatedCount,
          inboxCreatedCount: inboxOut.createdCount,
          recoveredFromPartialFailure
        }
      );

      recordSecurityAuditInternal({
        eventAt: nowIso,
        category: 'ERP_MCP_EXECUTION',
        severity: 'INFO',
        outcome: anyCreated ? 'ALLOWED' : 'IDEMPOTENT_REPLAY',
        eventType: anyCreated
          ? recoveredFromPartialFailure
            ? 'INTERNAL_MCP_PARTIAL_FAILURE_RECOVERED'
            : 'INTERNAL_MCP_ERP_COMMITTED'
          : 'INTERNAL_MCP_IDEMPOTENT_REPLAY',
        actorUserId,
        actorRole,
        draftId,
        detail: {
          quoteNumber: erpTxOut.quoteNumber,
          planNumber: erpTxOut.planNumber,
          receiptNumber: inboxOut.receiptNumber,
          quoteCreatedCount: erpTxOut.quoteCreatedCount,
          planCreatedCount: erpTxOut.planCreatedCount,
          inboxCreatedCount: inboxOut.createdCount,
          recoveredFromPartialFailure,
          invokedVia
        }
      });

      return {
        published: true,
        newlyCreated: anyCreated,
        createdCount: anyCreated ? 1 : 0,
        quoteCreatedCount: erpTxOut.quoteCreatedCount,
        planCreatedCount: erpTxOut.planCreatedCount,
        inboxCreatedCount: inboxOut.createdCount,
        recoveredFromPartialFailure,
        idempotentReplay: !anyCreated,
        httpStatus: anyCreated ? 201 : 200,
        code: anyCreated ? 'PUBLISHED_NEW' : 'PUBLISHED_IDEMPOTENT_REPLAY',
        workflowStatus: 'APPROVED',
        quoteNumber: erpTxOut.quoteNumber,
        planNumber: erpTxOut.planNumber,
        receiptNumber: inboxOut.receiptNumber,
        quoteRecord: erpTxOut.quoteRecord,
        productionPlanRecord: erpTxOut.productionPlanRecord,
        receipt: inboxOut.receipt,
        reasons: [],
        safetyConfirmation: {
          isSyntheticOnly: true,
          inventoryDeducted: false,
          externalEmailSent: false,
          externalCompanyApiCalled: false,
          executedViaInternalMcpOnly: true
        },
        inboxTotalCount: inboxStore.countReceipts(),
        draftReceiptCount: inboxStore.countReceiptsForDraft(draftId)
      };
    },

    getDraftDetail(draftId, { now = null } = {}) {
      const nowIso = toIso(now);
      const row = getDraftStmt.get(draftId);
      if (!row) return null;
      const latestApprovalRow = getLatestApprovalStmt.get(draftId);
      const latestCeoDecisionRow = getLatestCeoDecisionStmt.get(draftId);
      const latestCeoReqRow = getLatestCeoRequestForDraftStmt.get(draftId);
      const latestErpBinding = getLatestErpBindingForDraftStmt.get(draftId);
      const { effectiveStatus, activeApprovalValid } = evaluateEffectiveStatus(
        row,
        latestApprovalRow,
        latestCeoDecisionRow,
        nowIso
      );
      if (effectiveStatus !== row.workflow_status) {
        updateDraftStatusStmt.run(effectiveStatus, nowIso, draftId);
      }
      const draftObj = JSON.parse(row.draft_json);
      const validationObj = JSON.parse(row.validation_json);
      if (!validationObj.approvalPolicy && draftObj.pricing?.totalSupplyAmountPreTaxKrw > 0) {
        validationObj.approvalPolicy = evaluateApprovalRequirementFromVerifiedAmount(
          draftObj.pricing.totalSupplyAmountPreTaxKrw
        );
      }
      const existingItemPlansForPreview = selectProductionPlansByItemStmt
        .all(draftObj.item?.itemCode || '')
        .map(r => JSON.parse(r.plan_json));
      const tentativeProductionPreview = buildTentativeProductionPlanSpec({
        draft: draftObj,
        existingPlans: existingItemPlansForPreview
      });
      const audits = listAuditStmt.all(draftId).map(a => ({
        logId: a.log_id,
        eventType: a.event_type,
        eventAt: a.event_at,
        detail: JSON.parse(a.detail_json)
      }));
      return {
        draftId: row.draft_id,
        draftVersion: row.draft_version,
        scenarioId: row.scenario_id,
        sourceRunId: row.source_run_id,
        draftSha256: row.draft_sha256,
        workflowStatus: effectiveStatus,
        activeApprovalValid,
        validation: validationObj,
        approvalPolicy: validationObj.approvalPolicy || null,
        tentativeProductionPreview,
        draft: draftObj,
        latestApproval: formatApprovalRow(latestApprovalRow),
        latestCeoDecision: formatCeoDecisionRow(latestCeoDecisionRow),
        latestCeoRequest: latestCeoReqRow ? JSON.parse(latestCeoReqRow.request_json) : null,
        latestErpExecution: latestErpBinding
          ? {
              quoteNumber: latestErpBinding.quote_number,
              planNumber: latestErpBinding.plan_number || null,
              receiptNumber: latestErpBinding.receipt_number,
              committedAt: latestErpBinding.committed_at
            }
          : null,
        auditLogs: audits,
        createdAt: row.created_at,
        updatedAt: nowIso
      };
    },

    listDraftSummaries({ now = null } = {}) {
      const nowIso = toIso(now);
      return listDraftsStmt.all().map(r => {
        const latestApprovalRow = getLatestApprovalStmt.get(r.draft_id);
        const latestCeoDecisionRow = getLatestCeoDecisionStmt.get(r.draft_id);
        const latestErpBinding = getLatestErpBindingForDraftStmt.get(r.draft_id);
        const { effectiveStatus, activeApprovalValid } = evaluateEffectiveStatus(
          r,
          latestApprovalRow,
          latestCeoDecisionRow,
          nowIso
        );
        const draft = JSON.parse(r.draft_json);
        const validation = JSON.parse(r.validation_json);
        const policy = resolvePolicyFromValidationOrDraft(validation, draft);
        return {
          draftId: r.draft_id,
          draftVersion: r.draft_version,
          scenarioId: r.scenario_id,
          sourceRunId: r.source_run_id,
          generationMode: draft.generationMode || null,
          liveModelUsed: Boolean(draft.liveModelUsed),
          inquiryId: draft.inquiry?.inquiryId || null,
          requestedDeliveryDate: draft.inquiry?.requestedDeliveryDate || null,
          customerLabel: draft.customer?.customerLabel,
          itemName: draft.item?.itemName,
          requestedQty: draft.quantityBreakdown?.requestedQty,
          unbackedShortageQty: draft.quantityBreakdown?.unbackedShortageQty ?? 0,
          totalSupplyAmountPreTaxKrw: draft.pricing?.totalSupplyAmountPreTaxKrw,
          requiresCeoApproval: Boolean(policy?.requiresCeoApproval),
          approvalTier: policy?.approvalTier || 'OPERATOR_FINAL',
          draftSha256: r.draft_sha256,
          workflowStatus: effectiveStatus,
          activeApprovalValid,
          latestQuoteNumber: latestErpBinding?.quote_number || null,
          latestPlanNumber: latestErpBinding?.plan_number || null,
          expiresAt: latestCeoDecisionRow?.expires_at || latestApprovalRow?.expires_at || null,
          updatedAt: r.updated_at
        };
      });
    },

    listCeoApprovalRequests({ status = null, limit = 30 } = {}) {
      const all = listCeoRequestsStmt.all(limit).map(r => JSON.parse(r.request_json));
      return status ? all.filter(item => item.status === status) : all;
    },

    getCeoApprovalRequest(requestId) {
      if (typeof requestId !== 'string' || !requestId.trim()) return null;
      const row = getCeoRequestByIdStmt.get(requestId.trim());
      return row ? JSON.parse(row.request_json) : null;
    },

    getQuoteByNumber(quoteNumber) {
      if (typeof quoteNumber !== 'string' || !quoteNumber.trim()) return null;
      const row = getQuoteByNumberStmt.get(quoteNumber.trim());
      return row ? JSON.parse(row.quote_json) : null;
    },

    listQuoteLedgerEntries({
      quoteNumber = null,
      itemCode = null,
      status = null,
      limit = 50
    } = {}) {
      let items = listQuoteLedgerStmt.all(limit).map(r => JSON.parse(r.quote_json));
      if (quoteNumber) {
        const q = String(quoteNumber).trim().toUpperCase();
        items = items.filter(i => String(i.quoteNumber).toUpperCase().includes(q));
      }
      if (itemCode) {
        const c = String(itemCode).trim().toUpperCase();
        items = items.filter(
          i =>
            String(i.item?.itemCode || '')
              .toUpperCase()
              .includes(c) || String(i.item?.itemName || '').includes(itemCode.trim())
        );
      }
      if (status) {
        items = items.filter(i => i.quoteStatus === status);
      }
      return items;
    },

    getProductionPlanByNumber(planNumber) {
      if (typeof planNumber !== 'string' || !planNumber.trim()) return null;
      const row = getPlanByNumberStmt.get(planNumber.trim());
      if (!row) return null;
      const plan = JSON.parse(row.plan_json);
      const allPlans = selectAllProductionPlansStmt.all().map(r => JSON.parse(r.plan_json));
      const summary = summarizeWorkdayCapacityLedger({ existingPlans: allPlans });
      return annotatePlanWithCapacityHealth(plan, summary);
    },

    listProductionPlans({
      planNumber = null,
      quoteNumber = null,
      itemCode = null,
      plannedDate = null,
      status = null,
      limit = 50
    } = {}) {
      const allPlans = selectAllProductionPlansStmt.all().map(r => JSON.parse(r.plan_json));
      const summary = summarizeWorkdayCapacityLedger({ existingPlans: allPlans });
      let items = listProductionPlansStmt
        .all(limit)
        .map(r => annotatePlanWithCapacityHealth(JSON.parse(r.plan_json), summary));
      if (planNumber) {
        const p = String(planNumber).trim().toUpperCase();
        items = items.filter(i => String(i.planNumber).toUpperCase().includes(p));
      }
      if (quoteNumber) {
        const q = String(quoteNumber).trim().toUpperCase();
        items = items.filter(i => String(i.quoteNumber).toUpperCase().includes(q));
      }
      if (itemCode) {
        const c = String(itemCode).trim().toUpperCase();
        items = items.filter(
          i =>
            String(i.itemCode || '')
              .toUpperCase()
              .includes(c) || String(i.itemName || '').includes(itemCode.trim())
        );
      }
      if (plannedDate) {
        const dt = String(plannedDate).trim();
        items = items.filter(
          i =>
            String(i.plannedWorkDateRange || '').includes(dt) ||
            (i.workdayAllocations || []).some(w => w.workDate === dt)
        );
      }
      if (status) {
        items = items.filter(
          i => i.planStatus === status || i.capacityHealth?.capacityHealthStatus === status
        );
      }
      return items;
    },

    getCapacityLedgerSummary({ itemCode = null } = {}) {
      const allPlans = selectAllProductionPlansStmt.all().map(r => JSON.parse(r.plan_json));
      return summarizeWorkdayCapacityLedger({
        existingPlans: allPlans,
        itemCodeFilter: itemCode
      });
    },

    recordSecurityAuditEvent(args) {
      return recordSecurityAuditInternal(args);
    },

    listSecurityAuditEvents({ category = null, outcome = null, limit = 50 } = {}) {
      let items = listSecurityAuditStmt.all(limit).map(r => ({
        auditSeq: r.audit_seq,
        auditId: r.audit_id,
        eventAt: r.event_at,
        category: r.category,
        severity: r.severity,
        outcome: r.outcome,
        eventType: r.event_type,
        actorUserId: r.actor_user_id,
        actorRole: r.actor_role,
        draftId: r.draft_id,
        detail: JSON.parse(r.detail_json)
      }));
      if (category) items = items.filter(i => i.category === category);
      if (outcome) items = items.filter(i => i.outcome === outcome);
      return items;
    },

    saveCustomInquiry(record) {
      const nowIso = new Date().toISOString();
      const copy = structuredClone(record);
      copy.updatedAt = copy.updatedAt || nowIso;
      upsertCustomInquiryStmt.run(
        String(copy.inquiryId),
        String(copy.scenarioId),
        Number(copy.requestedQty),
        String(copy.requestedDeliveryDate),
        JSON.stringify(copy),
        String(copy.createdAt || nowIso),
        String(copy.updatedAt)
      );
      return copy;
    },

    getCustomInquiry(inquiryId) {
      if (typeof inquiryId !== 'string' || !inquiryId.trim()) return null;
      const row = getCustomInquiryStmt.get(inquiryId.trim());
      return row ? JSON.parse(row.inquiry_json) : null;
    },

    updateCustomInquiryLinks(inquiryId, patch = {}) {
      const existing = this.getCustomInquiry(inquiryId);
      if (!existing) return null;
      const merged = {
        ...existing,
        ...patch,
        updatedAt: new Date().toISOString()
      };
      return this.saveCustomInquiry(merged);
    },

    listCustomInquiries({ limit = 20 } = {}) {
      return listCustomInquiriesStmt.all(limit).map(r => JSON.parse(r.inquiry_json));
    },

    saveAgentRunSummary(summary) {
      assertPublicRunSummarySafe(summary);
      upsertAgentRunStmt.run(
        String(summary.runId),
        String(summary.scenarioId),
        String(summary.status),
        String(summary.startedAt || summary.updatedAt),
        String(summary.updatedAt),
        JSON.stringify(summary)
      );
      return structuredClone(summary);
    },

    getAgentRunSummary(runId) {
      if (typeof runId !== 'string' || !runId.trim()) return null;
      const row = getAgentRunStmt.get(runId.trim());
      if (!row) return null;
      const parsed = JSON.parse(row.summary_json);
      assertPublicRunSummarySafe(parsed);
      return parsed;
    },

    listAgentRunSummaries({ limit = 20 } = {}) {
      return listAgentRunsStmt.all(limit).map(row => {
        const r = JSON.parse(row.summary_json);
        return {
          runId: r.runId,
          scenarioId: r.scenarioId,
          scenarioLabelKo: r.scenarioLabelKo,
          inquiryId: r.inquiryId || null,
          isCustomInquiry: Boolean(r.isCustomInquiry),
          requestedQty: r.requestedQty ?? null,
          requestedDeliveryDate: r.requestedDeliveryDate || null,
          isLiveModel: Boolean(r.isLiveModel),
          status: r.status,
          statusLabelKo: r.statusLabelKo,
          isStoredHistoricalRecord: Boolean(r.isStoredHistoricalRecord),
          startedAt: r.startedAt,
          updatedAt: r.updatedAt,
          completedAt: r.completedAt || null,
          modelCallCount: r.modelCallCount ?? 0,
          mcpCallCount: r.mcpCallCount ?? 0,
          mcpToolSequence: r.mcpToolSequence || [],
          decisionSummary: r.decisionSummary || null,
          linkedDraftId: r.linkedDraftId || null,
          failureReasonKo: r.failureReasonKo || null
        };
      });
    },

    processDocumentIntakeUpload({
      parsedDoc,
      scenarioId = null,
      actorUserId = null,
      actorRole = null,
      processingMode = 'deterministic_server_rule',
      liveModelUsed = false,
      linkedAgentRunId = null,
      modelDecisionBundle = null,
      classificationOverride = null,
      now = null
    }) {
      const nowIso = toIso(now);
      const idempotencyKey = `docsha256:${parsedDoc.fileSha256}`;

      const txResult = runImmediateWithRetry(() => {
        const existingRow = getDocIntakeByKeyStmt.get(idempotencyKey);
        if (existingRow) {
          const existingRecord = JSON.parse(existingRow.record_json);
          return {
            newlyCreated: false,
            createdCount: 0,
            downstreamCreatedCount: 0,
            idempotentReplay: true,
            httpStatus: 200,
            intakeRecord: existingRecord
          };
        }

        const groundTruth = classifyAndExtractBusinessDocument(parsedDoc);
        const isLiveAdkPath = Boolean(liveModelUsed || processingMode === 'live_adk_model');
        const classified = classificationOverride
          ? classificationOverride
          : isLiveAdkPath
            ? verifyAndBuildModelDrivenIntakeDecision({
                parsedDoc,
                modelDecisionBundle,
                groundTruthClassification: groundTruth
              })
            : {
                ...groundTruth,
                decisionSource: 'DETERMINISTIC_SERVER_RULE',
                adkExecutionBinding: null
              };

        const ymd = nowIso.slice(0, 10).replace(/-/g, '');
        const shaTag = parsedDoc.fileSha256.slice(0, 6).toUpperCase();
        const intakeSeq = Number(nextDocIntakeSeqStmt.get().next_seq);
        const intakeReceiptNumber = `DOC-${ymd}-${String(intakeSeq).padStart(4, '0')}-${shaTag}`;

        let taskCategory = classified.taskCategory;
        let taskLabelKo = classified.taskLabelKo;
        let intakeStatus = classified.intakeStatus;
        let holdReasonCode = classified.holdReasonCode || null;
        let majorWritesHeld = Boolean(classified.majorWritesHeld);
        let selectedTools = [...(classified.selectedTools || [])];
        let selectedToolReasonKo = classified.selectedToolReasonKo || '';
        let clarificationQuestions = [...(classified.clarificationQuestions || [])];
        let linkedTargetType = null;
        let linkedTargetId = null;
        let linkedSecondaryId = null;
        let downstreamCreatedCount = 0;
        let summaryMetrics = {};
        let poModelReconciliation = null;

        if (taskCategory === 'RFQ' && !majorWritesHeld) {
          const f = classified.extractedFields || {};
          const inqId = `INQ-CUSTOM-${ymd}-${shaTag}${String(intakeSeq).padStart(2, '0')}`;
          const draftId = `DRAFT-DOC-${ymd}-${String(intakeSeq).padStart(4, '0')}-${shaTag}`;
          const effectiveScenario =
            f.customerId === 'CUST-LGINNOTEK-SYNTH'
              ? 'alt_b_relay_250'
              : scenarioId || f.scenarioId || 'stock_320';
          const builtInq = validateAndBuildCustomInquiryInput(
            {
              scenarioId: effectiveScenario,
              customerId: f.customerId,
              itemCode: f.itemCode,
              requestedQty: f.requestedQty,
              requestedDeliveryDate: f.requestedDeliveryDate
            },
            {
              customInquiryId: inqId,
              now: nowIso,
              requireExplicitCustomerAndItem: true
            }
          );

          if (!builtInq.valid) {
            taskCategory = 'HOLD_CLARIFICATION_REQUIRED';
            taskLabelKo = '견적문의(RFQ) 거래처·계약 조합 확인 필요 보류';
            intakeStatus = 'HOLD_CONFIRMATION_REQUIRED';
            holdReasonCode = holdReasonCode || 'CUSTOMER_ITEM_CONTRACT_MISMATCH';
            majorWritesHeld = true;
            selectedTools = [];
            clarificationQuestions.push(builtInq.error);
          } else {
            const inquiryRecord = builtInq.inquiryRecord;
            inquiryRecord.sourceIntakeReceiptNumber = intakeReceiptNumber;
            inquiryRecord.latestDeterministicDraftId = draftId;
            upsertCustomInquiryStmt.run(
              String(inquiryRecord.inquiryId),
              String(inquiryRecord.scenarioId),
              Number(inquiryRecord.requestedQty),
              String(inquiryRecord.requestedDeliveryDate),
              JSON.stringify(inquiryRecord),
              String(inquiryRecord.createdAt || nowIso),
              nowIso
            );

            const draft = buildQuoteDraftFromScenario({
              scenarioId: inquiryRecord.scenarioId,
              inquiryOverride: {
                inquiryId: inquiryRecord.inquiryId,
                customerId: inquiryRecord.customerId,
                customerName: inquiryRecord.customerName,
                customerLabel: inquiryRecord.customerLabel,
                itemCode: inquiryRecord.itemCode,
                itemName: inquiryRecord.itemName,
                requestedQty: inquiryRecord.requestedQty,
                requestedDeliveryDate: inquiryRecord.requestedDeliveryDate
              },
              draftId,
              sourceRunId: linkedAgentRunId || `doc-intake:${intakeReceiptNumber}`,
              generationMode: processingMode,
              liveModelUsed,
              referenceDbPath
            });
            const liveValidation = validateDraftAgainstServerTruth(draft, {
              referenceDbPath,
              serverInquiryRecord: inquiryRecord
            });
            const draftSha256 = computeCanonicalDraftHash(draft);
            const status = liveValidation.valid ? 'PENDING_APPROVAL' : 'VALIDATION_REJECTED';
            upsertDraftStmt.run(
              draft.draftId,
              draft.draftVersion,
              draft.scenarioId,
              draft.sourceRunId,
              JSON.stringify(draft),
              draftSha256,
              liveValidation.valid ? 1 : 0,
              JSON.stringify(liveValidation),
              status,
              nowIso,
              nowIso
            );

            linkedTargetType = 'QUOTE_DRAFT';
            linkedTargetId = draftId;
            linkedSecondaryId = inquiryRecord.inquiryId;
            downstreamCreatedCount = 1;
            summaryMetrics = {
              customerId: inquiryRecord.customerId,
              customerName: inquiryRecord.customerName,
              itemCode: inquiryRecord.itemCode,
              requestedQty: inquiryRecord.requestedQty,
              requestedDeliveryDate: inquiryRecord.requestedDeliveryDate,
              totalSupplyAmountPreTaxKrw: draft.pricing.totalSupplyAmountPreTaxKrw,
              approvalTier: liveValidation.approvalPolicy?.approvalTier || null
            };
          }
        } else if (taskCategory === 'PURCHASE_ORDER' && !majorWritesHeld) {
          const poFields = classified.extractedFields || {};
          const refQuoteRow = poFields.referenceQuoteNumber
            ? getQuoteByNumberStmt.get(poFields.referenceQuoteNumber)
            : null;
          const refQuote = refQuoteRow
            ? JSON.parse(refQuoteRow.quote_json)
            : SYNTHETIC_REFERENCE_QUOTES[poFields.referenceQuoteNumber] || null;

          if (!refQuote) {
            taskCategory = 'HOLD_CLARIFICATION_REQUIRED';
            taskLabelKo = '고객 발주서(PO) 참조 견적 미확인 보류';
            intakeStatus = 'HOLD_CONFIRMATION_REQUIRED';
            holdReasonCode = 'REFERENCE_QUOTE_NOT_FOUND';
            majorWritesHeld = true;
            selectedTools = [];
            clarificationQuestions.push(
              `발주서 참조 견적번호(${poFields.referenceQuoteNumber || '미기재'})를 사내 견적대장에서 찾을 수 없어 수주 검토 등록을 보류했습니다.`
            );
          } else if (
            poFields.customerId &&
            refQuote.customer?.customerId &&
            poFields.customerId !== refQuote.customer.customerId
          ) {
            taskCategory = 'HOLD_CLARIFICATION_REQUIRED';
            taskLabelKo = '고객 발주서(PO) 발주처-견적 거래처 불일치 보류';
            intakeStatus = 'HOLD_CONFIRMATION_REQUIRED';
            holdReasonCode = 'PO_CUSTOMER_QUOTE_MISMATCH';
            majorWritesHeld = true;
            selectedTools = [];
            clarificationQuestions.push(
              `발주처(${poFields.customerName}/${poFields.customerId})와 참조 견적 거래처(${refQuote.customer.customerName}/${refQuote.customer.customerId})가 일치하지 않아 수주 검토 등록을 보류했습니다.`
            );
          } else {
            const comparison = comparePurchaseOrderAgainstQuote({
              poFields,
              referenceQuote: refQuote,
              evidenceRefs: classified.evidenceRefs
            });
            poModelReconciliation = poFields.rawModelPoOutput
              ? normalizeAndReconcileModelPoComparison({
                  modelPoOutput: poFields.rawModelPoOutput,
                  serverComparison: comparison
                })
              : null;
            const modelConflictReview = Boolean(poModelReconciliation?.reviewRequired);
            const poOrderStatus = modelConflictReview
              ? 'PENDING_ORDER_REVIEW_CONFLICT'
              : 'PENDING_ORDER_REVIEW';

            const poSeq = Number(nextPoReviewSeqStmt.get().next_seq);
            const poReviewId = `PO-REV-${ymd}-${String(poSeq).padStart(4, '0')}-${shaTag}`;
            const poReviewRecord = {
              poReviewId,
              intakeReceiptNumber,
              isSynthetic: true,
              orderStatus: poOrderStatus,
              orderStatusLabelKo: modelConflictReview
                ? `수주 검토 필요 (모델-서버 비교 충돌/미지원 항목 감지: ${poModelReconciliation.reconciliationStatus} · 자동 확정 금지)`
                : comparison.differenceCount > 0
                  ? `수주 검토 대기 (참조 견적 대비 차이 ${comparison.differenceCount}건 확인 필요 · 자동 확정 금지)`
                  : '수주 검토 대기 (참조 견적 핵심 단가·수량 일치 · 납기 출하 확인 대기)',
              orderConfirmed: false,
              deliveryAutoPromised: false,
              externalReplySent: false,
              modelServerReviewRequired: modelConflictReview,
              poNumber: poFields.poNumber,
              referenceQuoteNumber: poFields.referenceQuoteNumber,
              itemCode: poFields.itemCode,
              orderedQty: poFields.orderedQty,
              orderedUnitPricePreTaxKrw: poFields.orderedUnitPricePreTaxKrw,
              orderedTotalPreTaxKrw: poFields.orderedTotalPreTaxKrw,
              poRequestedDeliveryDate: poFields.poRequestedDeliveryDate,
              poFields: {
                customerId: poFields.customerId || null,
                customerName: poFields.customerName || null,
                itemCode: poFields.itemCode,
                itemName: poFields.itemName || null,
                orderedQty: poFields.orderedQty,
                orderedUnitPricePreTaxKrw: poFields.orderedUnitPricePreTaxKrw,
                poRequestedDeliveryDate: poFields.poRequestedDeliveryDate
              },
              differenceCount: comparison.differenceCount,
              differences: comparison.differences,
              comparison,
              modelPoReconciliation: poModelReconciliation,
              createdAt: nowIso
            };

            insertPoReviewStmt.run(
              poReviewId,
              intakeReceiptNumber,
              poFields.referenceQuoteNumber,
              poFields.itemCode,
              comparison.differenceCount,
              poOrderStatus,
              JSON.stringify(poReviewRecord),
              nowIso
            );

            linkedTargetType = 'PO_ORDER_REVIEW';
            linkedTargetId = poReviewId;
            linkedSecondaryId = poFields.referenceQuoteNumber;
            downstreamCreatedCount = 1;
            summaryMetrics = {
              customerId: poFields.customerId || null,
              referenceQuoteNumber: poFields.referenceQuoteNumber,
              itemCode: poFields.itemCode,
              orderedQty: poFields.orderedQty,
              orderedUnitPricePreTaxKrw: poFields.orderedUnitPricePreTaxKrw,
              differenceCount: comparison.differenceCount,
              differenceFields: comparison.differences.map(d => d.field),
              corePriceItemQtyMatched: Boolean(comparison.corePriceItemQtyMatched),
              modelPoReconciliationStatus: poModelReconciliation?.reconciliationStatus || null,
              modelServerReviewRequired: modelConflictReview
            };
          }
        } else if (taskCategory === 'PARTNERSHIP_PROPOSAL' && !majorWritesHeld) {
          const pf = classified.extractedFields || {};
          const pSeq = Number(nextPartnerSeqStmt.get().next_seq);
          const partnershipReviewId = `PARTNER-REV-${ymd}-${String(pSeq).padStart(4, '0')}-${shaTag}`;
          const partnerRecord = {
            partnershipReviewId,
            intakeReceiptNumber,
            isSynthetic: true,
            reviewStatus: 'PENDING_PARTNERSHIP_REVIEW',
            reviewStatusLabelKo: '협업·제휴 검토함 대기 (계약 자동 체결·약속 금지)',
            contractCommitted: false,
            contractAutoCommitted: false,
            externalReplySent: false,
            proposingPartner: pf.partnerOrgName || pf.customerName || '미기재 외부 제안 기관',
            partnerOrgName: pf.partnerOrgName || pf.customerName || '미기재 외부 제안 기관',
            proposalPurpose: pf.proposalPurpose,
            consultationDeadline: pf.consultationDeadline,
            assignedRoleOrDepartment: pf.assignedDepartmentTask || pf.assignedRoleOrDepartment || '',
            assignedDepartmentTask: pf.assignedDepartmentTask || pf.assignedRoleOrDepartment || '',
            createdAt: nowIso
          };

          insertPartnerReviewStmt.run(
            partnershipReviewId,
            intakeReceiptNumber,
            pf.consultationDeadline,
            'PENDING_PARTNERSHIP_REVIEW',
            JSON.stringify(partnerRecord),
            nowIso
          );

          linkedTargetType = 'PARTNERSHIP_REVIEW';
          linkedTargetId = partnershipReviewId;
          downstreamCreatedCount = 1;
          summaryMetrics = {
            consultationDeadline: pf.consultationDeadline,
            assignedDepartmentTask: partnerRecord.assignedDepartmentTask
          };
        }

        const adkExecutionBinding = classified.adkExecutionBinding
          ? {
              ...classified.adkExecutionBinding,
              adkVerificationStatus:
                poModelReconciliation?.reviewRequired
                  ? 'VERIFIED_WITH_PO_CONFLICT_REVIEW_REQUIRED'
                  : classified.adkExecutionBinding.adkVerificationStatus,
              intakeReceiptNumber,
              linkedTargetType,
              linkedTargetId,
              linkedSecondaryId,
              downstreamCreatedCount,
              finalStoredTaskCategory: taskCategory,
              finalMajorWritesHeld: majorWritesHeld,
              poModelReconciliation: poModelReconciliation
                ? {
                    reconciliationStatus: poModelReconciliation.reconciliationStatus,
                    reviewRequired: poModelReconciliation.reviewRequired,
                    rawModelDifferenceCount: poModelReconciliation.rawModelOutput.rawDifferenceCount,
                    rawModelDifferenceFields: poModelReconciliation.rawModelOutput.rawDifferenceFields,
                    normalizedDifferenceCount: poModelReconciliation.normalizedModel.differenceCount,
                    normalizedDifferenceFields: poModelReconciliation.normalizedModel.differenceFields,
                    duplicateFieldsCollapsed: poModelReconciliation.normalizedModel.duplicateFieldsCollapsed,
                    serverDifferenceCount: poModelReconciliation.serverGroundTruth.differenceCount,
                    serverDifferenceFields: poModelReconciliation.serverGroundTruth.differenceFields,
                    unsupportedFields: poModelReconciliation.unsupportedFields,
                    conflictCount: poModelReconciliation.conflicts.length,
                    reviewReasonsKo: poModelReconciliation.reviewReasonsKo
                  }
                : null
            }
          : null;

        const intakeRecord = {
          intakeSeq,
          intakeReceiptNumber,
          idempotencyKey,
          fileSha256: parsedDoc.fileSha256,
          byteLength: parsedDoc.byteLength,
          isSynthetic: true,
          processingMode,
          decisionSource: classified.decisionSource || 'DETERMINISTIC_SERVER_RULE',
          liveModelUsed,
          linkedAgentRunId,
          adkExecutionBinding,
          format: parsedDoc.format,
          declaredExtension: parsedDoc.declaredExtension,
          extensionMismatchDetected: Boolean(parsedDoc.extensionMismatchDetected),
          extractionStatus: parsedDoc.extractionStatus,
          extractionSubcode: parsedDoc.extractionSubcode,
          extractionWarningKo: parsedDoc.extractionWarningKo,
          alternativeInputGuidanceKo:
            classified.alternativeInputGuidanceKo || parsedDoc.alternativeInputGuidanceKo || null,
          unextractedImageCount: parsedDoc.unextractedImageCount ?? 0,
          securityFlags: parsedDoc.securityFlags,
          taskCategory,
          taskLabelKo,
          intakeStatus,
          holdReasonCode,
          majorWritesHeld,
          selectedTools,
          selectedToolReasonKo,
          clarificationQuestions,
          extractedFields: classified.extractedFields,
          evidenceRefs: classified.evidenceRefs,
          extractedSegmentsPreview: (parsedDoc.segments || []).slice(0, 30).map(s => ({
            locationLabel: s.locationLabel,
            text: s.text
          })),
          linkedTargetType,
          linkedTargetId,
          linkedSecondaryId,
          summaryMetrics,
          uploadedByUserId: actorUserId,
          uploadedByRole: actorRole,
          createdAt: nowIso
        };

        insertDocIntakeStmt.run(
          intakeReceiptNumber,
          idempotencyKey,
          parsedDoc.fileSha256,
          parsedDoc.format.formatCode,
          taskCategory,
          intakeStatus,
          linkedTargetType,
          linkedTargetId,
          JSON.stringify(intakeRecord),
          nowIso
        );

        return {
          newlyCreated: true,
          createdCount: 1,
          downstreamCreatedCount,
          idempotentReplay: false,
          httpStatus: 201,
          intakeRecord
        };
      });

      // 감사 로그에는 원문·비밀 없이 구조화 식별자와 분류 상태만 기록
      recordSecurityAuditInternal({
        eventAt: nowIso,
        category: 'DOCUMENT_INTAKE',
        severity: txResult.intakeRecord.majorWritesHeld ? 'WARN' : 'INFO',
        outcome: txResult.idempotentReplay ? 'IDEMPOTENT_REPLAY' : 'ALLOWED',
        eventType: txResult.idempotentReplay
          ? 'DOCUMENT_INTAKE_IDEMPOTENT_REPLAY'
          : txResult.intakeRecord.majorWritesHeld
            ? 'DOCUMENT_INTAKE_HELD_FOR_CONFIRMATION'
            : 'DOCUMENT_INTAKE_ROUTED',
        actorUserId,
        actorRole,
        draftId:
          txResult.intakeRecord.linkedTargetType === 'QUOTE_DRAFT'
            ? txResult.intakeRecord.linkedTargetId
            : null,
        detail: {
          intakeReceiptNumber: txResult.intakeRecord.intakeReceiptNumber,
          formatCode: txResult.intakeRecord.format.formatCode,
          taskCategory: txResult.intakeRecord.taskCategory,
          holdReasonCode: txResult.intakeRecord.holdReasonCode || null,
          linkedTargetType: txResult.intakeRecord.linkedTargetType || null,
          linkedTargetId: txResult.intakeRecord.linkedTargetId || null,
          fileSha256Prefix: txResult.intakeRecord.fileSha256.slice(0, 12),
          createdCount: txResult.createdCount,
          downstreamCreatedCount: txResult.downstreamCreatedCount
        }
      });

      return txResult;
    },

    getDocumentIntakeByReceipt(
      intakeReceiptNumber,
      { includeAuthenticatedSourceEvidence = false } = {}
    ) {
      if (typeof intakeReceiptNumber !== 'string' || !intakeReceiptNumber.trim()) return null;
      const row = getDocIntakeByReceiptStmt.get(intakeReceiptNumber.trim());
      if (!row) return null;
      return sanitizeDocumentIntakeRecordForOutput(JSON.parse(row.record_json), {
        includeAuthenticatedSourceEvidence
      });
    },

    listDocumentIntakes({ limit = 30 } = {}) {
      return listDocIntakesStmt.all(limit).map(r =>
        sanitizeDocumentIntakeRecordForOutput(JSON.parse(r.record_json), {
          includeAuthenticatedSourceEvidence: false
        })
      );
    },

    getPoOrderReviewById(poReviewId) {
      if (typeof poReviewId !== 'string' || !poReviewId.trim()) return null;
      const row = getPoReviewByIdStmt.get(poReviewId.trim());
      return row ? redactSecretsForPublicOutput(JSON.parse(row.review_json)) : null;
    },

    listPoOrderReviews({ limit = 30 } = {}) {
      return listPoReviewsStmt
        .all(limit)
        .map(r => redactSecretsForPublicOutput(JSON.parse(r.review_json)));
    },

    getPartnershipReviewById(partnershipReviewId) {
      if (typeof partnershipReviewId !== 'string' || !partnershipReviewId.trim()) return null;
      const row = getPartnerReviewByIdStmt.get(partnershipReviewId.trim());
      return row ? redactSecretsForPublicOutput(JSON.parse(row.review_json)) : null;
    },

    listPartnershipReviews({ limit = 30 } = {}) {
      return listPartnerReviewsStmt
        .all(limit)
        .map(r => redactSecretsForPublicOutput(JSON.parse(r.review_json)));
    },

    ingestBusinessDocument({
      parsedDoc,
      scenarioId = null,
      actorUserId = null,
      actorRole = null,
      processingMode = 'deterministic_server_rule',
      liveModelUsed = false,
      linkedAgentRunId = null,
      modelDecisionBundle = null,
      classificationOverride = null,
      now = null
    }) {
      const nowIso = toIso(now);
      const out = this.processDocumentIntakeUpload({
        parsedDoc,
        scenarioId,
        actorUserId,
        actorRole,
        processingMode,
        liveModelUsed,
        linkedAgentRunId,
        modelDecisionBundle,
        classificationOverride,
        now: nowIso
      });
      const rec = out.intakeRecord;
      let linkedDraftDetail = null;
      let linkedPoReview = null;
      let linkedPartnershipReview = null;
      if (rec.linkedTargetType === 'QUOTE_DRAFT' && rec.linkedTargetId) {
        linkedDraftDetail = this.getDraftDetail(rec.linkedTargetId, { now: nowIso });
      } else if (rec.linkedTargetType === 'PO_ORDER_REVIEW' && rec.linkedTargetId) {
        linkedPoReview = this.getPoOrderReviewById(rec.linkedTargetId);
      } else if (rec.linkedTargetType === 'PARTNERSHIP_REVIEW' && rec.linkedTargetId) {
        linkedPartnershipReview = this.getPartnershipReviewById(rec.linkedTargetId);
      }
      return {
        newlyCreated: out.newlyCreated,
        createdCount: out.createdCount,
        downstreamCreatedCount: out.downstreamCreatedCount,
        idempotentReplay: out.idempotentReplay,
        httpStatus: out.httpStatus,
        intakeReceiptNumber: rec.intakeReceiptNumber,
        record: rec,
        linkedDraftDetail,
        linkedPoReview,
        linkedPartnershipReview
      };
    },

    getDocumentIntakeRecord(
      intakeReceiptNumber,
      { includeAuthenticatedSourceEvidence = false } = {}
    ) {
      return this.getDocumentIntakeByReceipt(intakeReceiptNumber, {
        includeAuthenticatedSourceEvidence
      });
    },

    listDocumentIntakeRecords({ taskCategory = null, formatCode = null, limit = 50 } = {}) {
      let items = this.listDocumentIntakes({ limit });
      if (taskCategory) {
        items = items.filter(i => i.taskCategory === taskCategory);
      }
      if (formatCode) {
        items = items.filter(i => i.format?.formatCode === formatCode);
      }
      return items;
    },

    close() {
      if (existsSync(workflowDbPath)) {
        try {
          db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        } catch {}
      }
      try {
        db.close();
      } catch {}
    }
  };
}
