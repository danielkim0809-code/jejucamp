import { existsSync, readFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { openApprovalWorkflowStore } from './approval-workflow.mjs';
import { SYNTHETIC_REFERENCE_QUOTES } from './document-intake.mjs';

const workflowDbPath = process.env.QUOTE_OPS_WORKFLOW_DB_PATH || null;
const referenceQuotesJsonPath = process.env.QUOTE_OPS_REFERENCE_QUOTES_JSON || null;

function loadInjectedReferenceQuotes() {
  if (!referenceQuotesJsonPath || !existsSync(referenceQuotesJsonPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(referenceQuotesJsonPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function lookupReferenceQuoteReadOnly(quoteNumber) {
  const clean = String(quoteNumber || '').trim();
  if (!clean) {
    return { found: false, quoteNumber: null, quote: null };
  }
  const injected = loadInjectedReferenceQuotes();
  if (injected[clean]) {
    return {
      found: true,
      source: injected[clean]._source || 'erp_quote_ledger_readonly_snapshot',
      quoteNumber: clean,
      quote: injected[clean]
    };
  }
  if (SYNTHETIC_REFERENCE_QUOTES[clean]) {
    return {
      found: true,
      source: 'synthetic_reference_fixture',
      quoteNumber: clean,
      quote: SYNTHETIC_REFERENCE_QUOTES[clean]
    };
  }
  if (workflowDbPath) {
    const store = openApprovalWorkflowStore(workflowDbPath);
    try {
      const q = store.getQuoteByNumber(clean);
      if (q) {
        return {
          found: true,
          source: 'erp_quote_ledger',
          quoteNumber: clean,
          quote: q
        };
      }
    } finally {
      store.close();
    }
  }
  return { found: false, quoteNumber: clean, quote: null };
}

const server = new Server(
  {
    name: 'quote-ops-doc-reference-readonly-mcp',
    version: '0.2.0'
  },
  {
    capabilities: { tools: {} }
  }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'get_reference_quote_for_po',
      description:
        '고객 발주서(PO) 비교를 위해 사내 확정 견적대장 또는 시연 기준 견적서(QT-...)를 읽기 전용으로 조회합니다. 발주 확정이나 쓰기는 수행하지 않습니다.',
      inputSchema: {
        type: 'object',
        properties: {
          quoteNumber: {
            type: 'string',
            description: '참조할 견적번호 (예: QT-SYNTH-20261202-REF500)'
          }
        },
        required: ['quoteNumber']
      }
    }
  ]
}));

server.setRequestHandler(CallToolRequestSchema, async request => {
  const { name, arguments: args } = request.params;
  if (name === 'get_reference_quote_for_po') {
    const out = lookupReferenceQuoteReadOnly(args?.quoteNumber);
    return {
      content: [{ type: 'text', text: JSON.stringify(out) }]
    };
  }
  throw new Error(`지원하지 않는 읽기 도구입니다: ${name}`);
});

const transport = new StdioServerTransport();
await server.connect(transport);
