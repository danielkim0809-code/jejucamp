import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { openApprovalWorkflowStore } from '../src/approval-workflow.mjs';
import { openFirestoreQuoteOpsStores } from '../src/cloud-firestore-store.mjs';
import {
  classifyAndExtractBusinessDocument,
  sanitizeDocumentIntakeRecordForOutput,
  verifyAndBuildModelDrivenIntakeDecision
} from '../src/document-intake.mjs';
import { parseBusinessDocumentBuffer } from '../src/document-parser.mjs';
import { rootDir, seedScenarioDatabase } from '../src/store.mjs';
import { SYNTHETIC_DOCUMENT_SAMPLES } from '../src/synthetic-doc-fixtures.mjs';

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i += 1) {
    const t = argv[i];
    if (t.startsWith('--')) {
      const k = t.slice(2);
      const n = argv[i + 1];
      if (!n || n.startsWith('--')) out[k] = true;
      else {
        out[k] = n;
        i += 1;
      }
    }
  }
  return out;
}

function parseStructuredMaybe(val) {
  if (!val) return null;
  if (typeof val === 'object') return val;
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function ensureApprovalHmacKeyFromSecretManager() {
  if (process.env.QUOTE_OPS_APPROVAL_HMAC_KEY) return;
  const gcloudPath =
    process.platform === 'win32'
      ? 'gcloud.cmd'
      : 'gcloud';
  const gEnv = { ...process.env };
  if (process.platform === 'win32' && process.env.APPDATA) {
    gEnv.CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE = resolve(
      process.env.APPDATA,
      'gcloud',
      'application_default_credentials.json'
    );
  }
  process.env.QUOTE_OPS_APPROVAL_HMAC_KEY =
    process.platform === 'win32'
      ? execFileSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-Command',
            `& '${gcloudPath}' secrets versions access latest --secret=quote-ops-approval-hmac-key --project=$env:GOOGLE_CLOUD_PROJECT`
          ],
          { env: gEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
        ).trim()
      : execFileSync(
          gcloudPath,
          [
            'secrets',
            'versions',
            'access',
            'latest',
            '--secret=quote-ops-approval-hmac-key',
            '--project=' + process.env.GOOGLE_CLOUD_PROJECT
          ],
          { env: gEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
        ).trim();
}

const args = parseArgs(process.argv);
const sampleId = args.sample || 'po_xlsx_diff';
const filePathArg = args.file || null;
const scenarioId = args.scenario || 'stock_320';
const target = args.target || 'local'; // local | firestore
const refQuoteOverride = args['ref-quote'] || undefined;
const poNumberOverride = args['po-number'] || undefined;
const cloudUrl = args['cloud-url'] ? String(args['cloud-url']).replace(/\/+$/, '') : null;
const outReportPath = args.out ? resolve(rootDir, String(args.out)) : null;

const runId = `doc-adk-live-${Date.now()}`;
const stageTrace = [];
const startedAt = new Date().toISOString();

function writeReportAtomically(reportObj) {
  if (!outReportPath) return;
  mkdirSync(dirname(outReportPath), { recursive: true });
  writeFileSync(outReportPath, `${JSON.stringify(reportObj, null, 2)}\n`, 'utf8');
}

// ============================================================================
// Stage 1: 가상 거래문서 바이너리 파싱 및 서버 기준 검증 준비
// ============================================================================
let buffer;
let fileName;
if (filePathArg) {
  const abs = resolve(filePathArg);
  buffer = readFileSync(abs);
  fileName = basename(abs);
} else {
  const sample = SYNTHETIC_DOCUMENT_SAMPLES[sampleId];
  if (!sample) {
    throw new Error(`알 수 없는 가상 문서 샘플 ID입니다: ${sampleId}`);
  }
  const opts = {};
  if (refQuoteOverride) opts.referenceQuoteNumber = refQuoteOverride;
  if (poNumberOverride) opts.poNumber = poNumberOverride;
  buffer = sample.buildBuffer(opts);
  fileName = sample.fileName;
}

const parsedDoc = parseBusinessDocumentBuffer(buffer, { fileName });
const groundTruth = classifyAndExtractBusinessDocument(parsedDoc);

stageTrace.push({
  stage: '1_parse_document',
  status: parsedDoc.extractionStatus === 'OK' ? 'SUCCESS' : 'HELD_EXTRACTION',
  formatCode: parsedDoc.format?.formatCode || null,
  fileSha256: parsedDoc.fileSha256,
  byteLength: parsedDoc.byteLength,
  segmentCount: (parsedDoc.segments || []).length,
  serverGroundTruthTaskCategory: groundTruth.taskCategory
});

// Firestore 타깃일 때 참조 견적(QT-...)을 읽기 전용 스냅샷으로 준비해 po_comparison_agent MCP가 실원장 조회 가능하게 함
let firestoreStores = null;
const injectedReferenceQuotes = {};
if (target === 'firestore') {
  ensureApprovalHmacKeyFromSecretManager();
  firestoreStores = openFirestoreQuoteOpsStores();
  const lookupQuoteNo =
    refQuoteOverride || groundTruth.extractedFields?.referenceQuoteNumber || null;
  if (lookupQuoteNo) {
    const q = await firestoreStores.workflowStore.getQuoteByNumber(lookupQuoteNo);
    if (q) {
      injectedReferenceQuotes[lookupQuoteNo] = {
        ...q,
        _source: 'cloud_firestore_erp_quote_ledger'
      };
    }
  }
}

// ============================================================================
// Stage 2: 발표자 인증 전용 ADK 실모델 실행 (Vertex AI + 읽기 MCP)
// ============================================================================
const tmpDir = resolve(rootDir, 'var', `doc-live-tmp-${Date.now()}`);
mkdirSync(tmpDir, { recursive: true });
const parsedJsonPath = resolve(tmpDir, 'parsed-doc.json');
const refDbPath = resolve(tmpDir, 'ref.sqlite');
const refQuotesJsonPath = resolve(tmpDir, 'reference-quotes.json');
seedScenarioDatabase(refDbPath, scenarioId);
writeFileSync(parsedJsonPath, JSON.stringify(parsedDoc, null, 2));
writeFileSync(refQuotesJsonPath, JSON.stringify(injectedReferenceQuotes, null, 2));

const pyExe =
  process.platform === 'win32'
    ? resolve(rootDir, '.venv-adk', 'Scripts', 'python.exe')
    : resolve(rootDir, '.venv-adk', 'bin', 'python');

let adkOut = null;
let adkError = null;
try {
  const pyArgs = [
    resolve(rootDir, 'scripts', 'run_doc_intake_live.py'),
    '--parsed-json',
    parsedJsonPath,
    '--reference-db',
    refDbPath,
    '--reference-quotes-json',
    refQuotesJsonPath,
    '--scenario',
    scenarioId,
    '--max-llm-calls',
    String(args['max-llm-calls'] || 14),
    '--timeout',
    String(args.timeout || 120)
  ];
  const stdout = execFileSync(pyExe, pyArgs, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
  adkOut = JSON.parse(stdout);
  if (adkOut.runtimeError) {
    adkError = adkOut.runtimeError;
  }
  stageTrace.push({
    stage: '2_adk_live_model_execution',
    status: adkOut.runtimeError ? 'FAILED_OR_TIMED_OUT' : 'SUCCESS',
    provider: adkOut.provider,
    modelCallCount: adkOut.modelCallCount,
    mcpCallCount: adkOut.mcpCallCount,
    mcpToolSequence: adkOut.mcpToolSequence,
    delegatedAgents: adkOut.delegatedAgents,
    capturedAgentOutputKeys: Object.keys(adkOut.agentOutputs || {}),
    runtimeError: adkOut.runtimeError || null
  });
} catch (err) {
  adkError = err?.stderr ? String(err.stderr).slice(-1500) : String(err?.message || err);
  stageTrace.push({
    stage: '2_adk_live_model_execution',
    status: 'FAILED',
    error: adkError
  });
} finally {
  try {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
  } catch {}
}

// ============================================================================
// Stage 3: 실모델 구조화 출력·위치 근거·도구 체인 엄격 검증 (누락 시 절대 일치 처리 금지)
// ============================================================================
const triageOutput = parseStructuredMaybe(adkOut?.agentOutputs?.document_triage_agent);
const poOutput = parseStructuredMaybe(adkOut?.agentOutputs?.po_comparison_agent);
const partnershipOutput = parseStructuredMaybe(adkOut?.agentOutputs?.partnership_review_agent);
const supplyOutput = parseStructuredMaybe(adkOut?.agentOutputs?.supply_agent);
const contractOutput = parseStructuredMaybe(adkOut?.agentOutputs?.contract_agent);

const modelDecisionBundle = {
  runId,
  modelCallCount: adkOut?.modelCallCount ?? 0,
  mcpCallCount: adkOut?.mcpCallCount ?? 0,
  mcpToolSequence: adkOut?.mcpToolSequence || [],
  delegatedAgents: adkOut?.delegatedAgents || [],
  triageOutput,
  poOutput,
  partnershipOutput,
  supplyOutput,
  contractOutput
};

const preflightVerification = verifyAndBuildModelDrivenIntakeDecision({
  parsedDoc,
  modelDecisionBundle,
  groundTruthClassification: groundTruth
});

const adkMatchesServerGroundTruth = Boolean(
  triageOutput &&
    preflightVerification.adkVerificationPassed &&
    triageOutput.taskCategory === groundTruth.taskCategory
);

stageTrace.push({
  stage: '3_verify_model_decision_and_tools',
  status: preflightVerification.adkVerificationPassed ? 'VERIFIED_PASSED' : 'HELD_VERIFICATION_FAILED',
  adkChosenTask: triageOutput?.taskCategory || null,
  serverGroundTruthTask: groundTruth.taskCategory,
  adkVerificationPassed: Boolean(preflightVerification.adkVerificationPassed),
  adkVerificationStatus: preflightVerification.adkExecutionBinding?.adkVerificationStatus || null,
  holdReasonCode: preflightVerification.holdReasonCode || null,
  verificationFailureReasons:
    preflightVerification.adkExecutionBinding?.verificationFailureReasons || []
});

// ============================================================================
// Stage 4: 검증된 모델 결정 기반 DB 저장 (중복 재전송 시 과거 기록을 신규 실모델 호출로 오기 금지)
// ============================================================================
let savedSummary = null;
let dbWriteOutcome = 'NOT_ATTEMPTED';

try {
  if (target === 'firestore') {
    const out = await firestoreStores.workflowStore.ingestBusinessDocument({
      parsedDoc,
      scenarioId,
      actorUserId: 'PRESENTER-ADK-CLI',
      actorRole: 'OPERATOR',
      processingMode: 'live_adk_model',
      liveModelUsed: true,
      linkedAgentRunId: runId,
      modelDecisionBundle
    });
    if (out.idempotentReplay) {
      dbWriteOutcome = 'IDEMPOTENT_REPLAY_EXISTING_RECORD_NOT_NEW_LIVE_CALL';
    } else if (out.record?.majorWritesHeld) {
      dbWriteOutcome = 'HELD_BY_VERIFICATION';
    } else {
      dbWriteOutcome = 'NEW_LIVE_RECORD_CREATED';
    }
    savedSummary = {
      storageBackend: 'cloud_firestore',
      dbWriteOutcome,
      newlyCreated: Boolean(out.newlyCreated),
      createdCount: out.createdCount,
      downstreamCreatedCount: out.downstreamCreatedCount,
      idempotentReplay: Boolean(out.idempotentReplay),
      intakeReceiptNumber: out.intakeReceiptNumber,
      existingRecordProcessingMode: out.record?.processingMode || null,
      existingRecordLiveModelUsed: Boolean(out.record?.liveModelUsed),
      existingRecordLinkedAgentRunId: out.record?.linkedAgentRunId || null,
      linkedTargetType: out.record?.linkedTargetType || null,
      linkedTargetId: out.record?.linkedTargetId || null,
      linkedSecondaryId: out.record?.linkedSecondaryId || null,
      decisionSource: out.record?.decisionSource || null,
      adkExecutionBinding: out.record?.adkExecutionBinding || null,
      record: sanitizeDocumentIntakeRecordForOutput(out.record, {
        includeAuthenticatedSourceEvidence: false
      })
    };
  } else {
    const wf = openApprovalWorkflowStore();
    try {
      const out = wf.ingestBusinessDocument({
        parsedDoc,
        scenarioId,
        actorUserId: 'PRESENTER-ADK-CLI',
        actorRole: 'OPERATOR',
        processingMode: 'live_adk_model',
        liveModelUsed: true,
        linkedAgentRunId: runId,
        modelDecisionBundle
      });
      if (out.idempotentReplay) {
        dbWriteOutcome = 'IDEMPOTENT_REPLAY_EXISTING_RECORD_NOT_NEW_LIVE_CALL';
      } else if (out.record?.majorWritesHeld) {
        dbWriteOutcome = 'HELD_BY_VERIFICATION';
      } else {
        dbWriteOutcome = 'NEW_LIVE_RECORD_CREATED';
      }
      savedSummary = {
        storageBackend: 'local_sqlite',
        dbWriteOutcome,
        newlyCreated: Boolean(out.newlyCreated),
        createdCount: out.createdCount,
        downstreamCreatedCount: out.downstreamCreatedCount,
        idempotentReplay: Boolean(out.idempotentReplay),
        intakeReceiptNumber: out.intakeReceiptNumber,
        existingRecordProcessingMode: out.record?.processingMode || null,
        existingRecordLiveModelUsed: Boolean(out.record?.liveModelUsed),
        existingRecordLinkedAgentRunId: out.record?.linkedAgentRunId || null,
        linkedTargetType: out.record?.linkedTargetType || null,
        linkedTargetId: out.record?.linkedTargetId || null,
        linkedSecondaryId: out.record?.linkedSecondaryId || null,
        decisionSource: out.record?.decisionSource || null,
        adkExecutionBinding: out.record?.adkExecutionBinding || null,
        record: sanitizeDocumentIntakeRecordForOutput(out.record, {
          includeAuthenticatedSourceEvidence: false
        })
      };
    } finally {
      wf.close();
    }
  }

  stageTrace.push({
    stage: '4_persist_db_business_record',
    status: dbWriteOutcome,
    intakeReceiptNumber: savedSummary.intakeReceiptNumber,
    linkedTargetType: savedSummary.linkedTargetType,
    linkedTargetId: savedSummary.linkedTargetId,
    downstreamCreatedCount: savedSummary.downstreamCreatedCount,
    decisionSource: savedSummary.decisionSource,
    idempotentReplay: savedSummary.idempotentReplay
  });
} finally {
  if (firestoreStores) {
    await firestoreStores.workflowStore.close();
  }
}

// ============================================================================
// Stage 5: (선택) Cloud Run 공개 HTTPS 재조회 확인 — 원문·비밀 미노출 및 실모델 결속 증거 확인
// ============================================================================
let cloudReadback = null;
if (cloudUrl && savedSummary?.intakeReceiptNumber) {
  const docUrl = `${cloudUrl}/api/documents/${encodeURIComponent(savedSummary.intakeReceiptNumber)}`;
  const docRes = await fetch(docUrl);
  const docBody = await docRes.json();
  const rec = docBody?.record || null;
  let linkedTargetReadback = null;
  if (savedSummary.linkedTargetType === 'PO_ORDER_REVIEW' && savedSummary.linkedTargetId) {
    const poRes = await fetch(
      `${cloudUrl}/api/po-reviews/${encodeURIComponent(savedSummary.linkedTargetId)}`
    );
    const poBody = await poRes.json();
    const rev = poBody?.review || null;
    linkedTargetReadback = {
      httpStatus: poRes.status,
      poReviewId: rev?.poReviewId || null,
      orderStatus: rev?.orderStatus || null,
      orderConfirmed: rev?.orderConfirmed ?? null,
      referenceQuoteNumber: rev?.referenceQuoteNumber || null,
      differenceCount: rev?.differenceCount ?? null,
      differenceFields: (rev?.differences || []).map(d => d.field)
    };
  }
  cloudReadback = {
    url: docUrl,
    httpStatus: docRes.status,
    found: Boolean(docBody?.found),
    intakeReceiptNumber: rec?.intakeReceiptNumber || null,
    processingMode: rec?.processingMode || null,
    decisionSource: rec?.decisionSource || null,
    liveModelUsed: Boolean(rec?.liveModelUsed),
    linkedAgentRunId: rec?.linkedAgentRunId || null,
    linkedTargetType: rec?.linkedTargetType || null,
    linkedTargetId: rec?.linkedTargetId || null,
    adkExecutionBinding: rec?.adkExecutionBinding || null,
    sourceTextVisibility: rec?.sourceTextVisibility || null,
    rawEvidenceRedactedInPublic:
      Boolean(rec) && !('evidenceRefs' in rec) && !('extractedSegmentsPreview' in rec),
    linkedTargetReadback
  };
  stageTrace.push({
    stage: '5_readback_verification',
    status:
      docRes.status === 200 &&
      rec?.intakeReceiptNumber === savedSummary.intakeReceiptNumber &&
      cloudReadback.rawEvidenceRedactedInPublic
        ? 'SUCCESS'
        : 'FAILED',
    httpStatus: docRes.status,
    linkedTargetId: cloudReadback.linkedTargetId,
    rawEvidenceRedactedInPublic: cloudReadback.rawEvidenceRedactedInPublic
  });
}

const finalOut = {
  runId,
  startedAt,
  completedAt: new Date().toISOString(),
  sampleId: filePathArg ? null : sampleId,
  fileName,
  poNumberOverride: poNumberOverride || null,
  refQuoteOverride: refQuoteOverride || null,
  detectedFormat: parsedDoc.format,
  fileSha256: parsedDoc.fileSha256,
  serverGroundTruthTaskCategory: groundTruth.taskCategory,
  adkTriageTaskCategory: triageOutput?.taskCategory || null,
  adkVerificationPassed: Boolean(preflightVerification.adkVerificationPassed),
  adkVerificationStatus: preflightVerification.adkExecutionBinding?.adkVerificationStatus || null,
  adkMatchesServerGroundTruth,
  liveModelUsed: Boolean(adkOut?.liveModelUsed),
  adkError,
  modelCallCount: adkOut?.modelCallCount ?? 0,
  modelCallsSummary: adkOut?.modelCallsSummary || [],
  mcpCallCount: adkOut?.mcpCallCount ?? 0,
  mcpToolSequence: adkOut?.mcpToolSequence || [],
  mcpToolResults: adkOut?.mcpToolResults || [],
  delegatedAgents: adkOut?.delegatedAgents || [],
  adkStructuredSummary: {
    triageTaskCategory: triageOutput?.taskCategory || null,
    triageHoldReasonCode: triageOutput?.holdReasonCode || null,
    triageCitationLocations: (triageOutput?.evidenceCitations || []).map(c => ({
      field: c.field,
      locationLabel: c.locationLabel
    })),
    poComparison: poOutput
      ? {
          referenceQuoteFound: poOutput.referenceQuoteFound,
          referenceQuoteNumber: poOutput.referenceQuoteNumber,
          orderReviewStatus: poOutput.orderReviewStatus,
          rawModelDifferenceCount: poOutput.differenceCount,
          rawModelDifferenceFields: (poOutput.differences || []).map(d => d.field),
          normalizedDifferenceCount:
            savedSummary?.adkExecutionBinding?.poModelReconciliation?.normalizedDifferenceCount ??
            poOutput.differenceCount,
          normalizedDifferenceFields:
            savedSummary?.adkExecutionBinding?.poModelReconciliation?.normalizedDifferenceFields ??
            (poOutput.differences || []).map(d => d.field),
          duplicateFieldsCollapsed:
            savedSummary?.adkExecutionBinding?.poModelReconciliation?.duplicateFieldsCollapsed || [],
          reconciliationStatus:
            savedSummary?.adkExecutionBinding?.poModelReconciliation?.reconciliationStatus || null,
          reviewRequired: Boolean(
            savedSummary?.adkExecutionBinding?.poModelReconciliation?.reviewRequired
          )
        }
      : null,
    partnershipReview: partnershipOutput
      ? {
          reviewStatus: partnershipOutput.reviewStatus,
          consultationDeadline: partnershipOutput.consultationDeadline,
          assignedRoleOrDepartment: partnershipOutput.assignedRoleOrDepartment
        }
      : null
  },
  dbWriteOutcome,
  savedSummary,
  cloudReadback,
  stageTrace
};

writeReportAtomically(finalOut);
console.log(JSON.stringify(finalOut, null, 2));
