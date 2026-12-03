import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

/**
 * 웹 서버(src/review-server.mjs) 전용 내부 실행 MCP 브리지.
 * - 에이전트(ADK/LLM) 프로세스와 물리적으로 분리된 서버 내부 자식 MCP 서버(src/internal-erp-mcp.mjs)에 연결한다.
 * - 기동 시 메모리 내 256-bit 난수 호출 시크릿을 생성하여 외부나 비인가 호출을 차단한다.
 */
export async function connectInternalErpExecutionMcp({
  storageBackend = 'sqlite',
  firestoreProjectId = process.env.GOOGLE_CLOUD_PROJECT,
  firestoreDatabaseId = 'quote-ops-db',
  firestoreNamespacePrefix = 'quote_ops',
  workflowDbPath = null,
  testInboxDbPath = null,
  referenceDbPath = null
} = {}) {
  const internalCallerSecret = randomBytes(32).toString('hex');

  const sanitizedEnv = { ...process.env };
  delete sanitizedEnv.QUOTE_OPS_OPERATOR_PASSCODE;
  delete sanitizedEnv.QUOTE_OPS_CEO_PASSCODE;

  const childEnv = {
    ...sanitizedEnv,
    QUOTE_OPS_INTERNAL_MCP_CALLER_SECRET: internalCallerSecret,
    QUOTE_OPS_STORAGE_BACKEND: storageBackend,
    GOOGLE_CLOUD_PROJECT: firestoreProjectId,
    QUOTE_OPS_FIRESTORE_DATABASE_ID: firestoreDatabaseId,
    QUOTE_OPS_COLLECTION_PREFIX: firestoreNamespacePrefix,
    ...(workflowDbPath ? { QUOTE_OPS_WORKFLOW_DB: workflowDbPath } : {}),
    ...(testInboxDbPath ? { QUOTE_OPS_TEST_INBOX_DB: testInboxDbPath } : {}),
    ...(referenceDbPath ? { QUOTE_OPS_REFERENCE_DB: referenceDbPath } : {})
  };

  let client = null;
  let transport = null;
  let connectingPromise = null;

  async function ensureConnected() {
    if (client) return client;
    if (connectingPromise) return connectingPromise;
    connectingPromise = (async () => {
      const nextTransport = new StdioClientTransport({
        command: process.execPath,
        args: [fileURLToPath(new URL('./internal-erp-mcp.mjs', import.meta.url))],
        env: childEnv,
        stderr: 'pipe'
      });
      nextTransport.stderr?.on('data', () => {});
      const nextClient = new Client({
        name: 'quote-ops-review-server-internal-bridge',
        version: '1.0.0'
      });
      nextTransport.onclose = () => {
        if (transport === nextTransport) {
          client = null;
          transport = null;
        }
      };
      await nextClient.connect(nextTransport);
      transport = nextTransport;
      client = nextClient;
      connectingPromise = null;
      return client;
    })().catch(err => {
      connectingPromise = null;
      throw err;
    });
    return connectingPromise;
  }

  await ensureConnected();

  return {
    mcpServerName: 'quote-ops-internal-erp-execution-mcp',
    exposedToolName: 'commit_final_approved_quote_bundle',

    async commitApprovedBundle({
      draftId,
      approvalToken = null,
      expectedDraftVersion = undefined,
      expectedDraftSha256 = undefined,
      candidateDraft = null,
      capacityScheduleOverride = undefined,
      actorUserId = null,
      actorRole = null,
      now = null
    }) {
      const activeClient = await ensureConnected();
      const toolArgs = {
        internalCallerSecret,
        draftId: String(draftId),
        approvalToken: approvalToken ?? null,
        expectedDraftVersion:
          expectedDraftVersion === undefined ? null : expectedDraftVersion,
        expectedDraftSha256:
          expectedDraftSha256 === undefined ? null : expectedDraftSha256,
        candidateDraftJson: candidateDraft ? JSON.stringify(candidateDraft) : null,
        capacityScheduleOverrideJson:
          capacityScheduleOverride === undefined
            ? null
            : JSON.stringify(capacityScheduleOverride),
        actorUserId: actorUserId ?? null,
        actorRole: actorRole ?? null,
        now: now ? (now instanceof Date ? now.toISOString() : String(now)) : null
      };

      const res = await activeClient.callTool({
        name: 'commit_final_approved_quote_bundle',
        arguments: toolArgs
      });
      if (res.isError) {
        const errTxt = res.content?.find(c => c.type === 'text')?.text || 'Internal MCP Error';
        throw new Error(errTxt);
      }
      if (res.structuredContent) {
        return res.structuredContent;
      }
      const txt = res.content?.find(c => c.type === 'text')?.text;
      return JSON.parse(txt);
    },

    async close() {
      const proc = transport?._process || null;
      if (client) {
        try {
          await client.close();
        } catch {}
        client = null;
        transport = null;
      }
      if (proc && proc.exitCode === null) {
        await new Promise(resolveWait => {
          const t = setTimeout(() => {
            try {
              proc.kill('SIGKILL');
            } catch {}
            resolveWait();
          }, 1200);
          proc.once('exit', () => {
            clearTimeout(t);
            resolveWait();
          });
        });
      }
    }
  };
}
