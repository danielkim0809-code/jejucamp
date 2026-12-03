import { resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { rootDir, openReadOnlyStore, seedScenarioDatabase } from './store.mjs';

const scenarioId = process.env.QUOTE_OPS_SCENARIO || 'stock_600';
const dbPath = process.env.QUOTE_OPS_DB_PATH
  ? resolve(process.env.QUOTE_OPS_DB_PATH)
  : seedScenarioDatabase(resolve(rootDir, 'var', `standalone-${scenarioId}.sqlite`), scenarioId);

const store = openReadOnlyStore(dbPath);
const server = new McpServer({
  name: 'quote-ops-stage1-readonly',
  version: '0.1.0'
});

function registerReadOnlyTool(name, description, inputSchema, handler) {
  server.registerTool(
    name,
    {
      description,
      inputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async args => {
      try {
        const value = await handler(args);
        return {
          content: [{ type: 'text', text: JSON.stringify(value) }],
          structuredContent: value
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: 'text', text: error.message }]
        };
      }
    }
  );
}

registerReadOnlyTool(
  'get_inventory',
  '시연용 가상 품목의 현재 가용재고를 읽기 전용으로 조회한다. 재고 차감이나 예약을 수행하지 않는다.',
  { item: z.string().min(1).max(64).describe('품목코드 또는 품목명 (예: A커넥터, PART-A-CONN)') },
  ({ item }) => store.getInventory({ item })
);

registerReadOnlyTool(
  'get_inbound_schedule',
  '시연용 가상 품목의 당사 창고 입고 예정 일정을 읽기 전용으로 조회한다. 입고 예정일은 고객 납품 확정일이 아니다.',
  { item: z.string().min(1).max(64).describe('품목코드 또는 품목명 (예: A커넥터, PART-A-CONN)') },
  ({ item }) => store.getInboundSchedule({ item })
);

registerReadOnlyTool(
  'get_customer_unit_price',
  '시연용 가상 거래처·품목 기준 세전(VAT 별도) 단가와 가상 계약서 버전·원문 조항 근거(단가·분할 협의·미확보 잔량 표기)를 읽기 전용으로 조회한다. 견적서를 발행하거나 발송하지 않는다.',
  {
    customer: z.string().min(1).max(64).describe('거래처 ID 또는 거래처명 (예: 삼성전자)'),
    item: z.string().min(1).max(64).describe('품목코드 또는 품목명 (예: A커넥터)')
  },
  ({ customer, item }) => store.getCustomerUnitPrice({ customer, item })
);

process.on('exit', () => {
  try {
    store.close();
  } catch {}
});

await server.connect(new StdioServerTransport());
