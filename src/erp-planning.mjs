import { fixtures } from './store.mjs';

export function getCompanyApprovalPolicy() {
  const raw = fixtures.companyApprovalPolicy || {};
  return {
    policyId: raw.policyId || 'DEMO-DEFAULT-APPROVAL-POLICY-2026-v1',
    isDemoDefaultPolicy: true,
    policyTitleKo: raw.policyTitleKo || '시연용 데모 기본 결재 전결 규정',
    policyNoticeKo:
      raw.policyNoticeKo ||
      '본 기준(세전 1,000,000원)은 시연용 데모 기본값이며, 실제 도입 시 업체별 직급·전결 한도 내규에 맞춰 설정합니다.',
    currency: raw.currency || 'KRW',
    taxBasis: raw.taxBasis || 'pre_tax',
    operatorFinalMaxAmountPreTaxKrw: Number(raw.operatorFinalMaxAmountPreTaxKrw ?? 1000000),
    operatorRuleKo:
      raw.operatorRuleKo ||
      '세전 총 공급가액 1,000,000원 이하: 서버 인증 담당자(OPERATOR) 승인 시 최종 승인 완료',
    ceoRuleKo:
      raw.ceoRuleKo ||
      '세전 총 공급가액 1,000,000원 초과: 서버 인증 담당자(OPERATOR) 검토·상신 후 별도 대표 승인 요청함에서 서버 인증 대표(CEO) 승인 시에만 최종 승인 완료(반려 시 사내 반영·발행 차단)'
  };
}

export function evaluateApprovalRequirementFromVerifiedAmount(serverVerifiedTotalPreTaxKrw) {
  const policy = getCompanyApprovalPolicy();
  const limit = policy.operatorFinalMaxAmountPreTaxKrw;
  const amount = Number(serverVerifiedTotalPreTaxKrw);
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new Error(`유효하지 않은 서버 검산 세전 금액입니다: ${serverVerifiedTotalPreTaxKrw}`);
  }
  const requiresCeoApproval = amount > limit;
  return {
    policyId: policy.policyId,
    isDemoDefaultPolicy: true,
    policyNoticeKo: policy.policyNoticeKo,
    operatorFinalMaxAmountPreTaxKrw: limit,
    serverVerifiedTotalPreTaxKrw: amount,
    requiresCeoApproval,
    requiredFinalRole: requiresCeoApproval ? 'CEO' : 'OPERATOR',
    approvalTier: requiresCeoApproval ? 'CEO_APPROVAL_REQUIRED' : 'OPERATOR_FINAL',
    tierLabelKo: requiresCeoApproval
      ? `대표 결재 필수 (세전 ${amount.toLocaleString('ko-KR')}원 > 한도 ${limit.toLocaleString('ko-KR')}원 · 담당자 검토 후 대표 승인 요청함 이관)`
      : `담당자 전결 가능 (세전 ${amount.toLocaleString('ko-KR')}원 ≤ 한도 ${limit.toLocaleString('ko-KR')}원)`
  };
}

export function makeCapacitySlotKey(itemCode, lineCode, workDate) {
  return `${String(itemCode || 'UNKNOWN')}::${String(lineCode || 'LINE-SYNTH-01')}::${String(workDate || '')}`;
}

/**
 * 저장소에 이미 등재된 가계획(과거 확정·반영 기록 포함)을 품목·라인·작업일 기준으로 집계한다.
 * 과거 기록은 절대 조용히 덮어쓰거나 삭제하지 않고 그대로 합산한다.
 */
export function aggregateCommittedWorkdayCapacity(existingPlans = []) {
  const slotMap = new Map();
  if (!Array.isArray(existingPlans)) return slotMap;

  for (const plan of existingPlans) {
    if (!plan || typeof plan !== 'object') continue;
    const itemCode = plan.itemCode || 'UNKNOWN';
    const fallbackLine = plan.lineCode || 'LINE-SYNTH-01';
    const allocations = Array.isArray(plan.workdayAllocations) ? plan.workdayAllocations : [];
    for (const alloc of allocations) {
      if (!alloc || typeof alloc.workDate !== 'string') continue;
      const qty = Number(alloc.tentativePlannedQty ?? 0);
      if (!Number.isFinite(qty) || qty <= 0) continue;
      const lineCode = alloc.lineCode || fallbackLine;
      const key = makeCapacitySlotKey(itemCode, lineCode, alloc.workDate);
      const entry = slotMap.get(key) || {
        itemCode,
        lineCode,
        workDate: alloc.workDate,
        committedQty: 0,
        contributingPlans: []
      };
      entry.committedQty += qty;
      entry.contributingPlans.push({
        planNumber: plan.planNumber || null,
        quoteNumber: plan.quoteNumber || null,
        draftId: plan.draftId || null,
        tentativePlannedQty: qty,
        createdAt: plan.createdAt || null
      });
      slotMap.set(key, entry);
    }
  }
  return slotMap;
}

/**
 * 품목·라인·작업일별 전체 가용 한도, 기배정 합계, 잔여 능력, 한도 초과(확인 필요) 상태를 요약한다.
 */
export function summarizeWorkdayCapacityLedger({
  existingPlans = [],
  itemCodeFilter = null,
  capacitySchedulesOverride = undefined
} = {}) {
  const schedules =
    capacitySchedulesOverride !== undefined
      ? capacitySchedulesOverride || {}
      : fixtures.productionCapacitySchedules || {};
  const committedMap = aggregateCommittedWorkdayCapacity(existingPlans);
  const visitedKeys = new Set();
  const slots = [];

  for (const [itemCode, sched] of Object.entries(schedules)) {
    if (
      itemCodeFilter &&
      String(itemCode).toUpperCase() !== String(itemCodeFilter).trim().toUpperCase()
    ) {
      continue;
    }
    const workdays = Array.isArray(sched?.workdays) ? sched.workdays : [];
    for (const w of workdays) {
      if (!w || typeof w.workDate !== 'string') continue;
      const lineCode = w.lineCode || sched?.lineCode || 'LINE-SYNTH-01';
      const key = makeCapacitySlotKey(itemCode, lineCode, w.workDate);
      visitedKeys.add(key);
      const committed = committedMap.get(key);
      const dailyPlannableQty = Number(w.dailyPlannableQty ?? 0);
      const committedQty = Number(committed?.committedQty ?? 0);
      const remainingPlannableQty = Math.max(0, dailyPlannableQty - committedQty);
      const overAllocatedQty = Math.max(0, committedQty - dailyPlannableQty);
      const slotStatus =
        overAllocatedQty > 0
          ? 'OVER_CAPACITY_CONFIRMATION_REQUIRED'
          : remainingPlannableQty === 0
            ? 'CAPACITY_FULL'
            : 'AVAILABLE';
      const slotStatusLabelKo =
        overAllocatedQty > 0
          ? `한도 초과 · 확인 필요 (누적 ${committedQty}/${dailyPlannableQty}개 · 초과 ${overAllocatedQty}개 · 과거 기록 보존 및 신규 배정 차단)`
          : remainingPlannableQty === 0
            ? `배정 마감 (누적 ${committedQty}/${dailyPlannableQty}개 · 잔여 0개)`
            : `배정 가능 (누적 ${committedQty}/${dailyPlannableQty}개 · 잔여 ${remainingPlannableQty}개)`;
      slots.push({
        slotKey: key,
        itemCode,
        itemName: sched?.itemName || itemCode,
        lineCode,
        workDate: w.workDate,
        dailyPlannableQty,
        committedQty,
        remainingPlannableQty,
        overAllocatedQty,
        requiresCapacityConfirmation: overAllocatedQty > 0,
        slotStatus,
        slotStatusLabelKo,
        contributingPlanCount: committed?.contributingPlans.length ?? 0,
        contributingPlans: committed?.contributingPlans || []
      });
    }
  }

  for (const [key, committed] of committedMap.entries()) {
    if (visitedKeys.has(key)) continue;
    if (
      itemCodeFilter &&
      String(committed.itemCode).toUpperCase() !== String(itemCodeFilter).trim().toUpperCase()
    ) {
      continue;
    }
    slots.push({
      slotKey: key,
      itemCode: committed.itemCode,
      itemName: committed.itemCode,
      lineCode: committed.lineCode,
      workDate: committed.workDate,
      dailyPlannableQty: 0,
      committedQty: committed.committedQty,
      remainingPlannableQty: 0,
      overAllocatedQty: committed.committedQty,
      requiresCapacityConfirmation: true,
      slotStatus: 'OVER_CAPACITY_CONFIRMATION_REQUIRED',
      slotStatusLabelKo: `한도 초과 · 확인 필요 (기준 한도 미정의 상태에서 누적 ${committed.committedQty}개 존재)`,
      contributingPlanCount: committed.contributingPlans.length,
      contributingPlans: committed.contributingPlans
    });
  }

  slots.sort((a, b) => {
    const c1 = String(a.itemCode).localeCompare(String(b.itemCode));
    if (c1 !== 0) return c1;
    const c2 = String(a.lineCode).localeCompare(String(b.lineCode));
    if (c2 !== 0) return c2;
    return String(a.workDate).localeCompare(String(b.workDate));
  });

  const overCapacitySlots = slots.filter(
    s => s.slotStatus === 'OVER_CAPACITY_CONFIRMATION_REQUIRED'
  );

  return {
    totalSlotCount: slots.length,
    overCapacitySlotCount: overCapacitySlots.length,
    hasOverCapacityWarning: overCapacitySlots.length > 0,
    overCapacityNoticeKo:
      overCapacitySlots.length > 0
        ? `주의 · 확인 필요: 과거 누적 가계획 중 일일 라인 한도를 초과한 작업일(${overCapacitySlots
            .map(s => `${s.lineCode} ${s.workDate}: ${s.committedQty}/${s.dailyPlannableQty}개`)
            .join(', ')})이 존재합니다. 과거 확정 기록은 덮어쓰지 않고 보존하며 해당 일자의 신규 배정은 차단되었습니다.`
        : null,
    slots
  };
}

/**
 * 저장된 과거 가계획 원문을 덮어쓰지 않으면서 조회 시점의 라인·작업일 초과 여부(확인 필요)를 주석으로 부여한다.
 */
export function annotatePlanWithCapacityHealth(plan, capacitySummary) {
  if (!plan || typeof plan !== 'object') return plan;
  const copy = structuredClone(plan);
  const slotByKey = new Map((capacitySummary?.slots || []).map(s => [s.slotKey, s]));
  const overAllocatedDates = [];

  if (Array.isArray(copy.workdayAllocations)) {
    copy.workdayAllocations = copy.workdayAllocations.map(alloc => {
      const lineCode = alloc.lineCode || copy.lineCode || 'LINE-SYNTH-01';
      const key = makeCapacitySlotKey(copy.itemCode, lineCode, alloc.workDate);
      const slot = slotByKey.get(key);
      if (slot && slot.overAllocatedQty > 0) {
        overAllocatedDates.push({
          workDate: alloc.workDate,
          lineCode,
          dailyPlannableQty: slot.dailyPlannableQty,
          totalCommittedOnSlotQty: slot.committedQty,
          overAllocatedQty: slot.overAllocatedQty
        });
        return {
          ...alloc,
          slotCapacityStatus: 'OVER_CAPACITY_CONFIRMATION_REQUIRED',
          slotTotalCommittedQty: slot.committedQty,
          slotOverAllocatedQty: slot.overAllocatedQty
        };
      }
      return {
        ...alloc,
        slotCapacityStatus: slot ? slot.slotStatus : 'WITHIN_CAPACITY',
        slotTotalCommittedQty: slot ? slot.committedQty : alloc.tentativePlannedQty,
        slotOverAllocatedQty: 0
      };
    });
  }

  copy.capacityHealth = {
    hasOverCapacitySlot: overAllocatedDates.length > 0,
    capacityHealthStatus:
      overAllocatedDates.length > 0
        ? 'OVER_CAPACITY_CONFIRMATION_REQUIRED'
        : copy.undecidedShortageQty > 0
          ? 'UNDECIDED_SHORTAGE_CONFIRMATION_REQUIRED'
          : 'OK',
    capacityHealthLabelKo:
      overAllocatedDates.length > 0
        ? `한도 초과 · 확인 필요 (${overAllocatedDates
            .map(
              d =>
                `${d.lineCode} ${d.workDate} 누적 ${d.totalCommittedOnSlotQty}/${d.dailyPlannableQty}개`
            )
            .join(', ')})`
        : copy.undecidedShortageQty > 0
          ? `미정 잔량 ${copy.undecidedShortageQty}개 확인 필요`
          : '라인 일일 한도 이내 정상',
    overAllocatedWorkdays: overAllocatedDates
  };
  return copy;
}

/**
 * 사내 생산 가계획(Tentative Production Plan) 산출 규칙:
 * - 오직 가용재고 및 예정 창고 입고로도 충당되지 않는 '미확보 부족 잔량(unbackedShortageQty)'만 가계획 대상으로 삼는다.
 * - 동일 품목·라인·작업일에 이미 배정된 가계획 수량(existingPlans)을 합산 차감한 '잔여 능력(remainingPlannableQty)' 안에서만 배정한다.
 * - 기존 일자가 정원 마감이거나 과거 한도 초과 상태이면 해당 일자를 건너뛰고 남은 작업일에 배정하며, 잔여 능력으로도 남는 수량은 '미정·확인 필요'로 분리한다.
 * - 작업일/생산능력 근거가 없거나 잔여 능력이 0이면 임의 날짜를 추정하지 않고 'UNDECIDED_CONFIRMATION_REQUIRED(미정·확인 필요)'로 분리한다.
 * - 창고 입고 예정일(warehouseInboundDates) 및 고객 납품 확정일(null)과 엄격히 구별한다.
 */
export function buildTentativeProductionPlanSpec({
  draft,
  capacityScheduleOverride = undefined,
  existingPlans = []
}) {
  const itemCode = draft?.item?.itemCode || 'UNKNOWN';
  const itemName = draft?.item?.itemName || itemCode;
  const unbackedQty = Number(draft?.quantityBreakdown?.unbackedShortageQty ?? 0);
  const warehouseInboundDates = draft?.dateDistinction?.warehouseInboundDates || [];
  const requestedDeliveryDate =
    draft?.dateDistinction?.requestedCustomerDeliveryDate ||
    draft?.inquiry?.requestedDeliveryDate ||
    null;

  if (!Number.isInteger(unbackedQty) || unbackedQty <= 0) {
    return {
      productionPlanRequired: false,
      itemCode,
      itemName,
      requestedQty: Number(draft?.quantityBreakdown?.requestedQty ?? 0),
      currentAvailableAllocatedQty: Number(
        draft?.quantityBreakdown?.currentAvailableAllocatedQty ?? 0
      ),
      scheduledInboundAllocatedQty: Number(
        draft?.quantityBreakdown?.scheduledInboundAllocatedQty ?? 0
      ),
      targetUnbackedShortageQty: 0,
      tentativePlannedQty: 0,
      undecidedShortageQty: 0,
      lineCode: null,
      capacityBasisScheduleId: null,
      hasCapacityBasis: false,
      capacityExhausted: false,
      workdayAllocations: [],
      skippedWorkdays: [],
      plannedWorkDateStart: null,
      plannedWorkDateEnd: null,
      plannedWorkDateRange: null,
      planStatus: 'NOT_REQUIRED',
      planStatusLabelKo: '생산 가계획 불필요 (미확보 잔량 0개 · 재고/창고입고 대응)',
      distinctionGuard: {
        isTentativeProductionPlanOnly: true,
        isWarehouseInboundConfirmed: false,
        isCustomerDeliveryConfirmed: false,
        warehouseInboundDates,
        requestedCustomerDeliveryDate: requestedDeliveryDate,
        confirmedCustomerDeliveryDate: null,
        distinctionNoticeKo:
          '미확보 부족 잔량이 0개이므로 사내 생산 가계획 편성 대상이 아닙니다(고객 납품 확정일=null).'
      }
    };
  }

  const scheduleSource =
    capacityScheduleOverride !== undefined
      ? capacityScheduleOverride
      : (fixtures.productionCapacitySchedules || {})[itemCode] || null;

  const rawWorkdays = Array.isArray(scheduleSource?.workdays) ? scheduleSource.workdays : [];
  const sortedWorkdays = [...rawWorkdays]
    .filter(
      w =>
        w &&
        typeof w.workDate === 'string' &&
        /^\d{4}-\d{2}-\d{2}$/.test(w.workDate) &&
        Number.isInteger(w.dailyPlannableQty) &&
        w.dailyPlannableQty > 0
    )
    .sort((a, b) => a.workDate.localeCompare(b.workDate));

  const committedMap = aggregateCommittedWorkdayCapacity(existingPlans);

  let remaining = unbackedQty;
  const workdayAllocations = [];
  const skippedWorkdays = [];

  for (const slot of sortedWorkdays) {
    if (remaining <= 0) break;
    const lineCode = slot.lineCode || scheduleSource?.lineCode || 'LINE-SYNTH-01';
    const key = makeCapacitySlotKey(itemCode, lineCode, slot.workDate);
    const alreadyCommittedQty = Number(committedMap.get(key)?.committedQty ?? 0);
    const remainingSlotQty = Math.max(0, slot.dailyPlannableQty - alreadyCommittedQty);

    if (remainingSlotQty <= 0) {
      skippedWorkdays.push({
        workDate: slot.workDate,
        lineCode,
        dailyPlannableQty: slot.dailyPlannableQty,
        priorCommittedQty: alreadyCommittedQty,
        overAllocatedQty: Math.max(0, alreadyCommittedQty - slot.dailyPlannableQty),
        skipReason:
          alreadyCommittedQty > slot.dailyPlannableQty
            ? 'OVER_CAPACITY_CONFIRMATION_REQUIRED'
            : 'CAPACITY_FULL'
      });
      continue;
    }

    const allocated = Math.min(remaining, remainingSlotQty);
    workdayAllocations.push({
      workDate: slot.workDate,
      lineCode,
      dailyPlannableQty: slot.dailyPlannableQty,
      priorCommittedQty: alreadyCommittedQty,
      remainingBeforeAllocationQty: remainingSlotQty,
      tentativePlannedQty: allocated,
      committedAfterAllocationQty: alreadyCommittedQty + allocated
    });
    remaining -= allocated;
  }

  const tentativePlannedQty = unbackedQty - remaining;
  const undecidedShortageQty = remaining;
  const plannedWorkDateStart =
    workdayAllocations.length > 0 ? workdayAllocations[0].workDate : null;
  const plannedWorkDateEnd =
    workdayAllocations.length > 0
      ? workdayAllocations[workdayAllocations.length - 1].workDate
      : null;
  const plannedWorkDateRange =
    plannedWorkDateStart && plannedWorkDateEnd
      ? plannedWorkDateStart === plannedWorkDateEnd
        ? plannedWorkDateStart
        : `${plannedWorkDateStart} ~ ${plannedWorkDateEnd}`
      : null;

  const capacityExhausted = sortedWorkdays.length > 0 && undecidedShortageQty > 0;

  let planStatus;
  let planStatusLabelKo;
  if (tentativePlannedQty === unbackedQty && undecidedShortageQty === 0) {
    planStatus = 'TENTATIVE_PLANNED';
    planStatusLabelKo = `가계획 반영 완료 (미확보 잔량 ${tentativePlannedQty}개 · 작업일 ${plannedWorkDateRange})`;
  } else if (tentativePlannedQty > 0 && undecidedShortageQty > 0) {
    planStatus = 'PARTIAL_TENTATIVE_CONFIRMATION_REQUIRED';
    planStatusLabelKo = `일부 가계획(${tentativePlannedQty}개 · ${plannedWorkDateRange}) / 잔여 능력 부족 ${undecidedShortageQty}개 미정·확인 필요`;
  } else if (sortedWorkdays.length > 0) {
    planStatus = 'UNDECIDED_CONFIRMATION_REQUIRED';
    planStatusLabelKo = `미정 · 잔여 생산능력 소진 확인 필요 (가용 작업일 정원 마감으로 미확보 잔량 ${unbackedQty}개 일정 미정)`;
  } else {
    planStatus = 'UNDECIDED_CONFIRMATION_REQUIRED';
    planStatusLabelKo = `미정 · 생산능력 확인 필요 (미확보 잔량 ${unbackedQty}개에 대한 가상 작업일·일일 계획 가능 수량 근거 없음)`;
  }

  return {
    productionPlanRequired: true,
    isSynthetic: true,
    itemCode,
    itemName,
    requestedQty: Number(draft?.quantityBreakdown?.requestedQty ?? 0),
    currentAvailableAllocatedQty: Number(
      draft?.quantityBreakdown?.currentAvailableAllocatedQty ?? 0
    ),
    scheduledInboundAllocatedQty: Number(
      draft?.quantityBreakdown?.scheduledInboundAllocatedQty ?? 0
    ),
    targetUnbackedShortageQty: unbackedQty,
    tentativePlannedQty,
    undecidedShortageQty,
    lineCode: scheduleSource?.lineCode || null,
    capacityBasisScheduleId: scheduleSource?.scheduleGroupId || null,
    hasCapacityBasis: sortedWorkdays.length > 0,
    capacityExhausted,
    workdayAllocations,
    skippedWorkdays,
    plannedWorkDateStart,
    plannedWorkDateEnd,
    plannedWorkDateRange,
    planStatus,
    planStatusLabelKo,
    distinctionGuard: {
      isTentativeProductionPlanOnly: true,
      isWarehouseInboundConfirmed: false,
      isCustomerDeliveryConfirmed: false,
      warehouseInboundDates,
      requestedCustomerDeliveryDate: requestedDeliveryDate,
      confirmedCustomerDeliveryDate: null,
      distinctionNoticeKo:
        '본 계획은 미확보 부족 잔량에 대한 사내 생산 가계획(Tentative Plan)이며, 당사 창고 외주/구매 입고 예정일이나 고객 도착 납품 확정일(null·미확정)이 아닙니다.'
    }
  };
}

export function getSecurityAndAuditGovernanceStatus({ storageBackend = 'sqlite' } = {}) {
  return {
    structuredSecurityAuditEnabled: true,
    structuredSecurityAuditBackend:
      storageBackend === 'firestore' ? 'cloud_firestore_quote_ops_db' : 'local_sqlite',
    commercialSentinelConnected: false,
    externalSiemProductConnected: false,
    courseSentinelFixturePresent: false,
    publicHttpClockPolicy: 'SERVER_CLOCK_ONLY',
    testClockInjectionScope: 'ISOLATED_IN_PROCESS_TEST_HARNESS_ONLY',
    mcpBoundary: {
      agentReadOnlyMcp: {
        module: 'src/mcp.mjs',
        exposedTools: ['get_inventory', 'get_inbound_schedule', 'get_customer_unit_price'],
        hasApprovalAuthority: false,
        hasErpWriteAuthority: false
      },
      agentDocReferenceReadOnlyMcp: {
        module: 'src/doc-reference-mcp.mjs',
        exposedTools: ['get_reference_quote_for_po'],
        hasApprovalAuthority: false,
        hasErpWriteAuthority: false
      },
      serverInternalExecutionMcp: {
        module: 'src/internal-erp-mcp.mjs',
        exposedTools: ['commit_final_approved_quote_bundle'],
        accessibleByAgentsOrPublicHttp: false,
        invokedOnlyByVerifiedServerAfterFinalApproval: true
      }
    },
    sentinelAndAuditDisclosureKo:
      '상용 Microsoft Sentinel / 외부 SIEM 제품 실연동은 구성되어 있지 않으며(commercialSentinelConnected=false, 임의 연동 가정 안 함), 대신 서버 영속 저장소(Firestore/SQLite)에 서버 시계(SERVER_CLOCK_ONLY) 기준으로 인증 성공·실패, 비인가 역할/승인 차단, 초안 변조·만료 차단, 담당자 승인·상신, 대표 승인·반려, 거래문서 접수·보류, 내부 실행 MCP 반영 및 멱등 재시도 이력을 구조화 보안 감사 이벤트로 기록합니다.'
  };
}
