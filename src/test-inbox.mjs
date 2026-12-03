import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { computeCanonicalDraftHash } from './approval-workflow.mjs';
import { rootDir } from './store.mjs';

function toIso(nowInput) {
  if (!nowInput) return new Date().toISOString();
  return nowInput instanceof Date ? nowInput.toISOString() : new Date(nowInput).toISOString();
}

function sha256Hex(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function runImmediateTransactionWithRetry(db, fn, maxRetries = 12) {
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    let begun = false;
    try {
      db.exec('BEGIN IMMEDIATE TRANSACTION');
      begun = true;
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      if (begun) {
        try {
          db.exec('ROLLBACK');
        } catch {}
      }
      lastErr = err;
      const msg = String(err?.message || '');
      if (/SQLITE_BUSY|database is locked/i.test(msg) && attempt < maxRetries) {
        const waitMs = 15 * (attempt + 1);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

function formatReceiptRow(row) {
  if (!row) return null;
  const snapshot = JSON.parse(row.approved_draft_json);
  return {
    receiptSeq: row.receipt_seq,
    receiptNumber: row.receipt_number,
    idempotencyKey: row.idempotency_key,
    receivedAt: row.received_at,
    draftId: row.draft_id,
    approvedDraftVersion: row.approved_draft_version,
    approvedDraftSha256: row.approved_draft_sha256,
    scenarioId: row.scenario_id,
    sourceRunId: row.source_run_id,
    approvalBinding: {
      approvalId: row.approval_id,
      approvalToken: row.approval_token,
      approverId: row.approver_id,
      approverName: row.approver_name,
      approvedAt: row.approved_at,
      expiresAt: row.approval_expires_at
    },
    customer: snapshot.customer,
    item: snapshot.item,
    inquiry: snapshot.inquiry,
    quantityBreakdown: snapshot.quantityBreakdown,
    pricing: snapshot.pricing,
    dateDistinction: snapshot.dateDistinction,
    contractEvidence: snapshot.contractEvidence,
    renderedCustomerMessage: row.rendered_customer_message,
    renderedMessageSha256: row.rendered_message_sha256,
    approvedDraftSnapshot: snapshot,
    safetyFlags: {
      isSynthetic: true,
      externalEmailSent: false,
      externalCompanyApiCalled: false,
      inventoryDeducted: false
    }
  };
}

function formatReceiptSummaryRow(row) {
  return {
    receiptSeq: row.receipt_seq,
    receiptNumber: row.receipt_number,
    receivedAt: row.received_at,
    draftId: row.draft_id,
    approvedDraftVersion: row.approved_draft_version,
    approvedDraftSha256: row.approved_draft_sha256,
    approvalId: row.approval_id,
    approverId: row.approver_id,
    approverName: row.approver_name,
    scenarioId: row.scenario_id,
    sourceRunId: row.source_run_id,
    customerId: row.customer_id,
    customerLabel: row.customer_label,
    itemCode: row.item_code,
    itemName: row.item_name,
    requestedQty: row.requested_qty,
    unitPricePreTaxKrw: row.unit_price_pre_tax_krw,
    totalSupplyAmountPreTaxKrw: row.total_supply_pre_tax_krw,
    renderedMessageSha256: row.rendered_message_sha256
  };
}

/**
 * 기준 데이터(읽기 전용 SQLite) 및 승인 워크플로 저장소와 물리적으로 분리된
 * 독립 영속 테스트 수신함 저장소(Test Inbox SQLite).
 * - 에이전트(MCP·ADK)에는 이 모듈의 도구가 일절 노출되지 않는다.
 * - 실제 이메일·외부 기업 API·재고 변경을 수행하지 않으며 시연용 가상 견적만 보관한다.
 * - 동일 견적의 동일 승인 버전(draft_id + approved_draft_version + approved_draft_sha256)은
 *   연속·동시 재시도 시에도 원자적으로 단 1건과 동일한 접수번호(receiptNumber)만 반환한다.
 */
export function openTestInboxStore(
  inboxDbPath = resolve(rootDir, 'var', 'test-inbox.sqlite')
) {
  mkdirSync(dirname(inboxDbPath), { recursive: true });
  const db = new DatabaseSync(inboxDbPath);
  db.exec('PRAGMA busy_timeout=10000;');
  for (let ddlAttempt = 0; ddlAttempt < 8; ddlAttempt += 1) {
    try {
      db.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;

        CREATE TABLE IF NOT EXISTS test_inbox_receipts (
      receipt_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_number TEXT NOT NULL UNIQUE,
      idempotency_key TEXT NOT NULL UNIQUE,
      draft_id TEXT NOT NULL,
      approved_draft_version INTEGER NOT NULL,
      approved_draft_sha256 TEXT NOT NULL,
      approval_id TEXT NOT NULL,
      approval_token TEXT NOT NULL,
      approver_id TEXT NOT NULL,
      approver_name TEXT NOT NULL,
      approved_at TEXT NOT NULL,
      approval_expires_at TEXT NOT NULL,
      scenario_id TEXT NOT NULL,
      source_run_id TEXT,
      customer_id TEXT NOT NULL,
      customer_label TEXT NOT NULL,
      item_code TEXT NOT NULL,
      item_name TEXT NOT NULL,
      requested_qty INTEGER NOT NULL,
      unit_price_pre_tax_krw INTEGER NOT NULL,
      total_supply_pre_tax_krw INTEGER NOT NULL,
      rendered_customer_message TEXT NOT NULL,
      rendered_message_sha256 TEXT NOT NULL,
      approved_draft_json TEXT NOT NULL,
      received_at TEXT NOT NULL,
      UNIQUE(draft_id, approved_draft_version, approved_draft_sha256)
    );

    CREATE TABLE IF NOT EXISTS test_inbox_publish_attempts (
      attempt_id INTEGER PRIMARY KEY AUTOINCREMENT,
      attempted_at TEXT NOT NULL,
      draft_id TEXT NOT NULL,
      draft_version INTEGER,
      draft_sha256 TEXT,
      outcome TEXT NOT NULL,
      created_count INTEGER NOT NULL,
      receipt_number TEXT,
      code TEXT NOT NULL,
      detail_json TEXT NOT NULL
    );
  `);
      break;
    } catch (ddlErr) {
      if (ddlAttempt < 7 && /locked|busy/i.test(String(ddlErr?.message || ''))) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (ddlAttempt + 1));
        continue;
      }
      throw ddlErr;
    }
  }

  const findByApprovedBindingStmt = db.prepare(`
    SELECT * FROM test_inbox_receipts
    WHERE draft_id = ? AND approved_draft_version = ? AND approved_draft_sha256 = ?
    LIMIT 1
  `);
  const getByReceiptNumberStmt = db.prepare(`
    SELECT * FROM test_inbox_receipts
    WHERE receipt_number = ?
    LIMIT 1
  `);
  const nextSeqStmt = db.prepare(`
    SELECT COALESCE(MAX(receipt_seq), 0) + 1 AS next_seq
    FROM test_inbox_receipts
  `);
  const insertReceiptStmt = db.prepare(`
    INSERT INTO test_inbox_receipts (
      receipt_number,
      idempotency_key,
      draft_id,
      approved_draft_version,
      approved_draft_sha256,
      approval_id,
      approval_token,
      approver_id,
      approver_name,
      approved_at,
      approval_expires_at,
      scenario_id,
      source_run_id,
      customer_id,
      customer_label,
      item_code,
      item_name,
      requested_qty,
      unit_price_pre_tax_krw,
      total_supply_pre_tax_krw,
      rendered_customer_message,
      rendered_message_sha256,
      approved_draft_json,
      received_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const listAllReceiptsStmt = db.prepare(`
    SELECT * FROM test_inbox_receipts
    ORDER BY receipt_seq DESC
  `);
  const listDraftReceiptsStmt = db.prepare(`
    SELECT * FROM test_inbox_receipts
    WHERE draft_id = ?
    ORDER BY receipt_seq DESC
  `);
  const countAllStmt = db.prepare('SELECT COUNT(*) AS cnt FROM test_inbox_receipts');
  const countForDraftStmt = db.prepare(
    'SELECT COUNT(*) AS cnt FROM test_inbox_receipts WHERE draft_id = ?'
  );
  const insertAttemptStmt = db.prepare(`
    INSERT INTO test_inbox_publish_attempts (
      attempted_at, draft_id, draft_version, draft_sha256, outcome, created_count, receipt_number, code, detail_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const listAllAttemptsStmt = db.prepare(
    'SELECT * FROM test_inbox_publish_attempts ORDER BY attempt_id ASC'
  );
  const listDraftAttemptsStmt = db.prepare(
    'SELECT * FROM test_inbox_publish_attempts WHERE draft_id = ? ORDER BY attempt_id ASC'
  );

  return {
    inboxDbPath,

    publishApprovedDraft({ draft, approval, now = null }) {
      const nowIso = toIso(now);
      if (!draft || typeof draft !== 'object') {
        throw new Error('발행할 견적 초안 객체가 없습니다.');
      }
      if (draft.isSynthetic !== true) {
        throw new Error('시연용 가상 데이터(isSynthetic=true) 견적만 테스트 수신함에 저장할 수 있습니다.');
      }
      if (
        draft.safetyFlags?.externalEmailSent === true ||
        draft.safetyFlags?.inventoryDeducted === true
      ) {
        throw new Error('외부 메일 발송 또는 재고 차감 플래그가 켜진 초안은 발행할 수 없습니다.');
      }
      if (!approval || typeof approval !== 'object' || !approval.approvalId) {
        throw new Error('유효한 담당자 승인 결속 정보가 없습니다.');
      }

      const canonicalSha256 = computeCanonicalDraftHash(draft);
      if (
        approval.draftId !== draft.draftId ||
        approval.approvedDraftVersion !== draft.draftVersion ||
        approval.approvedDraftSha256 !== canonicalSha256
      ) {
        throw new Error('승인 결속 해시·버전이 발행 대상 초안과 일치하지 않습니다.');
      }
      if (
        typeof draft.renderedCustomerMessage !== 'string' ||
        !draft.renderedCustomerMessage.trim()
      ) {
        throw new Error('고객 안내 원문(renderedCustomerMessage)이 비어 있어 발행할 수 없습니다.');
      }

      const draftSnapshot = structuredClone(draft);
      draftSnapshot.draftSha256 = canonicalSha256;
      const snapshotJson = JSON.stringify(draftSnapshot);
      const renderedSha256 = sha256Hex(draftSnapshot.renderedCustomerMessage);
      const idempotencyKey = `${draftSnapshot.draftId}:v${approval.approvedDraftVersion}:${approval.approvedDraftSha256}`;

      return runImmediateTransactionWithRetry(db, () => {
        const existing = findByApprovedBindingStmt.get(
          draftSnapshot.draftId,
          approval.approvedDraftVersion,
          approval.approvedDraftSha256
        );

        if (existing) {
          insertAttemptStmt.run(
            nowIso,
            draftSnapshot.draftId,
            approval.approvedDraftVersion,
            approval.approvedDraftSha256,
            'IDEMPOTENT_REPLAY',
            0,
            existing.receipt_number,
            'PUBLISHED_IDEMPOTENT_REPLAY',
            JSON.stringify({
              approvalId: approval.approvalId,
              originalReceivedAt: existing.received_at
            })
          );
          return {
            published: true,
            newlyCreated: false,
            createdCount: 0,
            idempotentReplay: true,
            code: 'PUBLISHED_IDEMPOTENT_REPLAY',
            receiptNumber: existing.receipt_number,
            receipt: formatReceiptRow(existing)
          };
        }

        const nextSeq = Number(nextSeqStmt.get().next_seq);
        const ymd = nowIso.slice(0, 10).replace(/-/g, '');
        const receiptNumber = `RCPT-${ymd}-${String(nextSeq).padStart(4, '0')}-${approval.approvedDraftSha256
          .slice(0, 6)
          .toUpperCase()}`;

        insertReceiptStmt.run(
          receiptNumber,
          idempotencyKey,
          draftSnapshot.draftId,
          approval.approvedDraftVersion,
          approval.approvedDraftSha256,
          approval.approvalId,
          approval.approvalToken,
          approval.approverId,
          approval.approverName,
          approval.approvedAt,
          approval.expiresAt,
          draftSnapshot.scenarioId,
          draftSnapshot.sourceRunId || null,
          draftSnapshot.customer.customerId,
          draftSnapshot.customer.customerLabel || draftSnapshot.customer.customerName,
          draftSnapshot.item.itemCode,
          draftSnapshot.item.itemName,
          draftSnapshot.quantityBreakdown.requestedQty,
          draftSnapshot.pricing.unitPricePreTaxKrw,
          draftSnapshot.pricing.totalSupplyAmountPreTaxKrw,
          draftSnapshot.renderedCustomerMessage,
          renderedSha256,
          snapshotJson,
          nowIso
        );

        const inserted = getByReceiptNumberStmt.get(receiptNumber);
        insertAttemptStmt.run(
          nowIso,
          draftSnapshot.draftId,
          approval.approvedDraftVersion,
          approval.approvedDraftSha256,
          'CREATED',
          1,
          receiptNumber,
          'PUBLISHED_NEW',
          JSON.stringify({
            approvalId: approval.approvalId,
            receivedAt: nowIso
          })
        );

        return {
          published: true,
          newlyCreated: true,
          createdCount: 1,
          idempotentReplay: false,
          code: 'PUBLISHED_NEW',
          receiptNumber,
          receipt: formatReceiptRow(inserted)
        };
      });
    },

    recordBlockedAttempt({
      draftId,
      draftVersion = null,
      draftSha256 = null,
      code,
      reasons = [],
      now = null
    }) {
      const nowIso = toIso(now);
      runImmediateTransactionWithRetry(db, () => {
        insertAttemptStmt.run(
          nowIso,
          String(draftId || 'UNKNOWN'),
          Number.isInteger(draftVersion) ? draftVersion : null,
          typeof draftSha256 === 'string' ? draftSha256 : null,
          'BLOCKED',
          0,
          null,
          code,
          JSON.stringify({ reasons })
        );
      });
    },

    getReceiptByNumber(receiptNumber) {
      if (typeof receiptNumber !== 'string' || !receiptNumber.trim()) {
        return null;
      }
      const row = getByReceiptNumberStmt.get(receiptNumber.trim());
      return formatReceiptRow(row);
    },

    listReceiptSummaries({ draftId = null } = {}) {
      const rows = draftId
        ? listDraftReceiptsStmt.all(draftId)
        : listAllReceiptsStmt.all();
      return rows.map(formatReceiptSummaryRow);
    },

    countReceipts() {
      return Number(countAllStmt.get().cnt);
    },

    countReceiptsForDraft(draftId) {
      return Number(countForDraftStmt.get(draftId).cnt);
    },

    listPublishAttempts({ draftId = null } = {}) {
      const rows = draftId
        ? listDraftAttemptsStmt.all(draftId)
        : listAllAttemptsStmt.all();
      return rows.map(r => ({
        attemptId: r.attempt_id,
        attemptedAt: r.attempted_at,
        draftId: r.draft_id,
        draftVersion: r.draft_version,
        draftSha256: r.draft_sha256,
        outcome: r.outcome,
        createdCount: r.created_count,
        receiptNumber: r.receipt_number,
        code: r.code,
        detail: JSON.parse(r.detail_json)
      }));
    },

    close() {
      if (existsSync(inboxDbPath)) {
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

/**
 * 승인 워크플로 검증 게이트(미승인·초안 변경·만료·위조 토큰·서버 기준 불일치 차단)와
 * 독립 영속 테스트 수신함의 원자적 중복 방지 발행을 결합 실행한다.
 */
export function publishDraftToTestInbox({
  workflowStore,
  inboxStore,
  draftId,
  approvalToken = null,
  expectedDraftVersion = undefined,
  expectedDraftSha256 = undefined,
  candidateDraft = null,
  now = null
}) {
  const detail = workflowStore.getDraftDetail(draftId, { now });
  if (!detail) {
    inboxStore.recordBlockedAttempt({
      draftId,
      code: 'DRAFT_NOT_FOUND',
      reasons: [`초안을 찾을 수 없습니다: ${draftId}`],
      now
    });
    return {
      published: false,
      newlyCreated: false,
      createdCount: 0,
      idempotentReplay: false,
      httpStatus: 404,
      code: 'DRAFT_NOT_FOUND',
      workflowStatus: null,
      reasons: [`초안을 찾을 수 없습니다: ${draftId}`],
      inboxTotalCount: inboxStore.countReceipts(),
      draftReceiptCount: 0
    };
  }

  // 먼저 현재 초안의 승인 유효성(미승인·초안 변경·만료·토큰·기준 데이터 재검산)을 확인
  const verification = workflowStore.verifyDraftApproval({
    draftId,
    approvalToken,
    candidateDraft,
    now
  });

  if (!verification.valid) {
    inboxStore.recordBlockedAttempt({
      draftId,
      draftVersion: detail.draftVersion,
      draftSha256: detail.draftSha256,
      code: verification.code,
      reasons: verification.reasons,
      now
    });
    return {
      published: false,
      newlyCreated: false,
      createdCount: 0,
      idempotentReplay: false,
      httpStatus: 422,
      code: verification.code,
      workflowStatus: verification.workflowStatus,
      reasons: verification.reasons,
      inboxTotalCount: inboxStore.countReceipts(),
      draftReceiptCount: inboxStore.countReceiptsForDraft(draftId)
    };
  }

  // 요청자가 기대한 초안 버전·해시가 현재 승인된 정본과 다른 경우(스테일 클라이언트/변조 요청) 차단
  if (
    (expectedDraftVersion !== undefined &&
      expectedDraftVersion !== null &&
      expectedDraftVersion !== verification.draftVersion) ||
    (expectedDraftSha256 !== undefined &&
      expectedDraftSha256 !== null &&
      expectedDraftSha256 !== verification.draftSha256)
  ) {
    const mismatchReasons = [
      `발행 요청 버전·해시(v${expectedDraftVersion}/${expectedDraftSha256})가 현재 승인 결속 초안(v${verification.draftVersion}/${verification.draftSha256})과 일치하지 않습니다.`
    ];
    inboxStore.recordBlockedAttempt({
      draftId,
      draftVersion: detail.draftVersion,
      draftSha256: detail.draftSha256,
      code: 'DRAFT_VERSION_OR_HASH_MISMATCH',
      reasons: mismatchReasons,
      now
    });
    return {
      published: false,
      newlyCreated: false,
      createdCount: 0,
      idempotentReplay: false,
      httpStatus: 422,
      code: 'DRAFT_VERSION_OR_HASH_MISMATCH',
      workflowStatus: verification.workflowStatus,
      reasons: mismatchReasons,
      inboxTotalCount: inboxStore.countReceipts(),
      draftReceiptCount: inboxStore.countReceiptsForDraft(draftId)
    };
  }

  const targetApprovedDraft = candidateDraft
    ? structuredClone(candidateDraft)
    : detail.draft;

  const publishResult = inboxStore.publishApprovedDraft({
    draft: targetApprovedDraft,
    approval: verification.approval,
    now
  });

  return {
    ...publishResult,
    httpStatus: publishResult.newlyCreated ? 201 : 200,
    workflowStatus: 'APPROVED',
    reasons: [],
    safetyConfirmation: {
      isSyntheticOnly: true,
      inventoryDeducted: false,
      externalEmailSent: false,
      externalCompanyApiCalled: false
    },
    inboxTotalCount: inboxStore.countReceipts(),
    draftReceiptCount: inboxStore.countReceiptsForDraft(draftId)
  };
}
