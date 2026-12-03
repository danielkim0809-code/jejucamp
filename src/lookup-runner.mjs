import { evaluateInventoryForInquiry, composeQuoteLookupPlan } from './rules.mjs';

/**
 * 실제 stdio MCP 읽기 전용 도구 호출과 순수 규칙 판정을 결합한 1단계 조회 실행기.
 * - 가용재고 충분 시: get_inventory -> get_customer_unit_price
 * - 가용재고 부족 시: get_inventory -> get_inbound_schedule -> get_customer_unit_price
 * 재고 차감 및 견적 발송은 수행하지 않는다.
 */
export async function executeInquiryLookupViaMcp(mcp, inquiry) {
  const inventoryRecord = await mcp.call('get_inventory', { item: inquiry.itemName });

  const stockCheck = evaluateInventoryForInquiry({
    requestedQty: inquiry.requestedQty,
    availableQty: inventoryRecord.availableQty
  });

  let inboundRecord = null;
  if (stockCheck.requiresInboundLookup) {
    inboundRecord = await mcp.call('get_inbound_schedule', { item: inquiry.itemName });
  }

  const pricingRecord = await mcp.call('get_customer_unit_price', {
    customer: inquiry.customerName,
    item: inquiry.itemName
  });

  const plan = composeQuoteLookupPlan({
    inquiry,
    inventoryRecord,
    pricingRecord,
    inboundRecord
  });

  return {
    toolSequence: mcp.callHistory.map(entry => entry.tool),
    callHistory: [...mcp.callHistory],
    rawToolOutputs: {
      inventoryRecord,
      inboundRecord,
      pricingRecord
    },
    plan
  };
}
