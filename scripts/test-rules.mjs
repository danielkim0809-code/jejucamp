import assert from 'node:assert/strict';
import { evaluateInventoryForInquiry, composeQuoteLookupPlan } from '../src/rules.mjs';
import { verifiedContracts } from '../src/store.mjs';

const baseInquiry = {
  inquiryId: 'INQ-20261201-001',
  customerName: '삼성전자',
  customerLabel: '삼성전자 (시연용 가상 고객)',
  itemName: 'A커넥터',
  requestedQty: 500,
  requestedDeliveryDate: '2026-12-11'
};

const contract = verifiedContracts.get('CONTRACT-SAMSUNG-SYNTH-2026');
const baseContractEvidence = {
  documentId: contract.documentId,
  documentTitle: contract.title,
  version: contract.version,
  relativePath: contract.relativePath,
  documentSha256: contract.documentSha256,
  isSyntheticDocument: true,
  priceClause: contract.clausesById.get('CLAUSE-PRICE-04'),
  splitConsultationClause: contract.clausesById.get('CLAUSE-SPLIT-07'),
  unbackedShortageClause: contract.clausesById.get('CLAUSE-UNBACKED-08')
};

const basePricing = {
  unitPriceKrw: 2000,
  currency: 'KRW',
  taxBasis: 'pre_tax',
  contractEvidence: baseContractEvidence
};

const passed = [];

// 1. 원래 기준 시나리오 1: 가용재고 600개(충분) + 계약 단가 근거 연결
{
  const stockEval = evaluateInventoryForInquiry({ requestedQty: 500, availableQty: 600 });
  assert.equal(stockEval.stockStatus, 'sufficient');
  assert.equal(stockEval.requiresInboundLookup, false);

  const plan = composeQuoteLookupPlan({
    inquiry: baseInquiry,
    inventoryRecord: { availableQty: 600 },
    pricingRecord: basePricing
  });

  assert.equal(plan.modelUsed, false);
  assert.equal(plan.inboundLookupPerformed, false);
  assert.deepEqual(plan.quantityBreakdown, {
    requestedQty: 500,
    currentAvailableAllocatedQty: 500,
    scheduledInboundAllocatedQty: 0,
    unbackedShortageQty: 0,
    sumMatchesRequested: true
  });
  assert.equal(plan.pricing.unitPriceKrw, 2000);
  assert.equal(plan.pricing.totalSupplyAmountPreTaxKrw, 1_000_000);
  assert.equal(plan.contractEvidence.version, '2026.11-v1.2');
  assert.deepEqual(
    plan.contractEvidence.appliedClauses.map(c => c.clauseId),
    ['CLAUSE-PRICE-04']
  );
  passed.push('규칙 1: 가용재고 600개(충분) → 현재 500개 전량 배정, 입고 미조회, 계약 제4조 근거 연결');
}

// 2. 원래 기준 시나리오 2: 가용재고 320개 + 12/14 창고 입고예정 180개
{
  const plan = composeQuoteLookupPlan({
    inquiry: baseInquiry,
    inventoryRecord: { availableQty: 320 },
    pricingRecord: basePricing,
    inboundRecord: {
      schedules: [
        {
          scheduleId: 'INB-20261214-01',
          scheduledQty: 180,
          warehouseInboundDate: '2026-12-14',
          dateType: 'warehouse_inbound_date',
          confirmedCustomerDeliveryDate: null,
          leadTimeNote: '창고 입고 예정일이며 고객 납품 확정일이 아님'
        }
      ]
    }
  });

  assert.deepEqual(plan.quantityBreakdown, {
    requestedQty: 500,
    currentAvailableAllocatedQty: 320,
    scheduledInboundAllocatedQty: 180,
    unbackedShortageQty: 0,
    sumMatchesRequested: true
  });
  assert.equal(plan.fulfillmentPlan.priorityAllocatableQty, 320);
  assert.equal(plan.fulfillmentPlan.inboundBackedFollowUpQty, 180);
  assert.equal(plan.fulfillmentPlan.unbackedShortageQty, 0);
  assert.equal(plan.dateDistinction.warehouseInboundDate, '2026-12-14');
  assert.equal(plan.dateDistinction.confirmedCustomerDeliveryDate, null);
  assert.equal(plan.dateDistinction.unbackedShortageScheduleStatus, null);
  assert.deepEqual(
    plan.contractEvidence.appliedClauses.map(c => c.clauseId),
    ['CLAUSE-PRICE-04', 'CLAUSE-SPLIT-07']
  );
  passed.push('규칙 2: 가용재고 320개 + 12/14 창고 입고 180개 → 320 우선 / 180 후속 협의, 계약 제4조·제7조 연결');
}

// 3. 핵심 오류 수정 검증: 요청 500 · 가용 320 · 12/14 창고 입고예정 50뿐인 경우
{
  const plan = composeQuoteLookupPlan({
    inquiry: baseInquiry,
    inventoryRecord: { availableQty: 320 },
    pricingRecord: basePricing,
    inboundRecord: {
      schedules: [
        {
          scheduleId: 'INB-20261214-PARTIAL50',
          scheduledQty: 50,
          warehouseInboundDate: '2026-12-14',
          dateType: 'warehouse_inbound_date',
          confirmedCustomerDeliveryDate: null,
          leadTimeNote: '2026-12-14 창고 입고 예정 50개'
        }
      ]
    }
  });

  assert.deepEqual(plan.quantityBreakdown, {
    requestedQty: 500,
    currentAvailableAllocatedQty: 320,
    scheduledInboundAllocatedQty: 50,
    unbackedShortageQty: 130,
    sumMatchesRequested: true
  });
  assert.equal(plan.fulfillmentPlan.priorityAllocatableQty, 320);
  assert.equal(plan.fulfillmentPlan.prioritySupplyAmountPreTaxKrw, 640_000);
  assert.equal(plan.fulfillmentPlan.inboundBackedFollowUpQty, 50);
  assert.equal(plan.fulfillmentPlan.inboundBackedFollowUpSupplyPreTaxKrw, 100_000);
  assert.equal(plan.fulfillmentPlan.unbackedShortageQty, 130);
  assert.equal(plan.fulfillmentPlan.unbackedShortageSupplyPreTaxKrw, 260_000);
  assert.equal(plan.dateDistinction.unbackedShortageScheduleStatus, 'undetermined');

  assert.deepEqual(
    plan.dateBuckets.map(b => [b.bucketType, b.qty, b.warehouseInboundDate, b.confirmedCustomerDeliveryDate]),
    [
      ['current_available_stock', 320, null, null],
      ['scheduled_warehouse_inbound', 50, '2026-12-14', null],
      ['unbacked_shortage_undetermined', 130, null, null]
    ]
  );
  assert.deepEqual(
    plan.contractEvidence.appliedClauses.map(c => c.clauseId),
    ['CLAUSE-PRICE-04', 'CLAUSE-SPLIT-07', 'CLAUSE-UNBACKED-08']
  );
  passed.push('규칙 3: 요청 500 · 가용 320 · 12/14 입고예정 50 → 현재 320 / 12/14 입고예정 50 / 근거 없는 잔량 130(일정 미정) 정확 분리');
}

// 4. 빈 입고 일정 검증 (schedules: [])
{
  const plan = composeQuoteLookupPlan({
    inquiry: baseInquiry,
    inventoryRecord: { availableQty: 320 },
    pricingRecord: basePricing,
    inboundRecord: { schedules: [] }
  });

  assert.deepEqual(plan.quantityBreakdown, {
    requestedQty: 500,
    currentAvailableAllocatedQty: 320,
    scheduledInboundAllocatedQty: 0,
    unbackedShortageQty: 180,
    sumMatchesRequested: true
  });
  assert.equal(plan.dateDistinction.warehouseInboundDate, null);
  assert.equal(plan.dateDistinction.unbackedShortageScheduleStatus, 'undetermined');
  assert.deepEqual(
    plan.dateBuckets.map(b => [b.bucketType, b.qty]),
    [
      ['current_available_stock', 320],
      ['unbacked_shortage_undetermined', 180]
    ]
  );
  passed.push('규칙 4: 빈 입고 일정([]) → 현재 320 / 입고예정 0 / 근거 없는 잔량 180(일정 미정)');
}

// 5. 복수 입고 일정 검증 (비정렬 입력 날짜순 정렬 + 부분 충당 및 초과 충당 절삭)
{
  const partialMulti = composeQuoteLookupPlan({
    inquiry: baseInquiry,
    inventoryRecord: { availableQty: 320 },
    pricingRecord: basePricing,
    inboundRecord: {
      schedules: [
        {
          scheduleId: 'INB-2',
          scheduledQty: 80,
          warehouseInboundDate: '2026-12-18',
          dateType: 'warehouse_inbound_date',
          confirmedCustomerDeliveryDate: null,
          leadTimeNote: '2차 입고'
        },
        {
          scheduleId: 'INB-1',
          scheduledQty: 50,
          warehouseInboundDate: '2026-12-14',
          dateType: 'warehouse_inbound_date',
          confirmedCustomerDeliveryDate: null,
          leadTimeNote: '1차 입고'
        }
      ]
    }
  });

  assert.deepEqual(
    partialMulti.dateBuckets.map(b => [b.bucketType, b.qty, b.warehouseInboundDate]),
    [
      ['current_available_stock', 320, null],
      ['scheduled_warehouse_inbound', 50, '2026-12-14'],
      ['scheduled_warehouse_inbound', 80, '2026-12-18'],
      ['unbacked_shortage_undetermined', 50, null]
    ]
  );

  const excessMulti = composeQuoteLookupPlan({
    inquiry: baseInquiry,
    inventoryRecord: { availableQty: 320 },
    pricingRecord: basePricing,
    inboundRecord: {
      schedules: [
        {
          scheduleId: 'INB-A',
          scheduledQty: 100,
          warehouseInboundDate: '2026-12-14',
          dateType: 'warehouse_inbound_date',
          confirmedCustomerDeliveryDate: null,
          leadTimeNote: '1차 입고 100'
        },
        {
          scheduleId: 'INB-B',
          scheduledQty: 120,
          warehouseInboundDate: '2026-12-18',
          dateType: 'warehouse_inbound_date',
          confirmedCustomerDeliveryDate: null,
          leadTimeNote: '2차 입고 120'
        }
      ]
    }
  });

  assert.deepEqual(
    excessMulti.dateBuckets.map(b => [b.bucketType, b.qty, b.warehouseInboundDate]),
    [
      ['current_available_stock', 320, null],
      ['scheduled_warehouse_inbound', 100, '2026-12-14'],
      ['scheduled_warehouse_inbound', 80, '2026-12-18']
    ]
  );
  assert.equal(excessMulti.inboundSummary.schedules[1].unusedLotQty, 40);
  passed.push('규칙 5: 복수 입고 일정 날짜순 정렬·부분 충당 잔량(50개 미정) 및 초과 입고 절삭(100+80) 검증');
}

// 6. 방어 규칙: 창고 입고일=납품일 혼동 및 계약 근거 누락 차단
{
  assert.throws(
    () =>
      composeQuoteLookupPlan({
        inquiry: baseInquiry,
        inventoryRecord: { availableQty: 320 },
        pricingRecord: basePricing,
        inboundRecord: {
          schedules: [
            {
              scheduleId: 'BAD-01',
              scheduledQty: 180,
              warehouseInboundDate: '2026-12-14',
              dateType: 'warehouse_inbound_date',
              confirmedCustomerDeliveryDate: '2026-12-14',
              leadTimeNote: '혼동'
            }
          ]
        }
      }),
    /동일하게 취급할 수 없습니다/
  );

  assert.throws(
    () =>
      composeQuoteLookupPlan({
        inquiry: baseInquiry,
        inventoryRecord: { availableQty: 600 },
        pricingRecord: { unitPriceKrw: 2000, currency: 'KRW', taxBasis: 'pre_tax' }
      }),
    /계약 원문·버전·근거/
  );
  passed.push('규칙 6: 창고 입고일=납품일 혼동 데이터 및 계약 근거 누락 차단 검증');
}

console.log(
  JSON.stringify(
    {
      suite: 'deterministic-rule-unit-tests',
      modelJudgmentIncluded: false,
      passedCount: passed.length,
      passed
    },
    null,
    2
  )
);
