import { createHash, timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { openApprovalWorkflowStore } from './approval-workflow.mjs';
import { openTestInboxStore } from './test-inbox.mjs';
import { rootDir } from './store.mjs';

/**
 * 서버 내부 전용 사내 시스템 실행 MCP 서버 (quote-ops-internal-erp-execution-mcp).
 * - ADK / LLM 에이전트(adk_agent/agent.py, adk_agent/team.py) 및 읽기 전용 MCP(src/mcp.mjs)에는 절대 연결·노출되지 않는다.
 * - 오직 웹 검토·결재 서버(src/review-server.mjs)가 프로세스 내부 일회용 호출 비밀(QUOTE_OPS_INTERNAL_MCP_CALLER_SECRET)로만 호출할 수 있다.
 * - 실행 직전 서버 원본 기준 검산 및 직급별 최종 승인(<=100만원 담당자 전결 / >100만원 담당자 검토+대표 승인) 서명을 재검증한 뒤,
 *   사내 견적대장(QT-...), 미확보 잔량 생산 가계획(MP-...), 테스트 수신함(RCPT-...)을 원자적·멱등적으로 반영한다.
 */
const requiredCallerSecret = process.env.QUOTE_OPS_INTERNAL_MCP_CALLER_SECRET || '';
if (requiredCallerSecret.length < 32) {
  throw new Error(
    '내부 실행 MCP 서버는 최소 32자 이상의 프로세스 격리 호출 시크릿(QUOTE_OPS_INTERNAL_MCP_CALLER_SECRET) 없이 기동할 수 없습니다.'
  );
}

function verifyCallerSecret(candidate) {
  if (typeof candidate !== 'string' || !candidate) return false;
  const a = createHash('sha256').update(candidate, 'utf8').digest();
  const b = createHash('sha256').update(requiredCallerSecret, 'utf8').digest();
  return timingSafeEqual(a, b);
}

const storageBackend =
  process.env.QUOTE_OPS_STORAGE_BACKEND || (process.env.K_SERVICE ? 'firestore' : 'sqlite');
const firestoreProjectId = process.env.GOOGLE_CLOUD_PROJECT;
const firestoreDatabaseId = process.env.QUOTE_OPS_FIRESTORE_DATABASE_ID || 'quote-ops-db';
const firestoreNamespacePrefix = process.env.QUOTE_OPS_COLLECTION_PREFIX || 'quote_ops';
const workflowDbPath = process.env.QUOTE_OPS_WORKFLOW_DB
  ? resolve(process.env.QUOTE_OPS_WORKFLOW_DB)
  : resolve(rootDir, 'var', 'approval-workflow.sqlite');
const testInboxDbPath = process.env.QUOTE_OPS_TEST_INBOX_DB
  ? resolve(process.env.QUOTE_OPS_TEST_INBOX_DB)
  : resolve(rootDir, 'var', 'test-inbox.sqlite');
const referenceDbPath = process.env.QUOTE_OPS_REFERENCE_DB
  ? resolve(process.env.QUOTE_OPS_REFERENCE_DB)
  : null;

let cloudStores = null;
let sqliteWorkflowStore = null;
let sqliteInboxStore = null;

if (storageBackend === 'firestore') {
  const { openFirestoreQuoteOpsStores } = await import('./cloud-firestore-store.mjs');
  cloudStores = openFirestoreQuoteOpsStores({
    projectId: firestoreProjectId,
    databaseId: firestoreDatabaseId,
    namespacePrefix: firestoreNamespacePrefix,
    referenceDbPath: null
  });
} else {
  sqliteWorkflowStore = openApprovalWorkflowStore(workflowDbPath, { referenceDbPath });
  sqliteInboxStore = openTestInboxStore(testInboxDbPath);
}

const server = new McpServer({
  name: 'quote-ops-internal-erp-execution-mcp',
  version: '1.0.0'
});

server.registerTool(
  'commit_final_approved_quote_bundle',
  {
    description:
      '서버 내부 전용: 최종 승인 완료된 가상 견적 초안을 재검증한 후 가상 사내 견적대장(QT)·미확보 잔량 생산 가계획(MP)·테스트 수신함(RCPT)에 원자적·멱등적으로 등재한다.',
    inputSchema: {
      internalCallerSecret: z.string().min(32),
      draftId: z.string().min(1).max(120),
      approvalToken: z.string().nullable().optional(),
      expectedDraftVersion: z.number().int().positive().nullable().optional(),
      expectedDraftSha256: z.string().nullable().optional(),
      candidateDraftJson: z.string().nullable().optional(),
      capacityScheduleOverrideJson: z.string().nullable().optional(),
      actorUserId: z.string().nullable().optional(),
      actorRole: z.string().nullable().optional(),
      now: z.string().nullable().optional()
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  async args => {
    if (!verifyCallerSecret(args.internalCallerSecret)) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              published: false,
              httpStatus: 403,
              code: 'INTERNAL_MCP_CALLER_UNAUTHORIZED',
              reasons: ['서버 내부 전용 실행 MCP 호출 증명이 유효하지 않습니다.']
            })
          }
        ]
      };
    }

    const candidateDraft = args.candidateDraftJson ? JSON.parse(args.candidateDraftJson) : null;
    const capacityScheduleOverride =
      args.capacityScheduleOverrideJson !== undefined && args.capacityScheduleOverrideJson !== null
        ? JSON.parse(args.capacityScheduleOverrideJson)
        : undefined;

    const commitArgs = {
      draftId: args.draftId,
      approvalToken: args.approvalToken ?? null,
      expectedDraftVersion:
        args.expectedDraftVersion === null ? undefined : args.expectedDraftVersion,
      expectedDraftSha256:
        args.expectedDraftSha256 === null ? undefined : args.expectedDraftSha256,
      candidateDraft,
      capacityScheduleOverride,
      actorUserId: args.actorUserId || null,
      actorRole: args.actorRole || null,
      invokedVia: 'internal_erp_mcp_stdio',
      now: args.now || null
    };

    const outcome =
      storageBackend === 'firestore'
        ? await cloudStores.commitApprovedErpAndInboxBundle(commitArgs)
        : sqliteWorkflowStore.commitApprovedErpAndInboxBundle({
            inboxStore: sqliteInboxStore,
            ...commitArgs
          });

    return {
      content: [{ type: 'text', text: JSON.stringify(outcome) }],
      structuredContent: outcome
    };
  }
);

async function cleanClose() {
  try {
    if (cloudStores?.workflowStore?.close) await cloudStores.workflowStore.close();
  } catch {}
  try {
    sqliteWorkflowStore?.close();
  } catch {}
  try {
    sqliteInboxStore?.close();
  } catch {}
}

process.on('SIGTERM', async () => {
  await cleanClose();
  process.exit(0);
});
process.on('SIGINT', async () => {
  await cleanClose();
  process.exit(0);
});
process.stdin.on('end', async () => {
  await cleanClose();
  process.exit(0);
});

await server.connect(new StdioServerTransport());
