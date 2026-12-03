import { resolve } from 'node:path';
import { seedScenarioDatabase } from '../src/store.mjs';

const [, , dbPathArg, scenarioArg = 'stock_600'] = process.argv;
if (!dbPathArg) {
  console.error('Usage: node scripts/seed-db.mjs <dbPath> [scenarioId]');
  process.exit(1);
}
const written = seedScenarioDatabase(resolve(dbPathArg), scenarioArg);
console.log(JSON.stringify({ seededDbPath: written, scenarioId: scenarioArg }));
