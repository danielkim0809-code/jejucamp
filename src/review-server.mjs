import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixtures, rootDir } from './store.mjs';
import {
  buildQuoteDraftFromScenario,
  openApprovalWorkflowStore
} from './approval-workflow.mjs';
import { validateAndBuildCustomInquiryInput } from './custom-inquiry.mjs';
import {
  buildClearSessionCookieHeader,
  buildSetSessionCookieHeader,
  getAuthConfigurationPublicSummary,
  issueSignedDemoSession,
  redactSecretsForPublicOutput,
  verifyRequestDemoSession,
  verifyRolePasscodeConstantTime
} from './demo-auth.mjs';
import {
  getCompanyApprovalPolicy,
  getSecurityAndAuditGovernanceStatus
} from './erp-planning.mjs';
import {
  DOCUMENT_SECURITY_LIMITS,
  SUPPORTED_DOCUMENT_FORMATS,
  parseBusinessDocumentBuffer
} from './document-parser.mjs';
import { sanitizeDocumentIntakeRecordForOutput } from './document-intake.mjs';
import {
  SYNTHETIC_DOCUMENT_SAMPLES,
  listSyntheticDocumentSampleMetadata
} from './synthetic-doc-fixtures.mjs';
import { connectInternalErpExecutionMcp } from './internal-erp-mcp-client.mjs';
import { openTestInboxStore } from './test-inbox.mjs';
import { listProfiles, skillReply } from './industry-skills.mjs';

const SAFE_IDENTIFIER_RE = /^[A-Za-z0-9._:-]{1,120}$/;
const ALLOWED_SCENARIO_IDS = new Set(Object.keys(fixtures.scenarioOverrides || {}));
const FORBIDDEN_PATH_BODY_KEYS = new Set([
  'reportPath',
  'filePath',
  'dbPath',
  'workflowDbPath',
  'testInboxDbPath',
  'referenceDbPath',
  'sourcePath',
  'localPath'
]);

const DEMO_CASES_JSON_PATH = resolve(rootDir, 'data', 'verified-demo-cases.json');

function readOptionalJson(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

const bundledDemoCases = readOptionalJson(DEMO_CASES_JSON_PATH);

function findForbiddenPathKey(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 5) return null;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const hit = findForbiddenPathKey(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_PATH_BODY_KEYS.has(k)) {
      return k;
    }
    const nested = findForbiddenPathKey(v, depth + 1);
    if (nested) return nested;
  }
  return null;
}

function isSafeIdentifier(value) {
  return (
    typeof value === 'string' &&
    SAFE_IDENTIFIER_RE.test(value) &&
    !value.includes('..') &&
    !value.includes('/') &&
    !value.includes('\\')
  );
}

function buildSeededScenarioDraft({
  scenarioId,
  draftId = null,
  useLiveSeed = true,
  referenceDbPath = null
}) {
  const seed = useLiveSeed ? bundledDemoCases?.verifiedScenarioDraftSeeds?.[scenarioId] : null;
  return buildQuoteDraftFromScenario({
    scenarioId,
    draftId,
    sourceRunId: seed?.sourceRunId || 'synthetic-verified-baseline',
    renderedCustomerMessage: seed?.renderedCustomerMessage,
    toolCallSummary: seed?.toolCallSummary || null,
    referenceDbPath
  });
}

function pickLatestFixed500ComparisonRun(runs, scenarioId) {
  const isBaseline500 = r =>
    r.scenarioId === scenarioId &&
    !r.isCustomInquiry &&
    (r.requestedQty === undefined || r.requestedQty === null || r.requestedQty === 500);
  return (
    runs.find(r => isBaseline500(r) && r.status === 'COMPLETED') ||
    runs.find(r => isBaseline500(r)) ||
    runs.find(r => r.scenarioId === scenarioId && r.status === 'COMPLETED') ||
    runs.find(r => r.scenarioId === scenarioId) ||
    null
  );
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const sanitized = redactSecretsForPublicOutput(payload);
  const body = JSON.stringify(sanitized, null, 2);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders
  });
  res.end(body);
}

function readJsonBody(req, { maxBytes = 512 * 1024 } = {}) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let totalBytes = 0;
    req.on('data', chunk => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        const err = new Error(
          `요청 본문이 허용 크기(${Math.round(maxBytes / 1024)}KB)를 초과했습니다.`
        );
        err.code = 'REQUEST_BODY_TOO_LARGE';
        rejectBody(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolveBody({});
        return;
      }
      try {
        resolveBody(JSON.parse(raw));
      } catch {
        rejectBody(new Error('유효한 JSON 본문이 아닙니다.'));
      }
    });
    req.on('error', rejectBody);
  });
}

function isHttpsRequest(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  return proto === 'https' || Boolean(process.env.K_SERVICE);
}

export function createReviewAppServer({
  storageBackend = process.env.QUOTE_OPS_STORAGE_BACKEND ||
    (process.env.K_SERVICE ? 'firestore' : 'sqlite'),
  firestoreProjectId = process.env.GOOGLE_CLOUD_PROJECT,
  firestoreDatabaseId = process.env.QUOTE_OPS_FIRESTORE_DATABASE_ID || 'quote-ops-db',
  firestoreNamespacePrefix = process.env.QUOTE_OPS_COLLECTION_PREFIX || 'quote_ops',
  workflowDbPath = resolve(rootDir, 'var', 'approval-workflow.sqlite'),
  testInboxDbPath = resolve(rootDir, 'var', 'test-inbox.sqlite'),
  referenceDbPath = null,
  seedInitialDrafts = true,
  clock = null
} = {}) {
  if (process.env.K_SERVICE && storageBackend !== 'firestore') {
    throw new Error(
      'Cloud Run 실행 환경에서는 로컬 SQLite 대신 클라우드 영속 저장소(storageBackend=firestore)만 허용됩니다.'
    );
  }

  // 공개 HTTP 요청 본문/쿼리의 시각(now)은 절대 신뢰하지 않으며, 오직 서버 시계(격리 테스트 시에만 in-process clock 함수)만 사용한다.
  const serverClockFn =
    !process.env.K_SERVICE && typeof clock === 'function' ? clock : () => new Date().toISOString();
  function getServerNowIso() {
    const raw = serverClockFn();
    return raw instanceof Date ? raw.toISOString() : new Date(raw || Date.now()).toISOString();
  }

  const assets = new Map([
    ['/', ['index.html', 'text/html']], ['/index.html', ['index.html', 'text/html']],
    ['/workspace', ['workspace.html', 'text/html']], ['/workspace.css', ['workspace.css', 'text/css']],
    ['/workspace.js', ['workspace.js', 'text/javascript']], ['/channels', ['channels.html', 'text/html']],
    ['/channels.js', ['channels.js', 'text/javascript']], ['/channels.css', ['channels.css', 'text/css']]
  ]);
  let workflowStore = null;
  let inboxStore = null;
  let agentRunStore = null;
  let internalErpMcp = null;

  const readyPromise = (async () => {
    if (storageBackend === 'firestore') {
      const { openFirestoreQuoteOpsStores } = await import('./cloud-firestore-store.mjs');
      const cloudStores = openFirestoreQuoteOpsStores({
        projectId: firestoreProjectId,
        databaseId: firestoreDatabaseId,
        namespacePrefix: firestoreNamespacePrefix,
        referenceDbPath: null
      });
      workflowStore = cloudStores.workflowStore;
      inboxStore = cloudStores.inboxStore;
      agentRunStore = cloudStores.agentRunStore;

      if (seedInitialDrafts) {
        for (const scenarioId of ['stock_600', 'stock_320', 'partial_inbound_50']) {
          const draft = buildSeededScenarioDraft({
            scenarioId,
            draftId: `DRAFT-INIT-${scenarioId.toUpperCase()}`,
            useLiveSeed: true,
            referenceDbPath: null
          });
          await workflowStore.seedInitialDraftIfAbsent(draft);
        }
      }
    } else {
      workflowStore = openApprovalWorkflowStore(workflowDbPath, { referenceDbPath });
      inboxStore = openTestInboxStore(testInboxDbPath);
      agentRunStore = {
        saveAgentRunSummary: s => workflowStore.saveAgentRunSummary(s),
        getAgentRunSummary: id => workflowStore.getAgentRunSummary(id),
        listAgentRunSummaries: opts => workflowStore.listAgentRunSummaries(opts)
      };

      if (seedInitialDrafts && workflowStore.listDraftSummaries().length === 0) {
        for (const scenarioId of ['stock_600', 'stock_320', 'partial_inbound_50']) {
          const draft = buildSeededScenarioDraft({
            scenarioId,
            draftId: `DRAFT-INIT-${scenarioId.toUpperCase()}`,
            useLiveSeed: true,
            referenceDbPath
          });
          workflowStore.registerOrUpdateDraft(draft);
        }
      }
    }

    internalErpMcp = await connectInternalErpExecutionMcp({
      storageBackend,
      firestoreProjectId,
      firestoreDatabaseId,
      firestoreNamespacePrefix,
      workflowDbPath: storageBackend === 'firestore' ? null : workflowDbPath,
      testInboxDbPath: storageBackend === 'firestore' ? null : testInboxDbPath,
      referenceDbPath: storageBackend === 'firestore' ? null : referenceDbPath
    });
  })();

  async function requireAuthenticatedPrincipal(
    req,
    res,
    { allowedRoles, actionName, draftId = null, body = null }
  ) {
    const serverNowIso = getServerNowIso();
    const sessionCheck = verifyRequestDemoSession(req, { now: serverNowIso });
    if (!sessionCheck.authenticated) {
      await workflowStore.recordSecurityAuditEvent({
        eventAt: serverNowIso,
        category: 'AUTH',
        severity: 'HIGH',
        outcome: 'BLOCKED',
        eventType: 'UNAUTHENTICATED_ACTION_BLOCKED',
        actorUserId: null,
        actorRole: null,
        draftId,
        detail: {
          actionName,
          reasonCode: sessionCheck.reasonCode,
          attemptedClientRole: body?.role || null,
          attemptedClientApproverId: body?.approverId || body?.ceoUserId || null
        }
      });
      sendJson(res, 401, {
        allowed: false,
        approved: false,
        decided: false,
        published: false,
        createdCount: 0,
        code: 'AUTHENTICATION_REQUIRED',
        error:
          '서버 서명 인증 세션이 필요합니다. 임의로 이름·역할을 입력하거나 공개 드롭다운만 바꿔서는 승인·결재·사내 반영을 수행할 수 없습니다.'
      });
      return null;
    }

    const principal = sessionCheck.principal;
    if (!allowedRoles.includes(principal.role)) {
      await workflowStore.recordSecurityAuditEvent({
        eventAt: serverNowIso,
        category: 'AUTHORIZATION',
        severity: 'HIGH',
        outcome: 'BLOCKED',
        eventType: 'INSUFFICIENT_ROLE_PERMISSION_BLOCKED',
        actorUserId: principal.userId,
        actorRole: principal.role,
        draftId,
        detail: {
          actionName,
          requiredRoles: allowedRoles,
          actualRole: principal.role
        }
      });
      sendJson(res, 403, {
        allowed: false,
        approved: false,
        decided: false,
        published: false,
        createdCount: 0,
        code: 'INSUFFICIENT_ROLE_PERMISSION',
        error: `현재 인증된 역할(${principal.role})로는 이 작업(${actionName} · 허용 역할: ${allowedRoles.join(', ')})을 수행할 권한이 없습니다.`
      });
      return null;
    }

    const claimedRole = body?.role ? String(body.role).trim().toUpperCase() : null;
    const claimedUserId =
      body?.approverId !== undefined && body?.approverId !== null && String(body.approverId).trim()
        ? String(body.approverId).trim()
        : body?.ceoUserId !== undefined && body?.ceoUserId !== null && String(body.ceoUserId).trim()
          ? String(body.ceoUserId).trim()
          : null;

    if (
      (claimedRole && claimedRole !== principal.role) ||
      (claimedUserId && claimedUserId !== principal.userId)
    ) {
      await workflowStore.recordSecurityAuditEvent({
        eventAt: serverNowIso,
        category: 'AUTHORIZATION',
        severity: 'HIGH',
        outcome: 'BLOCKED',
        eventType: 'CLIENT_IDENTITY_OR_ROLE_SPOOF_BLOCKED',
        actorUserId: principal.userId,
        actorRole: principal.role,
        draftId,
        detail: {
          actionName,
          claimedRole,
          claimedUserId,
          authenticatedUserId: principal.userId,
          authenticatedRole: principal.role
        }
      });
      sendJson(res, 403, {
        allowed: false,
        approved: false,
        decided: false,
        published: false,
        createdCount: 0,
        code: 'IDENTITY_OR_ROLE_SPOOF_BLOCKED',
        error:
          '요청 본문의 사용자 ID 또는 역할이 서버 인증 세션 신원과 일치하지 않아 위변조 시도로 차단되었습니다.'
      });
      return null;
    }

    return principal;
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = url.pathname;

      for (const qk of url.searchParams.keys()) {
        if (FORBIDDEN_PATH_BODY_KEYS.has(qk)) {
          sendJson(res, 400, {
            allowed: false,
            code: 'ARBITRARY_FILE_PATH_FORBIDDEN',
            error: `공개 요청에서 임의 로컬 파일 경로 파라미터(${qk})는 허용되지 않습니다.`
          });
          return;
        }
      }

      if (req.method === 'GET' && assets.has(pathname)) {
        const [file, type] = assets.get(pathname);
        res.writeHead(200, {'Content-Type': type + '; charset=utf-8', 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff'});
        res.end(readFileSync(resolve(rootDir, 'public', file)));
        return;
      }
      if (req.method === 'GET' && pathname === '/api/industry-profiles') {
        sendJson(res, 200, {profiles:listProfiles()});
        return;
      }
      const skill = pathname.match(/^\/kakao\/skill\/([a-z][a-z0-9-]*)$/);
      if (req.method === 'POST' && skill) {
        let payload;
        try { payload = await readJsonBody(req, {maxBytes:32768}); }
        catch { sendJson(res, 400, {error:'유효한 스킬 요청 JSON이 필요합니다.'}); return; }
        const utterance = payload?.userRequest?.utterance;
        if (typeof utterance !== 'string' || !utterance.trim() || utterance.length > 1000) {
          sendJson(res, 400, {error:'1~1000자 발화가 필요합니다.'}); return;
        }
        const reply = skillReply(skill[1], utterance);
        sendJson(res, reply ? 200 : 404, reply || {error:'등록되지 않은 업종입니다.'});
        return;
      }
      await readyPromise;
      if (req.method === 'GET' && pathname === '/api/health') {
        const governance = getSecurityAndAuditGovernanceStatus({ storageBackend });
        const policy = getCompanyApprovalPolicy();
        sendJson(res, 200, {
          status: 'ok',
          storageBackend: storageBackend === 'firestore' ? 'cloud_firestore' : 'local_sqlite',
          cloudRuntime: {
            isCloudRun: Boolean(process.env.K_SERVICE),
            serviceName: process.env.K_SERVICE || null,
            revisionName: process.env.K_REVISION || null,
            firestoreDatabaseId: storageBackend === 'firestore' ? firestoreDatabaseId : null
          },
          companyApprovalPolicy: policy,
          securityAndGovernance: governance,
          safetyBoundary: {
            isSyntheticOnly: true,
            agentApprovalToolExposed: false,
            agentInboxPublishToolExposed: false,
            agentErpExecutionToolExposed: false,
            internalErpMcpServerActive: Boolean(internalErpMcp),
            commercialSentinelConnected: false,
            structuredSecurityAuditEnabled: true,
            arbitraryFilePathAllowed: false,
            inventoryDeducted: false,
            realCustomerOrExternalEmailSent: false,
            externalCompanyApiCalled: false
          }
        });
        return;
      }


      // ---------- 인증 세션 엔드포인트 ----------
      if (req.method === 'GET' && pathname === '/api/auth/me') {
        const sessionCheck = verifyRequestDemoSession(req, { now: getServerNowIso() });
        sendJson(res, 200, {
          authenticated: sessionCheck.authenticated,
          user: sessionCheck.principal
            ? {
                sessionId: sessionCheck.principal.sessionId,
                userId: sessionCheck.principal.userId,
                displayName: sessionCheck.principal.displayName,
                role: sessionCheck.principal.role,
                roleLabelKo: sessionCheck.principal.roleLabelKo,
                issuedAt: sessionCheck.principal.issuedAt,
                expiresAt: sessionCheck.principal.expiresAt
              }
            : null,
          authConfig: getAuthConfigurationPublicSummary()
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/login') {
        const body = await readJsonBody(req);
        const forbiddenKey = findForbiddenPathKey(body);
        if (forbiddenKey) {
          sendJson(res, 400, {
            loggedIn: false,
            code: 'ARBITRARY_FILE_PATH_FORBIDDEN',
            error: `공개 요청에서는 ${forbiddenKey} 등 임의의 로컬 파일 경로를 허용하지 않습니다.`
          });
          return;
        }
        const serverNowIso = getServerNowIso();
        const roleInput = String(body.role || '').trim().toUpperCase();
        const check = verifyRolePasscodeConstantTime(roleInput, body.accessCode);
        if (!check.valid) {
          await workflowStore.recordSecurityAuditEvent({
            eventAt: serverNowIso,
            category: 'AUTH',
            severity: 'WARN',
            outcome: 'BLOCKED',
            eventType: 'DEMO_ROLE_LOGIN_FAILED',
            actorUserId: null,
            actorRole: roleInput || null,
            draftId: null,
            detail: {
              attemptedRole: roleInput || null,
              reasonCode: check.reasonCode
            }
          });
          sendJson(res, 401, {
            loggedIn: false,
            code: check.reasonCode,
            error:
              check.reasonCode === 'ROLE_CREDENTIAL_NOT_CONFIGURED'
                ? '서버에 해당 데모 역할의 인증 시크릿이 아직 설정되지 않았습니다.'
                : '역할 인증코드가 일치하지 않습니다. 임의 입력으로는 로그인할 수 없습니다.'
          });
          return;
        }

        const issued = issueSignedDemoSession({
          role: roleInput,
          ttlSeconds: body.ttlSeconds ?? 3600,
          now: serverNowIso
        });
        const cookieHeader = buildSetSessionCookieHeader(issued.rawCookieValue, {
          maxAgeSeconds: issued.maxAgeSeconds,
          isSecure: isHttpsRequest(req)
        });

        await workflowStore.recordSecurityAuditEvent({
          eventAt: serverNowIso,
          category: 'AUTH',
          severity: 'INFO',
          outcome: 'ALLOWED',
          eventType: 'DEMO_ROLE_LOGIN_SUCCESS',
          actorUserId: check.identity.userId,
          actorRole: check.identity.role,
          draftId: null,
          detail: {
            sessionId: issued.publicSessionInfo.sessionId,
            expiresAt: issued.publicSessionInfo.expiresAt
          }
        });

        sendJson(
          res,
          200,
          {
            loggedIn: true,
            session: issued.publicSessionInfo
          },
          { 'Set-Cookie': cookieHeader }
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/logout') {
        const serverNowIso = getServerNowIso();
        const sessionCheck = verifyRequestDemoSession(req, { now: serverNowIso });
        if (sessionCheck.authenticated) {
          await workflowStore.recordSecurityAuditEvent({
            eventAt: serverNowIso,
            category: 'AUTH',
            severity: 'INFO',
            outcome: 'ALLOWED',
            eventType: 'DEMO_ROLE_LOGOUT',
            actorUserId: sessionCheck.principal.userId,
            actorRole: sessionCheck.principal.role,
            draftId: null,
            detail: { sessionId: sessionCheck.principal.sessionId }
          });
        }
        sendJson(
          res,
          200,
          { loggedOut: true },
          { 'Set-Cookie': buildClearSessionCookieHeader({ isSecure: isHttpsRequest(req) }) }
        );
        return;
      }

      // ---------- 기본 공개 통합 개요 (모든 승인 대기·ERP 반영 결과 공개 열람) ----------
      if (req.method === 'GET' && pathname === '/api/overview') {
        const serverNowIso = getServerNowIso();
        const sessionCheck = verifyRequestDemoSession(req, { now: serverNowIso });
        const liveComparison = bundledDemoCases?.liveComparison || null;
        const vertexSearchStatus = bundledDemoCases?.vertexSearchStatus || null;
        const [
          allReceipts,
          draftSummaries,
          totalCount,
          agentRuns,
          customInquiries,
          ceoRequests,
          quoteLedger,
          productionPlans,
          capacityLedger,
          securityAudits,
          docIntakes,
          poOrderReviews,
          partnershipReviews
        ] = await Promise.all([
          inboxStore.listReceiptSummaries(),
          workflowStore.listDraftSummaries({ now: serverNowIso }),
          inboxStore.countReceipts(),
          agentRunStore.listAgentRunSummaries({ limit: 20 }),
          workflowStore.listCustomInquiries({ limit: 20 }),
          workflowStore.listCeoApprovalRequests({ limit: 30 }),
          workflowStore.listQuoteLedgerEntries({ limit: 30 }),
          workflowStore.listProductionPlans({ limit: 30 }),
          workflowStore.getCapacityLedgerSummary(),
          workflowStore.listSecurityAuditEvents({ limit: 30 }),
          workflowStore.listDocumentIntakeRecords({ limit: 30 }),
          workflowStore.listPoOrderReviews({ limit: 30 }),
          workflowStore.listPartnershipReviews({ limit: 30 })
        ]);
        const latest600 = pickLatestFixed500ComparisonRun(agentRuns, 'stock_600');
        const latest320 = pickLatestFixed500ComparisonRun(agentRuns, 'stock_320');
        const receiptsByDraft = new Map();
        for (const rcpt of allReceipts) {
          if (!receiptsByDraft.has(rcpt.draftId)) {
            receiptsByDraft.set(rcpt.draftId, []);
          }
          receiptsByDraft.get(rcpt.draftId).push(rcpt.receiptNumber);
        }

        const drafts = draftSummaries.map(d => {
          const publishedNums = receiptsByDraft.get(d.draftId) || [];
          return {
            ...d,
            publishedReceiptNumbers: publishedNums,
            latestReceiptNumber: publishedNums[0] || null
          };
        });

        const pendingCeoCount = ceoRequests.filter(
          r => r.status === 'PENDING_CEO_DECISION'
        ).length;

        sendJson(res, 200, {
          mode:
            storageBackend === 'firestore'
              ? 'cloud_run_firestore_synthetic_demo'
              : 'local_synthetic_review_and_approval',
          storageBackend: storageBackend === 'firestore' ? 'cloud_firestore' : 'local_sqlite',
          cloudRuntime: {
            isCloudRun: Boolean(process.env.K_SERVICE),
            serviceName: process.env.K_SERVICE || null,
            revisionName: process.env.K_REVISION || null,
            firestoreDatabaseId: storageBackend === 'firestore' ? firestoreDatabaseId : null
          },
          auth: {
            authenticated: sessionCheck.authenticated,
            user: sessionCheck.principal || null,
            config: getAuthConfigurationPublicSummary()
          },
          companyApprovalPolicy: getCompanyApprovalPolicy(),
          securityAndGovernance: getSecurityAndAuditGovernanceStatus({ storageBackend }),
          safetyBoundary: {
            isSyntheticOnly: true,
            publicVisitorCanInvokeModel: false,
            agentApprovalToolExposed: false,
            agentInboxPublishToolExposed: false,
            agentErpExecutionToolExposed: false,
            internalErpMcpServerActive: Boolean(internalErpMcp),
            commercialSentinelConnected: false,
            structuredSecurityAuditEnabled: true,
            arbitraryFilePathAllowed: false,
            inventoryDeducted: false,
            realCustomerOrExternalEmailSent: false,
            externalCompanyApiCalled: false
          },
          liveComparison,
          vertexSearchStatus,
          customInquiries,
          agentRuns: {
            runs: agentRuns,
            latestComparisonPair: {
              stock_600: latest600,
              stock_320: latest320
            }
          },
          drafts,
          ceoApprovalInbox: {
            pendingCount: pendingCeoCount,
            totalCount: ceoRequests.length,
            requests: ceoRequests
          },
          erpQuoteLedger: {
            totalCount: quoteLedger.length,
            quotes: quoteLedger
          },
          erpProductionPlans: {
            totalCount: productionPlans.length,
            plans: productionPlans,
            capacityLedger
          },
          documentIntake: {
            totalCount: docIntakes.length,
            supportedFormats: Object.values(SUPPORTED_DOCUMENT_FORMATS),
            securityLimits: DOCUMENT_SECURITY_LIMITS,
            sampleCatalog: listSyntheticDocumentSampleMetadata(),
            records: docIntakes,
            poOrderReviews,
            partnershipReviews
          },
          securityAuditLogs: {
            totalCount: securityAudits.length,
            events: securityAudits
          },
          testInbox: {
            totalCount,
            receipts: allReceipts
          }
        });
        return;
      }

      // ---------- 대표 승인 요청함 공개 열람 및 대표 결재 API ----------
      if (pathname === '/api/ceo-requests' && req.method === 'GET') {
        const statusFilter = url.searchParams.get('status') || null;
        const requests = await workflowStore.listCeoApprovalRequests({
          status: statusFilter,
          limit: 50
        });
        sendJson(res, 200, {
          totalCount: requests.length,
          pendingCount: requests.filter(r => r.status === 'PENDING_CEO_DECISION').length,
          requests
        });
        return;
      }

      const ceoReqMatch = pathname.match(/^\/api\/ceo-requests\/([^/]+)(?:\/(decide))?$/);
      if (ceoReqMatch) {
        const requestId = decodeURIComponent(ceoReqMatch[1]);
        const sub = ceoReqMatch[2] || null;
        if (!isSafeIdentifier(requestId)) {
          sendJson(res, 400, { code: 'INVALID_REQUEST_ID', error: '유효하지 않은 requestId입니다.' });
          return;
        }
        if (req.method === 'GET' && !sub) {
          const reqDoc = await workflowStore.getCeoApprovalRequest(requestId);
          if (!reqDoc) {
            sendJson(res, 404, {
              found: false,
              code: 'CEO_REQUEST_NOT_FOUND',
              error: `대표 승인 요청 건을 찾을 수 없습니다: ${requestId}`
            });
            return;
          }
          sendJson(res, 200, { found: true, request: reqDoc });
          return;
        }
        if (req.method === 'POST' && sub === 'decide') {
          const body = await readJsonBody(req);
          const forbiddenKey = findForbiddenPathKey(body);
          if (forbiddenKey) {
            sendJson(res, 400, {
              decided: false,
              code: 'ARBITRARY_FILE_PATH_FORBIDDEN',
              error: `공개 요청에서는 ${forbiddenKey} 등 임의의 로컬 파일 경로를 허용하지 않습니다.`
            });
            return;
          }
          const reqDoc = await workflowStore.getCeoApprovalRequest(requestId);
          if (!reqDoc) {
            sendJson(res, 404, {
              decided: false,
              code: 'CEO_REQUEST_NOT_FOUND',
              error: `대표 승인 요청 건을 찾을 수 없습니다: ${requestId}`
            });
            return;
          }
          const principal = await requireAuthenticatedPrincipal(req, res, {
            allowedRoles: ['CEO'],
            actionName: 'CEO_APPROVAL_DECISION',
            draftId: reqDoc.draftId,
            body
          });
          if (!principal) return;

          const out = await workflowStore.decideCeoApproval({
            draftId: reqDoc.draftId,
            decision: body.decision,
            expectedDraftVersion: body.expectedDraftVersion ?? reqDoc.draftVersion,
            expectedDraftSha256: body.expectedDraftSha256 ?? reqDoc.draftSha256,
            ceoUserId: principal.userId,
            ceoUserName: principal.displayName,
            authenticatedSessionId: principal.sessionId,
            explicitHumanConfirm: Boolean(body.explicitHumanConfirm),
            decisionNote: body.decisionNote || '',
            ttlSeconds: body.ttlSeconds ?? 1800,
            now: getServerNowIso()
          });
          sendJson(res, out.decided ? 200 : 422, out);
          return;
        }
      }

      // ---------- 가상 사내 견적대장 및 생산 가계획(테스트 ERP) 조회 API ----------
      if (req.method === 'GET' && pathname === '/api/erp/quotes') {
        const quoteNumber = url.searchParams.get('quoteNumber') || null;
        const itemCode = url.searchParams.get('itemCode') || null;
        const status = url.searchParams.get('status') || null;
        const quotes = await workflowStore.listQuoteLedgerEntries({
          quoteNumber,
          itemCode,
          status,
          limit: 50
        });
        sendJson(res, 200, {
          totalCount: quotes.length,
          quotes
        });
        return;
      }

      const erpQuoteMatch = pathname.match(/^\/api\/erp\/quotes\/([^/]+)$/);
      if (req.method === 'GET' && erpQuoteMatch) {
        const quoteNumber = decodeURIComponent(erpQuoteMatch[1]);
        if (!isSafeIdentifier(quoteNumber)) {
          sendJson(res, 400, {
            found: false,
            code: 'INVALID_QUOTE_NUMBER',
            error: '유효하지 않은 견적번호 형식입니다.'
          });
          return;
        }
        const quote = await workflowStore.getQuoteByNumber(quoteNumber);
        if (!quote) {
          sendJson(res, 404, {
            found: false,
            code: 'QUOTE_NOT_FOUND',
            error: `사내 견적대장에서 해당 견적번호를 찾을 수 없습니다: ${quoteNumber}`
          });
          return;
        }
        const linkedPlan = quote.linkedPlanNumber
          ? await workflowStore.getProductionPlanByNumber(quote.linkedPlanNumber)
          : null;
        sendJson(res, 200, {
          found: true,
          quote,
          linkedProductionPlan: linkedPlan
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/erp/capacity-summary') {
        const itemCode = url.searchParams.get('itemCode') || null;
        const capacityLedger = await workflowStore.getCapacityLedgerSummary({ itemCode });
        sendJson(res, 200, capacityLedger);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/erp/production-plans') {
        const planNumber = url.searchParams.get('planNumber') || null;
        const quoteNumber = url.searchParams.get('quoteNumber') || null;
        const itemCode = url.searchParams.get('itemCode') || null;
        const plannedDate = url.searchParams.get('plannedDate') || null;
        const status = url.searchParams.get('status') || null;
        const [plans, capacityLedger] = await Promise.all([
          workflowStore.listProductionPlans({
            planNumber,
            quoteNumber,
            itemCode,
            plannedDate,
            status,
            limit: 50
          }),
          workflowStore.getCapacityLedgerSummary({ itemCode })
        ]);
        sendJson(res, 200, {
          totalCount: plans.length,
          capacityLedger,
          plans
        });
        return;
      }

      const erpPlanMatch = pathname.match(/^\/api\/erp\/production-plans\/([^/]+)$/);
      if (req.method === 'GET' && erpPlanMatch) {
        const planNumber = decodeURIComponent(erpPlanMatch[1]);
        if (!isSafeIdentifier(planNumber)) {
          sendJson(res, 400, {
            found: false,
            code: 'INVALID_PLAN_NUMBER',
            error: '유효하지 않은 계획번호 형식입니다.'
          });
          return;
        }
        const plan = await workflowStore.getProductionPlanByNumber(planNumber);
        if (!plan) {
          sendJson(res, 404, {
            found: false,
            code: 'PRODUCTION_PLAN_NOT_FOUND',
            error: `사내 생산 가계획에서 해당 계획번호를 찾을 수 없습니다: ${planNumber}`
          });
          return;
        }
        sendJson(res, 200, {
          found: true,
          plan
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/erp/capacity-summary') {
        const itemCode = url.searchParams.get('itemCode') || null;
        const capacityLedger = await workflowStore.getCapacityLedgerSummary({ itemCode });
        sendJson(res, 200, {
          capacityLedger
        });
        return;
      }

      // ---------- 가상 거래문서 접수 MVP API (.xlsx / .pdf / .hwpx / .hwp 5.x) ----------
      if (req.method === 'GET' && pathname === '/api/documents/samples') {
        sendJson(res, 200, {
          isSyntheticOnly: true,
          supportedFormats: Object.values(SUPPORTED_DOCUMENT_FORMATS),
          securityLimits: DOCUMENT_SECURITY_LIMITS,
          samples: listSyntheticDocumentSampleMetadata()
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/documents') {
        const taskCategory = url.searchParams.get('taskCategory') || null;
        const formatCode = url.searchParams.get('formatCode') || null;
        const records = await workflowStore.listDocumentIntakeRecords({
          taskCategory,
          formatCode,
          limit: 50
        });
        sendJson(res, 200, {
          publicListSourceTextRedacted: true,
          supportedFormats: Object.values(SUPPORTED_DOCUMENT_FORMATS),
          totalCount: records.length,
          records
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/documents/intake') {
        const serverNowIso = getServerNowIso();
        let body;
        try {
          body = await readJsonBody(req, { maxBytes: 2 * 1024 * 1024 });
        } catch (err) {
          const isTooLarge = err?.code === 'REQUEST_BODY_TOO_LARGE';
          sendJson(res, isTooLarge ? 413 : 400, {
            accepted: false,
            code: isTooLarge ? 'UPLOAD_FILE_TOO_LARGE' : 'INVALID_REQUEST_BODY',
            error: err?.message || '요청 본문을 읽지 못했습니다.'
          });
          return;
        }
        const forbiddenKey = findForbiddenPathKey(body);
        if (forbiddenKey) {
          sendJson(res, 400, {
            accepted: false,
            code: 'ARBITRARY_FILE_PATH_FORBIDDEN',
            error: `공개 요청에서는 ${forbiddenKey} 등 임의의 로컬 파일 경로를 허용하지 않습니다.`
          });
          return;
        }

        const principal = await requireAuthenticatedPrincipal(req, res, {
          allowedRoles: ['OPERATOR', 'CEO'],
          actionName: '가상 거래문서 업로드 및 접수',
          draftId: null,
          body
        });
        if (!principal) return;

        if (body.syntheticDataConfirmed !== true) {
          await workflowStore.recordSecurityAuditEvent({
            eventAt: serverNowIso,
            category: 'DOCUMENT_INTAKE',
            severity: 'WARN',
            outcome: 'BLOCKED',
            eventType: 'DOCUMENT_UPLOAD_SYNTHETIC_CONFIRM_REQUIRED',
            actorUserId: principal.userId,
            actorRole: principal.role,
            draftId: null,
            detail: { reason: 'SYNTHETIC_DATA_CONFIRMATION_REQUIRED' }
          });
          sendJson(res, 400, {
            accepted: false,
            code: 'SYNTHETIC_DATA_CONFIRMATION_REQUIRED',
            error:
              '실거래 문서가 아닌 시연용 가상 거래문서임을 명시적으로 확인(syntheticDataConfirmed=true)해야 업로드할 수 있습니다.'
          });
          return;
        }

        let rawBuffer = null;
        let fileName = '';
        if (typeof body.sampleId === 'string' && body.sampleId.trim()) {
          const sample = SYNTHETIC_DOCUMENT_SAMPLES[body.sampleId.trim()];
          if (!sample) {
            sendJson(res, 404, {
              accepted: false,
              code: 'UNKNOWN_SYNTHETIC_SAMPLE',
              error: `알 수 없는 가상 문서 샘플 ID입니다: ${body.sampleId}`
            });
            return;
          }
          const refQuoteOverride =
            typeof body.referenceQuoteNumber === 'string' &&
            isSafeIdentifier(body.referenceQuoteNumber.trim())
              ? body.referenceQuoteNumber.trim()
              : undefined;
          rawBuffer = sample.buildBuffer(
            refQuoteOverride ? { referenceQuoteNumber: refQuoteOverride } : {}
          );
          fileName =
            typeof body.fileName === 'string' && body.fileName.trim()
              ? body.fileName.trim().slice(0, 120)
              : sample.fileName;
        } else if (typeof body.fileBase64 === 'string' && body.fileBase64.trim()) {
          const cleanB64 = body.fileBase64.trim().replace(/^data:[^;]+;base64,/, '');
          rawBuffer = Buffer.from(cleanB64, 'base64');
          fileName =
            typeof body.fileName === 'string' && body.fileName.trim()
              ? body.fileName.trim().slice(0, 120)
              : 'uploaded-virtual-doc.bin';
        } else {
          sendJson(res, 400, {
            accepted: false,
            code: 'MISSING_DOCUMENT_PAYLOAD',
            error: '업로드할 파일(fileBase64) 또는 시연용 가상 문서 샘플(sampleId)을 지정해 주세요.'
          });
          return;
        }

        const scenarioId =
          typeof body.scenarioId === 'string' && ALLOWED_SCENARIO_IDS.has(body.scenarioId)
            ? body.scenarioId
            : 'stock_320';

        let parsedDoc;
        try {
          parsedDoc = parseBusinessDocumentBuffer(rawBuffer, {
            fileName,
            limits: DOCUMENT_SECURITY_LIMITS
          });
        } catch (parseErr) {
          const code = parseErr?.code || 'DOCUMENT_PARSE_BLOCKED';
          const status = code === 'UPLOAD_FILE_TOO_LARGE' ? 413 : 422;
          await workflowStore.recordSecurityAuditEvent({
            eventAt: serverNowIso,
            category: 'DOCUMENT_INTAKE',
            severity: 'WARN',
            outcome: 'BLOCKED',
            eventType: 'DOCUMENT_SECURITY_OR_PARSE_BLOCKED',
            actorUserId: principal.userId,
            actorRole: principal.role,
            draftId: null,
            detail: {
              code,
              byteLength: rawBuffer?.length ?? 0,
              declaredExtension: fileName.includes('.') ? fileName.slice(fileName.lastIndexOf('.')).toLowerCase() : ''
            }
          });
          sendJson(res, status, {
            accepted: false,
            code,
            error: parseErr?.message || '문서 보안 검사 또는 구문 분석에 실패했습니다.'
          });
          return;
        }

        const out = await workflowStore.ingestBusinessDocument({
          parsedDoc,
          scenarioId,
          actorUserId: principal.userId,
          actorRole: principal.role,
          processingMode: 'deterministic_server_rule',
          liveModelUsed: false,
          now: serverNowIso
        });

        sendJson(res, out.httpStatus, {
          accepted: true,
          newlyCreated: out.newlyCreated,
          createdCount: out.createdCount,
          downstreamCreatedCount: out.downstreamCreatedCount,
          idempotentReplay: out.idempotentReplay,
          intakeReceiptNumber: out.intakeReceiptNumber,
          record: sanitizeDocumentIntakeRecordForOutput(out.record, {
            includeAuthenticatedSourceEvidence: true
          }),
          linkedDraftDetail: out.linkedDraftDetail || null,
          linkedPoReview: out.linkedPoReview || null,
          linkedPartnershipReview: out.linkedPartnershipReview || null
        });
        return;
      }

      const docDetailMatch = pathname.match(/^\/api\/documents\/([^/]+)$/);
      if (req.method === 'GET' && docDetailMatch) {
        const receiptNumber = decodeURIComponent(docDetailMatch[1]);
        if (!isSafeIdentifier(receiptNumber)) {
          sendJson(res, 400, {
            found: false,
            code: 'INVALID_DOCUMENT_RECEIPT_NUMBER',
            error: '유효하지 않은 문서 접수번호 형식입니다.'
          });
          return;
        }
        const serverNowIso = getServerNowIso();
        const sessionCheck = verifyRequestDemoSession(req, { now: serverNowIso });
        const includeSource = Boolean(sessionCheck.authenticated);
        const record = await workflowStore.getDocumentIntakeRecord(receiptNumber, {
          includeAuthenticatedSourceEvidence: includeSource
        });
        if (!record) {
          sendJson(res, 404, {
            found: false,
            code: 'DOCUMENT_RECEIPT_NOT_FOUND',
            error: `거래문서 접수번호를 찾을 수 없습니다: ${receiptNumber}`
          });
          return;
        }
        let linkedDraft = null;
        let linkedPoReview = null;
        let linkedPartnershipReview = null;
        if (record.linkedTargetType === 'QUOTE_DRAFT' && record.linkedTargetId) {
          linkedDraft = await workflowStore.getDraftDetail(record.linkedTargetId, {
            now: serverNowIso
          });
        } else if (record.linkedTargetType === 'PO_ORDER_REVIEW' && record.linkedTargetId) {
          linkedPoReview = await workflowStore.getPoOrderReviewById(record.linkedTargetId);
        } else if (record.linkedTargetType === 'PARTNERSHIP_REVIEW' && record.linkedTargetId) {
          linkedPartnershipReview = await workflowStore.getPartnershipReviewById(
            record.linkedTargetId
          );
        }
        sendJson(res, 200, {
          found: true,
          authenticatedSourceEvidenceIncluded: includeSource,
          record,
          linkedDraft,
          linkedPoReview,
          linkedPartnershipReview
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/po-reviews') {
        const reviews = await workflowStore.listPoOrderReviews({ limit: 50 });
        sendJson(res, 200, {
          totalCount: reviews.length,
          reviews
        });
        return;
      }

      const poReviewMatch = pathname.match(/^\/api\/po-reviews\/([^/]+)$/);
      if (req.method === 'GET' && poReviewMatch) {
        const poReviewId = decodeURIComponent(poReviewMatch[1]);
        if (!isSafeIdentifier(poReviewId)) {
          sendJson(res, 400, {
            found: false,
            code: 'INVALID_PO_REVIEW_ID',
            error: '유효하지 않은 수주 검토번호 형식입니다.'
          });
          return;
        }
        const review = await workflowStore.getPoOrderReviewById(poReviewId);
        if (!review) {
          sendJson(res, 404, {
            found: false,
            code: 'PO_REVIEW_NOT_FOUND',
            error: `수주 검토 대기 건을 찾을 수 없습니다: ${poReviewId}`
          });
          return;
        }
        sendJson(res, 200, {
          found: true,
          review
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/partnership-reviews') {
        const reviews = await workflowStore.listPartnershipReviews({ limit: 50 });
        sendJson(res, 200, {
          totalCount: reviews.length,
          reviews
        });
        return;
      }

      const partnerReviewMatch = pathname.match(/^\/api\/partnership-reviews\/([^/]+)$/);
      if (req.method === 'GET' && partnerReviewMatch) {
        const partnerId = decodeURIComponent(partnerReviewMatch[1]);
        if (!isSafeIdentifier(partnerId)) {
          sendJson(res, 400, {
            found: false,
            code: 'INVALID_PARTNERSHIP_REVIEW_ID',
            error: '유효하지 않은 협업·제휴 검토번호 형식입니다.'
          });
          return;
        }
        const review = await workflowStore.getPartnershipReviewById(partnerId);
        if (!review) {
          sendJson(res, 404, {
            found: false,
            code: 'PARTNERSHIP_REVIEW_NOT_FOUND',
            error: `협업·제휴 검토함을 찾을 수 없습니다: ${partnerId}`
          });
          return;
        }
        sendJson(res, 200, {
          found: true,
          review
        });
        return;
      }

      // ---------- 구조화 보안·결재 감사 로그 조회 API ----------
      if (req.method === 'GET' && pathname === '/api/security-audits') {
        const category = url.searchParams.get('category') || null;
        const outcome = url.searchParams.get('outcome') || null;
        const events = await workflowStore.listSecurityAuditEvents({
          category,
          outcome,
          limit: 60
        });
        sendJson(res, 200, {
          governance: getSecurityAndAuditGovernanceStatus({ storageBackend }),
          totalCount: events.length,
          events
        });
        return;
      }

      // ---------- 맞춤 수량·희망 납기 요청 원본 API ----------
      if (pathname === '/api/custom-inquiries' || pathname.startsWith('/api/custom-inquiries/')) {
        if (req.method === 'GET' && pathname === '/api/custom-inquiries') {
          const inquiries = await workflowStore.listCustomInquiries({ limit: 30 });
          sendJson(res, 200, {
            totalCount: inquiries.length,
            inquiries
          });
          return;
        }

        const customInqMatch = pathname.match(/^\/api\/custom-inquiries\/([^/]+)$/);
        if (req.method === 'GET' && customInqMatch) {
          const inquiryId = decodeURIComponent(customInqMatch[1]);
          if (!isSafeIdentifier(inquiryId)) {
            sendJson(res, 400, {
              found: false,
              code: 'INVALID_INQUIRY_ID',
              error: '유효하지 않은 inquiryId 형식입니다.'
            });
            return;
          }
          const inquiry = await workflowStore.getCustomInquiry(inquiryId);
          if (!inquiry) {
            sendJson(res, 404, {
              found: false,
              code: 'INQUIRY_NOT_FOUND',
              error: `저장된 맞춤 견적 요청 원본을 찾을 수 없습니다: ${inquiryId}`
            });
            return;
          }
          sendJson(res, 200, {
            found: true,
            inquiry
          });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/custom-inquiries') {
          const body = await readJsonBody(req);
          const forbiddenKey = findForbiddenPathKey(body);
          if (forbiddenKey) {
            sendJson(res, 400, {
              created: false,
              code: 'ARBITRARY_FILE_PATH_FORBIDDEN',
              error: `공개 요청에서는 ${forbiddenKey} 등 임의의 로컬 파일 경로를 허용하지 않습니다.`
            });
            return;
          }
          if (
            body.inquiryId !== undefined &&
            body.inquiryId !== null &&
            !isSafeIdentifier(body.inquiryId)
          ) {
            sendJson(res, 400, {
              created: false,
              code: 'INVALID_INQUIRY_ID',
              error: '유효하지 않은 inquiryId 형식입니다.'
            });
            return;
          }
          if (
            body.draftId !== undefined &&
            body.draftId !== null &&
            !isSafeIdentifier(body.draftId)
          ) {
            sendJson(res, 400, {
              created: false,
              code: 'INVALID_DRAFT_ID',
              error: '유효하지 않은 draftId 형식입니다.'
            });
            return;
          }

          const serverNowIso = getServerNowIso();
          const parsed = validateAndBuildCustomInquiryInput(body, {
            customInquiryId: body.inquiryId || null,
            now: serverNowIso
          });
          if (!parsed.valid) {
            sendJson(res, 400, {
              created: false,
              code: parsed.code,
              defaultedTo500: false,
              missingOrInvalidFields: parsed.missingOrInvalidFields,
              fieldErrors: parsed.fieldErrors,
              error: parsed.error
            });
            return;
          }

          const inquiryRecord = parsed.inquiryRecord;
          const draftId =
            body.draftId ||
            `DRAFT-CUSTOM-${inquiryRecord.inquiryId.replace(/^INQ-CUSTOM-/, '')}`;
          inquiryRecord.latestDeterministicDraftId = draftId;
          await workflowStore.saveCustomInquiry(inquiryRecord);

          const draft = buildQuoteDraftFromScenario({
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
            sourceRunId: 'web-deterministic-rule',
            generationMode: 'deterministic_server_rule',
            liveModelUsed: false,
            referenceDbPath: storageBackend === 'firestore' ? null : referenceDbPath
          });

          const detail = await workflowStore.registerOrUpdateDraft(draft, {
            now: serverNowIso
          });
          const [publishedReceipts, inboxTotalCount] = await Promise.all([
            inboxStore.listReceiptSummaries({ draftId: detail.draftId }),
            inboxStore.countReceipts()
          ]);
          sendJson(res, detail.validation.valid ? 201 : 422, {
            created: detail.validation.valid,
            inquiry: inquiryRecord,
            presenterLiveCommand: `npm run demo:live -- --inquiry-id ${inquiryRecord.inquiryId}`,
            ...detail,
            publishedReceipts,
            inboxTotalCount
          });
          return;
        }
      }

      // ---------- 공개 읽기 전용 ADK 에이전트 실행 트레이스 API ----------
      if (pathname === '/api/agent-runs' || pathname.startsWith('/api/agent-runs/')) {
        if (req.method !== 'GET') {
          sendJson(res, 405, {
            allowed: false,
            code: 'PUBLIC_MODEL_EXECUTION_FORBIDDEN',
            error:
              '공개 웹 방문자의 유료 모델 실행 및 트레이스 변경은 차단되어 있습니다. 발표자의 인증된 로컬 실행기만 전용 저장소에 요약을 기록할 수 있습니다.'
          });
          return;
        }

        if (pathname === '/api/agent-runs') {
          const runs = await agentRunStore.listAgentRunSummaries({ limit: 30 });
          const latest600 = pickLatestFixed500ComparisonRun(runs, 'stock_600');
          const latest320 = pickLatestFixed500ComparisonRun(runs, 'stock_320');
          sendJson(res, 200, {
            publicReadOnly: true,
            publicVisitorCanInvokeModel: false,
            totalCount: runs.length,
            latestComparisonPair: {
              stock_600: latest600,
              stock_320: latest320
            },
            runs
          });
          return;
        }

        const runMatch = pathname.match(/^\/api\/agent-runs\/([^/]+)$/);
        if (runMatch) {
          const runId = decodeURIComponent(runMatch[1]);
          if (!isSafeIdentifier(runId)) {
            sendJson(res, 400, {
              found: false,
              code: 'INVALID_RUN_ID',
              error: '유효하지 않은 runId 형식입니다.'
            });
            return;
          }
          const runSummary = await agentRunStore.getAgentRunSummary(runId);
          if (!runSummary) {
            sendJson(res, 404, {
              found: false,
              code: 'RUN_NOT_FOUND',
              error: `해당 실행 기록을 찾을 수 없습니다: ${runId}`
            });
            return;
          }
          sendJson(res, 200, {
            found: true,
            publicReadOnly: true,
            run: runSummary
          });
          return;
        }
      }

      // ---------- 시나리오 초안 생성 및 초안 검산 저장 ----------
      if (req.method === 'POST' && pathname === '/api/drafts/from-scenario') {
        const body = await readJsonBody(req);
        const forbiddenKey = findForbiddenPathKey(body);
        if (forbiddenKey) {
          sendJson(res, 400, {
            created: false,
            code: 'ARBITRARY_FILE_PATH_FORBIDDEN',
            error: `공개 요청에서는 ${forbiddenKey} 등 임의의 로컬 파일 경로를 허용하지 않습니다.`
          });
          return;
        }

        const scenarioId = body.scenarioId || 'stock_320';
        if (!ALLOWED_SCENARIO_IDS.has(scenarioId)) {
          sendJson(res, 400, {
            created: false,
            code: 'INVALID_SCENARIO_ID',
            error: `지원하지 않는 가상 시나리오 ID입니다: ${scenarioId}`
          });
          return;
        }
        if (body.draftId !== undefined && body.draftId !== null && !isSafeIdentifier(body.draftId)) {
          sendJson(res, 400, {
            created: false,
            code: 'INVALID_DRAFT_ID',
            error: '유효하지 않은 draftId 형식입니다.'
          });
          return;
        }

        const useLiveSeed = body.useLiveReport !== false;
        const draft = buildSeededScenarioDraft({
          scenarioId,
          draftId: body.draftId || null,
          useLiveSeed,
          referenceDbPath: storageBackend === 'firestore' ? null : referenceDbPath
        });

        const detail = await workflowStore.registerOrUpdateDraft(draft, { now: getServerNowIso() });
        const [publishedReceipts, inboxTotalCount] = await Promise.all([
          inboxStore.listReceiptSummaries({ draftId: detail.draftId }),
          inboxStore.countReceipts()
        ]);
        sendJson(res, detail.validation.valid ? 201 : 422, {
          ...detail,
          publishedReceipts,
          inboxTotalCount
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/drafts/validate-and-save') {
        const body = await readJsonBody(req);
        const forbiddenKey = findForbiddenPathKey(body);
        if (forbiddenKey) {
          sendJson(res, 400, {
            code: 'ARBITRARY_FILE_PATH_FORBIDDEN',
            error: `공개 요청에서는 ${forbiddenKey} 등 임의의 로컬 파일 경로를 허용하지 않습니다.`
          });
          return;
        }
        if (!body.draft || !isSafeIdentifier(body.draft.draftId)) {
          sendJson(res, 400, { error: '유효한 draft 객체와 안전한 draftId가 필요합니다.' });
          return;
        }
        const detail = await workflowStore.registerOrUpdateDraft(body.draft, {
          now: getServerNowIso()
        });
        const [publishedReceipts, inboxTotalCount] = await Promise.all([
          inboxStore.listReceiptSummaries({ draftId: detail.draftId }),
          inboxStore.countReceipts()
        ]);
        sendJson(res, detail.validation.valid ? 200 : 422, {
          ...detail,
          publishedReceipts,
          inboxTotalCount
        });
        return;
      }

      // ---------- 테스트 수신함 조회 및 이전 발행 경로(동일 최종 승인 정책·내부 실행 MCP 통합) ----------
      if (req.method === 'GET' && pathname === '/api/test-inbox/receipts') {
        const filterDraftId = url.searchParams.get('draftId') || null;
        if (filterDraftId !== null && !isSafeIdentifier(filterDraftId)) {
          sendJson(res, 400, { code: 'INVALID_DRAFT_ID', error: '유효하지 않은 draftId입니다.' });
          return;
        }
        const [receipts, totalCount] = await Promise.all([
          inboxStore.listReceiptSummaries({ draftId: filterDraftId }),
          inboxStore.countReceipts()
        ]);
        sendJson(res, 200, {
          totalCount,
          filteredCount: receipts.length,
          receipts
        });
        return;
      }

      const inboxReceiptMatch = pathname.match(/^\/api\/test-inbox\/receipts\/([^/]+)$/);
      if (req.method === 'GET' && inboxReceiptMatch) {
        const receiptNumber = decodeURIComponent(inboxReceiptMatch[1]);
        if (!isSafeIdentifier(receiptNumber)) {
          sendJson(res, 400, {
            found: false,
            code: 'INVALID_RECEIPT_NUMBER',
            error: '유효하지 않은 접수번호 형식입니다.'
          });
          return;
        }
        const [receipt, inboxTotalCount] = await Promise.all([
          inboxStore.getReceiptByNumber(receiptNumber),
          inboxStore.countReceipts()
        ]);
        if (!receipt) {
          sendJson(res, 404, {
            found: false,
            code: 'RECEIPT_NOT_FOUND',
            error: `테스트 수신함에서 해당 접수번호를 찾을 수 없습니다: ${receiptNumber}`,
            inboxTotalCount
          });
          return;
        }
        sendJson(res, 200, {
          found: true,
          inboxTotalCount,
          receipt
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/test-inbox/publish') {
        const body = await readJsonBody(req);
        const forbiddenKey = findForbiddenPathKey(body);
        if (forbiddenKey) {
          sendJson(res, 400, {
            published: false,
            code: 'ARBITRARY_FILE_PATH_FORBIDDEN',
            error: `공개 요청에서는 ${forbiddenKey} 등 임의의 로컬 파일 경로를 허용하지 않습니다.`
          });
          return;
        }
        if (!isSafeIdentifier(body.draftId)) {
          sendJson(res, 400, { error: '유효한 draftId가 필요합니다.' });
          return;
        }
        const principal = await requireAuthenticatedPrincipal(req, res, {
          allowedRoles: ['OPERATOR', 'CEO'],
          actionName: 'LEGACY_PUBLISH_TEST_INBOX',
          draftId: body.draftId,
          body
        });
        if (!principal) return;

        const pubResult = await internalErpMcp.commitApprovedBundle({
          draftId: body.draftId,
          approvalToken: null,
          expectedDraftVersion: body.expectedDraftVersion,
          expectedDraftSha256: body.expectedDraftSha256,
          candidateDraft: body.candidateDraft ?? null,
          actorUserId: principal.userId,
          actorRole: principal.role,
          now: getServerNowIso()
        });
        sendJson(res, pubResult.httpStatus, pubResult);
        return;
      }

      // ---------- 초안 상세·승인·대표결재·검증·사내반영/발행 엔드포인트 ----------
      const draftMatch = pathname.match(
        /^\/api\/drafts\/([^/]+)(?:\/(approve|ceo-decision|verify-approval|execute-erp|publish-test-inbox))?$/
      );
      if (draftMatch) {
        const draftId = decodeURIComponent(draftMatch[1]);
        const subAction = draftMatch[2] || null;
        if (!isSafeIdentifier(draftId)) {
          sendJson(res, 400, {
            code: 'INVALID_DRAFT_ID',
            error: '유효하지 않은 draftId 형식입니다.'
          });
          return;
        }

        if (req.method === 'GET' && !subAction) {
          const detail = await workflowStore.getDraftDetail(draftId, { now: getServerNowIso() });
          if (!detail) {
            sendJson(res, 404, { error: `초안을 찾을 수 없습니다: ${draftId}` });
            return;
          }
          const [publishedReceipts, inboxTotalCount] = await Promise.all([
            inboxStore.listReceiptSummaries({ draftId }),
            inboxStore.countReceipts()
          ]);
          sendJson(res, 200, {
            ...detail,
            publishedReceipts,
            inboxTotalCount
          });
          return;
        }

        if (req.method === 'POST' && subAction === 'approve') {
          const body = await readJsonBody(req);
          const forbiddenKey = findForbiddenPathKey(body);
          if (forbiddenKey) {
            sendJson(res, 400, {
              approved: false,
              code: 'ARBITRARY_FILE_PATH_FORBIDDEN',
              error: `공개 요청에서는 ${forbiddenKey} 등 임의의 로컬 파일 경로를 허용하지 않습니다.`
            });
            return;
          }
          const principal = await requireAuthenticatedPrincipal(req, res, {
            allowedRoles: ['OPERATOR'],
            actionName: 'OPERATOR_APPROVE_OR_ESCALATE',
            draftId,
            body
          });
          if (!principal) return;

          const result = await workflowStore.approveDraft({
            draftId,
            expectedDraftVersion: body.expectedDraftVersion,
            expectedDraftSha256: body.expectedDraftSha256,
            approverId: principal.userId,
            approverName: principal.displayName,
            approverRole: 'OPERATOR',
            authenticatedSessionId: principal.sessionId,
            explicitHumanConfirm: body.explicitHumanConfirm,
            approvalNote: body.approvalNote || '',
            ttlSeconds: body.ttlSeconds ?? 1800,
            now: getServerNowIso()
          });
          sendJson(res, result.approved || result.escalatedToCeo ? 200 : 422, result);
          return;
        }

        if (req.method === 'POST' && subAction === 'ceo-decision') {
          const body = await readJsonBody(req);
          const forbiddenKey = findForbiddenPathKey(body);
          if (forbiddenKey) {
            sendJson(res, 400, {
              decided: false,
              code: 'ARBITRARY_FILE_PATH_FORBIDDEN',
              error: `공개 요청에서는 ${forbiddenKey} 등 임의의 로컬 파일 경로를 허용하지 않습니다.`
            });
            return;
          }
          const principal = await requireAuthenticatedPrincipal(req, res, {
            allowedRoles: ['CEO'],
            actionName: 'CEO_APPROVAL_DECISION',
            draftId,
            body
          });
          if (!principal) return;

          const result = await workflowStore.decideCeoApproval({
            draftId,
            decision: body.decision,
            expectedDraftVersion: body.expectedDraftVersion,
            expectedDraftSha256: body.expectedDraftSha256,
            ceoUserId: principal.userId,
            ceoUserName: principal.displayName,
            authenticatedSessionId: principal.sessionId,
            explicitHumanConfirm: Boolean(body.explicitHumanConfirm),
            decisionNote: body.decisionNote || '',
            ttlSeconds: body.ttlSeconds ?? 1800,
            now: getServerNowIso()
          });
          sendJson(res, result.decided ? 200 : 422, result);
          return;
        }

        if (req.method === 'POST' && subAction === 'verify-approval') {
          const body = await readJsonBody(req);
          const forbiddenKey = findForbiddenPathKey(body);
          if (forbiddenKey) {
            sendJson(res, 400, {
              valid: false,
              code: 'ARBITRARY_FILE_PATH_FORBIDDEN',
              error: `공개 요청에서는 ${forbiddenKey} 등 임의의 로컬 파일 경로를 허용하지 않습니다.`
            });
            return;
          }
          const result = await workflowStore.verifyDraftApproval({
            draftId,
            approvalToken: null,
            candidateDraft: body.candidateDraft ?? null,
            now: getServerNowIso()
          });
          sendJson(res, result.valid ? 200 : 422, result);
          return;
        }

        if (
          req.method === 'POST' &&
          (subAction === 'execute-erp' || subAction === 'publish-test-inbox')
        ) {
          const body = await readJsonBody(req);
          const forbiddenKey = findForbiddenPathKey(body);
          if (forbiddenKey) {
            sendJson(res, 400, {
              published: false,
              code: 'ARBITRARY_FILE_PATH_FORBIDDEN',
              error: `공개 요청에서는 ${forbiddenKey} 등 임의의 로컬 파일 경로를 허용하지 않습니다.`
            });
            return;
          }
          const principal = await requireAuthenticatedPrincipal(req, res, {
            allowedRoles: ['OPERATOR', 'CEO'],
            actionName:
              subAction === 'execute-erp' ? 'EXECUTE_INTERNAL_ERP_BUNDLE' : 'PUBLISH_TEST_INBOX',
            draftId,
            body
          });
          if (!principal) return;

          const pubResult = await internalErpMcp.commitApprovedBundle({
            draftId,
            approvalToken: null,
            expectedDraftVersion: body.expectedDraftVersion,
            expectedDraftSha256: body.expectedDraftSha256,
            candidateDraft: body.candidateDraft ?? null,
            actorUserId: principal.userId,
            actorRole: principal.role,
            now: getServerNowIso()
          });
          sendJson(res, pubResult.httpStatus, pubResult);
          return;
        }
      }

      sendJson(res, 404, { error: `지원하지 않는 경로입니다: ${req.method} ${pathname}` });
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
  });

  return {
    server,
    readyPromise,
    get workflowStore() {
      return workflowStore;
    },
    get inboxStore() {
      return inboxStore;
    },
    get agentRunStore() {
      return agentRunStore;
    },
    get internalErpMcp() {
      return internalErpMcp;
    },
    async close() {
      await readyPromise.catch(() => {});
      if (internalErpMcp) {
        await internalErpMcp.close();
        internalErpMcp = null;
      }
      return new Promise(resolveClose => {
        const finalizeStores = async () => {
          if (workflowStore?.close) await workflowStore.close();
          if (inboxStore?.close) await inboxStore.close();
          resolveClose();
        };
        if (server.listening) {
          server.close(finalizeStores);
        } else {
          finalizeStores();
        }
      });
    }
  };
}

const isMainModule =
  process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);

if (isMainModule) {
  const port = Number(process.env.PORT || process.env.QUOTE_OPS_PORT || 4173);
  const host = process.env.QUOTE_OPS_HOST || (process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1');
  const storageBackend =
    process.env.QUOTE_OPS_STORAGE_BACKEND || (process.env.K_SERVICE ? 'firestore' : 'sqlite');
  const workflowDbPath = process.env.QUOTE_OPS_WORKFLOW_DB
    ? resolve(process.env.QUOTE_OPS_WORKFLOW_DB)
    : undefined;
  const testInboxDbPath = process.env.QUOTE_OPS_TEST_INBOX_DB
    ? resolve(process.env.QUOTE_OPS_TEST_INBOX_DB)
    : undefined;
  const referenceDbPath = process.env.QUOTE_OPS_REFERENCE_DB
    ? resolve(process.env.QUOTE_OPS_REFERENCE_DB)
    : null;

  const app = createReviewAppServer({
    storageBackend,
    workflowDbPath,
    testInboxDbPath,
    referenceDbPath
  });

  app.readyPromise
    .then(() => {
      app.server.listen(port, host, () => {
        console.log(
          JSON.stringify(
            {
              status: 'listening',
              url: `http://${host}:${port}`,
              storageBackend: storageBackend === 'firestore' ? 'cloud_firestore' : 'local_sqlite',
              mode:
                storageBackend === 'firestore'
                  ? 'cloud_run_firestore_synthetic_demo'
                  : 'local_synthetic_review_approval_and_test_inbox',
              internalErpMcpActive: true,
              commercialSentinelConnected: false,
              structuredSecurityAuditEnabled: true,
              externalEmailSending: false,
              externalCompanyApiCalled: false,
              inventoryDeduction: false
            },
            null,
            2
          )
        );
      });
    })
    .catch(err => {
      console.error(JSON.stringify({ status: 'startup_failed', error: err.message }));
      process.exit(1);
    });

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
