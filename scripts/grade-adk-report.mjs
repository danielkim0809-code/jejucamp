import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildExpectedPlanForScenario, gradeInquiryExecution } from '../src/grader.mjs';

const [, , inputJsonPath, outputJsonPath] = process.argv;
if (!inputJsonPath) {
  console.error('Usage: node scripts/grade-adk-report.mjs <inputRunJsonPath> [outputGradeJsonPath]');
  process.exit(1);
}

const payload = JSON.parse(readFileSync(resolve(inputJsonPath), 'utf8'));
const results = [];

for (const run of payload.runs || []) {
  const expectedPlan = buildExpectedPlanForScenario(run.tempRefDbPath, run.scenarioId);
  const grade = gradeInquiryExecution({
    executionMode: payload.executionMode,
    expectedPlan,
    toolCalls: run.toolCalls,
    responseText: run.responseText
  });
  results.push({
    scenarioId: run.scenarioId,
    inquiryText: run.inquiryText,
    toolCallCount: (run.toolCalls || []).length,
    toolSequence: (run.toolCalls || []).map(c => c.tool),
    grade
  });
}

const summary = {
  gradedAt: new Date().toISOString(),
  executionMode: payload.executionMode,
  liveModelVerified: payload.executionMode === 'live_gemini_model',
  totalRuns: results.length,
  passedRuns: results.filter(r => r.grade.corePassed).length,
  allCorePassed: results.length > 0 && results.every(r => r.grade.corePassed),
  results
};

if (outputJsonPath) {
  writeFileSync(resolve(outputJsonPath), JSON.stringify(summary, null, 2));
}
console.log(JSON.stringify(summary, null, 2));
if (!summary.allCorePassed) {
  process.exit(2);
}
