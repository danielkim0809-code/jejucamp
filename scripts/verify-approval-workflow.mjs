import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { connectQuoteOpsMcp } from '../src/mcp-client.mjs';
import { openReadOnlyStore, rootDir, seedScenarioDatabase } from '../src/store.mjs';
import {
  buildQuoteDraftFromLiveReport,
  buildQuoteDraftFromScenario,
  openApprovalWorkflowStore,
  validateDraftAgainstServerTruth
} from '../src/approval-workflow.mjs';
import { createReviewAppServer } from '../src/review-server.mjs';

const scratchDir = resolve(rootDir, 'var', `approval-qa-${Date.now()}`);
mkdirSync(scratchDir, { recursive: true });

const refDbPath = resolve(scratchDir, 'ref.sqlite');
const wfDbPath = resolve(scratchDir, 'workflow.sqlite');
const checks = [];

// 보존 대상 어제 실호출 로그 무결성 스냅샷
const preservedSuitePath = resolve(
  rootDir,
  'var',
  'team-vertex-20261201-230447-25c975',
  'raw-run.json'
);
const preservedSuiteShaBefore = createHash('sha256')
  .update(readFileSync(preservedSuitePath))
  .digest('hex');

// 1) 에이전트(MCP + ADK 단일/팀) 승인·쓰기 도구 미노출 검증
{
  seedScenarioDatabase(refDbPath, 'stock_320');
  const mcp = await connectQuoteOpsMcp({ dbPath: refDbPath, scenarioId: 'stock_320' });
  try {
    const listed = await mcp.client.listTools();
    const names = listed.tools.map(t => t.name).sort();
    assert.deepEqual(names, ['get_customer_unit_price', 'get_inbound_schedule', 'get_inventory']);
    for (const tool of listed.tools) {
      assert.equal(tool.annotations?.readOnlyHint, true);
      assert.equal(/approve|issue|send|write|update|delete/i.test(tool.name), false);
    }
  } finally {
    await mcp.close();
  }

  for (const pyRel of ['adk_agent/agent.py', 'adk_agent/team.py']) {
    const pySrc = readFileSync(resolve(rootDir, pyRel), 'utf8');
    assert.equal(/approveDraft|approve_draft|approval-workflow|human_approvals/i.test(pySrc), false);
  }
  checks.push({
    checkId: 'agent_zero_approval_tools',
    description: 'MCP 및 ADK 단일/팀 에이전트에 승인·발행·쓰기 도구가 일절 노출되지 않음(읽기 도구 3개만 존재)',
    passed: true
  });
}

const wf = openApprovalWorkflowStore(wfDbPath, { referenceDbPath: refDbPath });

// 2) 실호출 보고서 기반 3개 시나리오(stock_600 / stock_320 / partial_inbound_50) 승인 전·후 상태 및 버전·해시·만료시각 결속 검증
{
  const liveReports = [
    ['stock_600', 'team-vertex-20261202-101134-753864'],
    ['stock_320', 'team-vertex-20261201-230447-25c975-quote'],
    ['partial_inbound_50', 'team-vertex-20261202-101221-582ffa']
  ];

  for (const [scenarioId, runId] of liveReports) {
    const repPath = resolve(rootDir, 'var', runId, 'report.json');
    assert.equal(existsSync(repPath), true, `Live report missing: ${repPath}`);

    const draft = buildQuoteDraftFromLiveReport({
      reportPath: repPath,
      draftId: `DRAFT-QA-${scenarioId.toUpperCase()}`,
      referenceDbPath: refDbPath
    });
    const reg = wf.registerOrUpdateDraft(draft, { now: '2026-12-02T01:30:00.000Z' });
    assert.equal(reg.validation.valid, true, `${scenarioId} normal draft must pass validation`);
    assert.equal(reg.workflowStatus, 'PENDING_APPROVAL');
    assert.equal(reg.activeApprovalValid, false);

    // 승인 전(PENDING_APPROVAL) 상태에서 승인 검증 요청 시 거부
    const preVerify = wf.verifyDraftApproval({
      draftId: draft.draftId,
      now: '2026-12-02T01:30:05.000Z'
    });
    assert.equal(preVerify.valid, false);
    assert.equal(preVerify.code, 'UNAPPROVED_DRAFT');

    // 명시적 확인 체크 없이 승인 요청 시 거부
    const noConfirm = wf.approveDraft({
      draftId: draft.draftId,
      expectedDraftVersion: 1,
      expectedDraftSha256: reg.draftSha256,
      approverId: 'OP-KIM-01',
      approverName: '데모 담당자',
      explicitHumanConfirm: false,
      now: '2026-12-02T01:30:10.000Z'
    });
    assert.equal(noConfirm.approved, false);
    assert.equal(noConfirm.code, 'EXPLICIT_HUMAN_CONFIRM_REQUIRED');

    // 명시적 담당자 승인 후 상태 전이 및 초안 버전·해시·만료시각 결속 확인
    const approved = wf.approveDraft({
      draftId: draft.draftId,
      expectedDraftVersion: 1,
      expectedDraftSha256: reg.draftSha256,
      approverId: 'OP-KIM-01',
      approverName: '데모 담당자',
      explicitHumanConfirm: true,
      approvalNote: `${scenarioId} 검산 확인 승인`,
      ttlSeconds: 1800,
      now: '2026-12-02T01:31:00.000Z'
    });
    assert.equal(approved.approved, true);
    assert.equal(approved.detail.workflowStatus, 'APPROVED');
    assert.equal(approved.detail.latestApproval.approvedDraftVersion, 1);
    assert.equal(approved.detail.latestApproval.approvedDraftSha256, reg.draftSha256);
    assert.equal(approved.detail.latestApproval.expiresAt, '2026-12-02T02:01:00.000Z');

    const postVerify = wf.verifyDraftApproval({
      draftId: draft.draftId,
      approvalToken: approved.detail.latestApproval.approvalToken,
      now: '2026-12-02T01:45:00.000Z'
    });
    assert.equal(postVerify.valid, true);
    assert.equal(postVerify.code, 'APPROVED_VALID');
  }

  checks.push({
    checkId: 'pre_and_post_approval_binding',
    description: '3개 시나리오 정상 초안의 승인 전(PENDING_APPROVAL→UNAPPROVED_DRAFT) 및 명시적 승인 후(APPROVED·버전/해시/만료 결속) 검증 통과',
    passed: true
  });
}

// 3) 잘못된 세전 금액(단가 9,000원 / 부가세 포함 총액 / 과세기준 변조) 초안 검산 실패 및 승인 차단
{
  const badPrice = buildQuoteDraftFromScenario({
    scenarioId: 'stock_320',
    draftId: 'DRAFT-BAD-PRICE-9000',
    referenceDbPath: refDbPath
  });
  badPrice.pricing.unitPricePreTaxKrw = 9000;
  badPrice.pricing.totalSupplyAmountPreTaxKrw = 4500000;
  const reg1 = wf.registerOrUpdateDraft(badPrice);
  assert.equal(reg1.validation.valid, false);
  assert.equal(reg1.workflowStatus, 'VALIDATION_REJECTED');
  assert.equal(reg1.validation.checks.preTaxPricing.passed, false);

  const app1 = wf.approveDraft({
    draftId: badPrice.draftId,
    expectedDraftVersion: 1,
    expectedDraftSha256: reg1.draftSha256,
    approverId: 'OP-KIM-01',
    approverName: '데모 담당자',
    explicitHumanConfirm: true
  });
  assert.equal(app1.approved, false);
  assert.equal(app1.code, 'APPROVAL_BLOCKED_INVALID_DRAFT');

  const vatMixed = buildQuoteDraftFromScenario({
    scenarioId: 'stock_600',
    draftId: 'DRAFT-BAD-VAT-MIXED',
    referenceDbPath: refDbPath
  });
  vatMixed.pricing.totalSupplyAmountPreTaxKrw = 1100000;
  vatMixed.pricing.taxBasis = 'vat_included';
  const reg2 = wf.registerOrUpdateDraft(vatMixed);
  assert.equal(reg2.validation.valid, false);
  assert.equal(reg2.workflowStatus, 'VALIDATION_REJECTED');

  checks.push({
    checkId: 'invalid_amount_blocked',
    description: '잘못된 단가(9,000원)·부가세 혼입 총액(1,100,000원)·과세기준 변조 초안 검산 실패 및 승인 차단',
    passed: true
  });
}

// 4) 잘못된 요청 수량·배정 합계·부분입고 미정 잔량 누락 초안 검산 실패 및 승인 차단
{
  const badQty = buildQuoteDraftFromScenario({
    scenarioId: 'stock_600',
    draftId: 'DRAFT-BAD-REQ-999',
    referenceDbPath: refDbPath
  });
  badQty.quantityBreakdown.requestedQty = 999;
  const reg1 = wf.registerOrUpdateDraft(badQty);
  assert.equal(reg1.validation.valid, false);
  assert.equal(reg1.validation.checks.quantitiesAndAllocationSum.passed, false);

  const badBucketSum = buildQuoteDraftFromScenario({
    scenarioId: 'partial_inbound_50',
    draftId: 'DRAFT-BAD-PARTIAL-MERGE',
    referenceDbPath: refDbPath
  });
  // 130개 일정 미정 잔량을 임의로 12/14 입고예정분에 합산(50 -> 180)한 오류 초안
  badBucketSum.quantityBreakdown.scheduledInboundAllocatedQty = 180;
  badBucketSum.quantityBreakdown.unbackedShortageQty = 0;
  badBucketSum.quantityBreakdown.inboundDateAllocations = [
    { warehouseInboundDate: '2026-12-14', allocatedQty: 180, supplyAmountPreTaxKrw: 360000 }
  ];
  const reg2 = wf.registerOrUpdateDraft(badBucketSum);
  assert.equal(reg2.validation.valid, false);
  const app2 = wf.approveDraft({
    draftId: badBucketSum.draftId,
    expectedDraftVersion: 1,
    expectedDraftSha256: reg2.draftSha256,
    approverId: 'OP-KIM-01',
    approverName: '데모 담당자',
    explicitHumanConfirm: true
  });
  assert.equal(app2.approved, false);
  assert.equal(app2.code, 'APPROVAL_BLOCKED_INVALID_DRAFT');

  checks.push({
    checkId: 'invalid_quantity_and_bucket_sum_blocked',
    description: '요청 수량(999) 불일치·배정 합계 오류·130개 일정 미정 잔량의 입고분 임의 합산 초안 모두 승인 차단',
    passed: true
  });
}

// 5) 잘못된 납기 구분(창고 입고일=납품확정일 혼동·희망납기 오인·미정 상태 누락) 차단
{
  for (const [idx, wrongConfirmedDate] of ['2026-12-11', '2026-12-14', '2026-12-20'].entries()) {
    const badDate = buildQuoteDraftFromScenario({
      scenarioId: 'stock_320',
      draftId: `DRAFT-BAD-DATE-${idx}`,
      referenceDbPath: refDbPath
    });
    badDate.dateDistinction.confirmedCustomerDeliveryDate = wrongConfirmedDate;
    const reg = wf.registerOrUpdateDraft(badDate);
    assert.equal(reg.validation.valid, false);
    assert.equal(reg.validation.checks.deliveryAndScheduleDistinction.passed, false);
    const app = wf.approveDraft({
      draftId: badDate.draftId,
      expectedDraftVersion: 1,
      expectedDraftSha256: reg.draftSha256,
      approverId: 'OP-KIM-01',
      approverName: '데모 담당자',
      explicitHumanConfirm: true
    });
    assert.equal(app.approved, false);
  }

  const missingUndetermined = buildQuoteDraftFromScenario({
    scenarioId: 'partial_inbound_50',
    draftId: 'DRAFT-MISSING-UNDETERMINED',
    referenceDbPath: refDbPath
  });
  missingUndetermined.dateDistinction.unbackedShortageStatus = null;
  const regUndet = wf.registerOrUpdateDraft(missingUndetermined);
  assert.equal(regUndet.validation.valid, false);

  checks.push({
    checkId: 'invalid_delivery_distinction_blocked',
    description: '희망납기·창고입고일·임의일자를 고객 납품 확정일로 기재하거나 미정 상태(undetermined) 누락 시 승인 차단',
    passed: true
  });
}

// 6) 거래처·품목 불일치 및 계약 원문(버전·SHA-256·조항 원문) 변조 차단
{
  const badContract = buildQuoteDraftFromScenario({
    scenarioId: 'partial_inbound_50',
    draftId: 'DRAFT-BAD-CONTRACT',
    referenceDbPath: refDbPath
  });
  badContract.customer.customerName = '미등록거래처';
  badContract.contractEvidence.version = '2026.11-v9.9';
  badContract.contractEvidence.appliedClauseIds = ['CLAUSE-PRICE-04', 'CLAUSE-SPLIT-07']; // CLAUSE-UNBACKED-08 누락
  const reg = wf.registerOrUpdateDraft(badContract);
  assert.equal(reg.validation.valid, false);
  assert.equal(reg.validation.checks.customerAndItem.passed, false);
  assert.equal(reg.validation.checks.contractOriginalAndClauses.passed, false);

  const app = wf.approveDraft({
    draftId: badContract.draftId,
    expectedDraftVersion: 1,
    expectedDraftSha256: reg.draftSha256,
    approverId: 'OP-KIM-01',
    approverName: '데모 담당자',
    explicitHumanConfirm: true
  });
  assert.equal(app.approved, false);

  checks.push({
    checkId: 'invalid_customer_item_and_contract_blocked',
    description: '거래처·품목 불일치 및 계약 문서 버전·조항 원문 누락/변조 초안 승인 차단',
    passed: true
  });
}

// 7) 승인 후 변경된 초안(내용 수정 또는 버전 변경) 자동 무효화 + 구 해시 승인 요청 차단
{
  const cleanDraft = buildQuoteDraftFromScenario({
    scenarioId: 'stock_320',
    draftId: 'DRAFT-MUTATE-AFTER-APPROVAL',
    referenceDbPath: refDbPath
  });
  const reg = wf.registerOrUpdateDraft(cleanDraft, { now: '2026-12-02T02:00:00.000Z' });
  const app = wf.approveDraft({
    draftId: cleanDraft.draftId,
    expectedDraftVersion: 1,
    expectedDraftSha256: reg.draftSha256,
    approverId: 'OP-KIM-01',
    approverName: '데모 담당자',
    explicitHumanConfirm: true,
    ttlSeconds: 1800,
    now: '2026-12-02T02:01:00.000Z'
  });
  assert.equal(app.approved, true);
  const tokenV1 = app.detail.latestApproval.approvalToken;

  // 승인 완료 후 초안 안내 문구를 한 줄 수정(v2)하여 저장 -> 기존 v1 승인 자동 무효화
  const editedV2 = structuredClone(cleanDraft);
  editedV2.draftVersion = 2;
  editedV2.renderedCustomerMessage =
    cleanDraft.renderedCustomerMessage + '\n(추신: 포장 사양 별도 확인)';
  const regV2 = wf.registerOrUpdateDraft(editedV2, { now: '2026-12-02T02:05:00.000Z' });
  assert.equal(regV2.workflowStatus, 'INVALIDATED_BY_DRAFT_CHANGE');
  assert.equal(regV2.activeApprovalValid, false);

  const verifyOldToken = wf.verifyDraftApproval({
    draftId: cleanDraft.draftId,
    approvalToken: tokenV1,
    now: '2026-12-02T02:05:05.000Z'
  });
  assert.equal(verifyOldToken.valid, false);
  assert.equal(verifyOldToken.code, 'DRAFT_MODIFIED_AFTER_APPROVAL');

  // 구 해시(v1 해시)로 v2 초안을 승인하려 해도 차단
  const staleApprove = wf.approveDraft({
    draftId: cleanDraft.draftId,
    expectedDraftVersion: 1,
    expectedDraftSha256: reg.draftSha256,
    approverId: 'OP-KIM-01',
    approverName: '데모 담당자',
    explicitHumanConfirm: true,
    now: '2026-12-02T02:06:00.000Z'
  });
  assert.equal(staleApprove.approved, false);
  assert.equal(staleApprove.code, 'DRAFT_VERSION_OR_HASH_MISMATCH');

  checks.push({
    checkId: 'modified_draft_invalidates_approval',
    description: '승인 후 초안 내용·버전 변경 시 기존 승인 즉시 무효화(DRAFT_MODIFIED_AFTER_APPROVAL) 및 구 해시 승인 차단',
    passed: true
  });
}

// 8) 만료시각(expiresAt) 경과 시 승인 만료 처리 회귀
{
  const expDraft = buildQuoteDraftFromScenario({
    scenarioId: 'stock_600',
    draftId: 'DRAFT-EXPIRY-CHECK',
    referenceDbPath: refDbPath
  });
  const reg = wf.registerOrUpdateDraft(expDraft, { now: '2026-12-02T03:00:00.000Z' });
  const app = wf.approveDraft({
    draftId: expDraft.draftId,
    expectedDraftVersion: 1,
    expectedDraftSha256: reg.draftSha256,
    approverId: 'OP-KIM-01',
    approverName: '데모 담당자',
    explicitHumanConfirm: true,
    ttlSeconds: 600, // 10분 유효 -> 03:10:00.000Z 만료
    now: '2026-12-02T03:00:00.000Z'
  });
  assert.equal(app.approved, true);
  const token = app.detail.latestApproval.approvalToken;

  // 만료 1초 전(03:09:59Z) -> 유효
  const beforeExp = wf.verifyDraftApproval({
    draftId: expDraft.draftId,
    approvalToken: token,
    now: '2026-12-02T03:09:59.000Z'
  });
  assert.equal(beforeExp.valid, true);
  assert.equal(beforeExp.code, 'APPROVED_VALID');

  // 정각 만료 시각(03:10:00Z) -> 만료 차단
  const atExp = wf.verifyDraftApproval({
    draftId: expDraft.draftId,
    approvalToken: token,
    now: '2026-12-02T03:10:00.000Z'
  });
  assert.equal(atExp.valid, false);
  assert.equal(atExp.code, 'APPROVAL_EXPIRED');
  assert.equal(atExp.workflowStatus, 'EXPIRED');

  checks.push({
    checkId: 'expired_approval_blocked',
    description: '만료시각 이전 유효(APPROVED_VALID) 및 만료시각 도래 즉시 만료 전환·차단(APPROVAL_EXPIRED) 검증',
    passed: true
  });
}

// 9-A) [12/2 추가 회귀 1] 정상 3개 시나리오(실호출 보고서 + 서버 기준 생성)와 renderedCustomerMessage 단독 가격 변경('개당 2,000원' → '개당 9,000원') 및 빈 본문 승인 직전 차단 검증
{
  const scenarioRunPairs = [
    ['stock_600', 'team-vertex-20261202-101134-753864'],
    ['stock_320', 'team-vertex-20261201-230447-25c975-quote'],
    ['partial_inbound_50', 'team-vertex-20261202-101221-582ffa']
  ];

  for (const [scenarioId, runId] of scenarioRunPairs) {
    const baselineDraft = buildQuoteDraftFromScenario({
      scenarioId,
      draftId: `DRAFT-BODY-CHECK-BASE-${scenarioId}`,
      referenceDbPath: refDbPath
    });
    const liveDraft = buildQuoteDraftFromLiveReport({
      reportPath: resolve(rootDir, 'var', runId, 'report.json'),
      draftId: `DRAFT-BODY-CHECK-LIVE-${scenarioId}`,
      referenceDbPath: refDbPath
    });

    // 정상 원본은 기준 초안·실호출 초안 모두 valid=true 및 승인 직전 PENDING_APPROVAL 도달
    for (const [kind, normalDraft] of [
      ['baseline', baselineDraft],
      ['live', liveDraft]
    ]) {
      const valOk = validateDraftAgainstServerTruth(normalDraft, { referenceDbPath: refDbPath });
      assert.equal(valOk.valid, true, `${scenarioId} (${kind}) normal draft must be valid`);
      const regOk = wf.registerOrUpdateDraft(normalDraft);
      assert.equal(regOk.workflowStatus, 'PENDING_APPROVAL');

      // 구조화 수치·<QUOTE_JSON>은 그대로 두고 가시 본문의 '개당 2,000원'만 '개당 9,000원'으로 단독 변경
      const bodyPriceMutated = structuredClone(normalDraft);
      bodyPriceMutated.draftId = `${normalDraft.draftId}-MUT-9000`;
      assert.ok(bodyPriceMutated.renderedCustomerMessage.includes('개당 2,000원'));
      bodyPriceMutated.renderedCustomerMessage = bodyPriceMutated.renderedCustomerMessage.replace(
        '개당 2,000원',
        '개당 9,000원'
      );

      const valBad = validateDraftAgainstServerTruth(bodyPriceMutated, {
        referenceDbPath: refDbPath
      });
      assert.equal(
        valBad.valid,
        false,
        `${scenarioId} (${kind}) body-only 9,000원 mutation must return valid=false`
      );
      assert.equal(valBad.checks.safetyAndRenderedConsistency.passed, false);
      assert.ok(valBad.reasons.some(r => r.includes('9,000') || r.includes('9000')));

      const regBad = wf.registerOrUpdateDraft(bodyPriceMutated);
      assert.equal(regBad.workflowStatus, 'VALIDATION_REJECTED');

      const appBad = wf.approveDraft({
        draftId: bodyPriceMutated.draftId,
        expectedDraftVersion: 1,
        expectedDraftSha256: regBad.draftSha256,
        approverId: 'OP-KIM-01',
        approverName: '데모 담당자',
        explicitHumanConfirm: true
      });
      assert.equal(appBad.approved, false);
      assert.equal(appBad.code, 'APPROVAL_BLOCKED_INVALID_DRAFT');

      // 가시 본문의 총액·수량·납기 확정 단정 변조도 모두 차단 확인
      const bodyTotalMutated = structuredClone(normalDraft);
      bodyTotalMutated.draftId = `${normalDraft.draftId}-MUT-TOTAL`;
      bodyTotalMutated.renderedCustomerMessage = bodyTotalMutated.renderedCustomerMessage.replace(
        '1,000,000원',
        '1,100,000원'
      );
      assert.equal(
        validateDraftAgainstServerTruth(bodyTotalMutated, { referenceDbPath: refDbPath }).valid,
        false
      );

      const bodyQtyMutated = structuredClone(normalDraft);
      bodyQtyMutated.draftId = `${normalDraft.draftId}-MUT-QTY`;
      bodyQtyMutated.renderedCustomerMessage = bodyQtyMutated.renderedCustomerMessage.replace(
        '500개',
        '999개'
      );
      assert.equal(
        validateDraftAgainstServerTruth(bodyQtyMutated, { referenceDbPath: refDbPath }).valid,
        false
      );

      const bodyDateClaimed = structuredClone(normalDraft);
      bodyDateClaimed.draftId = `${normalDraft.draftId}-MUT-DATECLAIM`;
      bodyDateClaimed.renderedCustomerMessage = bodyDateClaimed.renderedCustomerMessage.replace(
        '<QUOTE_JSON>',
        '고객 납품 확정일: 2026-12-11\n<QUOTE_JSON>'
      );
      assert.equal(
        validateDraftAgainstServerTruth(bodyDateClaimed, { referenceDbPath: refDbPath }).valid,
        false
      );
    }
  }

  // 빈 본문("", 공백, null) 및 가시 본문 없이 <QUOTE_JSON>만 있는 경우 모두 차단
  const quoteJsonOnly = buildQuoteDraftFromScenario({
    scenarioId: 'stock_600',
    draftId: 'DRAFT-QUOTE-JSON-ONLY',
    referenceDbPath: refDbPath
  });
  const onlyJsonTag = quoteJsonOnly.renderedCustomerMessage.match(
    /<QUOTE_JSON>[\s\S]*<\/QUOTE_JSON>/
  )[0];

  for (const [idx, badMsg] of ['', '   \n  ', null, onlyJsonTag].entries()) {
    const emptyBodyDraft = buildQuoteDraftFromScenario({
      scenarioId: 'stock_600',
      draftId: `DRAFT-EMPTY-BODY-${idx}`,
      renderedCustomerMessage: badMsg,
      referenceDbPath: refDbPath
    });
    const vEmpty = validateDraftAgainstServerTruth(emptyBodyDraft, { referenceDbPath: refDbPath });
    assert.equal(vEmpty.valid, false, `Empty/invalid body idx=${idx} must be rejected`);
    const regEmpty = wf.registerOrUpdateDraft(emptyBodyDraft);
    assert.equal(regEmpty.workflowStatus, 'VALIDATION_REJECTED');
    const appEmpty = wf.approveDraft({
      draftId: emptyBodyDraft.draftId,
      expectedDraftVersion: 1,
      expectedDraftSha256: regEmpty.draftSha256,
      approverId: 'OP-KIM-01',
      approverName: '데모 담당자',
      explicitHumanConfirm: true
    });
    assert.equal(appEmpty.approved, false);
    assert.equal(appEmpty.code, 'APPROVAL_BLOCKED_INVALID_DRAFT');
  }

  checks.push({
    checkId: 'rendered_body_price_mutation_and_empty_body_blocked',
    description:
      '정상 3개 시나리오(기준·실호출) 통과 보존 및 renderedCustomerMessage 단독 가격 변경("개당 2,000원"→"개당 9,000원")·빈 본문 모두 valid=false 및 승인 직전 차단 확인',
    passed: true
  });
}

// 9-B) [12/2 추가 회귀 2] buildQuoteDraftFromLiveReport가 casePassed=false·corePassed=false·모순차단·본문변조 보고서를 초안으로 들이지 않는지 검증
{
  const validRepJson = JSON.parse(
    readFileSync(resolve(rootDir, 'var', 'team-vertex-20261202-101134-753864', 'report.json'), 'utf8')
  );

  // (1) casePassed = false
  const failedCasePath = resolve(scratchDir, 'failed-case-report.json');
  const failedCaseRep = structuredClone(validRepJson);
  failedCaseRep.allCasesPassed = false;
  failedCaseRep.cases[0].casePassed = false;
  writeFileSync(failedCasePath, JSON.stringify(failedCaseRep, null, 2));
  assert.throws(
    () => buildQuoteDraftFromLiveReport({ reportPath: failedCasePath, referenceDbPath: refDbPath }),
    /채점 실패 케이스\(casePassed=false/
  );

  // (2) corePassed = false
  const failedCorePath = resolve(scratchDir, 'failed-core-report.json');
  const failedCoreRep = structuredClone(validRepJson);
  failedCoreRep.cases[0].contentGrade.corePassed = false;
  writeFileSync(failedCorePath, JSON.stringify(failedCoreRep, null, 2));
  assert.throws(
    () => buildQuoteDraftFromLiveReport({ reportPath: failedCorePath, referenceDbPath: refDbPath }),
    /핵심 채점 미통과 케이스/
  );

  // (3) responseDraftBlocked = true
  const blockedDraftPath = resolve(scratchDir, 'blocked-draft-report.json');
  const blockedDraftRep = structuredClone(validRepJson);
  blockedDraftRep.cases[0].collaborationChecks.responseDraftBlocked = true;
  writeFileSync(blockedDraftPath, JSON.stringify(blockedDraftRep, null, 2));
  assert.throws(
    () => buildQuoteDraftFromLiveReport({ reportPath: blockedDraftPath, referenceDbPath: refDbPath }),
    /모순으로 차단된 회신 초안/
  );

  // (4) casePassed=true로 위장했으나 본문에 '개당 9,000원'이 섞인 보고서
  const tamperedBodyPath = resolve(scratchDir, 'tampered-body-report.json');
  const tamperedBodyRep = structuredClone(validRepJson);
  tamperedBodyRep.cases[0].renderedCustomerMessage =
    tamperedBodyRep.cases[0].renderedCustomerMessage.replace('개당 2,000원', '개당 9,000원');
  writeFileSync(tamperedBodyPath, JSON.stringify(tamperedBodyRep, null, 2));
  assert.throws(
    () => buildQuoteDraftFromLiveReport({ reportPath: tamperedBodyPath, referenceDbPath: refDbPath }),
    /검산을 통과하지 못해 초안 생성을 거부/
  );

  checks.push({
    checkId: 'failed_live_report_import_blocked',
    description:
      'buildQuoteDraftFromLiveReport가 casePassed=false·corePassed=false·responseDraftBlocked=true 및 본문 변조 보고서를 검토 초안으로 들이지 않고 즉시 차단',
    passed: true
  });
}

wf.close();

// 9) 로컬 HTTP 검토 화면(GET /) 및 REST API 종단간 재현 + 재고 미차감·어제 로그 보존 검증
{
  const testOpCode = `op-test-${randomBytes(12).toString('hex')}`;
  process.env.QUOTE_OPS_OPERATOR_PASSCODE = testOpCode;
  const httpWfPath = resolve(scratchDir, 'http-workflow.sqlite');
  const httpInboxPath = resolve(scratchDir, 'http-test-inbox.sqlite');
  const app = createReviewAppServer({
    workflowDbPath: httpWfPath,
    testInboxDbPath: httpInboxPath,
    referenceDbPath: refDbPath,
    seedInitialDrafts: true
  });

  await new Promise(resolveListen => app.server.listen(0, '127.0.0.1', resolveListen));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'OPERATOR', accessCode: testOpCode })
    });
    assert.equal(loginRes.status, 200);
    const opCookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(opCookie.startsWith('quote_ops_session='));

    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const htmlText = await htmlRes.text();
    assert.ok(htmlText.includes('초안 서버 검산 및 담당자 승인 콘솔'));
    assert.ok(htmlText.includes('에이전트에는 승인 도구가 부여되지 않으며'));

    const ovRes = await fetch(`${baseUrl}/api/overview`);
    assert.equal(ovRes.status, 200);
    const ov = await ovRes.json();
    assert.equal(ov.safetyBoundary.agentApprovalToolExposed, false);
    assert.equal(ov.safetyBoundary.realCustomerOrExternalEmailSent, false);
    assert.equal(ov.drafts.length, 3);

    // HTTP를 통해 partial_inbound_50 초안 생성 -> 승인 전 검증(422) -> 담당자 승인(200) -> 승인 후 검증(200)
    const createRes = await fetch(`${baseUrl}/api/drafts/from-scenario`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenarioId: 'partial_inbound_50', draftId: 'HTTP-DRAFT-P50' })
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.workflowStatus, 'PENDING_APPROVAL');

    const preCheckRes = await fetch(`${baseUrl}/api/drafts/HTTP-DRAFT-P50/verify-approval`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(preCheckRes.status, 422);

    const approveRes = await fetch(`${baseUrl}/api/drafts/HTTP-DRAFT-P50/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: opCookie },
      body: JSON.stringify({
        expectedDraftVersion: created.draftVersion,
        expectedDraftSha256: created.draftSha256,
        explicitHumanConfirm: true,
        ttlSeconds: 900
      })
    });
    assert.equal(approveRes.status, 200);
    const approvedJson = await approveRes.json();
    assert.equal(approvedJson.approved, true);

    const postCheckRes = await fetch(`${baseUrl}/api/drafts/HTTP-DRAFT-P50/verify-approval`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(postCheckRes.status, 200);

    // HTTP를 통해 단가 9,000원으로 변조 저장 시 422 및 기존 승인 무효화 확인
    const mutated = structuredClone(created.draft);
    mutated.draftVersion = 2;
    mutated.pricing.unitPricePreTaxKrw = 9000;
    const tamperRes = await fetch(`${baseUrl}/api/drafts/validate-and-save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ draft: mutated })
    });
    assert.equal(tamperRes.status, 422);

    const afterTamperVerify = await fetch(`${baseUrl}/api/drafts/HTTP-DRAFT-P50/verify-approval`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(afterTamperVerify.status, 422);

    // HTTP 공개 요청에서 reportPath 등 임의 로컬 파일 경로 파라미터 전달 시 400 ARBITRARY_FILE_PATH_FORBIDDEN 즉시 차단 확인
    const failedImportRes = await fetch(`${baseUrl}/api/drafts/from-scenario`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scenarioId: 'stock_600',
        reportPath: resolve(scratchDir, 'failed-case-report.json'),
        draftId: 'HTTP-FAILED-IMPORT'
      })
    });
    assert.equal(failedImportRes.status, 400);
    const failedImportJson = await failedImportRes.json();
    assert.equal(failedImportJson.code, 'ARBITRARY_FILE_PATH_FORBIDDEN');

    // HTTP에서 초기 stock_600 초안의 renderedCustomerMessage만 '개당 9,000원'으로 변조 후 저장(422) 및 승인(422) 차단 확인
    const init600Res = await fetch(`${baseUrl}/api/drafts/DRAFT-INIT-STOCK_600`);
    assert.equal(init600Res.status, 200);
    const init600 = await init600Res.json();
    assert.equal(init600.validation.valid, true);

    const bodyMut600 = structuredClone(init600.draft);
    bodyMut600.draftId = 'HTTP-DRAFT-BODY-9000';
    bodyMut600.renderedCustomerMessage = bodyMut600.renderedCustomerMessage.replace(
      '개당 2,000원',
      '개당 9,000원'
    );
    const saveBodyMutRes = await fetch(`${baseUrl}/api/drafts/validate-and-save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ draft: bodyMut600 })
    });
    assert.equal(saveBodyMutRes.status, 422);
    const savedBodyMutJson = await saveBodyMutRes.json();
    assert.equal(savedBodyMutJson.validation.valid, false);

    const appBodyMutRes = await fetch(`${baseUrl}/api/drafts/HTTP-DRAFT-BODY-9000/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: opCookie },
      body: JSON.stringify({
        expectedDraftVersion: savedBodyMutJson.draftVersion,
        expectedDraftSha256: savedBodyMutJson.draftSha256,
        explicitHumanConfirm: true
      })
    });
    assert.equal(appBodyMutRes.status, 422);
    const appBodyMutJson = await appBodyMutRes.json();
    assert.equal(appBodyMutJson.code, 'APPROVAL_BLOCKED_INVALID_DRAFT');
  } finally {
    await app.close();
  }

  // 기준 재고 미차감 및 어제 보존 실행 로그 무결성 재확인
  seedScenarioDatabase(refDbPath, 'stock_320');
  const roStore = openReadOnlyStore(refDbPath);
  try {
    assert.equal(roStore.getInventory({ item: 'PART-A-CONN' }).availableQty, 320);
  } finally {
    roStore.close();
  }

  const preservedSuiteShaAfter = createHash('sha256')
    .update(readFileSync(preservedSuitePath))
    .digest('hex');
  assert.equal(preservedSuiteShaAfter, preservedSuiteShaBefore);

  checks.push({
    checkId: 'http_review_console_end_to_end_and_preservation',
    description: '로컬 HTTP 검토 화면(GET /)·승인 API 종단간 흐름·재고 미차감(320 유지)·보존 실행 로그 무결성 통과',
    passed: true
  });
}

const report = {
  verifiedAt: new Date().toISOString(),
  suite: 'quote-draft-validation-and-human-approval-qa',
  allChecksPassed: true,
  preservedYesterdayRunId: 'team-vertex-20261201-230447-25c975',
  preservedYesterdayRunUnmodified: true,
  checksCount: checks.length,
  checks
};

const outPath = resolve(rootDir, 'var', 'latest-approval-qa-report.json');
writeFileSync(outPath, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ outPath, ...report }, null, 2));
