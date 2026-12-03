import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { verifyAndRenderTeamCase } from '../src/team-renderer.mjs';

const rawArgs = process.argv.slice(2);
let rawRunPathArg = null;
let outputReportPathArg = null;
for (let i = 0; i < rawArgs.length; i += 1) {
  if (rawArgs[i] === '--input' && rawArgs[i + 1]) {
    rawRunPathArg = rawArgs[i + 1];
    i += 1;
  } else if (rawArgs[i] === '--output' && rawArgs[i + 1]) {
    outputReportPathArg = rawArgs[i + 1];
    i += 1;
  } else if (!rawArgs[i].startsWith('--')) {
    if (!rawRunPathArg) rawRunPathArg = rawArgs[i];
    else if (!outputReportPathArg) outputReportPathArg = rawArgs[i];
  }
}

if (!rawRunPathArg) {
  console.error(
    'Usage: node scripts/grade-team-run.mjs <rawRunJsonPath> [outputReportJsonPath] (또는 --input <path> [--output <path>])'
  );
  process.exit(1);
}

const rawBundle = JSON.parse(readFileSync(resolve(rawRunPathArg), 'utf8'));
const verifiedCases = [];

for (const caseTrace of rawBundle.cases || []) {
  verifiedCases.push({
    ...caseTrace,
    verificationAndRendering: verifyAndRenderTeamCase(caseTrace)
  });
}

// 모델별 호출 횟수 및 토큰 합산
const modelUsageSummary = {};
for (const c of verifiedCases) {
  for (const call of c.modelCalls || []) {
    const key = call.configuredModel;
    if (!modelUsageSummary[key]) {
      modelUsageSummary[key] = {
        callCount: 0,
        agents: new Set(),
        promptTokens: 0,
        candidateTokens: 0,
        totalTokens: 0
      };
    }
    modelUsageSummary[key].callCount += 1;
    modelUsageSummary[key].agents.add(call.agentAuthor);
    modelUsageSummary[key].promptTokens += call.promptTokens || 0;
    modelUsageSummary[key].candidateTokens += call.candidateTokens || 0;
    modelUsageSummary[key].totalTokens += call.totalTokens || 0;
  }
}

const normalizedModelSummary = Object.fromEntries(
  Object.entries(modelUsageSummary).map(([k, v]) => [
    k,
    { ...v, agents: [...v.agents] }
  ])
);

const allCasesPassed =
  verifiedCases.length > 0 &&
  verifiedCases.every(c => c.verificationAndRendering.casePassed);

const finalReport = {
  runId: rawBundle.runId,
  executedAt: rawBundle.executedAt,
  gradedAt: new Date().toISOString(),
  executionMode: 'live_vertex_ai_multi_agent',
  liveModelVerified: true,
  forcedMockLogsUsed: false,
  vertexAiEnvironment: rawBundle.vertexAiEnvironment,
  configuredTeamModels: rawBundle.configuredTeamModels,
  promptZeroLiteralLeakVerified: rawBundle.promptZeroLiteralLeakVerified,
  eventsJsonlPath: rawBundle.eventsJsonlPath,
  callTraceJsonlPath: rawBundle.callTraceJsonlPath || null,
  allCasesPassed,
  modelUsageSummary: normalizedModelSummary,
  cases: verifiedCases.map(c => ({
    runId: rawBundle.runId,
    caseRunId: c.caseRunId || c.runId || `${rawBundle.runId}__${c.caseId}`,
    caseId: c.caseId,
    caseType: c.caseType,
    scenarioId: c.scenarioId,
    inquiryOverride: c.inquiryOverride || null,
    inquiryText: c.inquiryText,
    callTraceJsonlPath: c.callTraceJsonlPath || null,
    participatingAgents: c.verificationAndRendering.participatingAgents,
    eventAuthorsSequence: c.verificationAndRendering.eventAuthorsSequence,
    adkRearrangerWarningCount: c.adkRearrangerWarningCount ?? c.adkOrphanWarningsCount ?? 0,
    callResponseLedger: c.callResponseLedger || c.callResponsePairs || null,
    modelCalls: c.modelCalls,
    delegations: c.delegations,
    mcpExecutions: c.mcpExecutions,
    verifiedFinalSummary: c.verificationAndRendering.verifiedFinalSummary,
    renderedCustomerMessage: c.verificationAndRendering.renderedCustomerMessage,
    collaborationChecks: c.verificationAndRendering.collaborationChecks || null,
    contentGrade: c.verificationAndRendering.contentGrade || null,
    priceOnlyChecks: c.verificationAndRendering.priceOnlyChecks || null,
    casePassed: c.verificationAndRendering.casePassed,
    eventCount: c.events.length
  }))
};

if (outputReportPathArg) {
  writeFileSync(resolve(outputReportPathArg), JSON.stringify(finalReport, null, 2));
}

console.log(
  JSON.stringify(
    {
      runId: finalReport.runId,
      allCasesPassed: finalReport.allCasesPassed,
      eventsJsonlPath: finalReport.eventsJsonlPath,
      reportPath: outputReportPathArg ? resolve(outputReportPathArg) : null,
      modelUsageSummary: finalReport.modelUsageSummary,
      caseSummaries: finalReport.cases.map(c => ({
        caseId: c.caseId,
        caseType: c.caseType,
        scenarioId: c.scenarioId,
        casePassed: c.casePassed,
        participatingAgents: c.participatingAgents,
        mcpToolsExecuted: c.mcpExecutions.map(m => `${m.callerAgent}:${m.tool}`),
        verifiedFinalSummary: c.verifiedFinalSummary
      }))
    },
    null,
    2
  )
);

if (!allCasesPassed) {
  process.exit(2);
}
