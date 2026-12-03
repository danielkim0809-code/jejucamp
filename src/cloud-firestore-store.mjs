import { createHash, randomUUID } from 'node:crypto';
import { Firestore } from '@google-cloud/firestore';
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
import {
  buildQuoteDraftFromScenario,
  computeCanonicalDraftHash,
  resolveApprovalHmacKey,
  signApprovalPayload,
  validateDraftAgainstServerTruth
} from './approval-workflow.mjs';

function toIso(nowInput) {
  if (!nowInput) return new Date().toISOString();
  return nowInput instanceof Date ? nowInput.toISOString() : new Date(nowInput).toISOString();
}

function sha256Hex(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function resolvePolicyFromValidationOrDraft(validation, draft) {
  if (validation?.approvalPolicy) return validation.approvalPolicy;
  const fallbackTotal = Number(draft?.pricing?.totalSupplyAmountPreTaxKrw ?? 0);
  if (fallbackTotal > 0) {
    return evaluateApprovalRequirementFromVerifiedAmount(fallbackTotal);
  }
  return null;
}

function evaluateEffectiveStatusFromDoc(docData, nowIso) {
  const draft = JSON.parse(docData.draftJson);
  const currentHash = computeCanonicalDraftHash(draft);
  const validation = JSON.parse(docData.validationJson);
  const approval = docData.latestApproval || null;
  const ceoDecision = docData.latestCeoDecision || null;

  if (!validation.valid) {
    return { effectiveStatus: 'VALIDATION_REJECTED', activeApprovalValid: false };
  }
  if (!approval) {
    return { effectiveStatus: 'PENDING_APPROVAL', activeApprovalValid: false };
  }
  if (
    approval.approvedDraftVersion !== draft.draftVersion ||
    approval.approvedDraftSha256 !== currentHash ||
    approval.invalidatedReason
  ) {
    return { effectiveStatus: 'INVALIDATED_BY_DRAFT_CHANGE', activeApprovalValid: false };
  }
  if (Date.parse(nowIso) >= Date.parse(approval.expiresAt)) {
    return { effectiveStatus: 'EXPIRED', activeApprovalValid: false };
  }

  const policy = resolvePolicyFromValidationOrDraft(validation, draft);
  if (!policy?.requiresCeoApproval) {
    return { effectiveStatus: 'APPROVED', activeApprovalValid: true };
  }

  if (
    !ceoDecision ||
    ceoDecision.approvedDraftVersion !== draft.draftVersion ||
    ceoDecision.approvedDraftSha256 !== currentHash
  ) {
    return { effectiveStatus: 'PENDING_CEO_APPROVAL', activeApprovalValid: false };
  }
  if (ceoDecision.invalidatedReason) {
    return { effectiveStatus: 'INVALIDATED_BY_DRAFT_CHANGE', activeApprovalValid: false };
  }
  if (ceoDecision.decision === 'REJECTED') {
    return { effectiveStatus: 'REJECTED_BY_CEO', activeApprovalValid: false };
  }
  if (ceoDecision.expiresAt && Date.parse(nowIso) >= Date.parse(ceoDecision.expiresAt)) {
    return { effectiveStatus: 'EXPIRED', activeApprovalValid: false };
  }
  return { effectiveStatus: 'APPROVED', activeApprovalValid: true };
}

function formatReceiptDoc(docData) {
  if (!docData) return null;
  const snapshot = JSON.parse(docData.approvedDraftJson);
  return {
    receiptSeq: docData.receiptSeq,
    receiptNumber: docData.receiptNumber,
    idempotencyKey: docData.idempotencyKey,
    receivedAt: docData.receivedAt,
    draftId: docData.draftId,
    approvedDraftVersion: docData.approvedDraftVersion,
    approvedDraftSha256: docData.approvedDraftSha256,
    scenarioId: docData.scenarioId,
    sourceRunId: docData.sourceRunId,
    approvalBinding: {
      approvalId: docData.approvalId,
      approvalToken: docData.approvalToken,
      approverId: docData.approverId,
      approverName: docData.approverName,
      approvedAt: docData.approvedAt,
      expiresAt: docData.approvalExpiresAt
    },
    customer: snapshot.customer,
    item: snapshot.item,
    inquiry: snapshot.inquiry,
    quantityBreakdown: snapshot.quantityBreakdown,
    pricing: snapshot.pricing,
    dateDistinction: snapshot.dateDistinction,
    contractEvidence: snapshot.contractEvidence,
    renderedCustomerMessage: docData.renderedCustomerMessage,
    renderedMessageSha256: docData.renderedMessageSha256,
    approvedDraftSnapshot: snapshot,
    safetyFlags: {
      isSynthetic: true,
      externalEmailSent: false,
      externalCompanyApiCalled: false,
      inventoryDeducted: false
    }
  };
}

function formatReceiptSummaryDoc(docData) {
  return {
    receiptSeq: docData.receiptSeq,
    receiptNumber: docData.receiptNumber,
    receivedAt: docData.receivedAt,
    draftId: docData.draftId,
    approvedDraftVersion: docData.approvedDraftVersion,
    approvedDraftSha256: docData.approvedDraftSha256,
    approvalId: docData.approvalId,
    approverId: docData.approverId,
    approverName: docData.approverName,
    scenarioId: docData.scenarioId,
    sourceRunId: docData.sourceRunId,
    customerId: docData.customerId,
    customerLabel: docData.customerLabel,
    itemCode: docData.itemCode,
    itemName: docData.itemName,
    requestedQty: docData.requestedQty,
    unitPricePreTaxKrw: docData.unitPricePreTaxKrw,
    totalSupplyAmountPreTaxKrw: docData.totalSupplyAmountPreTaxKrw,
    renderedMessageSha256: docData.renderedMessageSha256
  };
}

/**
 * Cloud Run 인스턴스 교체·스케일투제로 이후에도 유지되는 Cloud Firestore 영속 저장소.
 * - 로컬 SQLite 파일을 일절 생성·사용하지 않는다.
 * - 직급별 결재(<=100만원 담당자 전결 / >100만원 담당자 검토 후 대표 승인 요청함 승인·반려),
 *   사내 견적대장(QT-...), 미확보 잔량 생산 가계획(MP-...), 테스트 수신함(RCPT-...)을
 *   단일 Firestore ACID 트랜잭션으로 원자적 처리하여 중복·고아 레코드를 원천 방지한다.
 */
export function openFirestoreQuoteOpsStores({
  projectId = process.env.GOOGLE_CLOUD_PROJECT,
  databaseId = process.env.QUOTE_OPS_FIRESTORE_DATABASE_ID || 'quote-ops-db',
  namespacePrefix = process.env.QUOTE_OPS_COLLECTION_PREFIX || 'quote_ops',
  referenceDbPath = null
} = {}) {
  resolveApprovalHmacKey();

  const firestore = new Firestore({
    projectId,
    databaseId,
    ignoreUndefinedProperties: true
  });

  const draftsCol = firestore.collection(`${namespacePrefix}_drafts`);
  const auditsCol = firestore.collection(`${namespacePrefix}_audit_logs`);
  const ceoRequestsCol = firestore.collection(`${namespacePrefix}_ceo_requests`);
  const erpBindingsCol = firestore.collection(`${namespacePrefix}_erp_bindings`);
  const quoteLedgerCol = firestore.collection(`${namespacePrefix}_quote_ledger`);
  const productionPlansCol = firestore.collection(`${namespacePrefix}_production_plans`);
  const capacityLocksCol = firestore.collection(`${namespacePrefix}_capacity_locks`);
  const securityAuditsCol = firestore.collection(`${namespacePrefix}_security_audits`);
  const inboxBindingsCol = firestore.collection(`${namespacePrefix}_inbox_bindings`);
  const inboxReceiptsCol = firestore.collection(`${namespacePrefix}_inbox_receipts`);
  const inboxAttemptsCol = firestore.collection(`${namespacePrefix}_inbox_attempts`);
  const countersCol = firestore.collection(`${namespacePrefix}_counters`);
  const agentRunsCol = firestore.collection(`${namespacePrefix}_agent_runs`);
  const inquiriesCol = firestore.collection(`${namespacePrefix}_inquiries`);
  const docBindingsCol = firestore.collection(`${namespacePrefix}_doc_bindings`);
  const docIntakesCol = firestore.collection(`${namespacePrefix}_doc_intakes`);
  const poReviewsCol = firestore.collection(`${namespacePrefix}_po_reviews`);
  const partnershipReviewsCol = firestore.collection(`${namespacePrefix}_partnership_reviews`);

  async function resolveServerInquiryForDraftAsync(draftObj, tx = null) {
    const inqId = draftObj?.inquiry?.inquiryId || null;
    if (!inqId || isFixedFixtureInquiryId(inqId)) {
      return undefined;
    }
    const ref = inquiriesCol.doc(String(inqId));
    const snap = tx ? await tx.get(ref) : await ref.get();
    return snap.exists ? snap.data() : null;
  }

  async function appendAuditLog(draftId, eventType, eventAt, detail) {
    const cleanDetail = redactSecretsForPublicOutput(detail || {});
    const logId = `${eventAt.replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
    await auditsCol.doc(logId).set({
      logId,
      draftId,
      eventType,
      eventAt,
      detailJson: JSON.stringify(cleanDetail)
    });
  }

  async function appendSecurityAuditEvent({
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
    const docObj = {
      auditId,
      eventAt: atIso,
      category: String(category),
      severity: String(severity),
      outcome: String(outcome),
      eventType: String(eventType),
      actorUserId: actorUserId ? String(actorUserId) : null,
      actorRole: actorRole ? String(actorRole) : null,
      draftId: draftId ? String(draftId) : null,
      detail: cleanDetail
    };
    await securityAuditsCol.doc(auditId).set(docObj);
    return docObj;
  }

  const workflowStore = {
    storageBackend: 'cloud_firestore',
    projectId,
    databaseId,

    async registerOrUpdateDraft(rawDraft, { now = null } = {}) {
      const nowIso = toIso(now);
      const draftCopy = structuredClone(rawDraft);
      const serverInquiryRecord = await resolveServerInquiryForDraftAsync(draftCopy);
      const validation = validateDraftAgainstServerTruth(draftCopy, {
        referenceDbPath,
        serverInquiryRecord
      });
      draftCopy.draftSha256 = validation.draftSha256;

      const draftRef = draftsCol.doc(draftCopy.draftId);
      let mutatedPostApproval = false;
      await firestore.runTransaction(async tx => {
        const existingSnap = await tx.get(draftRef);
        const existingData = existingSnap.exists ? existingSnap.data() : null;
        const prevApproval = existingData?.latestApproval || null;
        const prevCeoDecision = existingData?.latestCeoDecision || null;
        const prevCeoReqId = existingData?.latestCeoRequestId || null;
        const prevCeoReqSnap = prevCeoReqId
          ? await tx.get(ceoRequestsCol.doc(prevCeoReqId))
          : null;

        let nextStatus = validation.valid ? 'PENDING_APPROVAL' : 'VALIDATION_REJECTED';
        const nextApproval = prevApproval ? structuredClone(prevApproval) : null;
        const nextCeoDecision = prevCeoDecision ? structuredClone(prevCeoDecision) : null;

        if (
          nextApproval &&
          (nextApproval.approvedDraftSha256 !== draftCopy.draftSha256 ||
            nextApproval.approvedDraftVersion !== draftCopy.draftVersion)
        ) {
          mutatedPostApproval = true;
          nextApproval.invalidatedReason = 'DRAFT_MODIFIED_AFTER_APPROVAL';
          if (nextCeoDecision) {
            nextCeoDecision.invalidatedReason = 'DRAFT_MODIFIED_AFTER_APPROVAL';
          }
          if (prevCeoReqSnap?.exists && prevCeoReqSnap.data()?.status === 'PENDING_CEO_DECISION') {
            tx.update(ceoRequestsCol.doc(prevCeoReqId), {
              status: 'INVALIDATED_BY_DRAFT_CHANGE',
              invalidatedReason: 'DRAFT_MODIFIED_AFTER_APPROVAL',
              updatedAt: nowIso
            });
          }
          nextStatus = validation.valid ? 'INVALIDATED_BY_DRAFT_CHANGE' : 'VALIDATION_REJECTED';
        }

        tx.set(draftRef, {
          draftId: draftCopy.draftId,
          draftVersion: draftCopy.draftVersion,
          scenarioId: draftCopy.scenarioId,
          sourceRunId: draftCopy.sourceRunId || null,
          draftJson: JSON.stringify(draftCopy),
          draftSha256: draftCopy.draftSha256,
          validationValid: validation.valid,
          validationJson: JSON.stringify(validation),
          workflowStatus: nextStatus,
          latestApproval: nextApproval,
          latestCeoDecision: nextCeoDecision,
          latestCeoRequestId: prevCeoReqId,
          latestErpExecution: existingData?.latestErpExecution || null,
          createdAt: existingData?.createdAt || nowIso,
          updatedAt: nowIso
        });
      });

      if (mutatedPostApproval) {
        await appendSecurityAuditEvent({
          eventAt: nowIso,
          category: 'SECURITY_GUARD',
          severity: 'WARN',
          outcome: 'BLOCKED',
          eventType: 'DRAFT_MODIFIED_INVALIDATED_APPROVALS',
          draftId: draftCopy.draftId,
          detail: {
            newDraftVersion: draftCopy.draftVersion,
            validationPassed: validation.valid
          }
        });
      }

      await appendAuditLog(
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

    async seedInitialDraftIfAbsent(rawDraft, { now = null } = {}) {
      const nowIso = toIso(now);
      const draftCopy = structuredClone(rawDraft);
      const validation = validateDraftAgainstServerTruth(draftCopy, { referenceDbPath });
      draftCopy.draftSha256 = validation.draftSha256;

      const draftRef = draftsCol.doc(draftCopy.draftId);
      await firestore.runTransaction(async tx => {
        const snap = await tx.get(draftRef);
        if (snap.exists) return;
        tx.create(draftRef, {
          draftId: draftCopy.draftId,
          draftVersion: draftCopy.draftVersion,
          scenarioId: draftCopy.scenarioId,
          sourceRunId: draftCopy.sourceRunId || null,
          draftJson: JSON.stringify(draftCopy),
          draftSha256: draftCopy.draftSha256,
          validationValid: validation.valid,
          validationJson: JSON.stringify(validation),
          workflowStatus: validation.valid ? 'PENDING_APPROVAL' : 'VALIDATION_REJECTED',
          latestApproval: null,
          latestCeoDecision: null,
          latestCeoRequestId: null,
          latestErpExecution: null,
          createdAt: nowIso,
          updatedAt: nowIso
        });
      });
    },

    async approveDraft({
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
      if (approverRole && approverRole !== 'OPERATOR') {
        await appendSecurityAuditEvent({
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

      const draftRef = draftsCol.doc(draftId);
      const txOutcome = await firestore.runTransaction(async tx => {
        const snap = await tx.get(draftRef);
        if (!snap.exists) {
          return {
            approved: false,
            code: 'DRAFT_NOT_FOUND',
            reasons: [`초안을 찾을 수 없습니다: ${draftId}`]
          };
        }

        const docData = snap.data();
        const storedDraft = JSON.parse(docData.draftJson);
        const serverInquiryRecord = await resolveServerInquiryForDraftAsync(storedDraft, tx);
        const liveValidation = validateDraftAgainstServerTruth(storedDraft, {
          referenceDbPath,
          serverInquiryRecord
        });

        if (!liveValidation.valid) {
          tx.update(draftRef, {
            workflowStatus: 'VALIDATION_REJECTED',
            updatedAt: nowIso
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
        const effectiveRole = approverRole || null;

        const approvalId = `APPR-${Date.now()}-${randomUUID().slice(0, 8)}`;
        const expiresAt = new Date(Date.parse(nowIso) + Math.round(ttlSeconds * 1000)).toISOString();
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
        const approvalObj = {
          approvalId,
          draftId,
          approvedDraftVersion: storedDraft.draftVersion,
          approvedDraftSha256: liveValidation.draftSha256,
          approverId: approverId.trim(),
          approverName: approverName.trim(),
          approverRole: effectiveRole,
          authenticatedSessionId,
          approvalStage,
          approvalNote,
          approvedAt: nowIso,
          expiresAt,
          approvalToken,
          tokenHmacSha256,
          invalidatedReason: null
        };

        if (requiresCeo) {
          const requestId = `CEO-REQ-${Date.now()}-${randomUUID().slice(0, 6).toUpperCase()}`;
          const ceoRequestObj = {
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
          tx.set(ceoRequestsCol.doc(requestId), ceoRequestObj);
          tx.update(draftRef, {
            validationJson: JSON.stringify(liveValidation),
            workflowStatus: 'PENDING_CEO_APPROVAL',
            latestApproval: approvalObj,
            latestCeoDecision: null,
            latestCeoRequestId: requestId,
            updatedAt: nowIso
          });
          return {
            approved: false,
            finalApproved: false,
            escalatedToCeo: true,
            code: 'PENDING_CEO_APPROVAL',
            approvalObj,
            ceoRequest: ceoRequestObj,
            policy
          };
        }

        tx.update(draftRef, {
          validationJson: JSON.stringify(liveValidation),
          workflowStatus: 'APPROVED',
          latestApproval: approvalObj,
          updatedAt: nowIso
        });

        return {
          approved: true,
          finalApproved: true,
          escalatedToCeo: false,
          code: 'APPROVED',
          approvalObj,
          policy
        };
      });

      if (!txOutcome.approved && !txOutcome.escalatedToCeo) {
        if (txOutcome.code === 'APPROVAL_BLOCKED_INVALID_DRAFT') {
          await appendSecurityAuditEvent({
            eventAt: nowIso,
            category: 'APPROVAL',
            severity: 'WARN',
            outcome: 'BLOCKED',
            eventType: 'APPROVAL_BLOCKED_INVALID_DRAFT',
            actorUserId: approverId,
            actorRole: 'OPERATOR',
            draftId,
            detail: { reasons: txOutcome.reasons }
          });
        }
        return txOutcome;
      }

      if (txOutcome.escalatedToCeo) {
        await appendAuditLog(draftId, 'OPERATOR_REVIEWED_AND_ESCALATED_TO_CEO', nowIso, {
          approvalId: txOutcome.approvalObj.approvalId,
          ceoRequestId: txOutcome.ceoRequest.requestId,
          approverId: txOutcome.approvalObj.approverId,
          approverName: txOutcome.approvalObj.approverName,
          serverVerifiedTotalPreTaxKrw: txOutcome.policy.serverVerifiedTotalPreTaxKrw,
          operatorFinalMaxAmountPreTaxKrw: txOutcome.policy.operatorFinalMaxAmountPreTaxKrw,
          approvedDraftVersion: txOutcome.approvalObj.approvedDraftVersion,
          approvedDraftSha256: txOutcome.approvalObj.approvedDraftSha256,
          expiresAt: txOutcome.approvalObj.expiresAt
        });
        await appendSecurityAuditEvent({
          eventAt: nowIso,
          category: 'APPROVAL',
          severity: 'INFO',
          outcome: 'ALLOWED',
          eventType: 'OPERATOR_ESCALATED_TO_CEO_INBOX',
          actorUserId: txOutcome.approvalObj.approverId,
          actorRole: 'OPERATOR',
          draftId,
          detail: {
            ceoRequestId: txOutcome.ceoRequest.requestId,
            serverVerifiedTotalPreTaxKrw: txOutcome.policy.serverVerifiedTotalPreTaxKrw,
            thresholdPreTaxKrw: txOutcome.policy.operatorFinalMaxAmountPreTaxKrw,
            draftVersion: txOutcome.approvalObj.approvedDraftVersion
          }
        });
        return {
          approved: false,
          finalApproved: false,
          escalatedToCeo: true,
          code: 'PENDING_CEO_APPROVAL',
          ceoRequest: txOutcome.ceoRequest,
          detail: await this.getDraftDetail(draftId, { now: nowIso })
        };
      }

      await appendAuditLog(draftId, 'HUMAN_APPROVED', nowIso, {
        approvalId: txOutcome.approvalObj.approvalId,
        approverId: txOutcome.approvalObj.approverId,
        approverName: txOutcome.approvalObj.approverName,
        approverRole: txOutcome.approvalObj.approverRole || 'OPERATOR',
        approvedDraftVersion: txOutcome.approvalObj.approvedDraftVersion,
        approvedDraftSha256: txOutcome.approvalObj.approvedDraftSha256,
        approvedAt: nowIso,
        expiresAt: txOutcome.approvalObj.expiresAt
      });
      await appendSecurityAuditEvent({
        eventAt: nowIso,
        category: 'APPROVAL',
        severity: 'INFO',
        outcome: 'ALLOWED',
        eventType: 'OPERATOR_FINAL_APPROVED',
        actorUserId: txOutcome.approvalObj.approverId,
        actorRole: 'OPERATOR',
        draftId,
        detail: {
          approvalId: txOutcome.approvalObj.approvalId,
          serverVerifiedTotalPreTaxKrw: txOutcome.policy.serverVerifiedTotalPreTaxKrw,
          thresholdPreTaxKrw: txOutcome.policy.operatorFinalMaxAmountPreTaxKrw,
          draftVersion: txOutcome.approvalObj.approvedDraftVersion
        }
      });

      return {
        approved: true,
        finalApproved: true,
        escalatedToCeo: false,
        code: 'APPROVED',
        detail: await this.getDraftDetail(draftId, { now: nowIso })
      };
    },

    async decideCeoApproval({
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

      const draftRef = draftsCol.doc(draftId);
      const txOutcome = await firestore.runTransaction(async tx => {
        const snap = await tx.get(draftRef);
        if (!snap.exists) {
          return {
            decided: false,
            approved: false,
            code: 'DRAFT_NOT_FOUND',
            reasons: [`초안을 찾을 수 없습니다: ${draftId}`]
          };
        }

        const docData = snap.data();
        const storedDraft = JSON.parse(docData.draftJson);
        const serverInquiryRecord = await resolveServerInquiryForDraftAsync(storedDraft, tx);
        const reqRef = docData.latestCeoRequestId
          ? ceoRequestsCol.doc(docData.latestCeoRequestId)
          : null;
        const reqSnap = reqRef ? await tx.get(reqRef) : null;

        const liveValidation = validateDraftAgainstServerTruth(storedDraft, {
          referenceDbPath,
          serverInquiryRecord
        });
        if (!liveValidation.valid) {
          tx.update(draftRef, {
            workflowStatus: 'VALIDATION_REJECTED',
            updatedAt: nowIso
          });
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

        const opApproval = docData.latestApproval || null;
        if (!opApproval) {
          return {
            decided: false,
            approved: false,
            code: 'OPERATOR_REVIEW_REQUIRED_FIRST',
            reasons: ['세전 1,000,000원 초과 건은 담당자(OPERATOR) 검토·상신 완료 후에만 대표 결재가 가능합니다.']
          };
        }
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
          tx.update(draftRef, { workflowStatus: 'EXPIRED', updatedAt: nowIso });
          return {
            decided: false,
            approved: false,
            code: 'APPROVAL_EXPIRED',
            reasons: ['담당자 검토·상신 유효시간이 만료되어 재상신이 필요합니다.']
          };
        }

        const decisionId = `CEO-DEC-${Date.now()}-${randomUUID().slice(0, 8)}`;
        const reqObj = reqSnap?.exists ? structuredClone(reqSnap.data()) : null;

        if (normalizedDecision === 'REJECTED') {
          const decisionObj = {
            decisionId,
            draftId,
            requestId: reqObj?.requestId || null,
            decision: 'REJECTED',
            approvedDraftVersion: storedDraft.draftVersion,
            approvedDraftSha256: liveValidation.draftSha256,
            ceoUserId: ceoUserId.trim(),
            ceoUserName: ceoUserName.trim(),
            approverRole: 'CEO',
            authenticatedSessionId,
            decisionNote: decisionNote || '대표 반려',
            decidedAt: nowIso,
            approvedAt: null,
            expiresAt: null,
            ceoApprovalToken: null,
            ceoTokenHmacSha256: null,
            invalidatedReason: null
          };
          if (reqRef && reqObj) {
            tx.set(reqRef, {
              ...reqObj,
              status: 'REJECTED',
              ceoDecision: 'REJECTED',
              ceoUserId: ceoUserId.trim(),
              ceoUserName: ceoUserName.trim(),
              ceoDecisionNote: decisionNote || '대표 반려',
              decidedAt: nowIso,
              updatedAt: nowIso
            });
          }
          tx.update(draftRef, {
            workflowStatus: 'REJECTED_BY_CEO',
            latestCeoDecision: decisionObj,
            updatedAt: nowIso
          });
          return {
            decided: true,
            approved: false,
            finalApproved: false,
            decision: 'REJECTED',
            code: 'REJECTED_BY_CEO',
            decisionObj,
            policy,
            requestId: reqObj?.requestId || null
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
        const decisionObj = {
          decisionId,
          draftId,
          requestId: reqObj?.requestId || null,
          decision: 'APPROVED',
          approvedDraftVersion: storedDraft.draftVersion,
          approvedDraftSha256: liveValidation.draftSha256,
          ceoUserId: ceoUserId.trim(),
          ceoUserName: ceoUserName.trim(),
          approverRole: 'CEO',
          authenticatedSessionId,
          decisionNote: decisionNote || '대표 최종 승인',
          decidedAt: nowIso,
          approvedAt: nowIso,
          expiresAt,
          ceoApprovalToken,
          ceoTokenHmacSha256: ceoHmac,
          invalidatedReason: null
        };
        if (reqRef && reqObj) {
          tx.set(reqRef, {
            ...reqObj,
            status: 'APPROVED',
            ceoDecision: 'APPROVED',
            ceoUserId: ceoUserId.trim(),
            ceoUserName: ceoUserName.trim(),
            ceoDecisionNote: decisionNote || '대표 최종 승인',
            decidedAt: nowIso,
            updatedAt: nowIso
          });
        }
        tx.update(draftRef, {
          workflowStatus: 'APPROVED',
          latestCeoDecision: decisionObj,
          updatedAt: nowIso
        });
        return {
          decided: true,
          approved: true,
          finalApproved: true,
          decision: 'APPROVED',
          code: 'APPROVED',
          decisionObj,
          policy,
          requestId: reqObj?.requestId || null
        };
      });

      if (!txOutcome.decided) {
        if (txOutcome.code === 'OPERATOR_REVIEW_REQUIRED_FIRST') {
          await appendSecurityAuditEvent({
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
        }
        return txOutcome;
      }

      if (txOutcome.decision === 'REJECTED') {
        await appendAuditLog(draftId, 'CEO_REJECTED', nowIso, {
          decisionId: txOutcome.decisionObj.decisionId,
          ceoRequestId: txOutcome.requestId,
          ceoUserId: txOutcome.decisionObj.ceoUserId,
          ceoUserName: txOutcome.decisionObj.ceoUserName,
          decisionNote: txOutcome.decisionObj.decisionNote,
          draftVersion: txOutcome.decisionObj.approvedDraftVersion,
          draftSha256: txOutcome.decisionObj.approvedDraftSha256
        });
        await appendSecurityAuditEvent({
          eventAt: nowIso,
          category: 'CEO_DECISION',
          severity: 'WARN',
          outcome: 'ALLOWED',
          eventType: 'CEO_REJECTED_HIGH_VALUE_QUOTE',
          actorUserId: txOutcome.decisionObj.ceoUserId,
          actorRole: 'CEO',
          draftId,
          detail: {
            decisionId: txOutcome.decisionObj.decisionId,
            ceoRequestId: txOutcome.requestId,
            serverVerifiedTotalPreTaxKrw: txOutcome.policy.serverVerifiedTotalPreTaxKrw,
            decisionNote: txOutcome.decisionObj.decisionNote
          }
        });
      } else {
        await appendAuditLog(draftId, 'CEO_FINAL_APPROVED', nowIso, {
          decisionId: txOutcome.decisionObj.decisionId,
          ceoRequestId: txOutcome.requestId,
          ceoUserId: txOutcome.decisionObj.ceoUserId,
          ceoUserName: txOutcome.decisionObj.ceoUserName,
          approvedDraftVersion: txOutcome.decisionObj.approvedDraftVersion,
          approvedDraftSha256: txOutcome.decisionObj.approvedDraftSha256,
          approvedAt: nowIso,
          expiresAt: txOutcome.decisionObj.expiresAt
        });
        await appendSecurityAuditEvent({
          eventAt: nowIso,
          category: 'CEO_DECISION',
          severity: 'INFO',
          outcome: 'ALLOWED',
          eventType: 'CEO_FINAL_APPROVED_HIGH_VALUE_QUOTE',
          actorUserId: txOutcome.decisionObj.ceoUserId,
          actorRole: 'CEO',
          draftId,
          detail: {
            decisionId: txOutcome.decisionObj.decisionId,
            ceoRequestId: txOutcome.requestId,
            serverVerifiedTotalPreTaxKrw: txOutcome.policy.serverVerifiedTotalPreTaxKrw,
            draftVersion: txOutcome.decisionObj.approvedDraftVersion
          }
        });
      }

      return {
        decided: true,
        approved: txOutcome.approved,
        finalApproved: txOutcome.finalApproved,
        decision: txOutcome.decision,
        code: txOutcome.code,
        detail: await this.getDraftDetail(draftId, { now: nowIso })
      };
    },

    async verifyDraftApproval({ draftId, approvalToken = null, candidateDraft = null, now = null }) {
      const nowIso = toIso(now);
      const draftRef = draftsCol.doc(draftId);
      const snap = await draftRef.get();
      if (!snap.exists) {
        return {
          valid: false,
          code: 'DRAFT_NOT_FOUND',
          workflowStatus: null,
          reasons: [`초안을 찾을 수 없습니다: ${draftId}`]
        };
      }

      const docData = snap.data();
      const targetDraft = candidateDraft
        ? structuredClone(candidateDraft)
        : JSON.parse(docData.draftJson);
      const currentSha256 = computeCanonicalDraftHash(targetDraft);
      const approval = docData.latestApproval || null;
      const ceoDecision = docData.latestCeoDecision || null;
      const serverInquiryRecord = await resolveServerInquiryForDraftAsync(targetDraft);
      const recheck = validateDraftAgainstServerTruth(targetDraft, {
        referenceDbPath,
        serverInquiryRecord
      });

      if (!approval) {
        return {
          valid: false,
          code: recheck.valid ? 'UNAPPROVED_DRAFT' : 'VALIDATION_REJECTED',
          workflowStatus: recheck.valid ? 'PENDING_APPROVAL' : 'VALIDATION_REJECTED',
          reasons: recheck.valid
            ? ['아직 담당자 승인이 기록되지 않은 초안(PENDING_APPROVAL)입니다.']
            : recheck.reasons
        };
      }

      if (
        targetDraft.draftVersion !== approval.approvedDraftVersion ||
        currentSha256 !== approval.approvedDraftSha256 ||
        approval.invalidatedReason
      ) {
        await draftRef.update({
          workflowStatus: 'INVALIDATED_BY_DRAFT_CHANGE',
          'latestApproval.invalidatedReason': 'DRAFT_MODIFIED_AFTER_APPROVAL',
          updatedAt: nowIso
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

      if (Date.parse(nowIso) >= Date.parse(approval.expiresAt)) {
        await draftRef.update({
          workflowStatus: 'EXPIRED',
          updatedAt: nowIso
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
          workflowStatus: docData.workflowStatus,
          reasons: ['제시된 승인 토큰이 결속된 담당자 승인 기록과 일치하지 않습니다.']
        };
      }

      if (!recheck.valid) {
        return {
          valid: false,
          code: 'SERVER_REVALIDATION_FAILED',
          workflowStatus: 'VALIDATION_REJECTED',
          reasons: recheck.reasons
        };
      }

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
          await draftRef.update({ workflowStatus: 'EXPIRED', updatedAt: nowIso });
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

    async getDraftDetail(draftId, { now = null } = {}) {
      const nowIso = toIso(now);
      const snap = await draftsCol.doc(draftId).get();
      if (!snap.exists) return null;
      const docData = snap.data();
      const { effectiveStatus, activeApprovalValid } = evaluateEffectiveStatusFromDoc(
        docData,
        nowIso
      );
      const [auditSnaps, ceoReqSnap] = await Promise.all([
        auditsCol.where('draftId', '==', draftId).get(),
        docData.latestCeoRequestId
          ? ceoRequestsCol.doc(docData.latestCeoRequestId).get()
          : Promise.resolve(null)
      ]);
      const audits = auditSnaps.docs
        .map(d => d.data())
        .sort((a, b) => String(a.eventAt).localeCompare(String(b.eventAt)))
        .map((a, idx) => ({
          logId: idx + 1,
          eventType: a.eventType,
          eventAt: a.eventAt,
          detail: JSON.parse(a.detailJson)
        }));

      const draftObj = JSON.parse(docData.draftJson);
      const validationObj = JSON.parse(docData.validationJson);
      if (!validationObj.approvalPolicy && draftObj.pricing?.totalSupplyAmountPreTaxKrw > 0) {
        validationObj.approvalPolicy = evaluateApprovalRequirementFromVerifiedAmount(
          draftObj.pricing.totalSupplyAmountPreTaxKrw
        );
      }
      const existingPlanSnaps = draftObj.item?.itemCode
        ? await productionPlansCol.where('itemCode', '==', draftObj.item.itemCode).get()
        : { docs: [] };
      const existingPlansForPreview = existingPlanSnaps.docs.map(d => d.data());
      const tentativeProductionPreview = buildTentativeProductionPlanSpec({
        draft: draftObj,
        existingPlans: existingPlansForPreview
      });

      return {
        draftId: docData.draftId,
        draftVersion: docData.draftVersion,
        scenarioId: docData.scenarioId,
        sourceRunId: docData.sourceRunId,
        draftSha256: docData.draftSha256,
        workflowStatus: effectiveStatus,
        activeApprovalValid,
        validation: validationObj,
        approvalPolicy: validationObj.approvalPolicy || null,
        tentativeProductionPreview,
        draft: draftObj,
        latestApproval: docData.latestApproval || null,
        latestCeoDecision: docData.latestCeoDecision || null,
        latestCeoRequest: ceoReqSnap?.exists ? ceoReqSnap.data() : null,
        latestErpExecution: docData.latestErpExecution || null,
        auditLogs: audits,
        createdAt: docData.createdAt,
        updatedAt: docData.updatedAt
      };
    },

    async listDraftSummaries({ now = null } = {}) {
      const nowIso = toIso(now);
      const snaps = await draftsCol.get();
      return snaps.docs
        .map(d => d.data())
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
        .map(r => {
          const { effectiveStatus, activeApprovalValid } = evaluateEffectiveStatusFromDoc(r, nowIso);
          const draft = JSON.parse(r.draftJson);
          const validation = JSON.parse(r.validationJson);
          const policy = resolvePolicyFromValidationOrDraft(validation, draft);
          return {
            draftId: r.draftId,
            draftVersion: r.draftVersion,
            scenarioId: r.scenarioId,
            sourceRunId: r.sourceRunId,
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
            draftSha256: r.draftSha256,
            workflowStatus: effectiveStatus,
            activeApprovalValid,
            latestQuoteNumber: r.latestErpExecution?.quoteNumber || null,
            latestPlanNumber: r.latestErpExecution?.planNumber || null,
            expiresAt: r.latestCeoDecision?.expiresAt || r.latestApproval?.expiresAt || null,
            updatedAt: r.updatedAt
          };
        });
    },

    async listCeoApprovalRequests({ status = null, limit = 30 } = {}) {
      const snaps = await ceoRequestsCol.get();
      let items = snaps.docs
        .map(d => d.data())
        .sort((a, b) => String(b.requestedAt || b.updatedAt).localeCompare(String(a.requestedAt || a.updatedAt)));
      if (status) items = items.filter(i => i.status === status);
      return items.slice(0, limit);
    },

    async getCeoApprovalRequest(requestId) {
      if (typeof requestId !== 'string' || !requestId.trim()) return null;
      const snap = await ceoRequestsCol.doc(requestId.trim()).get();
      return snap.exists ? snap.data() : null;
    },

    async getQuoteByNumber(quoteNumber) {
      if (typeof quoteNumber !== 'string' || !quoteNumber.trim()) return null;
      const snap = await quoteLedgerCol.doc(quoteNumber.trim()).get();
      return snap.exists ? snap.data() : null;
    },

    async listQuoteLedgerEntries({
      quoteNumber = null,
      itemCode = null,
      status = null,
      limit = 50
    } = {}) {
      const snaps = await quoteLedgerCol.get();
      let items = snaps.docs
        .map(d => d.data())
        .sort((a, b) => Number(b.quoteSeq || 0) - Number(a.quoteSeq || 0));
      if (quoteNumber) {
        const q = String(quoteNumber).trim().toUpperCase();
        items = items.filter(i => String(i.quoteNumber || '').toUpperCase().includes(q));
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
      if (status) items = items.filter(i => i.quoteStatus === status);
      return items.slice(0, limit);
    },

    async getProductionPlanByNumber(planNumber) {
      if (typeof planNumber !== 'string' || !planNumber.trim()) return null;
      const [snap, allSnaps] = await Promise.all([
        productionPlansCol.doc(planNumber.trim()).get(),
        productionPlansCol.get()
      ]);
      if (!snap.exists) return null;
      const allPlans = allSnaps.docs.map(d => d.data());
      const summary = summarizeWorkdayCapacityLedger({ existingPlans: allPlans });
      return annotatePlanWithCapacityHealth(snap.data(), summary);
    },

    async listProductionPlans({
      planNumber = null,
      quoteNumber = null,
      itemCode = null,
      plannedDate = null,
      status = null,
      limit = 50
    } = {}) {
      const snaps = await productionPlansCol.get();
      const allPlans = snaps.docs.map(d => d.data());
      const summary = summarizeWorkdayCapacityLedger({ existingPlans: allPlans });
      let items = allPlans
        .sort((a, b) => Number(b.planSeq || 0) - Number(a.planSeq || 0))
        .map(p => annotatePlanWithCapacityHealth(p, summary));
      if (planNumber) {
        const p = String(planNumber).trim().toUpperCase();
        items = items.filter(i => String(i.planNumber || '').toUpperCase().includes(p));
      }
      if (quoteNumber) {
        const q = String(quoteNumber).trim().toUpperCase();
        items = items.filter(i => String(i.quoteNumber || '').toUpperCase().includes(q));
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
      return items.slice(0, limit);
    },

    async getCapacityLedgerSummary({ itemCode = null } = {}) {
      const snaps = await productionPlansCol.get();
      const allPlans = snaps.docs.map(d => d.data());
      return summarizeWorkdayCapacityLedger({
        existingPlans: allPlans,
        itemCodeFilter: itemCode
      });
    },

    async recordSecurityAuditEvent(args) {
      return appendSecurityAuditEvent(args);
    },

    async listSecurityAuditEvents({ category = null, outcome = null, limit = 50 } = {}) {
      const snaps = await securityAuditsCol.get();
      let items = snaps.docs
        .map(d => d.data())
        .sort((a, b) => String(b.eventAt).localeCompare(String(a.eventAt)));
      if (category) items = items.filter(i => i.category === category);
      if (outcome) items = items.filter(i => i.outcome === outcome);
      return items.slice(0, limit);
    },

    async saveCustomInquiry(record) {
      const copy = structuredClone(record);
      copy.updatedAt = copy.updatedAt || new Date().toISOString();
      await inquiriesCol.doc(String(copy.inquiryId)).set(copy);
      return copy;
    },

    async getCustomInquiry(inquiryId) {
      if (typeof inquiryId !== 'string' || !inquiryId.trim()) return null;
      const snap = await inquiriesCol.doc(inquiryId.trim()).get();
      return snap.exists ? snap.data() : null;
    },

    async updateCustomInquiryLinks(inquiryId, patch = {}) {
      const existing = await this.getCustomInquiry(inquiryId);
      if (!existing) return null;
      const merged = {
        ...existing,
        ...patch,
        updatedAt: new Date().toISOString()
      };
      return this.saveCustomInquiry(merged);
    },

    async listCustomInquiries({ limit = 20 } = {}) {
      const snaps = await inquiriesCol.get();
      return snaps.docs
        .map(d => d.data())
        .sort((a, b) => String(b.createdAt || b.updatedAt).localeCompare(String(a.createdAt || a.updatedAt)))
        .slice(0, limit);
    },

    async ingestBusinessDocument({
      parsedDoc,
      scenarioId = null,
      actorUserId = null,
      actorRole = null,
      processingMode = 'deterministic_server_rule',
      liveModelUsed = false,
      linkedAgentRunId = null,
      modelDecisionBundle = null,
      now = null
    }) {
      const nowIso = toIso(now);
      const fileSha256 = parsedDoc.fileSha256;
      const idempotencyKey = `doc:${fileSha256}`;
      const docBindingRef = docBindingsCol.doc(fileSha256);
      const docCounterRef = countersCol.doc('doc_intake_seq');
      const poCounterRef = countersCol.doc('po_review_seq');
      const partnerCounterRef = countersCol.doc('partnership_review_seq');

      const groundTruth = classifyAndExtractBusinessDocument(parsedDoc);
      const isLiveAdkPath = Boolean(liveModelUsed || processingMode === 'live_adk_model');
      const classification = isLiveAdkPath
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

      const poRefNo =
        !classification.majorWritesHeld && classification.taskCategory === 'PURCHASE_ORDER'
          ? String(classification.extractedFields?.referenceQuoteNumber || '').trim()
          : '';

      const txRes = await firestore.runTransaction(async tx => {
        const [bindingSnap, docCounterSnap, poCounterSnap, partnerCounterSnap, refQuoteSnap] =
          await Promise.all([
            tx.get(docBindingRef),
            tx.get(docCounterRef),
            tx.get(poCounterRef),
            tx.get(partnerCounterRef),
            poRefNo ? tx.get(quoteLedgerCol.doc(poRefNo)) : Promise.resolve(null)
          ]);

        if (bindingSnap.exists) {
          const existingReceiptNo = bindingSnap.data().intakeReceiptNumber;
          const existingDocSnap = await tx.get(docIntakesCol.doc(existingReceiptNo));
          const existingRecord = existingDocSnap.exists ? existingDocSnap.data() : null;
          let linkedPoReview = null;
          let linkedPartnershipReview = null;
          if (existingRecord?.linkedTargetType === 'PO_ORDER_REVIEW' && existingRecord.linkedTargetId) {
            const prSnap = await tx.get(poReviewsCol.doc(existingRecord.linkedTargetId));
            linkedPoReview = prSnap.exists ? prSnap.data() : null;
          }
          if (
            existingRecord?.linkedTargetType === 'PARTNERSHIP_REVIEW' &&
            existingRecord.linkedTargetId
          ) {
            const prSnap = await tx.get(partnershipReviewsCol.doc(existingRecord.linkedTargetId));
            linkedPartnershipReview = prSnap.exists ? prSnap.data() : null;
          }
          return {
            newlyCreated: false,
            createdCount: 0,
            downstreamCreatedCount: 0,
            idempotentReplay: true,
            httpStatus: 200,
            record: existingRecord,
            rfqDraftToRegister: null,
            linkedPoReview,
            linkedPartnershipReview
          };
        }

        const ymd = nowIso.slice(0, 10).replace(/-/g, '');
        const hashTag = fileSha256.slice(0, 6).toUpperCase();
        const nextIntakeSeq =
          (docCounterSnap.exists ? Number(docCounterSnap.data().seq || 0) : 0) + 1;
        const intakeReceiptNumber = `DOC-${ymd}-${String(nextIntakeSeq).padStart(4, '0')}-${hashTag}`;

        let taskCategory = classification.taskCategory;
        let taskLabelKo = classification.taskLabelKo;
        let intakeStatus = classification.intakeStatus;
        let holdReasonCode = classification.holdReasonCode || null;
        let majorWritesHeld = Boolean(classification.majorWritesHeld);
        let selectedTools = [...(classification.selectedTools || [])];
        let selectedToolReasonKo = classification.selectedToolReasonKo || '';
        let clarificationQuestions = [...(classification.clarificationQuestions || [])];
        let linkedTargetType = null;
        let linkedTargetId = null;
        let linkedSecondaryId = null;
        let downstreamCreatedCount = 0;
        let linkedPoReview = null;
        let linkedPartnershipReview = null;
        let rfqDraftToRegister = null;
        let poModelReconciliation = null;
        let summaryMetrics = {
          customerName: classification.extractedFields?.customerName || null,
          itemCode: classification.extractedFields?.itemCode || null
        };

        if (!majorWritesHeld && taskCategory === 'RFQ') {
          const rfq = classification.extractedFields || {};
          const effectiveScenario =
            rfq.customerId === 'CUST-LGINNOTEK-SYNTH'
              ? 'alt_b_relay_250'
              : scenarioId || rfq.scenarioId || 'stock_320';
          const customInqParsed = validateAndBuildCustomInquiryInput(
            {
              scenarioId: effectiveScenario,
              customerId: rfq.customerId,
              itemCode: rfq.itemCode,
              requestedQty: rfq.requestedQty,
              requestedDeliveryDate: rfq.requestedDeliveryDate
            },
            {
              customInquiryId: `INQ-DOC-${ymd}-${hashTag}`,
              now: nowIso,
              requireExplicitCustomerAndItem: true
            }
          );
          if (!customInqParsed.valid) {
            taskCategory = 'HOLD_CLARIFICATION_REQUIRED';
            taskLabelKo = '견적문의(RFQ) 거래처·계약 조합 확인 필요 보류';
            intakeStatus = 'HOLD_CONFIRMATION_REQUIRED';
            holdReasonCode = holdReasonCode || 'CUSTOMER_ITEM_CONTRACT_MISMATCH';
            majorWritesHeld = true;
            selectedTools = [];
            clarificationQuestions.push(customInqParsed.error);
          } else {
            const inquiryRecord = customInqParsed.inquiryRecord;
            const draftId = `DRAFT-DOC-${ymd}-${hashTag}`;
            inquiryRecord.latestDeterministicDraftId = draftId;
            inquiryRecord.sourceDocumentReceiptNumber = intakeReceiptNumber;
            tx.set(inquiriesCol.doc(inquiryRecord.inquiryId), inquiryRecord);

            rfqDraftToRegister = buildQuoteDraftFromScenario({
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
              generationMode: liveModelUsed ? 'live_adk_model' : 'deterministic_server_rule',
              liveModelUsed,
              referenceDbPath: null
            });
            rfqDraftToRegister.sourceDocumentReceiptNumber = intakeReceiptNumber;
            rfqDraftToRegister.sourceDocumentFormat = parsedDoc.format?.formatCode || null;

            linkedTargetType = 'QUOTE_DRAFT';
            linkedTargetId = draftId;
            linkedSecondaryId = inquiryRecord.inquiryId;
            downstreamCreatedCount = 1;
            summaryMetrics = {
              customerId: inquiryRecord.customerId,
              customerName: inquiryRecord.customerName,
              itemCode: inquiryRecord.itemCode,
              itemName: inquiryRecord.itemName,
              requestedQty: inquiryRecord.requestedQty,
              requestedDeliveryDate: inquiryRecord.requestedDeliveryDate,
              totalSupplyAmountPreTaxKrw: rfqDraftToRegister.pricing?.totalSupplyAmountPreTaxKrw,
              inboundLookupPerformed: Boolean(rfqDraftToRegister.inboundLookupPerformed)
            };
            if (!isLiveAdkPath && !rfqDraftToRegister.inboundLookupPerformed) {
              selectedTools = ['get_inventory', 'get_customer_unit_price', 'build_quote_draft_for_review'];
            }
          }
        } else if (!majorWritesHeld && taskCategory === 'PURCHASE_ORDER') {
          const poFields = classification.extractedFields || {};
          const referenceQuote = refQuoteSnap?.exists
            ? refQuoteSnap.data()
            : SYNTHETIC_REFERENCE_QUOTES[poRefNo] || null;

          if (!referenceQuote) {
            taskCategory = 'HOLD_CLARIFICATION_REQUIRED';
            taskLabelKo = '고객 발주서(PO) 참조 견적 미확인 보류';
            intakeStatus = 'HOLD_CONFIRMATION_REQUIRED';
            holdReasonCode = 'REFERENCE_QUOTE_NOT_FOUND';
            majorWritesHeld = true;
            selectedTools = [];
            clarificationQuestions.push(
              `발주서에 기재된 참조 견적번호(${poRefNo || '미기재'})가 사내 확정 견적대장에서 조회되지 않습니다. 확정된 견적번호를 확인해 주세요.`
            );
          } else if (
            poFields.customerId &&
            referenceQuote.customer?.customerId &&
            poFields.customerId !== referenceQuote.customer.customerId
          ) {
            taskCategory = 'HOLD_CLARIFICATION_REQUIRED';
            taskLabelKo = '고객 발주서(PO) 발주처-견적 거래처 불일치 보류';
            intakeStatus = 'HOLD_CONFIRMATION_REQUIRED';
            holdReasonCode = 'PO_CUSTOMER_QUOTE_MISMATCH';
            majorWritesHeld = true;
            selectedTools = [];
            clarificationQuestions.push(
              `발주처(${poFields.customerName}/${poFields.customerId})와 참조 견적 거래처(${referenceQuote.customer.customerName}/${referenceQuote.customer.customerId})가 일치하지 않아 수주 검토 등록을 보류했습니다.`
            );
          } else {
            const comparison = comparePurchaseOrderAgainstQuote({
              poFields,
              referenceQuote,
              evidenceRefs: classification.evidenceRefs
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
            const nextPoSeq =
              (poCounterSnap.exists ? Number(poCounterSnap.data().seq || 0) : 0) + 1;
            const poReviewId = `PO-REV-${ymd}-${String(nextPoSeq).padStart(4, '0')}-${hashTag}`;
            linkedPoReview = {
              poSeq: nextPoSeq,
              poReviewId,
              intakeReceiptNumber,
              isSynthetic: true,
              orderStatus: poOrderStatus,
              orderStatusLabelKo: modelConflictReview
                ? `수주 검토 필요 (모델-서버 비교 충돌/미지원 항목 감지: ${poModelReconciliation.reconciliationStatus} · 발주 확정/납기 약속 보류)`
                : comparison.differenceCount > 0
                  ? `수주 검토 대기 (참조 견적 대비 차이 ${comparison.differenceCount}건 감지 · 발주 확정/납기 약속 보류)`
                  : '수주 검토 대기 (핵심 항목 일치 · 담당자 수주 확정 대기)',
              orderConfirmed: false,
              deliveryAutoPromised: false,
              externalReplySent: false,
              modelServerReviewRequired: modelConflictReview,
              referenceQuoteNumber: referenceQuote.quoteNumber,
              customer: referenceQuote.customer,
              poDocumentFormat: parsedDoc.format?.formatCode || null,
              poFields: {
                customerName: poFields.customerName,
                itemCode: poFields.itemCode,
                itemName: poFields.itemName,
                orderedQty: poFields.orderedQty,
                orderedUnitPricePreTaxKrw: poFields.orderedUnitPricePreTaxKrw,
                poRequestedDeliveryDate: poFields.poRequestedDeliveryDate
              },
              referenceQuoteSummary: {
                quoteNumber: referenceQuote.quoteNumber,
                itemCode: referenceQuote.item?.itemCode,
                itemName: referenceQuote.item?.itemName,
                quotedQty: referenceQuote.quantityBreakdown?.requestedQty,
                unitPricePreTaxKrw: referenceQuote.pricing?.unitPricePreTaxKrw,
                totalSupplyAmountPreTaxKrw: referenceQuote.pricing?.totalSupplyAmountPreTaxKrw,
                requestedCustomerDeliveryDate:
                  referenceQuote.dateDistinction?.requestedCustomerDeliveryDate || null,
                confirmedCustomerDeliveryDate:
                  referenceQuote.dateDistinction?.confirmedCustomerDeliveryDate ?? null
              },
              comparison,
              differenceCount: comparison.differenceCount,
              differences: comparison.differences,
              modelPoReconciliation: poModelReconciliation,
              locationCoordinatesOnly: (classification.evidenceRefs || [])
                .map(e => ({ field: e.field, locationLabel: e.locationLabel }))
                .filter(e => e.locationLabel),
              createdAt: nowIso
            };
            tx.set(poCounterRef, { seq: nextPoSeq, updatedAt: nowIso });
            tx.create(poReviewsCol.doc(poReviewId), linkedPoReview);
            linkedTargetType = 'PO_ORDER_REVIEW';
            linkedTargetId = poReviewId;
            linkedSecondaryId = referenceQuote.quoteNumber;
            downstreamCreatedCount = 1;
            summaryMetrics = {
              referenceQuoteNumber: referenceQuote.quoteNumber,
              itemCode: poFields.itemCode,
              orderedQty: poFields.orderedQty,
              orderedUnitPricePreTaxKrw: poFields.orderedUnitPricePreTaxKrw,
              poRequestedDeliveryDate: poFields.poRequestedDeliveryDate,
              differenceCount: comparison.differenceCount,
              differenceFields: comparison.differences.map(d => d.field),
              orderConfirmed: false,
              modelPoReconciliationStatus: poModelReconciliation?.reconciliationStatus || null,
              modelServerReviewRequired: modelConflictReview
            };
          }
        } else if (!majorWritesHeld && taskCategory === 'PARTNERSHIP_PROPOSAL') {
          const pp = classification.extractedFields;
          const nextPartnerSeq =
            (partnerCounterSnap.exists ? Number(partnerCounterSnap.data().seq || 0) : 0) + 1;
          const partnershipReviewId = `PARTNER-REV-${ymd}-${String(nextPartnerSeq).padStart(4, '0')}-${hashTag}`;
          linkedPartnershipReview = {
            partnerSeq: nextPartnerSeq,
            partnershipReviewId,
            intakeReceiptNumber,
            isSynthetic: true,
            reviewStatus: 'PENDING_PARTNERSHIP_REVIEW',
            reviewStatusLabelKo: '협업·제휴 검토함 접수 대기 (계약·회신 자동 처리 없음)',
            contractCommitted: false,
            externalReplySent: false,
            proposingPartner: pp.partnerOrgName || pp.customerName || '가상 제안 거래처',
            partnerOrgName: pp.partnerOrgName || pp.customerName || '가상 제안 거래처',
            proposalPurpose: pp.proposalPurpose,
            consultationDeadline: pp.consultationDeadline,
            assignedRoleOrDepartment:
              pp.assignedDepartmentTask || pp.assignedRoleOrDepartment || '',
            assignedDepartmentTask:
              pp.assignedDepartmentTask || pp.assignedRoleOrDepartment || '',
            sourceDocumentFormat: parsedDoc.format?.formatCode || null,
            locationCoordinatesOnly: (classification.evidenceRefs || [])
              .map(e => ({ field: e.field, locationLabel: e.locationLabel }))
              .filter(e => e.locationLabel),
            createdAt: nowIso
          };
          tx.set(partnerCounterRef, { seq: nextPartnerSeq, updatedAt: nowIso });
          tx.create(partnershipReviewsCol.doc(partnershipReviewId), linkedPartnershipReview);
          linkedTargetType = 'PARTNERSHIP_REVIEW';
          linkedTargetId = partnershipReviewId;
          downstreamCreatedCount = 1;
          summaryMetrics = {
            proposingPartner: linkedPartnershipReview.proposingPartner,
            proposalPurpose: pp.proposalPurpose,
            consultationDeadline: pp.consultationDeadline,
            assignedRoleOrDepartment: pp.assignedRoleOrDepartment,
            contractCommitted: false
          };
        }

        const adkExecutionBinding = classification.adkExecutionBinding
          ? {
              ...classification.adkExecutionBinding,
              adkVerificationStatus:
                poModelReconciliation?.reviewRequired
                  ? 'VERIFIED_WITH_PO_CONFLICT_REVIEW_REQUIRED'
                  : classification.adkExecutionBinding.adkVerificationStatus,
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

        const record = {
          intakeSeq: nextIntakeSeq,
          intakeReceiptNumber,
          idempotencyKey,
          fileSha256,
          byteLength: parsedDoc.byteLength,
          isSynthetic: true,
          processingMode,
          decisionSource: classification.decisionSource || 'DETERMINISTIC_SERVER_RULE',
          liveModelUsed: Boolean(liveModelUsed),
          linkedAgentRunId: linkedAgentRunId || null,
          adkExecutionBinding,
          format: parsedDoc.format,
          declaredExtension: parsedDoc.declaredExtension,
          extensionMismatchDetected: Boolean(parsedDoc.extensionMismatchDetected),
          extractionStatus: parsedDoc.extractionStatus,
          extractionSubcode: parsedDoc.extractionSubcode || null,
          extractionWarningKo: parsedDoc.extractionWarningKo || null,
          alternativeInputGuidanceKo: parsedDoc.alternativeInputGuidanceKo || null,
          unextractedImageCount: parsedDoc.unextractedImageCount ?? 0,
          securityFlags: parsedDoc.securityFlags,
          taskCategory,
          taskLabelKo,
          intakeStatus,
          holdReasonCode,
          majorWritesHeld,
          autoOrderConfirmed: false,
          autoContractOrDeliveryPromised: false,
          selectedTools,
          selectedToolReasonKo,
          clarificationQuestions,
          extractedFields: classification.extractedFields || {},
          evidenceRefs: classification.evidenceRefs || [],
          extractedSegmentsPreview: (parsedDoc.segments || []).slice(0, 30).map(s => ({
            kind: s.kind,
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

        tx.set(docCounterRef, { seq: nextIntakeSeq, updatedAt: nowIso });
        tx.create(docBindingRef, {
          idempotencyKey,
          fileSha256,
          intakeReceiptNumber,
          linkedTargetType,
          linkedTargetId,
          createdAt: nowIso
        });
        tx.create(docIntakesCol.doc(intakeReceiptNumber), record);

        return {
          newlyCreated: true,
          createdCount: 1,
          downstreamCreatedCount,
          idempotentReplay: false,
          httpStatus: 201,
          record,
          rfqDraftToRegister,
          linkedPoReview,
          linkedPartnershipReview
        };
      });

      let linkedDraftDetail = null;
      if (txRes.rfqDraftToRegister) {
        linkedDraftDetail = await this.registerOrUpdateDraft(txRes.rfqDraftToRegister, {
          now: nowIso
        });
      } else if (
        txRes.record?.linkedTargetType === 'QUOTE_DRAFT' &&
        txRes.record.linkedTargetId
      ) {
        linkedDraftDetail = await this.getDraftDetail(txRes.record.linkedTargetId, { now: nowIso });
      }

      await appendSecurityAuditEvent({
        eventAt: nowIso,
        category: 'DOCUMENT_INTAKE',
        severity: txRes.record.majorWritesHeld ? 'WARN' : 'INFO',
        outcome: txRes.idempotentReplay
          ? 'IDEMPOTENT_REPLAY'
          : txRes.record.majorWritesHeld
            ? 'HELD'
            : 'ALLOWED',
        eventType: txRes.idempotentReplay
          ? 'DOCUMENT_INTAKE_IDEMPOTENT_REPLAY'
          : txRes.record.majorWritesHeld
            ? 'DOCUMENT_INTAKE_HELD'
            : 'DOCUMENT_INTAKE_COMMITTED',
        actorUserId,
        actorRole,
        draftId:
          txRes.record.linkedTargetType === 'QUOTE_DRAFT' ? txRes.record.linkedTargetId : null,
        detail: {
          intakeReceiptNumber: txRes.record.intakeReceiptNumber,
          fileSha256: txRes.record.fileSha256,
          formatCode: txRes.record.format?.formatCode || null,
          taskCategory: txRes.record.taskCategory,
          intakeStatus: txRes.record.intakeStatus,
          holdReasonCode: txRes.record.holdReasonCode,
          linkedTargetType: txRes.record.linkedTargetType,
          linkedTargetId: txRes.record.linkedTargetId,
          securityFlags: txRes.record.securityFlags,
          liveModelUsed: txRes.record.liveModelUsed
        }
      });

      return {
        newlyCreated: txRes.newlyCreated,
        createdCount: txRes.createdCount,
        downstreamCreatedCount: txRes.downstreamCreatedCount,
        idempotentReplay: txRes.idempotentReplay,
        httpStatus: txRes.httpStatus,
        intakeReceiptNumber: txRes.record.intakeReceiptNumber,
        record: txRes.record,
        linkedDraftDetail,
        linkedPoReview: txRes.linkedPoReview || null,
        linkedPartnershipReview: txRes.linkedPartnershipReview || null
      };
    },

    async getDocumentIntakeRecord(
      intakeReceiptNumber,
      { includeAuthenticatedSourceEvidence = false } = {}
    ) {
      if (typeof intakeReceiptNumber !== 'string' || !intakeReceiptNumber.trim()) return null;
      const snap = await docIntakesCol.doc(intakeReceiptNumber.trim()).get();
      if (!snap.exists) return null;
      return sanitizeDocumentIntakeRecordForOutput(snap.data(), {
        includeAuthenticatedSourceEvidence
      });
    },

    async listDocumentIntakeRecords({ taskCategory = null, formatCode = null, limit = 50 } = {}) {
      const snaps = await docIntakesCol.get();
      let items = snaps.docs
        .map(d => d.data())
        .sort((a, b) => Number(b.intakeSeq || 0) - Number(a.intakeSeq || 0))
        .map(r =>
          sanitizeDocumentIntakeRecordForOutput(r, {
            includeAuthenticatedSourceEvidence: false
          })
        );
      if (taskCategory) items = items.filter(i => i.taskCategory === taskCategory);
      if (formatCode) items = items.filter(i => i.format?.formatCode === formatCode);
      return items.slice(0, limit);
    },

    async getPoOrderReviewById(poReviewId) {
      if (typeof poReviewId !== 'string' || !poReviewId.trim()) return null;
      const snap = await poReviewsCol.doc(poReviewId.trim()).get();
      return snap.exists ? snap.data() : null;
    },

    async listPoOrderReviews({ limit = 30 } = {}) {
      const snaps = await poReviewsCol.get();
      return snaps.docs
        .map(d => d.data())
        .sort((a, b) => Number(b.poSeq || 0) - Number(a.poSeq || 0))
        .slice(0, limit);
    },

    async getPartnershipReviewById(partnershipReviewId) {
      if (typeof partnershipReviewId !== 'string' || !partnershipReviewId.trim()) return null;
      const snap = await partnershipReviewsCol.doc(partnershipReviewId.trim()).get();
      return snap.exists ? snap.data() : null;
    },

    async listPartnershipReviews({ limit = 30 } = {}) {
      const snaps = await partnershipReviewsCol.get();
      return snaps.docs
        .map(d => d.data())
        .sort((a, b) => Number(b.partnerSeq || 0) - Number(a.partnerSeq || 0))
        .slice(0, limit);
    },

    async close() {
      await firestore.terminate();
    }
  };

  const inboxStore = {
    storageBackend: 'cloud_firestore',
    projectId,
    databaseId,

    async getReceiptByNumber(receiptNumber) {
      if (typeof receiptNumber !== 'string' || !receiptNumber.trim()) {
        return null;
      }
      const snap = await inboxReceiptsCol.doc(receiptNumber.trim()).get();
      if (!snap.exists) return null;
      return formatReceiptDoc(snap.data());
    },

    async listReceiptSummaries({ draftId = null } = {}) {
      const snaps = draftId
        ? await inboxReceiptsCol.where('draftId', '==', draftId).get()
        : await inboxReceiptsCol.get();
      return snaps.docs
        .map(d => d.data())
        .sort((a, b) => Number(b.receiptSeq) - Number(a.receiptSeq))
        .map(formatReceiptSummaryDoc);
    },

    async countReceipts() {
      const agg = await inboxReceiptsCol.count().get();
      return Number(agg.data().count || 0);
    },

    async countReceiptsForDraft(draftId) {
      const agg = await inboxReceiptsCol.where('draftId', '==', draftId).count().get();
      return Number(agg.data().count || 0);
    },

    async close() {}
  };

  /**
   * 단일 Cloud Firestore ACID 트랜잭션(PESSIMISTIC) 내에서:
   * 1) 최종 승인 유효성(<=100만원 담당자 전결 / >100만원 담당자 검토 + 대표 승인 완료, 미승인·반려·변경·만료·서명·원본 재검산)을 확인하고,
   * 2) 사내 견적대장(QT-...), 미확보 잔량 생산 가계획(MP-...), 테스트 수신함(RCPT-...)을 원자적으로 동시 등재한다.
   * 3) 반복·동시 재시도 시 결정론적 바인딩 문서를 통해 중복·고아 없이 0건 생성 및 동일 번호만 반환한다.
   */
  async function commitApprovedErpAndInboxBundle({
    draftId,
    approvalToken = null,
    expectedDraftVersion = undefined,
    expectedDraftSha256 = undefined,
    candidateDraft = null,
    capacityScheduleOverride = undefined,
    actorUserId = null,
    actorRole = null,
    invokedVia = 'internal_erp_mcp',
    now = null
  }) {
    const nowIso = toIso(now);
    const draftRef = draftsCol.doc(draftId);
    const inboxCounterRef = countersCol.doc('inbox_receipt_seq');
    const quoteCounterRef = countersCol.doc('erp_quote_seq');
    const planCounterRef = countersCol.doc('erp_plan_seq');
    const attemptRef = inboxAttemptsCol.doc(
      `${nowIso.replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`
    );

    const txOutcome = await firestore.runTransaction(async tx => {
      // [READ PHASE 1] 초안 및 커스텀 문의 원본 조회 (모든 읽기 선행)
      const draftSnap = await tx.get(draftRef);
      if (!draftSnap.exists) {
        tx.create(attemptRef, {
          attemptedAt: nowIso,
          draftId: String(draftId),
          outcome: 'BLOCKED',
          createdCount: 0,
          receiptNumber: null,
          code: 'DRAFT_NOT_FOUND',
          reasons: [`초안을 찾을 수 없습니다: ${draftId}`]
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
          reasons: [`초안을 찾을 수 없습니다: ${draftId}`]
        };
      }

      const docData = draftSnap.data();
      const targetDraft = candidateDraft
        ? structuredClone(candidateDraft)
        : JSON.parse(docData.draftJson);
      const currentSha256 = computeCanonicalDraftHash(targetDraft);
      const approval = docData.latestApproval || null;
      const ceoDecision = docData.latestCeoDecision || null;
      const serverInquiryRecord = await resolveServerInquiryForDraftAsync(targetDraft, tx);

      const recheck = validateDraftAgainstServerTruth(targetDraft, {
        referenceDbPath,
        serverInquiryRecord
      });

      // (a) 미승인 차단
      if (!approval) {
        const code = recheck.valid ? 'UNAPPROVED_DRAFT' : 'VALIDATION_REJECTED';
        const reasons = recheck.valid
          ? ['아직 담당자 승인이 기록되지 않은 초안(PENDING_APPROVAL)입니다.']
          : recheck.reasons;
        tx.create(attemptRef, {
          attemptedAt: nowIso,
          draftId,
          draftVersion: targetDraft.draftVersion,
          draftSha256: currentSha256,
          outcome: 'BLOCKED',
          createdCount: 0,
          receiptNumber: null,
          code,
          reasons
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
          code,
          workflowStatus: recheck.valid ? 'PENDING_APPROVAL' : 'VALIDATION_REJECTED',
          reasons
        };
      }

      // (b) 승인 후 변경 차단
      if (
        targetDraft.draftVersion !== approval.approvedDraftVersion ||
        currentSha256 !== approval.approvedDraftSha256 ||
        approval.invalidatedReason
      ) {
        const reasons = [
          `승인 당시 결속된 초안(v${approval.approvedDraftVersion}, sha256=${approval.approvedDraftSha256.slice(0, 12)}…)과 현재 초안(v${targetDraft.draftVersion}, sha256=${currentSha256.slice(0, 12)}…)이 달라 새 발행이 차단되었습니다.`
        ];
        tx.update(draftRef, {
          workflowStatus: 'INVALIDATED_BY_DRAFT_CHANGE',
          'latestApproval.invalidatedReason': 'DRAFT_MODIFIED_AFTER_APPROVAL',
          updatedAt: nowIso
        });
        tx.create(attemptRef, {
          attemptedAt: nowIso,
          draftId,
          draftVersion: targetDraft.draftVersion,
          draftSha256: currentSha256,
          outcome: 'BLOCKED',
          createdCount: 0,
          receiptNumber: null,
          code: 'DRAFT_MODIFIED_AFTER_APPROVAL',
          reasons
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
          code: 'DRAFT_MODIFIED_AFTER_APPROVAL',
          workflowStatus: 'INVALIDATED_BY_DRAFT_CHANGE',
          reasons
        };
      }

      // (c) 담당자 승인 만료 차단
      if (Date.parse(nowIso) >= Date.parse(approval.expiresAt)) {
        const reasons = [
          `담당자 승인 유효시간이 만료되었습니다(만료시각=${approval.expiresAt}, 확인시각=${nowIso}).`
        ];
        tx.update(draftRef, {
          workflowStatus: 'EXPIRED',
          updatedAt: nowIso
        });
        tx.create(attemptRef, {
          attemptedAt: nowIso,
          draftId,
          draftVersion: targetDraft.draftVersion,
          draftSha256: currentSha256,
          outcome: 'BLOCKED',
          createdCount: 0,
          receiptNumber: null,
          code: 'APPROVAL_EXPIRED',
          reasons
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
          code: 'APPROVAL_EXPIRED',
          workflowStatus: 'EXPIRED',
          reasons
        };
      }

      // (d) 담당자 승인 토큰 및 HMAC 서명 확인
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
        const reasons = ['제시된 승인 토큰이 결속된 담당자 승인 기록과 일치하지 않습니다.'];
        tx.create(attemptRef, {
          attemptedAt: nowIso,
          draftId,
          draftVersion: targetDraft.draftVersion,
          draftSha256: currentSha256,
          outcome: 'BLOCKED',
          createdCount: 0,
          receiptNumber: null,
          code: 'INVALID_APPROVAL_TOKEN',
          reasons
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
          code: 'INVALID_APPROVAL_TOKEN',
          workflowStatus: docData.workflowStatus,
          reasons
        };
      }

      // (e) 서버 기준 실시간 재검산
      if (targetDraft.isSynthetic !== true) {
        throw new Error('합성(가상) 견적만 시연·발행할 수 있습니다.');
      }
      if (!recheck.valid) {
        tx.create(attemptRef, {
          attemptedAt: nowIso,
          draftId,
          draftVersion: targetDraft.draftVersion,
          draftSha256: currentSha256,
          outcome: 'BLOCKED',
          createdCount: 0,
          receiptNumber: null,
          code: 'SERVER_REVALIDATION_FAILED',
          reasons: recheck.reasons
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
          code: 'SERVER_REVALIDATION_FAILED',
          workflowStatus: 'VALIDATION_REJECTED',
          reasons: recheck.reasons
        };
      }

      // (f) 직급별 결재 정책 확인 (> 1,000,000원 대표 최종 승인 필수 / 대표 반려 차단)
      const policy = recheck.approvalPolicy;
      if (policy?.requiresCeoApproval) {
        if (
          !ceoDecision ||
          ceoDecision.approvedDraftVersion !== targetDraft.draftVersion ||
          ceoDecision.approvedDraftSha256 !== currentSha256
        ) {
          const reasons = [
            `서버 검산 세전 총액(${policy.serverVerifiedTotalPreTaxKrw.toLocaleString('ko-KR')}원)이 담당자 전결 한도(${policy.operatorFinalMaxAmountPreTaxKrw.toLocaleString('ko-KR')}원)를 초과하여 대표(CEO) 최종 승인 완료 전에는 사내 반영·발행할 수 없습니다.`
          ];
          tx.create(attemptRef, {
            attemptedAt: nowIso,
            draftId,
            draftVersion: targetDraft.draftVersion,
            draftSha256: currentSha256,
            outcome: 'BLOCKED',
            createdCount: 0,
            receiptNumber: null,
            code: 'CEO_APPROVAL_REQUIRED',
            reasons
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
            code: 'CEO_APPROVAL_REQUIRED',
            workflowStatus: 'PENDING_CEO_APPROVAL',
            reasons
          };
        }

        if (ceoDecision.invalidatedReason) {
          const reasons = ['대표 결재 이후 초안이 변경되어 결재가 무효화되었습니다.'];
          tx.create(attemptRef, {
            attemptedAt: nowIso,
            draftId,
            draftVersion: targetDraft.draftVersion,
            draftSha256: currentSha256,
            outcome: 'BLOCKED',
            createdCount: 0,
            receiptNumber: null,
            code: 'DRAFT_MODIFIED_AFTER_APPROVAL',
            reasons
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
            code: 'DRAFT_MODIFIED_AFTER_APPROVAL',
            workflowStatus: 'INVALIDATED_BY_DRAFT_CHANGE',
            reasons
          };
        }

        if (ceoDecision.decision === 'REJECTED') {
          const reasons = [
            `대표 결재에서 반려된 견적입니다(사유: ${ceoDecision.decisionNote || '대표 반려'}).`
          ];
          tx.create(attemptRef, {
            attemptedAt: nowIso,
            draftId,
            draftVersion: targetDraft.draftVersion,
            draftSha256: currentSha256,
            outcome: 'BLOCKED',
            createdCount: 0,
            receiptNumber: null,
            code: 'DRAFT_REJECTED_BY_CEO',
            reasons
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
            code: 'DRAFT_REJECTED_BY_CEO',
            workflowStatus: 'REJECTED_BY_CEO',
            reasons
          };
        }

        if (ceoDecision.expiresAt && Date.parse(nowIso) >= Date.parse(ceoDecision.expiresAt)) {
          const reasons = [`대표 최종 승인 유효시간이 만료되었습니다(만료시각=${ceoDecision.expiresAt}).`];
          tx.update(draftRef, { workflowStatus: 'EXPIRED', updatedAt: nowIso });
          tx.create(attemptRef, {
            attemptedAt: nowIso,
            draftId,
            draftVersion: targetDraft.draftVersion,
            draftSha256: currentSha256,
            outcome: 'BLOCKED',
            createdCount: 0,
            receiptNumber: null,
            code: 'APPROVAL_EXPIRED',
            reasons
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
            code: 'APPROVAL_EXPIRED',
            workflowStatus: 'EXPIRED',
            reasons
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
          const reasons = ['대표 승인 서명(HMAC) 무결성 검증에 실패했습니다.'];
          tx.create(attemptRef, {
            attemptedAt: nowIso,
            draftId,
            draftVersion: targetDraft.draftVersion,
            draftSha256: currentSha256,
            outcome: 'BLOCKED',
            createdCount: 0,
            receiptNumber: null,
            code: 'INVALID_CEO_APPROVAL_SIGNATURE',
            reasons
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
            code: 'INVALID_CEO_APPROVAL_SIGNATURE',
            workflowStatus: 'VALIDATION_REJECTED',
            reasons
          };
        }
      }

      // (g) 요청자 기대 버전·해시 확인
      if (
        (expectedDraftVersion !== undefined &&
          expectedDraftVersion !== null &&
          expectedDraftVersion !== targetDraft.draftVersion) ||
        (expectedDraftSha256 !== undefined &&
          expectedDraftSha256 !== null &&
          expectedDraftSha256 !== currentSha256)
      ) {
        const reasons = [
          `발행 요청 버전·해시(v${expectedDraftVersion}/${expectedDraftSha256})가 승인 결속 초안(v${targetDraft.draftVersion}/${currentSha256})과 일치하지 않습니다.`
        ];
        tx.create(attemptRef, {
          attemptedAt: nowIso,
          draftId,
          draftVersion: targetDraft.draftVersion,
          draftSha256: currentSha256,
          outcome: 'BLOCKED',
          createdCount: 0,
          receiptNumber: null,
          code: 'DRAFT_VERSION_OR_HASH_MISMATCH',
          reasons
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
          workflowStatus: 'APPROVED',
          reasons
        };
      }

      // [READ PHASE 2] 결정론적 멱등 바인딩 문서·순번 카운터·품목별 생산능력 락 및 기존 가계획 전체 동시 조회 (모든 쓰기 전 실행)
      const idempotencyKey = `${targetDraft.draftId}:v${approval.approvedDraftVersion}:${approval.approvedDraftSha256}`;
      const bindingDocId = sha256Hex(idempotencyKey);
      const inboxBindingRef = inboxBindingsCol.doc(bindingDocId);
      const erpBindingRef = erpBindingsCol.doc(bindingDocId);
      const itemCodeKey = String(targetDraft.item?.itemCode || 'UNKNOWN');
      const capacityLockRef = capacityLocksCol.doc(itemCodeKey);

      const [
        inboxBindingSnap,
        erpBindingSnap,
        inboxCounterSnap,
        quoteCounterSnap,
        planCounterSnap,
        _capacityLockSnap,
        existingItemPlansQuerySnap
      ] = await Promise.all([
        tx.get(inboxBindingRef),
        tx.get(erpBindingRef),
        tx.get(inboxCounterRef),
        tx.get(quoteCounterRef),
        tx.get(planCounterRef),
        tx.get(capacityLockRef),
        tx.get(productionPlansCol.where('itemCode', '==', itemCodeKey))
      ]);

      const existingReceiptNumber = inboxBindingSnap.exists
        ? inboxBindingSnap.data().receiptNumber
        : null;
      const existingQuoteNumber = erpBindingSnap.exists
        ? erpBindingSnap.data().quoteNumber
        : null;
      const existingPlanNumber = erpBindingSnap.exists
        ? erpBindingSnap.data().planNumber || null
        : null;

      const [existingReceiptSnap, existingQuoteSnap, existingPlanSnap] = await Promise.all([
        existingReceiptNumber
          ? tx.get(inboxReceiptsCol.doc(existingReceiptNumber))
          : Promise.resolve(null),
        existingQuoteNumber
          ? tx.get(quoteLedgerCol.doc(existingQuoteNumber))
          : Promise.resolve(null),
        existingPlanNumber
          ? tx.get(productionPlansCol.doc(existingPlanNumber))
          : Promise.resolve(null)
      ]);

      // [WRITE PHASE — Idempotent Replay]
      if (inboxBindingSnap.exists && erpBindingSnap.exists) {
        tx.create(attemptRef, {
          attemptedAt: nowIso,
          draftId,
          draftVersion: approval.approvedDraftVersion,
          draftSha256: approval.approvedDraftSha256,
          outcome: 'IDEMPOTENT_REPLAY',
          createdCount: 0,
          receiptNumber: existingReceiptNumber,
          quoteNumber: existingQuoteNumber,
          planNumber: existingPlanNumber,
          code: 'PUBLISHED_IDEMPOTENT_REPLAY'
        });

        return {
          published: true,
          newlyCreated: false,
          createdCount: 0,
          quoteCreatedCount: 0,
          planCreatedCount: 0,
          inboxCreatedCount: 0,
          recoveredFromPartialFailure: false,
          idempotentReplay: true,
          httpStatus: 200,
          code: 'PUBLISHED_IDEMPOTENT_REPLAY',
          workflowStatus: 'APPROVED',
          reasons: [],
          quoteNumber: existingQuoteNumber,
          planNumber: existingPlanNumber,
          receiptNumber: existingReceiptNumber,
          quoteRecord: existingQuoteSnap?.exists ? existingQuoteSnap.data() : null,
          productionPlanRecord: existingPlanSnap?.exists ? existingPlanSnap.data() : null,
          receipt: existingReceiptSnap?.exists
            ? formatReceiptDoc(existingReceiptSnap.data())
            : null
        };
      }

      // [WRITE PHASE — First Atomic Commit (또는 기존 수신함 레코드 보존 멱등 복구)]
      const ymd = nowIso.slice(0, 10).replace(/-/g, '');
      const hashTag = approval.approvedDraftSha256.slice(0, 6).toUpperCase();
      const snapshotCopy = structuredClone(targetDraft);
      snapshotCopy.draftSha256 = currentSha256;

      let receiptNumber = existingReceiptNumber;
      let receiptDocData = existingReceiptSnap?.exists ? existingReceiptSnap.data() : null;
      let inboxCreatedCount = 0;

      if (!inboxBindingSnap.exists) {
        const nextInboxSeq =
          (inboxCounterSnap.exists ? Number(inboxCounterSnap.data().seq || 0) : 0) + 1;
        receiptNumber = `RCPT-${ymd}-${String(nextInboxSeq).padStart(4, '0')}-${hashTag}`;
        const renderedSha256 = sha256Hex(snapshotCopy.renderedCustomerMessage);
        receiptDocData = {
          receiptSeq: nextInboxSeq,
          receiptNumber,
          idempotencyKey,
          receivedAt: nowIso,
          draftId: snapshotCopy.draftId,
          approvedDraftVersion: approval.approvedDraftVersion,
          approvedDraftSha256: approval.approvedDraftSha256,
          approvalId: approval.approvalId,
          approvalToken: approval.approvalToken,
          approverId: approval.approverId,
          approverName: approval.approverName,
          approvedAt: approval.approvedAt,
          approvalExpiresAt: approval.expiresAt,
          scenarioId: snapshotCopy.scenarioId,
          sourceRunId: snapshotCopy.sourceRunId || null,
          customerId: snapshotCopy.customer.customerId,
          customerLabel:
            snapshotCopy.customer.customerLabel || snapshotCopy.customer.customerName,
          itemCode: snapshotCopy.item.itemCode,
          itemName: snapshotCopy.item.itemName,
          requestedQty: snapshotCopy.quantityBreakdown.requestedQty,
          unitPricePreTaxKrw: snapshotCopy.pricing.unitPricePreTaxKrw,
          totalSupplyAmountPreTaxKrw: snapshotCopy.pricing.totalSupplyAmountPreTaxKrw,
          renderedCustomerMessage: snapshotCopy.renderedCustomerMessage,
          renderedMessageSha256: renderedSha256,
          approvedDraftJson: JSON.stringify(snapshotCopy)
        };
        tx.set(inboxCounterRef, { seq: nextInboxSeq, updatedAt: nowIso });
        tx.create(inboxBindingRef, {
          idempotencyKey,
          receiptNumber,
          draftId: snapshotCopy.draftId,
          approvedDraftVersion: approval.approvedDraftVersion,
          approvedDraftSha256: approval.approvedDraftSha256,
          approvalId: approval.approvalId,
          createdAt: nowIso
        });
        tx.create(inboxReceiptsCol.doc(receiptNumber), receiptDocData);
        inboxCreatedCount = 1;
      }

      let quoteNumber = existingQuoteNumber;
      let planNumber = existingPlanNumber;
      let quoteRecord = existingQuoteSnap?.exists ? existingQuoteSnap.data() : null;
      let productionPlanRecord = existingPlanSnap?.exists ? existingPlanSnap.data() : null;
      let quoteCreatedCount = 0;
      let planCreatedCount = 0;

      if (!erpBindingSnap.exists) {
        const nextQuoteSeq =
          (quoteCounterSnap.exists ? Number(quoteCounterSnap.data().seq || 0) : 0) + 1;
        quoteNumber = `QT-${ymd}-${String(nextQuoteSeq).padStart(4, '0')}-${hashTag}`;
        tx.set(quoteCounterRef, { seq: nextQuoteSeq, updatedAt: nowIso });

        const existingItemPlans = existingItemPlansQuerySnap.docs.map(d => d.data());
        const planSpec = buildTentativeProductionPlanSpec({
          draft: snapshotCopy,
          capacityScheduleOverride,
          existingPlans: existingItemPlans
        });

        if (planSpec.productionPlanRequired) {
          const nextPlanSeq =
            (planCounterSnap.exists ? Number(planCounterSnap.data().seq || 0) : 0) + 1;
          planNumber = `MP-${ymd}-${String(nextPlanSeq).padStart(4, '0')}-${hashTag}`;
          productionPlanRecord = {
            planSeq: nextPlanSeq,
            planNumber,
            quoteNumber,
            idempotencyKey,
            draftId: snapshotCopy.draftId,
            inquiryId: snapshotCopy.inquiry?.inquiryId || null,
            scenarioId: snapshotCopy.scenarioId,
            isSynthetic: true,
            ...planSpec,
            approvedDraftVersion: approval.approvedDraftVersion,
            approvedDraftSha256: approval.approvedDraftSha256,
            createdAt: nowIso
          };
          tx.set(planCounterRef, { seq: nextPlanSeq, updatedAt: nowIso });
          tx.set(
            capacityLockRef,
            {
              itemCode: itemCodeKey,
              lastPlanNumber: planNumber,
              lastQuoteNumber: quoteNumber,
              updatedAt: nowIso
            },
            { merge: true }
          );
          tx.create(productionPlansCol.doc(planNumber), productionPlanRecord);
          planCreatedCount = 1;
        }

        quoteRecord = {
          quoteSeq: nextQuoteSeq,
          quoteNumber,
          idempotencyKey,
          isSynthetic: true,
          quoteStatus: 'CONFIRMED',
          quoteStatusLabelKo: '최종승인 확정 (사내 견적대장 등재)',
          draftId: snapshotCopy.draftId,
          inquiryId: snapshotCopy.inquiry?.inquiryId || null,
          scenarioId: snapshotCopy.scenarioId,
          approvedDraftVersion: approval.approvedDraftVersion,
          approvedDraftSha256: approval.approvedDraftSha256,
          customer: snapshotCopy.customer,
          item: snapshotCopy.item,
          quantityBreakdown: snapshotCopy.quantityBreakdown,
          pricing: snapshotCopy.pricing,
          dateDistinction: snapshotCopy.dateDistinction,
          contractEvidence: {
            documentId: snapshotCopy.contractEvidence?.documentId,
            version: snapshotCopy.contractEvidence?.version,
            appliedClauseIds: snapshotCopy.contractEvidence?.appliedClauseIds || []
          },
          approvalChain: {
            policyId: policy?.policyId,
            approvalTier: policy?.approvalTier,
            operatorApprovalId: approval.approvalId,
            operatorUserId: approval.approverId,
            operatorUserName: approval.approverName,
            operatorApprovedAt: approval.approvedAt,
            ceoDecisionId: ceoDecision?.decision === 'APPROVED' ? ceoDecision.decisionId : null,
            ceoUserId: ceoDecision?.decision === 'APPROVED' ? ceoDecision.ceoUserId : null,
            ceoUserName: ceoDecision?.decision === 'APPROVED' ? ceoDecision.ceoUserName : null,
            ceoApprovedAt: ceoDecision?.decision === 'APPROVED' ? ceoDecision.approvedAt : null
          },
          linkedPlanNumber: planNumber,
          linkedReceiptNumber: receiptNumber,
          executionBoundary: {
            mcpServer: 'quote-ops-internal-erp-execution-mcp',
            toolName: 'commit_final_approved_quote_bundle',
            invokedVia,
            externalCustomerSent: false,
            inventoryDeducted: false
          },
          confirmedAt: nowIso
        };

        tx.create(quoteLedgerCol.doc(quoteNumber), quoteRecord);
        tx.create(erpBindingRef, {
          idempotencyKey,
          draftId: snapshotCopy.draftId,
          approvedDraftVersion: approval.approvedDraftVersion,
          approvedDraftSha256: approval.approvedDraftSha256,
          quoteNumber,
          planNumber,
          receiptNumber,
          committedAt: nowIso
        });
        quoteCreatedCount = 1;
      }

      tx.update(draftRef, {
        latestErpExecution: {
          quoteNumber,
          planNumber,
          receiptNumber,
          committedAt: nowIso
        },
        updatedAt: nowIso
      });

      const recoveredFromPartialFailure = inboxCreatedCount === 0 && quoteCreatedCount === 1;
      tx.create(attemptRef, {
        attemptedAt: nowIso,
        draftId,
        draftVersion: approval.approvedDraftVersion,
        draftSha256: approval.approvedDraftSha256,
        outcome: recoveredFromPartialFailure ? 'RECOVERED_ERP_LINK' : 'CREATED',
        createdCount: inboxCreatedCount || quoteCreatedCount,
        receiptNumber,
        quoteNumber,
        planNumber,
        code: 'PUBLISHED_NEW'
      });

      return {
        published: true,
        newlyCreated: true,
        createdCount: inboxCreatedCount || quoteCreatedCount,
        quoteCreatedCount,
        planCreatedCount,
        inboxCreatedCount,
        recoveredFromPartialFailure,
        idempotentReplay: false,
        httpStatus: 201,
        code: 'PUBLISHED_NEW',
        workflowStatus: 'APPROVED',
        reasons: [],
        quoteNumber,
        planNumber,
        receiptNumber,
        quoteRecord,
        productionPlanRecord,
        receipt: formatReceiptDoc(receiptDocData)
      };
    });

    await appendSecurityAuditEvent({
      eventAt: nowIso,
      category: 'ERP_MCP_EXECUTION',
      severity: txOutcome.published ? 'INFO' : 'WARN',
      outcome: txOutcome.published
        ? txOutcome.idempotentReplay
          ? 'IDEMPOTENT_REPLAY'
          : 'ALLOWED'
        : 'BLOCKED',
      eventType: txOutcome.published
        ? txOutcome.idempotentReplay
          ? 'INTERNAL_MCP_IDEMPOTENT_REPLAY'
          : 'INTERNAL_MCP_ERP_COMMITTED'
        : 'ERP_AND_INBOX_COMMIT_BLOCKED',
      actorUserId,
      actorRole,
      draftId,
      detail: {
        code: txOutcome.code,
        quoteNumber: txOutcome.quoteNumber || null,
        planNumber: txOutcome.planNumber || null,
        receiptNumber: txOutcome.receiptNumber || null,
        quoteCreatedCount: txOutcome.quoteCreatedCount ?? 0,
        planCreatedCount: txOutcome.planCreatedCount ?? 0,
        inboxCreatedCount: txOutcome.inboxCreatedCount ?? 0,
        reasons: txOutcome.reasons || [],
        invokedVia
      }
    });

    const [inboxTotalCount, draftReceiptCount] = await Promise.all([
      inboxStore.countReceipts(),
      txOutcome.httpStatus === 404
        ? Promise.resolve(0)
        : inboxStore.countReceiptsForDraft(draftId)
    ]);

    return {
      ...txOutcome,
      safetyConfirmation: {
        isSyntheticOnly: true,
        storageBackend: 'cloud_firestore',
        inventoryDeducted: false,
        externalEmailSent: false,
        externalCompanyApiCalled: false,
        executedViaInternalMcpOnly: true
      },
      inboxTotalCount,
      draftReceiptCount
    };
  }

  const agentRunStore = {
    storageBackend: 'cloud_firestore',
    projectId,
    databaseId,

    async saveAgentRunSummary(summary) {
      assertPublicRunSummarySafe(summary);
      await agentRunsCol.doc(String(summary.runId)).set(structuredClone(summary));
      return summary;
    },

    async getAgentRunSummary(runId) {
      if (typeof runId !== 'string' || !runId.trim()) return null;
      const snap = await agentRunsCol.doc(runId.trim()).get();
      if (!snap.exists) return null;
      const data = snap.data();
      assertPublicRunSummarySafe(data);
      return data;
    },

    async listAgentRunSummaries({ limit = 20 } = {}) {
      const snaps = await agentRunsCol.get();
      return snaps.docs
        .map(d => d.data())
        .sort((a, b) => String(b.startedAt || b.updatedAt).localeCompare(String(a.startedAt || a.updatedAt)))
        .slice(0, limit)
        .map(r => ({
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
        }));
    }
  };

  return {
    workflowStore,
    inboxStore,
    agentRunStore,
    commitApprovedErpAndInboxBundle,
    publishDraftToCloudTestInbox: commitApprovedErpAndInboxBundle
  };
}
