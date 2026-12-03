import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Firestore } from '@google-cloud/firestore';
import {
  assertPublicRunSummarySafe,
  buildPublicAgentRunSummary,
  sanitizeFreeText
} from '../src/agent-run-sanitizer.mjs';
import {
  buildQuoteDraftFromLiveReport,
  openApprovalWorkflowStore,
  validateDraftAgainstServerTruth
} from '../src/approval-workflow.mjs';
import {
  isFixedFixtureInquiryId,
  validateAndBuildCustomInquiryInput
} from '../src/custom-inquiry.mjs';
import { fixtures, rootDir } from '../src/store.mjs';

const DEFAULT_PUBLIC_URL = (process.env.QUOTE_OPS_PUBLIC_ORIGIN || 'http://127.0.0.1:4173');

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok.startsWith('--')) {
      const k = tok.slice(2);
      const nxt = argv[i + 1];
      if (!nxt || nxt.startsWith('--')) {
        args[k] = true;
      } else {
        args[k] = nxt;
        i += 1;
      }
    }
  }
  return args;
}

function readEventsJsonl(eventsPath) {
  if (!existsSync(eventsPath)) return [];
  const raw = readFileSync(eventsPath, 'utf8').trim();
  if (!raw) return [];
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // 마지막 줄이 기록 중일 때는 다음 폴링에서 읽음
    }
  }
  return out;
}

function createPresenterSink({
  backend = 'firestore',
  projectId = process.env.GOOGLE_CLOUD_PROJECT,
  databaseId = 'quote-ops-db',
  namespacePrefix = 'quote_ops',
  workflowDbPath = resolve(rootDir, 'var', 'approval-workflow.sqlite')
}) {
  if (backend === 'sqlite') {
    const wf = openApprovalWorkflowStore(workflowDbPath);
    return {
      async getCustomInquiry(inquiryId) {
        return wf.getCustomInquiry(inquiryId);
      },
      async saveCustomInquiry(record) {
        return wf.saveCustomInquiry(record);
      },
      async updateCustomInquiryLinks(inquiryId, patch) {
        return wf.updateCustomInquiryLinks(inquiryId, patch);
      },
      async saveRunSummary(summary) {
        assertPublicRunSummarySafe(summary);
        return wf.saveAgentRunSummary(summary);
      },
      async registerPendingDraft(draft) {
        return wf.registerOrUpdateDraft(draft);
      },
      async close() {
        wf.close();
      }
    };
  }

  // Secret Manager 서명 키 접근 없이 오직 공개 실행 요약·맞춤 요청 원본·PENDING_APPROVAL 초안만 기록
  process.env.GOOGLE_CLOUD_QUOTA_PROJECT = process.env.GOOGLE_CLOUD_QUOTA_PROJECT || projectId;
  const firestore = new Firestore({
    projectId,
    databaseId,
    ignoreUndefinedProperties: true
  });
  const runsCol = firestore.collection(`${namespacePrefix}_agent_runs`);
  const draftsCol = firestore.collection(`${namespacePrefix}_drafts`);
  const inquiriesCol = firestore.collection(`${namespacePrefix}_inquiries`);

  return {
    async getCustomInquiry(inquiryId) {
      if (typeof inquiryId !== 'string' || !inquiryId.trim()) return null;
      const snap = await inquiriesCol.doc(inquiryId.trim()).get();
      return snap.exists ? snap.data() : null;
    },
    async saveCustomInquiry(record) {
      const copy = structuredClone(record);
      copy.updatedAt = copy.updatedAt || new Date().toISOString();
      await inquiriesCol.doc(String(copy.inquiryId)).set(copy);
      return copy;
    },
    async updateCustomInquiryLinks(inquiryId, patch = {}) {
      if (typeof inquiryId !== 'string' || !inquiryId.trim()) return null;
      const ref = inquiriesCol.doc(inquiryId.trim());
      return firestore.runTransaction(async tx => {
        const snap = await tx.get(ref);
        if (!snap.exists) return null;
        const merged = {
          ...snap.data(),
          ...patch,
          updatedAt: new Date().toISOString()
        };
        tx.set(ref, merged);
        return merged;
      });
    },
    async saveRunSummary(summary) {
      assertPublicRunSummarySafe(summary);
      await runsCol.doc(String(summary.runId)).set(structuredClone(summary));
      return summary;
    },
    async registerPendingDraft(rawDraft) {
      const nowIso = new Date().toISOString();
      const draftCopy = structuredClone(rawDraft);
      const inquiryId = draftCopy.inquiry?.inquiryId || null;
      const serverInquiryRecord =
        inquiryId && !isFixedFixtureInquiryId(inquiryId)
          ? await this.getCustomInquiry(inquiryId)
          : null;
      const validation = validateDraftAgainstServerTruth(draftCopy, { serverInquiryRecord });
      if (!validation.valid) {
        throw new Error(`초안 서버 검산 실패: ${validation.reasons.join(' / ')}`);
      }
      draftCopy.draftSha256 = validation.draftSha256;
      const draftRef = draftsCol.doc(draftCopy.draftId);
      await firestore.runTransaction(async tx => {
        const snap = await tx.get(draftRef);
        if (snap.exists && snap.data()?.latestApproval) {
          // 이미 승인된 초안이 있다면 덮어쓰지 않음
          return;
        }
        tx.set(draftRef, {
          draftId: draftCopy.draftId,
          draftVersion: draftCopy.draftVersion,
          scenarioId: draftCopy.scenarioId,
          sourceRunId: draftCopy.sourceRunId || null,
          draftJson: JSON.stringify(draftCopy),
          draftSha256: draftCopy.draftSha256,
          validationValid: true,
          validationJson: JSON.stringify(validation),
          workflowStatus: 'PENDING_APPROVAL',
          latestApproval: null,
          createdAt: snap.exists ? snap.data().createdAt : nowIso,
          updatedAt: nowIso
        });
      });
      return draftCopy;
    },
    async close() {
      await firestore.terminate();
    }
  };
}

async function runLiveScenarioAndStream({
  scenarioId,
  customInquiryRecord = null,
  customRunId = null,
  publicBaseUrl,
  sink,
  maxLlmCalls = 14,
  timeoutSec = 105
}) {
  const ts = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\..+$/, '')
    .replace('T', '-');
  const shortTag = customInquiryRecord
    ? `custom-${customInquiryRecord.requestedQty}`
    : scenarioId === 'stock_600'
      ? '600'
      : scenarioId === 'stock_320'
        ? '320'
        : scenarioId;
  const runId = customRunId || `team-live-${shortTag}-${ts}-${randomUUID().slice(0, 6)}`;
  const inquiryKey = scenarioId === 'alt_b_relay_250' ? 'alt_b_relay_250' : 'default_500';
  const inquiryText = customInquiryRecord
    ? customInquiryRecord.inquiryText
    : fixtures.naturalLanguageInquiries[inquiryKey];
  const inquiryOverride = customInquiryRecord
    ? {
        inquiryId: customInquiryRecord.inquiryId,
        scenarioId: customInquiryRecord.scenarioId,
        customerId: customInquiryRecord.customerId,
        customerName: customInquiryRecord.customerName,
        customerLabel: customInquiryRecord.customerLabel,
        itemCode: customInquiryRecord.itemCode,
        itemName: customInquiryRecord.itemName,
        requestedQty: customInquiryRecord.requestedQty,
        requestedDeliveryDate: customInquiryRecord.requestedDeliveryDate
      }
    : null;
  const viewerUrl = `${publicBaseUrl}/?runId=${encodeURIComponent(runId)}`;

  console.log(
    JSON.stringify({
      phase: 'live_run_started',
      scenarioId,
      inquiryId: customInquiryRecord?.inquiryId || null,
      requestedQty: customInquiryRecord?.requestedQty || null,
      requestedDeliveryDate: customInquiryRecord?.requestedDeliveryDate || null,
      runId,
      viewerUrl
    })
  );

  const startedAt = new Date().toISOString();
  await sink.saveRunSummary(
    buildPublicAgentRunSummary({
      runId,
      scenarioId,
      inquiryId: customInquiryRecord?.inquiryId || null,
      isCustomInquiry: Boolean(customInquiryRecord),
      initialRequestedQty: customInquiryRecord?.requestedQty || null,
      initialRequestedDeliveryDate: customInquiryRecord?.requestedDeliveryDate || null,
      inquiryText,
      status: 'RUNNING',
      isLiveModel: true,
      startedAt,
      updatedAt: startedAt,
      events: []
    })
  );

  const runDir = resolve(rootDir, 'var', runId);
  const eventsPath = resolve(runDir, 'events.jsonl');
  const pythonBin =
    process.platform === 'win32'
      ? resolve(rootDir, '.venv-adk', 'Scripts', 'python.exe')
      : resolve(rootDir, '.venv-adk', 'bin', 'python');

  let lastSyncedEventCount = 0;
  let syncing = false;

  async function flushIncrementalEvents() {
    if (syncing) return;
    syncing = true;
    try {
      const evs = readEventsJsonl(eventsPath);
      if (evs.length > lastSyncedEventCount) {
        lastSyncedEventCount = evs.length;
        const partialSummary = buildPublicAgentRunSummary({
          runId,
          scenarioId,
          inquiryId: customInquiryRecord?.inquiryId || null,
          isCustomInquiry: Boolean(customInquiryRecord),
          initialRequestedQty: customInquiryRecord?.requestedQty || null,
          initialRequestedDeliveryDate: customInquiryRecord?.requestedDeliveryDate || null,
          inquiryText,
          status: 'RUNNING',
          isLiveModel: true,
          startedAt,
          updatedAt: new Date().toISOString(),
          events: evs
        });
        await sink.saveRunSummary(partialSummary);
      }
    } finally {
      syncing = false;
    }
  }

  const pollInterval = setInterval(() => {
    flushIncrementalEvents().catch(() => {});
  }, 600);

  let exitCode = 1;
  let stderrText = '';
  const pyArgs = [
    resolve(rootDir, 'scripts', 'run_team_collaboration.py'),
    '--case',
    'quote',
    '--scenario',
    scenarioId,
    '--run-id',
    runId,
    '--quote-max-llm-calls',
    String(maxLlmCalls),
    '--timeout-sec',
    String(timeoutSec)
  ];
  if (customInquiryRecord) {
    pyArgs.push(
      '--inquiry-id',
      String(customInquiryRecord.inquiryId),
      '--requested-qty',
      String(customInquiryRecord.requestedQty),
      '--requested-delivery-date',
      String(customInquiryRecord.requestedDeliveryDate),
      '--inquiry-text',
      String(customInquiryRecord.inquiryText)
    );
  }

  try {
    exitCode = await new Promise((resExit, rejExit) => {
      const proc = spawn(pythonBin, pyArgs, {
        cwd: rootDir,
        env: {
          ...process.env,
          GOOGLE_GENAI_USE_VERTEXAI: 'TRUE',
          GOOGLE_CLOUD_PROJECT: process.env.GOOGLE_CLOUD_PROJECT,
          GOOGLE_CLOUD_LOCATION: process.env.GOOGLE_CLOUD_LOCATION || 'global'
        },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      proc.stdout.on('data', () => {});
      proc.stderr.on('data', chunk => {
        stderrText += chunk.toString('utf8');
      });
      proc.on('error', rejExit);
      proc.on('exit', code => resExit(code ?? 1));
    });
  } finally {
    clearInterval(pollInterval);
  }

  const finalEvents = readEventsJsonl(eventsPath);
  const completedAt = new Date().toISOString();
  const reportPath = resolve(runDir, 'report.json');
  const rawRunPath = resolve(runDir, 'raw-run.json');
  const failurePath = resolve(runDir, 'failure-report.json');

  if (exitCode === 0 && existsSync(reportPath)) {
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    const rawRun = existsSync(rawRunPath)
      ? JSON.parse(readFileSync(rawRunPath, 'utf8'))
      : null;
    const caseReport = (report.cases || [])[0];
    const modelCallCount = rawRun?.cases?.[0]?.modelCalls?.length ?? null;

    if (caseReport && caseReport.casePassed === true) {
      const linkedDraftId = `DRAFT-LIVE-${runId}`;
      const verifiedDraft = buildQuoteDraftFromLiveReport({
        reportPath,
        draftId: linkedDraftId,
        inquiryOverride
      });
      await sink.registerPendingDraft(verifiedDraft);
      if (customInquiryRecord?.inquiryId) {
        await sink.updateCustomInquiryLinks(customInquiryRecord.inquiryId, {
          latestLiveRunId: runId,
          latestLiveDraftId: linkedDraftId
        });
      }

      const finalSummary = buildPublicAgentRunSummary({
        runId,
        scenarioId,
        inquiryId: customInquiryRecord?.inquiryId || null,
        isCustomInquiry: Boolean(customInquiryRecord),
        initialRequestedQty: customInquiryRecord?.requestedQty || null,
        initialRequestedDeliveryDate: customInquiryRecord?.requestedDeliveryDate || null,
        inquiryText,
        status: 'COMPLETED',
        isLiveModel: true,
        startedAt,
        updatedAt: completedAt,
        completedAt,
        events: finalEvents,
        modelCallCount,
        gradedCase: caseReport,
        linkedDraftId
      });
      await sink.saveRunSummary(finalSummary);

      return {
        ok: true,
        scenarioId,
        inquiryId: customInquiryRecord?.inquiryId || null,
        requestedQty: finalSummary.requestedQty,
        requestedDeliveryDate: finalSummary.requestedDeliveryDate,
        runId,
        viewerUrl,
        linkedDraftId,
        modelCallCount: finalSummary.modelCallCount,
        mcpCallCount: finalSummary.mcpCallCount,
        mcpToolSequence: finalSummary.mcpToolSequence,
        inboundLookupPerformed: finalSummary.decisionSummary.inboundLookupPerformed
      };
    }
  }

  let failReason = `실행 종료 코드=${exitCode}`;
  if (existsSync(reportPath)) {
    try {
      const rep = JSON.parse(readFileSync(reportPath, 'utf8'));
      const c0 = (rep.cases || [])[0];
      const disc =
        c0?.collaborationChecks?.responseDraftDiscrepancies?.[0] ||
        c0?.collaborationChecks?.auditDiscrepancies?.[0];
      if (disc) failReason = `초안 검증 차단: ${disc}`;
    } catch {}
  } else if (existsSync(failurePath)) {
    try {
      const fp = JSON.parse(readFileSync(failurePath, 'utf8'));
      failReason = fp.failureReason || failReason;
    } catch {}
  } else if (stderrText.trim()) {
    failReason = stderrText.trim().split(/\r?\n/).slice(-2).join(' ');
  }

  if (customInquiryRecord?.inquiryId) {
    await sink.updateCustomInquiryLinks(customInquiryRecord.inquiryId, {
      latestLiveRunId: runId
    });
  }

  const failedSummary = buildPublicAgentRunSummary({
    runId,
    scenarioId,
    inquiryId: customInquiryRecord?.inquiryId || null,
    isCustomInquiry: Boolean(customInquiryRecord),
    initialRequestedQty: customInquiryRecord?.requestedQty || null,
    initialRequestedDeliveryDate: customInquiryRecord?.requestedDeliveryDate || null,
    inquiryText,
    status: 'FAILED',
    isLiveModel: true,
    startedAt,
    updatedAt: completedAt,
    completedAt,
    events: finalEvents,
    failureReasonKo: sanitizeFreeText(failReason, 220)
  });
  await sink.saveRunSummary(failedSummary);
  throw new Error(`[${scenarioId}] 실행 실패(runId=${runId}): ${failedSummary.failureReasonKo}`);
}

async function syncSavedRunWithoutModelCall({ runId, publicBaseUrl, sink }) {
  const runDir = resolve(rootDir, 'var', runId);
  const rawRunPath = resolve(runDir, 'raw-run.json');
  const reportPath = resolve(runDir, 'report.json');
  if (!existsSync(rawRunPath) || !existsSync(reportPath)) {
    throw new Error(`로컬에 보존된 실행 기록을 찾을 수 없습니다: ${runId}`);
  }
  const rawRun = JSON.parse(readFileSync(rawRunPath, 'utf8'));
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  const rawCase = rawRun.cases[0];
  const caseReport = report.cases[0];
  if (!caseReport?.casePassed) {
    throw new Error(`통과하지 않은 실행 기록은 완료 기록으로 동기화할 수 없습니다: ${runId}`);
  }
  const linkedDraftId = `DRAFT-LIVE-${runId}`;
  const rawOverride = rawCase.inquiryOverride || caseReport.inquiryOverride || null;
  const verifiedDraft = buildQuoteDraftFromLiveReport({
    reportPath,
    draftId: linkedDraftId,
    inquiryOverride: rawOverride
  });
  await sink.registerPendingDraft(verifiedDraft);
  if (rawOverride?.inquiryId) {
    await sink.updateCustomInquiryLinks(rawOverride.inquiryId, {
      latestLiveRunId: runId,
      latestLiveDraftId: linkedDraftId
    });
  }

  const startedAt = rawRun.executedAt || new Date().toISOString();
  const completedAt = report.gradedAt || startedAt;
  const summary = buildPublicAgentRunSummary({
    runId,
    scenarioId: rawCase.scenarioId,
    inquiryId: rawOverride?.inquiryId || null,
    isCustomInquiry: Boolean(rawOverride?.inquiryId),
    initialRequestedQty: rawOverride?.requestedQty || null,
    initialRequestedDeliveryDate: rawOverride?.requestedDeliveryDate || null,
    inquiryText: rawCase.inquiryText,
    status: 'COMPLETED',
    isLiveModel: true,
    startedAt,
    updatedAt: completedAt,
    completedAt,
    events: rawCase.events || [],
    modelCallCount: (rawCase.modelCalls || []).length,
    gradedCase: caseReport,
    linkedDraftId
  });
  await sink.saveRunSummary(summary);
  return {
    ok: true,
    reusedSavedRunWithoutModelCall: true,
    scenarioId: rawCase.scenarioId,
    runId,
    viewerUrl: `${publicBaseUrl}/?runId=${encodeURIComponent(runId)}`,
    linkedDraftId
  };
}

const args = parseArgs(process.argv);
const publicBaseUrl = String(args['public-url'] || process.env.QUOTE_OPS_PUBLIC_URL || DEFAULT_PUBLIC_URL).replace(
  /\/+$/,
  ''
);
const backend = args.backend || 'firestore';
const sink = createPresenterSink({
  backend,
  projectId: args.project || process.env.GOOGLE_CLOUD_PROJECT,
  databaseId: args.database || process.env.QUOTE_OPS_FIRESTORE_DATABASE_ID || 'quote-ops-db',
  workflowDbPath: args['workflow-db']
    ? resolve(args['workflow-db'])
    : resolve(rootDir, 'var', 'approval-workflow.sqlite')
});

try {
  if (args['sync-existing-run']) {
    const res = await syncSavedRunWithoutModelCall({
      runId: String(args['sync-existing-run']),
      publicBaseUrl,
      sink
    });
    console.log(JSON.stringify(res, null, 2));
  } else if (
    args['inquiry-id'] ||
    args.qty !== undefined ||
    args['requested-qty'] !== undefined ||
    args['delivery-date'] !== undefined ||
    args['requested-delivery-date'] !== undefined
  ) {
    let customInquiryRecord = null;
    if (args['inquiry-id']) {
      const targetInquiryId = String(args['inquiry-id']).trim();
      customInquiryRecord = await sink.getCustomInquiry(targetInquiryId);
      if (!customInquiryRecord) {
        throw new Error(
          `저장소(${backend})에서 맞춤 견적 요청 원본(inquiryId=${targetInquiryId})을 찾을 수 없습니다.`
        );
      }
    } else {
      const parsed = validateAndBuildCustomInquiryInput({
        scenarioId: args.scenario ? String(args.scenario) : 'stock_320',
        requestedQty: args.qty ?? args['requested-qty'],
        requestedDeliveryDate: args['delivery-date'] ?? args['requested-delivery-date']
      });
      if (!parsed.valid) {
        throw new Error(
          `맞춤 견적 입력 오류(${parsed.code} · 500개 자동 대체 금지): ${parsed.error}`
        );
      }
      customInquiryRecord = await sink.saveCustomInquiry(parsed.inquiryRecord);
    }

    const out = await runLiveScenarioAndStream({
      scenarioId: customInquiryRecord.scenarioId,
      customInquiryRecord,
      customRunId: args['run-id'] ? String(args['run-id']) : null,
      publicBaseUrl,
      sink,
      maxLlmCalls: Number(args['max-llm-calls'] || 14),
      timeoutSec: Number(args['timeout-sec'] || 105)
    });
    const summaryOut = {
      executedAt: new Date().toISOString(),
      publicBaseUrl,
      results: [out]
    };
    writeFileSync(
      resolve(rootDir, 'var', 'latest-custom-presenter-live-run.json'),
      JSON.stringify(summaryOut, null, 2)
    );
    console.log(JSON.stringify(summaryOut, null, 2));
  } else {
    const target = args.scenario || 'pair';
    const scenarios = target === 'pair' ? ['stock_600', 'stock_320'] : [target];
    const results = [];
    for (const sc of scenarios) {
      const out = await runLiveScenarioAndStream({
        scenarioId: sc,
        customRunId: scenarios.length === 1 && args['run-id'] ? String(args['run-id']) : null,
        publicBaseUrl,
        sink,
        maxLlmCalls: Number(args['max-llm-calls'] || 14),
        timeoutSec: Number(args['timeout-sec'] || 105)
      });
      results.push(out);
    }
    const summaryOut = {
      executedAt: new Date().toISOString(),
      publicBaseUrl,
      results
    };
    writeFileSync(
      resolve(rootDir, 'var', 'latest-presenter-live-runs.json'),
      JSON.stringify(summaryOut, null, 2)
    );
    console.log(JSON.stringify(summaryOut, null, 2));
  }
} finally {
  await sink.close();
}
