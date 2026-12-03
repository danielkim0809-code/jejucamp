import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';

export async function connectQuoteOpsMcp({ dbPath, scenarioId = 'stock_600' }) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('./mcp.mjs', import.meta.url))],
    env: {
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      ...(dbPath ? { QUOTE_OPS_DB_PATH: dbPath } : {}),
      QUOTE_OPS_SCENARIO: scenarioId
    },
    stderr: 'pipe'
  });

  transport.stderr?.on('data', chunk => process.stderr.write(chunk));

  const client = new Client({ name: 'quote-ops-stage1-client', version: '0.1.0' });
  await client.connect(transport);

  const callHistory = [];

  return {
    client,
    callHistory,
    async call(name, args = {}) {
      const result = await client.callTool({ name, arguments: args });
      if (result.isError) {
        throw new Error(result.content?.find(c => c.type === 'text')?.text || `MCP 도구 호출 실패: ${name}`);
      }
      const parsed = result.structuredContent || JSON.parse(result.content.find(c => c.type === 'text').text);
      callHistory.push({
        step: callHistory.length + 1,
        tool: name,
        arguments: args
      });
      return parsed;
    },
    async close() {
      await client.close();
    }
  };
}
