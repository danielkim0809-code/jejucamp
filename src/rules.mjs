/**
 * 모델(LLM) 호출이나 DB·네트워크 부수효과와 완전히 분리된 순수 규칙 판정 모듈.
 * - 현재 가용재고 우선 배정 / 날짜별 창고 입고 예정 배정 / 근거 없는 잔량(일정 미정)을 정확히 분리한다.
 * - 가상 계약 조항(세전 단가·분할 납품 협의·미확보 잔량 표기) 근거를 검증·연결한다.
 * - 재고 차감 및 견적서 발송은 수행하지 않는다.
 */

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function evaluateInventoryForInquiry({ requestedQty, availableQty }) {
  if (!Number.isInteger(requestedQty) || requestedQty <= 0) {
    throw new Error('요청 수량은 양의 정수여야 합니다.');
  }
  if (!Number.isInteger(availableQty) || availableQty < 0) {
    throw new Error('가용재고는 0 이상의 정수여야 합니다.');
  }

  if (availableQty >= requestedQty) {
    return {
      stockStatus: 'sufficient',
      requestedQty,
      availableQty,
      immediateAvailableQty: requestedQty,
      shortageQty: 0,
      requiresInboundLookup: false
    };
  }

  const shortageQty = requestedQty - availableQty;
  return {
    stockStatus: 'shortage',
    requestedQty,
    availableQty,
    immediateAvailableQty: availableQty,
    shortageQty,
    requiresInboundLookup: true
  };
}

export function allocateShortageAcrossInboundSchedules({ shortageQty, schedules, unitPriceKrw }) {
  if (!Number.isInteger(shortageQty) || shortageQty < 0) {
    throw new Error('부족 수량은 0 이상의 정수여야 합니다.');
  }
  if (!Array.isArray(schedules)) {
    throw new Error('입고 일정 목록(schedules)은 배열이어야 합니다.');
  }

  for (const row of schedules) {
    if (!Number.isInteger(row.scheduledQty) || row.scheduledQty < 0) {
      throw new Error(`유효하지 않은 입고 예정 수량입니다: ${row.scheduleId}`);
    }
    if (!ISO_DATE_RE.test(row.warehouseInboundDate || '')) {
      throw new Error(`창고 입고 예정일 형식이 올바르지 않습니다: ${row.scheduleId}`);
    }
    if (
      row.confirmedCustomerDeliveryDate !== null &&
      row.confirmedCustomerDeliveryDate !== undefined &&
      row.warehouseInboundDate === row.confirmedCustomerDeliveryDate
    ) {
      throw new Error('창고 입고 예정일을 고객 납품 확정일과 동일하게 취급할 수 없습니다.');
    }
  }

  const sorted = [...schedules].sort((a, b) => {
    const byDate = a.warehouseInboundDate.localeCompare(b.warehouseInboundDate);
    return byDate !== 0 ? byDate : String(a.scheduleId).localeCompare(String(b.scheduleId));
  });

  let remaining = shortageQty;
  const lotAllocations = [];
  const byDateMap = new Map();

  for (const row of sorted) {
    const allocatedQty = remaining > 0 ? Math.min(remaining, row.scheduledQty) : 0;
    remaining -= allocatedQty;

    lotAllocations.push({
      scheduleId: row.scheduleId,
      warehouseInboundDate: row.warehouseInboundDate,
      dateType: 'warehouse_inbound_date',
      scheduledLotQty: row.scheduledQty,
      allocatedQty,
      unusedLotQty: row.scheduledQty - allocatedQty,
      supplyAmountPreTaxKrw: allocatedQty * unitPriceKrw,
      confirmedCustomerDeliveryDate: null,
      inboundEqualsCustomerDelivery: false,
      leadTimeNote: row.leadTimeNote
    });

    if (allocatedQty > 0) {
      const existing = byDateMap.get(row.warehouseInboundDate) || {
        warehouseInboundDate: row.warehouseInboundDate,
        dateType: 'warehouse_inbound_date',
        allocatedQty: 0,
        supplyAmountPreTaxKrw: 0,
        scheduleIds: [],
        confirmedCustomerDeliveryDate: null,
        deliveryScheduleStatus: '창고 입고 예정 (고객 납품일 미확정·후속 협의)'
      };
      existing.allocatedQty += allocatedQty;
      existing.supplyAmountPreTaxKrw += allocatedQty * unitPriceKrw;
      existing.scheduleIds.push(row.scheduleId);
      byDateMap.set(row.warehouseInboundDate, existing);
    }
  }

  const totalScheduledInboundQty = sorted.reduce((sum, r) => sum + r.scheduledQty, 0);
  const inboundBackedQty = shortageQty - remaining;
  const unbackedShortageQty = remaining;

  return {
    sortedSchedules: sorted,
    lotAllocations,
    dateAllocations: [...byDateMap.values()],
    totalScheduledInboundQty,
    inboundBackedQty,
    unbackedShortageQty,
    fullyCoveredByScheduledInbound: unbackedShortageQty === 0
  };
}

function buildContractEvidenceBundle(pricingRecord, { isShortage, hasUnbackedShortage }) {
  const ce = pricingRecord.contractEvidence;
  if (!ce || !ce.documentId || !ce.version || !ce.priceClause?.verbatimQuote) {
    throw new Error('단가 조회 응답에 계약 원문·버전·근거(contractEvidence)가 누락되었습니다.');
  }

  const appliedClauses = [ce.priceClause];
  if (isShortage) {
    if (!ce.splitConsultationClause?.verbatimQuote) {
      throw new Error('분할 납품 협의 계약 조항 근거가 누락되었습니다.');
    }
    appliedClauses.push(ce.splitConsultationClause);
  }
  if (hasUnbackedShortage) {
    if (!ce.unbackedShortageClause?.verbatimQuote) {
      throw new Error('입고 미확보 잔량 표기 계약 조항 근거가 누락되었습니다.');
    }
    appliedClauses.push(ce.unbackedShortageClause);
  }

  return {
    documentId: ce.documentId,
    documentTitle: ce.documentTitle,
    version: ce.version,
    relativePath: ce.relativePath,
    documentSha256: ce.documentSha256,
    isSyntheticDocument: true,
    appliedClauses
  };
}

export function composeQuoteLookupPlan({ inquiry, inventoryRecord, pricingRecord, inboundRecord = null }) {
  const stockEval = evaluateInventoryForInquiry({
    requestedQty: inquiry.requestedQty,
    availableQty: inventoryRecord.availableQty
  });

  if (pricingRecord.taxBasis !== 'pre_tax') {
    throw new Error('단가 기준은 세전(pre_tax)이어야 합니다.');
  }

  const unitPriceKrw = pricingRecord.unitPriceKrw;
  const totalSupplyAmountPreTaxKrw = inquiry.requestedQty * unitPriceKrw;

  if (stockEval.stockStatus === 'sufficient') {
    const contractEvidence = buildContractEvidenceBundle(pricingRecord, {
      isShortage: false,
      hasUnbackedShortage: false
    });

    const dateBuckets = [
      {
        bucketType: 'current_available_stock',
        label: '현재 가용재고 대응분',
        qty: inquiry.requestedQty,
        supplyAmountPreTaxKrw: totalSupplyAmountPreTaxKrw,
        requestedCustomerDeliveryDate: inquiry.requestedDeliveryDate,
        warehouseInboundDate: null,
        confirmedCustomerDeliveryDate: null,
        scheduleStatus: '가용재고 내 전량 대응 가능 (출하·운송 확인 후 납품 확정)'
      }
    ];

    return {
      mode: 'synthetic',
      evaluationSource: 'deterministic_rule_only',
      modelUsed: false,
      inquiry: {
        inquiryId: inquiry.inquiryId || null,
        customerId: inquiry.customerId || pricingRecord.customerId || null,
        customerName: inquiry.customerName,
        customerLabel: inquiry.customerLabel,
        isSyntheticCustomer: true,
        itemCode: inquiry.itemCode || inventoryRecord.itemCode || null,
        itemName: inquiry.itemName,
        requestedQty: inquiry.requestedQty,
        requestedDeliveryDate: inquiry.requestedDeliveryDate
      },
      stockEvaluation: stockEval,
      inboundLookupPerformed: false,
      pricing: {
        unitPriceKrw,
        currency: pricingRecord.currency,
        taxBasis: 'pre_tax',
        taxNote: '세전 (VAT 별도, 시연용 가상 단가)',
        totalSupplyAmountPreTaxKrw
      },
      contractEvidence,
      quantityBreakdown: {
        requestedQty: inquiry.requestedQty,
        currentAvailableAllocatedQty: inquiry.requestedQty,
        scheduledInboundAllocatedQty: 0,
        unbackedShortageQty: 0,
        sumMatchesRequested: true
      },
      dateBuckets,
      fulfillmentPlan: {
        planType: 'full_from_available_stock',
        priorityAllocatableQty: inquiry.requestedQty,
        prioritySupplyAmountPreTaxKrw: totalSupplyAmountPreTaxKrw,
        followUpConsultQty: 0,
        followUpSupplyAmountPreTaxKrw: 0,
        inboundBackedFollowUpQty: 0,
        inboundBackedFollowUpSupplyPreTaxKrw: 0,
        unbackedShortageQty: 0,
        unbackedShortageSupplyPreTaxKrw: 0,
        requestedDeliveryDate: inquiry.requestedDeliveryDate,
        scheduleNote: `가용재고(${inventoryRecord.availableQty}개)가 요청 수량(${inquiry.requestedQty}개) 이상이므로 추가 입고 대기 없이 전량 재고 대응 검토 가능(출하·운송 일정은 별도 확인)`
      },
      dateDistinction: {
        requestedCustomerDeliveryDate: inquiry.requestedDeliveryDate,
        warehouseInboundDates: [],
        warehouseInboundDate: null,
        confirmedCustomerDeliveryDate: null,
        unbackedShortageScheduleStatus: null,
        inboundEqualsDelivery: false,
        note: '현재 가용재고로 충족되어 추가 입고 일정을 조회하지 않았으며, 고객 납품 확정일은 출하·운송 확인 후 별도 확정합니다.'
      },
      sideEffects: {
        inventoryDeducted: false,
        quoteIssuedOrSent: false
      }
    };
  }

  if (!inboundRecord || !Array.isArray(inboundRecord.schedules)) {
    throw new Error('재고 부족 시 입고 일정 조회 결과가 반드시 필요합니다.');
  }

  const priorityQty = stockEval.immediateAvailableQty;
  const shortageQty = stockEval.shortageQty;
  const allocation = allocateShortageAcrossInboundSchedules({
    shortageQty,
    schedules: inboundRecord.schedules,
    unitPriceKrw
  });

  const hasUnbackedShortage = allocation.unbackedShortageQty > 0;
  const contractEvidence = buildContractEvidenceBundle(pricingRecord, {
    isShortage: true,
    hasUnbackedShortage
  });

  const dateBuckets = [];
  if (priorityQty > 0) {
    dateBuckets.push({
      bucketType: 'current_available_stock',
      label: '현재 가용재고 우선 대응분',
      qty: priorityQty,
      supplyAmountPreTaxKrw: priorityQty * unitPriceKrw,
      requestedCustomerDeliveryDate: inquiry.requestedDeliveryDate,
      warehouseInboundDate: null,
      confirmedCustomerDeliveryDate: null,
      scheduleStatus: `희망 납기(${inquiry.requestedDeliveryDate}) 기준 우선 출고 협의 가능`
    });
  }

  for (const d of allocation.dateAllocations) {
    dateBuckets.push({
      bucketType: 'scheduled_warehouse_inbound',
      label: `${d.warehouseInboundDate} 창고 입고 예정 기반 후속 협의분`,
      qty: d.allocatedQty,
      supplyAmountPreTaxKrw: d.supplyAmountPreTaxKrw,
      requestedCustomerDeliveryDate: inquiry.requestedDeliveryDate,
      warehouseInboundDate: d.warehouseInboundDate,
      confirmedCustomerDeliveryDate: null,
      scheduleIds: d.scheduleIds,
      scheduleStatus: `${d.warehouseInboundDate} 당사 창고 입고 예정 (고객 납품일 미확정·검수/출하/운송 후속 협의)`
    });
  }

  if (hasUnbackedShortage) {
    dateBuckets.push({
      bucketType: 'unbacked_shortage_undetermined',
      label: '입고 근거 없는 부족 잔량 (일정 미정)',
      qty: allocation.unbackedShortageQty,
      supplyAmountPreTaxKrw: allocation.unbackedShortageQty * unitPriceKrw,
      requestedCustomerDeliveryDate: inquiry.requestedDeliveryDate,
      warehouseInboundDate: null,
      confirmedCustomerDeliveryDate: null,
      scheduleStatus: '창고 입고 예정 근거 없음 · 입고일 및 고객 납품일 모두 일정 미정'
    });
  }

  const bucketSum = dateBuckets.reduce((s, b) => s + b.qty, 0);
  if (bucketSum !== inquiry.requestedQty) {
    throw new Error(`수량 배정 합계 불일치: 기대 ${inquiry.requestedQty}, 실제 ${bucketSum}`);
  }

  const inboundDates = allocation.dateAllocations.map(d => d.warehouseInboundDate);
  const inboundPartDesc = allocation.dateAllocations.length
    ? allocation.dateAllocations
        .map(d => `${d.warehouseInboundDate} 창고 입고예정 ${d.allocatedQty}개(고객 납품일 미확정·후속 협의)`)
        .join(', ')
    : '예정된 창고 입고 배정 0개';

  const unbackedDesc = hasUnbackedShortage
    ? `, 입고 근거 없는 잔량 ${allocation.unbackedShortageQty}개(일정 미정)`
    : '';

  const planType = hasUnbackedShortage
    ? allocation.inboundBackedQty > 0
      ? 'split_priority_partial_inbound_and_unbacked_shortage'
      : 'split_priority_and_unbacked_shortage_no_inbound'
    : 'split_priority_and_followup_consultation';

  const distinctionParts = [];
  if (inboundDates.length > 0) {
    distinctionParts.push(
      `조회된 날짜(${inboundDates.join(', ')})는 당사 창고 입고 예정일(warehouseInboundDate)이며 고객 도착 납품일(customerDeliveryDate)이 아닙니다. 검수·출고·운송 소요일을 반영해 후속 납품일을 별도 협의해야 합니다.`
    );
  } else {
    distinctionParts.push('조회된 창고 입고 예정 일정이 없습니다.');
  }
  if (hasUnbackedShortage) {
    distinctionParts.push(
      `근거 없는 잔량 ${allocation.unbackedShortageQty}개는 창고 입고 예정일조차 확보되지 않은 '일정 미정' 상태이므로 기존 입고일에 합산하거나 납품일을 추정하지 않습니다.`
    );
  }

  return {
    mode: 'synthetic',
    evaluationSource: 'deterministic_rule_only',
    modelUsed: false,
    inquiry: {
      inquiryId: inquiry.inquiryId || null,
      customerId: inquiry.customerId || pricingRecord.customerId || null,
      customerName: inquiry.customerName,
      customerLabel: inquiry.customerLabel,
      isSyntheticCustomer: true,
      itemCode: inquiry.itemCode || inventoryRecord.itemCode || null,
      itemName: inquiry.itemName,
      requestedQty: inquiry.requestedQty,
      requestedDeliveryDate: inquiry.requestedDeliveryDate
    },
    stockEvaluation: stockEval,
    inboundLookupPerformed: true,
    inboundSummary: {
      schedules: allocation.lotAllocations,
      dateAllocations: allocation.dateAllocations,
      totalScheduledInboundQty: allocation.totalScheduledInboundQty,
      inboundBackedQty: allocation.inboundBackedQty,
      unbackedShortageQty: allocation.unbackedShortageQty,
      coversShortageQty: allocation.fullyCoveredByScheduledInbound
    },
    pricing: {
      unitPriceKrw,
      currency: pricingRecord.currency,
      taxBasis: 'pre_tax',
      taxNote: '세전 (VAT 별도, 시연용 가상 단가)',
      totalSupplyAmountPreTaxKrw
    },
    contractEvidence,
    quantityBreakdown: {
      requestedQty: inquiry.requestedQty,
      currentAvailableAllocatedQty: priorityQty,
      scheduledInboundAllocatedQty: allocation.inboundBackedQty,
      unbackedShortageQty: allocation.unbackedShortageQty,
      sumMatchesRequested: true
    },
    dateBuckets,
    fulfillmentPlan: {
      planType,
      priorityAllocatableQty: priorityQty,
      prioritySupplyAmountPreTaxKrw: priorityQty * unitPriceKrw,
      followUpConsultQty: shortageQty,
      followUpSupplyAmountPreTaxKrw: shortageQty * unitPriceKrw,
      inboundBackedFollowUpQty: allocation.inboundBackedQty,
      inboundBackedFollowUpSupplyPreTaxKrw: allocation.inboundBackedQty * unitPriceKrw,
      unbackedShortageQty: allocation.unbackedShortageQty,
      unbackedShortageSupplyPreTaxKrw: allocation.unbackedShortageQty * unitPriceKrw,
      requestedDeliveryDate: inquiry.requestedDeliveryDate,
      scheduleNote: `현재 가용재고 ${priorityQty}개 우선 대응 가능, ${inboundPartDesc}${unbackedDesc}`
    },
    dateDistinction: {
      requestedCustomerDeliveryDate: inquiry.requestedDeliveryDate,
      warehouseInboundDates: inboundDates,
      warehouseInboundDate: inboundDates.length === 1 ? inboundDates[0] : inboundDates[0] || null,
      confirmedCustomerDeliveryDate: null,
      unbackedShortageScheduleStatus: hasUnbackedShortage ? 'undetermined' : null,
      inboundEqualsDelivery: false,
      note: distinctionParts.join(' ')
    },
    sideEffects: {
      inventoryDeducted: false,
      quoteIssuedOrSent: false
    }
  };
}
