const ROLE_ORDER = [
  'coordinator_agent',
  'intake_agent',
  'supply_agent',
  'contract_agent',
  'response_agent'
];

export const ROLE_LABELS_KO = {
  coordinator_agent: '총괄 에이전트',
  intake_agent: '접수 에이전트',
  supply_agent: '수급 에이전트',
  contract_agent: '계약 에이전트',
  response_agent: '회신 에이전트'
};

export const MCP_TOOL_LABELS_KO = {
  get_inventory: '가용재고 조회 (get_inventory)',
  get_inbound_schedule: '창고 입고 일정 조회 (get_inbound_schedule)',
  get_customer_unit_price: '거래처 계약 단가·조항 조회 (get_customer_unit_price)'
};

export const SCENARIO_LABELS_KO = {
  stock_600: '가용재고 600개 (충분 · 입고 조회 생략 조건)',
  stock_320: '가용재고 320개 (180개 부족 · 12/14 창고 입고 조회 조건)',
  partial_inbound_50: '가용재고 320개 · 부분 입고 50개 (130개 일정 미정 조건)',
  empty_inbound: '가용재고 320개 · 예정 입고 없음 조건',
  multi_inbound: '가용재고 320개 · 복수 입고 일정 조건',
  alt_b_relay_250: 'B릴레이 250개 대체 계약 검증 조건'
};

const SENSITIVE_VALUE_PATTERNS = [
  /ya29\.[A-Za-z0-9._-]+/i,
  /AIza[0-9A-Za-z_-]{20,}/,
  /Bearer\s+[A-Za-z0-9._-]+/i,
  /\batok_[A-Za-z0-9_-]+/,
  /"client_secret"\s*:/i,
  /"refresh_token"\s*:/i,
  /"private_key"\s*:/i,
  /"thought"\s*:\s*true/i,
  /thoughtSignature/i,
  /thinking_signature/i,
  /[A-Za-z]:\\Users\\/i,
  /\/Users\/[A-Za-z0-9._-]+\//,
  /\/home\/[A-Za-z0-9._-]+\//
];

export function sanitizeFreeText(text, maxLen = 280) {
  if (typeof text !== 'string') return '';
  const cleaned = text
    .replace(/ya29\.[A-Za-z0-9._-]+/gi, '[REDACTED_TOKEN]')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/\batok_[A-Za-z0-9_-]+/g, '[REDACTED_APPROVAL_TOKEN]')
    .replace(/[A-Za-z]:\\Users\\[^\s"']+/gi, '[LOCAL_PATH_OMITTED]')
    .replace(/\/(?:Users|home)\/[^\s"']+/g, '[LOCAL_PATH_OMITTED]')
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

export function assertPublicRunSummarySafe(summary) {
  if (!summary || typeof summary !== 'object') {
    throw new Error('공개용 실행 요약 객체가 비어 있습니다.');
  }
  const serialized = JSON.stringify(summary);
  for (const pattern of SENSITIVE_VALUE_PATTERNS) {
    if (pattern.test(serialized)) {
      throw new Error(`공개 실행 요약에 민감 패턴(${pattern})이 감지되어 저장·노출을 차단했습니다.`);
    }
  }
  if (serialized.length > 64 * 1024) {
    throw new Error(`공개 실행 요약 크기가 허용 상한(64KB)을 초과했습니다(${serialized.length} bytes).`);
  }
  return true;
}

function extractMcpStructuredPayload(rawResp) {
  if (!rawResp || typeof rawResp !== 'object') return null;
  if (rawResp.structuredContent && typeof rawResp.structuredContent === 'object') {
    return rawResp.structuredContent;
  }
  if (Array.isArray(rawResp.content)) {
    for (const item of rawResp.content) {
      if (item && item.type === 'text' && typeof item.text === 'string') {
        try {
          return JSON.parse(item.text);
        } catch {
          return null;
        }
      }
    }
  }
  if ('availableQty' in rawResp || 'schedules' in rawResp || 'unitPriceKrw' in rawResp) {
    return rawResp;
  }
  return null;
}

function summarizeMcpResultKo(toolName, payload, requestedQty = 500) {
  if (!payload || typeof payload !== 'object') {
    return {
      resultSummaryKo: `${MCP_TOOL_LABELS_KO[toolName] || toolName} 응답 수신 완료`,
      highlights: {}
    };
  }

  if (toolName === 'get_inventory') {
    const avail = Number(payload.availableQty ?? 0);
    const reqQty = Number(requestedQty || 500);
    const shortage = Math.max(0, reqQty - avail);
    const decisionHint =
      shortage === 0
        ? `요청 ${reqQty}개 전량 가용재고 대응 가능 → 창고 입고 일정 조회 생략`
        : `요청 ${reqQty}개 대비 ${shortage}개 부족 → 창고 입고 일정 추가 조회 필요`;
    return {
      resultSummaryKo: `${payload.itemName || payload.itemCode} 현재 가용재고 ${avail}개 확인 (${decisionHint})`,
      highlights: {
        itemCode: payload.itemCode || null,
        itemName: payload.itemName || null,
        availableQty: avail,
        requestedQty: reqQty,
        shortageQty: shortage
      }
    };
  }

  if (toolName === 'get_inbound_schedule') {
    const schedules = Array.isArray(payload.schedules) ? payload.schedules : [];
    if (schedules.length === 0) {
      return {
        resultSummaryKo: '예정된 당사 창고 입고 일정 0건 확인 (부족 수량은 일정 미정으로 분리)',
        highlights: {
          scheduleCount: 0,
          lots: [],
          confirmedCustomerDeliveryDate: null
        }
      };
    }
    const lotTexts = schedules.map(
      s => `${s.warehouseInboundDate} 창고 입고 예정 ${s.scheduledQty}개`
    );
    return {
      resultSummaryKo: `${lotTexts.join(', ')} 확인 — 당사 창고 입고 예정일이며 고객 납품 확정일은 미확정(null)`,
      highlights: {
        scheduleCount: schedules.length,
        lots: schedules.map(s => ({
          warehouseInboundDate: s.warehouseInboundDate,
          scheduledQty: s.scheduledQty,
          confirmedCustomerDeliveryDate: s.confirmedCustomerDeliveryDate ?? null
        })),
        confirmedCustomerDeliveryDate: null
      }
    };
  }

  if (toolName === 'get_customer_unit_price') {
    const unitKrw = Number(payload.unitPriceKrw ?? 0);
    const ver = payload.contractEvidence?.version || '-';
    const priceClauseId = payload.contractEvidence?.priceClause?.clauseId || null;
    return {
      resultSummaryKo: `${payload.customerDisplayLabel || payload.customerName} · ${payload.itemName} 세전 개당 ${unitKrw.toLocaleString('ko-KR')}원 및 계약 버전 ${ver}${priceClauseId ? ` [${priceClauseId}]` : ''} 확인`,
      highlights: {
        customerLabel: payload.customerDisplayLabel || payload.customerName || null,
        itemCode: payload.itemCode || null,
        unitPricePreTaxKrw: unitKrw,
        taxBasis: payload.taxBasis || 'pre_tax',
        contractVersion: ver,
        priceClauseId
      }
    };
  }

  return {
    resultSummaryKo: `${MCP_TOOL_LABELS_KO[toolName] || toolName} 결과 수신`,
    highlights: {}
  };
}

function summarizeSubAgentReturnKo(roleId, rawResp) {
  let parsed = rawResp;
  if (rawResp && typeof rawResp === 'object' && typeof rawResp.result === 'string') {
    try {
      parsed = JSON.parse(rawResp.result);
    } catch {
      parsed = rawResp;
    }
  } else if (typeof rawResp === 'string') {
    try {
      parsed = JSON.parse(rawResp);
    } catch {
      parsed = null;
    }
  }

  if (!parsed || typeof parsed !== 'object') {
    return `${ROLE_LABELS_KO[roleId] || roleId} 응답 반환 완료`;
  }

  if (roleId === 'intake_agent') {
    return `문의 구조화 완료: ${parsed.customerName || '거래처'} · ${parsed.itemName || ''} ${parsed.requestedQty ?? '-'}개 · 희망 납기 ${parsed.requestedDeliveryDate || '-'} (수급 확인 필요=${Boolean(parsed.needsSupplyCheck)})`;
  }
  if (roleId === 'supply_agent') {
    const cur = parsed.currentAvailableAllocatedQty ?? '-';
    const inb = parsed.scheduledInboundAllocatedQty ?? 0;
    const unb = parsed.unbackedShortageQty ?? 0;
    const lookupTxt = parsed.inboundLookupPerformed ? '입고 일정 추가 조회 수행' : '입고 일정 조회 생략';
    return `수급 배정 산출(${lookupTxt}): 현재 가용 ${cur}개 / 창고 입고 예정 ${inb}개 / 미확보 잔량 ${unb}개 · 고객 납품 확정일=${String(parsed.confirmedCustomerDeliveryDate ?? null)}`;
  }
  if (roleId === 'contract_agent') {
    const price = Number(parsed.unitPricePreTaxKrw || 0).toLocaleString('ko-KR');
    const total = parsed.totalSupplyAmountPreTaxKrw
      ? ` · 총 세전 ${Number(parsed.totalSupplyAmountPreTaxKrw).toLocaleString('ko-KR')}원`
      : '';
    return `계약 근거 산출: 세전 개당 ${price}원${total} · 계약 버전 ${parsed.contractVersion || '-'} (${(parsed.appliedClauseIds || []).join(', ')})`;
  }
  if (roleId === 'response_agent') {
    return '수급·계약 검증 결과를 종합해 고객 안내 초안 문단 작성 완료';
  }
  return `${ROLE_LABELS_KO[roleId] || roleId} 결과 반환 완료`;
}

function toIsoFromEventTimestamp(ts, fallbackIso) {
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    const ms = ts > 1e12 ? ts : ts * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof ts === 'string' && ts.trim()) {
    const parsed = Date.parse(ts);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return fallbackIso;
}

/**
 * ADK 실시간 이벤트 목록(및 완료 시 채점 결과)으로부터
 * 키·토큰·내부 추론·로컬 경로가 완전히 배제된 작은 한국어 공개 실행 요약을 생성한다.
 */
export function buildPublicAgentRunSummary({
  runId,
  scenarioId,
  inquiryId = null,
  isCustomInquiry = false,
  initialRequestedQty = null,
  initialRequestedDeliveryDate = null,
  inquiryText,
  status = 'RUNNING',
  isLiveModel = true,
  startedAt,
  updatedAt = null,
  completedAt = null,
  events = [],
  modelCallCount = null,
  gradedCase = null,
  linkedDraftId = null,
  failureReasonKo = null
}) {
  const nowIso = updatedAt || new Date().toISOString();
  const startIso = startedAt || nowIso;

  const roleStates = new Map(
    ROLE_ORDER.map(roleId => [
      roleId,
      {
        agentId: roleId,
        roleLabelKo: ROLE_LABELS_KO[roleId],
        status: roleId === 'coordinator_agent' ? 'active' : 'pending'
      }
    ])
  );

  let requestedQtyFromIntake =
    Number.isInteger(initialRequestedQty) && initialRequestedQty > 0 ? initialRequestedQty : 500;
  let requestedDeliveryDateFromIntake = initialRequestedDeliveryDate || null;

  const steps = [
    {
      stepNo: 1,
      at: startIso,
      kind: 'RUN_STARTED',
      roleId: 'coordinator_agent',
      roleLabelKo: ROLE_LABELS_KO.coordinator_agent,
      toolName: null,
      titleKo: `실제 ADK 5개 에이전트 실행 시작 (${SCENARIO_LABELS_KO[scenarioId] || scenarioId})`,
      detailKo: inquiryId
        ? `고객 맞춤 문의 접수(${inquiryId} · 요청 ${requestedQtyFromIntake}개): "${sanitizeFreeText(inquiryText, 180)}"`
        : `동일 문의 접수: "${sanitizeFreeText(inquiryText, 180)}"`
    }
  ];

  const mcpCalls = [];
  let observedModelEvents = 0;

  for (const ev of events) {
    const evIso = toIsoFromEventTimestamp(ev.timestamp, nowIso);
    const author = ev.author || 'coordinator_agent';
    if (roleStates.has(author) && roleStates.get(author).status === 'pending') {
      roleStates.get(author).status = 'active';
    }
    if (ev.modelVersion || (ev.functionCalls && ev.functionCalls.length > 0) || (ev.textParts && ev.textParts.length > 0)) {
      observedModelEvents += 1;
    }

    for (const fc of ev.functionCalls || []) {
      const name = fc.name;
      if (ROLE_LABELS_KO[name]) {
        roleStates.get(name).status = 'active';
        steps.push({
          stepNo: steps.length + 1,
          at: evIso,
          kind: 'ROLE_DELEGATED',
          roleId: name,
          roleLabelKo: ROLE_LABELS_KO[name],
          toolName: null,
          titleKo: `총괄 에이전트 → ${ROLE_LABELS_KO[name]} 위임`,
          detailKo: `${ROLE_LABELS_KO[name]}에게 단계 업무를 위임했습니다.`
        });
      } else if (MCP_TOOL_LABELS_KO[name]) {
        steps.push({
          stepNo: steps.length + 1,
          at: evIso,
          kind: 'MCP_CALLED',
          roleId: author,
          roleLabelKo: ROLE_LABELS_KO[author] || author,
          toolName: name,
          titleKo: `${ROLE_LABELS_KO[author] || author} → ${MCP_TOOL_LABELS_KO[name]} 호출`,
          detailKo: '읽기 전용 MCP 서버에 기준 데이터 조회를 요청했습니다.'
        });
      }
    }

    for (const fr of ev.functionResponses || []) {
      const name = fr.name;
      if (MCP_TOOL_LABELS_KO[name]) {
        const structured = extractMcpStructuredPayload(fr.response);
        const { resultSummaryKo, highlights } = summarizeMcpResultKo(
          name,
          structured,
          requestedQtyFromIntake
        );
        mcpCalls.push({
          order: mcpCalls.length + 1,
          callerAgent: author,
          callerLabelKo: ROLE_LABELS_KO[author] || author,
          toolName: name,
          toolLabelKo: MCP_TOOL_LABELS_KO[name],
          resultSummaryKo,
          highlights
        });
        steps.push({
          stepNo: steps.length + 1,
          at: evIso,
          kind: 'MCP_RESULT',
          roleId: author,
          roleLabelKo: ROLE_LABELS_KO[author] || author,
          toolName: name,
          titleKo: `${MCP_TOOL_LABELS_KO[name]} 결과 수신`,
          detailKo: resultSummaryKo
        });
      } else if (ROLE_LABELS_KO[name]) {
        roleStates.get(name).status = 'completed';
        const retSummary = summarizeSubAgentReturnKo(name, fr.response);
        if (name === 'intake_agent') {
          let p = fr.response;
          if (p && typeof p === 'object' && typeof p.result === 'string') {
            try {
              p = JSON.parse(p.result);
            } catch {}
          }
          if (p && Number.isInteger(p.requestedQty)) {
            requestedQtyFromIntake = p.requestedQty;
          }
          if (p && typeof p.requestedDeliveryDate === 'string' && p.requestedDeliveryDate) {
            requestedDeliveryDateFromIntake = p.requestedDeliveryDate;
          }
        }
        steps.push({
          stepNo: steps.length + 1,
          at: evIso,
          kind: 'ROLE_RETURNED',
          roleId: name,
          roleLabelKo: ROLE_LABELS_KO[name],
          toolName: null,
          titleKo: `${ROLE_LABELS_KO[name]} → 총괄 에이전트 결과 보고`,
          detailKo: retSummary
        });
      }
    }
  }

  const inboundCalled = mcpCalls.some(m => m.toolName === 'get_inbound_schedule');
  const invCall = mcpCalls.find(m => m.toolName === 'get_inventory');
  const inboundCall = mcpCalls.find(m => m.toolName === 'get_inbound_schedule');
  const priceCall = mcpCalls.find(m => m.toolName === 'get_customer_unit_price');

  let decisionSummary = null;
  if (gradedCase && gradedCase.verifiedFinalSummary) {
    const vs = gradedCase.verifiedFinalSummary;
    const inboundLotsDesc =
      (vs.warehouseInboundDates || []).length > 0
        ? `${vs.warehouseInboundDates.join(', ')} 당사 창고 입고 예정 ${vs.scheduledInboundAllocatedQty}개 (고객 납품 확정일 아님 · null)`
        : '창고 입고 예정 배정 0개';
    const unbackedDesc =
      vs.unbackedShortageQty > 0
        ? ` / 미확보 부족 잔량 ${vs.unbackedShortageQty}개(일정 미정)`
        : '';

    decisionSummary = {
      inboundLookupPerformed: inboundCalled,
      inboundDecisionKo: inboundCalled
        ? `가용재고(${invCall?.highlights?.availableQty ?? '-'}개)가 요청 ${vs.requestedQty}개보다 부족하여 수급 에이전트가 자발적으로 창고 입고 일정 조회(get_inbound_schedule)를 추가 실행함`
        : `가용재고(${invCall?.highlights?.availableQty ?? '-'}개)가 요청 ${vs.requestedQty}개 이상이므로 불필요한 창고 입고 일정 조회(get_inbound_schedule)를 생략함`,
      allocationKo: `현재 가용재고 우선 배정 ${vs.currentAvailableAllocatedQty}개 / ${inboundLotsDesc}${unbackedDesc} (합계 ${vs.requestedQty}개)`,
      deliveryNoticeKo: `고객 희망 납기 ${vs.requestedDeliveryDate} · 당사 창고 입고 예정일 ${(vs.warehouseInboundDates || []).join(', ') || '해당 없음'} · 고객 도착 납품 확정일 미확정(null)`,
      pricingAndContractKo: `세전 개당 ${Number(vs.unitPricePreTaxKrw).toLocaleString('ko-KR')}원 · 총 세전 공급가액 ${Number(vs.totalSupplyAmountPreTaxKrw).toLocaleString('ko-KR')}원 · 계약 버전 ${vs.contractVersion} [${(vs.appliedClauseIds || []).join(', ')}]`
    };
  } else {
    decisionSummary = {
      inboundLookupPerformed: inboundCalled,
      inboundDecisionKo: inboundCalled
        ? '재고 부족 확인에 따라 창고 입고 일정 조회(get_inbound_schedule) 수행됨'
        : invCall
          ? '가용재고 확인 완료 (입고 일정 조회 미수행/생략 상태)'
          : '가용재고 확인 대기 중',
      allocationKo: inboundCall
        ? inboundCall.resultSummaryKo
        : invCall
          ? invCall.resultSummaryKo
          : '수급 조회 진행 중',
      deliveryNoticeKo: inboundCall
        ? '당사 창고 입고 예정일과 고객 납품 확정일(미확정 null) 분리 적용'
        : '납기 검토 진행 중',
      pricingAndContractKo: priceCall ? priceCall.resultSummaryKo : '계약 단가 조회 대기 중'
    };
  }

  let statusLabelKo = '실시간 실행 중 (역할·도구 결과 누적 수신 중)';
  if (status === 'COMPLETED') {
    statusLabelKo = '저장된 완료 기록';
    for (const r of roleStates.values()) {
      if (r.status === 'active') r.status = 'completed';
      else if (r.status === 'pending') r.status = 'skipped';
    }
    roleStates.get('coordinator_agent').status = 'completed';
    steps.push({
      stepNo: steps.length + 1,
      at: completedAt || nowIso,
      kind: 'RUN_COMPLETED',
      roleId: 'coordinator_agent',
      roleLabelKo: ROLE_LABELS_KO.coordinator_agent,
      toolName: null,
      titleKo: '실행 및 서버 기준 검산 완료 — 담당자 승인 대기 초안 생성됨',
      detailKo: linkedDraftId
        ? `검산 통과 초안(${linkedDraftId})으로 연결되었습니다. 담당자 검토·승인 후 테스트 수신함으로 발행할 수 있습니다.`
        : '모든 역할 수행과 결과 검증이 완료되었습니다.'
    });
  } else if (status === 'FAILED') {
    statusLabelKo = '실행 실패 기록';
    const cleanReason = sanitizeFreeText(
      failureReasonKo || '실행 중 상한 초과 또는 검증 실패로 중단되었습니다.',
      240
    );
    steps.push({
      stepNo: steps.length + 1,
      at: completedAt || nowIso,
      kind: 'RUN_FAILED',
      roleId: 'coordinator_agent',
      roleLabelKo: ROLE_LABELS_KO.coordinator_agent,
      toolName: null,
      titleKo: '실행 중단 / 실패 기록',
      detailKo: cleanReason
    });
  }

  const summary = {
    runId: String(runId),
    scenarioId: String(scenarioId),
    scenarioLabelKo: SCENARIO_LABELS_KO[scenarioId] || String(scenarioId),
    inquiryId: inquiryId ? String(inquiryId) : null,
    isCustomInquiry: Boolean(isCustomInquiry),
    requestedQty: gradedCase?.verifiedFinalSummary?.requestedQty ?? requestedQtyFromIntake,
    requestedDeliveryDate:
      gradedCase?.verifiedFinalSummary?.requestedDeliveryDate ?? requestedDeliveryDateFromIntake,
    inquiryText: sanitizeFreeText(inquiryText, 320),
    isLiveModel: Boolean(isLiveModel),
    status,
    statusLabelKo,
    isStoredHistoricalRecord: status === 'COMPLETED' || status === 'FAILED',
    startedAt: startIso,
    updatedAt: nowIso,
    completedAt: status === 'RUNNING' ? null : completedAt || nowIso,
    modelCallCount:
      typeof modelCallCount === 'number' ? modelCallCount : observedModelEvents,
    mcpCallCount: mcpCalls.length,
    mcpToolSequence: mcpCalls.map(m => `${m.callerAgent}:${m.toolName}`),
    participatingRoles: [...roleStates.values()],
    mcpCalls,
    steps,
    decisionSummary,
    linkedDraftId: linkedDraftId || null,
    failureReasonKo:
      status === 'FAILED'
        ? sanitizeFreeText(failureReasonKo || '실행 실패', 240)
        : null,
    safetyAudit: {
      publicVisitorCanInvokeModel: false,
      secretsOrTokensExposed: false,
      internalReasoningExposed: false,
      localPathsExposed: false
    }
  };

  assertPublicRunSummarySafe(summary);
  return summary;
}
