import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { rootDir } from '../src/store.mjs';
import { verifyAndRenderTeamCase } from '../src/team-renderer.mjs';

const PRESERVED_RUN_ID = 'team-vertex-20261201-213320-66ea7c';
const LATEST_LIVE_RUN_ID = 'team-vertex-20261201-230447-25c975';
const rawRunPath = resolve(rootDir, 'var', PRESERVED_RUN_ID, 'raw-run.json');
const latestLiveRawRunPath = resolve(rootDir, 'var', LATEST_LIVE_RUN_ID, 'raw-run.json');
const fixturesPath = resolve(rootDir, 'data', 'synthetic-fixtures.json');

const originalRawBytes = readFileSync(rawRunPath);
const originalSha256 = createHash('sha256').update(originalRawBytes).digest('hex');
const rawBundle = JSON.parse(originalRawBytes.toString('utf8'));

const scratchDir = resolve(rootDir, 'var', `team-renderer-selfcheck-${Date.now()}`);
mkdirSync(scratchDir, { recursive: true });

function cloneCase(caseIndex, suffix) {
  const cloned = structuredClone(rawBundle.cases[caseIndex]);
  cloned.tempRefDbPath = resolve(scratchDir, `${cloned.caseId}-${suffix}.sqlite`);
  return cloned;
}

/**
 * response_agent의 특정 필드를 지정된 기록 경로('all' | 'event_only' | 'delegation_only')에서만 단일 변경한다.
 */
function mutateResponseField(caseObj, fieldName, newValue, scope = 'all') {
  if (scope === 'all' || scope === 'delegation_only') {
    for (const d of caseObj.delegations || []) {
      if (d.delegatedTo === 'response_agent' && d.delegationReturn) {
        d.delegationReturn[fieldName] = newValue;
      }
    }
  }
  if (scope === 'all') {
    for (const ev of caseObj.events || []) {
      for (const fr of ev.functionResponses || []) {
        if (fr.name === 'response_agent' && fr.response) {
          fr.response[fieldName] = newValue;
        }
      }
    }
  }
  if (scope === 'all' || scope === 'event_only') {
    for (const ev of caseObj.events || []) {
      if (ev.author === 'response_agent' && Array.isArray(ev.textParts) && ev.textParts.length > 0) {
        const parsed = JSON.parse(ev.textParts.join('\n'));
        parsed[fieldName] = newValue;
        ev.textParts = [JSON.stringify(parsed, null, 2)];
      }
    }
  }
  return caseObj;
}

const results = [];

// 1) 기존 정상 결과 보존 검증 (두 케이스 모두 수정 후에도 정상 통과)
const baseCase1 = verifyAndRenderTeamCase(cloneCase(0, 'baseline-c1'));
assert.equal(baseCase1.casePassed, true);
assert.equal(baseCase1.collaborationChecks.responseDraftConsistentWithVerifiedValues, true);
assert.equal(baseCase1.collaborationChecks.responseDraftBlocked, false);
assert.ok(baseCase1.renderedCustomerMessage.includes('2,000원'));
assert.ok(baseCase1.renderedCustomerMessage.includes('1,000,000원'));

const baseCase2 = verifyAndRenderTeamCase(cloneCase(1, 'baseline-c2'));
assert.equal(baseCase2.casePassed, true);
assert.equal(baseCase2.priceOnlyChecks.responseDraftConsistentWithVerifiedValues, true);
assert.equal(baseCase2.priceOnlyChecks.responseDraftBlocked, false);
assert.ok(baseCase2.renderedCustomerMessage.includes('2,000원'));

results.push({
  checkId: 'baseline_preserved',
  description: `기존 정상 실행(${PRESERVED_RUN_ID}) 두 케이스 모두 통과 보존`,
  case1BeforeFix: true,
  case1AfterFix: baseCase1.casePassed,
  case2BeforeFix: true,
  case2AfterFix: baseCase2.casePassed
});

// 2) [Codex 재현 결함 1] Case 1(500개 견적)에서 pricingAndContractParagraph만 "개당 9,000원입니다"로 단일 변경
for (const scope of ['all', 'event_only', 'delegation_only']) {
  const mutated = mutateResponseField(
    cloneCase(0, `c1-price-9000-${scope}`),
    'pricingAndContractParagraph',
    '개당 9,000원입니다',
    scope
  );
  const res = verifyAndRenderTeamCase(mutated);
  assert.equal(res.casePassed, false, `Case1 (${scope}) casePassed must be false`);
  assert.equal(res.collaborationChecks.responseDraftConsistentWithVerifiedValues, false);
  assert.equal(res.collaborationChecks.responseDraftBlocked, true);
  assert.ok(res.renderedCustomerMessage.includes('2,000원'));
  assert.ok(res.renderedCustomerMessage.includes('1,000,000원'));
  assert.equal(res.renderedCustomerMessage.includes('9,000'), false);
  assert.equal(res.renderedCustomerMessage.includes('9000'), false);

  if (scope === 'all') {
    results.push({
      checkId: 'case1_single_mutation_pricing_9000',
      mutation: 'response_agent.pricingAndContractParagraph = "개당 9,000원입니다"',
      beforeFix: { casePassed: true, exposedBoth2000And9000: true },
      afterFix: {
        casePassed: res.casePassed,
        responseDraftBlocked: res.collaborationChecks.responseDraftBlocked,
        exposed9000InRenderedMessage: res.renderedCustomerMessage.includes('9,000'),
        reasons: res.collaborationChecks.responseDraftDiscrepancies
      }
    });
  }
}

// Case 1 본문 중 단가 숫자 하나만 "2,000원" -> "9,000원"으로 치환해도 차단되는지 확인
{
  const c1Surgical = cloneCase(0, 'c1-surgical-9000');
  const origPara = c1Surgical.delegations.find(d => d.delegatedTo === 'response_agent')
    .delegationReturn.pricingAndContractParagraph;
  mutateResponseField(
    c1Surgical,
    'pricingAndContractParagraph',
    origPara.replace('2,000원', '9,000원'),
    'all'
  );
  const res = verifyAndRenderTeamCase(c1Surgical);
  assert.equal(res.casePassed, false);
  assert.equal(res.collaborationChecks.responseDraftBlocked, true);
  assert.equal(res.renderedCustomerMessage.includes('9,000'), false);
}

// 3) [Codex 재현 결함 2] Case 2(단가 단독 문의)에서 pricingAndContractParagraph만 "개당 9,000원입니다"로 단일 변경
for (const scope of ['all', 'event_only', 'delegation_only']) {
  const mutated = mutateResponseField(
    cloneCase(1, `c2-price-9000-${scope}`),
    'pricingAndContractParagraph',
    '개당 9,000원입니다',
    scope
  );
  const res = verifyAndRenderTeamCase(mutated);
  assert.equal(res.casePassed, false, `Case2 (${scope}) casePassed must be false`);
  assert.equal(res.priceOnlyChecks.responseDraftConsistentWithVerifiedValues, false);
  assert.equal(res.priceOnlyChecks.responseDraftBlocked, true);
  assert.ok(res.renderedCustomerMessage.includes('2,000원'));
  assert.equal(res.renderedCustomerMessage.includes('9,000'), false);
  assert.equal(res.renderedCustomerMessage.includes('9000'), false);

  if (scope === 'all') {
    results.push({
      checkId: 'case2_single_mutation_pricing_9000',
      mutation: 'response_agent.pricingAndContractParagraph = "개당 9,000원입니다"',
      beforeFix: { casePassed: true, exposedBoth2000And9000: true },
      afterFix: {
        casePassed: res.casePassed,
        responseDraftBlocked: res.priceOnlyChecks.responseDraftBlocked,
        exposed9000InRenderedMessage: res.renderedCustomerMessage.includes('9,000'),
        reasons: res.priceOnlyChecks.responseDraftDiscrepancies
      }
    });
  }
}

// 4) 인사말(greetingLine)을 통한 다른 숫자·날짜·한글 수사 우회 노출 차단 검증 (Case 1 & Case 2)
for (const [idx, label] of [
  [0, 'case1'],
  [1, 'case2']
]) {
  const greetDigitDate = mutateResponseField(
    cloneCase(idx, `${label}-greet-digit-date`),
    'greetingLine',
    '안녕하십니까, 삼성전자 담당자님. 개당 9,000원 및 2026-12-25 납품 확정 건 안내드립니다.',
    'all'
  );
  const resDigit = verifyAndRenderTeamCase(greetDigitDate);
  const checksObjDigit = idx === 0 ? resDigit.collaborationChecks : resDigit.priceOnlyChecks;
  assert.equal(resDigit.casePassed, false);
  assert.equal(checksObjDigit.responseDraftBlocked, true);
  assert.equal(resDigit.renderedCustomerMessage.includes('9,000'), false);
  assert.equal(resDigit.renderedCustomerMessage.includes('2026-12-25'), false);

  const greetHangul = mutateResponseField(
    cloneCase(idx, `${label}-greet-hangul`),
    'greetingLine',
    '안녕하십니까, 구천원 단가 및 십이월 이십오일 출고 안내드립니다.',
    'all'
  );
  const resHangul = verifyAndRenderTeamCase(greetHangul);
  const checksObjHangul = idx === 0 ? resHangul.collaborationChecks : resHangul.priceOnlyChecks;
  assert.equal(resHangul.casePassed, false);
  assert.equal(checksObjHangul.responseDraftBlocked, true);
  assert.equal(resHangul.renderedCustomerMessage.includes('구천원'), false);
  assert.equal(resHangul.renderedCustomerMessage.includes('십이월'), false);
}

results.push({
  checkId: 'greeting_line_number_date_leak_blocked',
  description: '두 케이스 모두 greetingLine에 아라비아 숫자·날짜·한글 수사 삽입 시 casePassed=false 및 화면 노출 차단',
  passed: true
});

// 5) 맺음말(closingCautionLine)을 통한 다른 숫자·날짜·약식 날짜·배수 금액 우회 노출 차단 검증 (Case 1 & Case 2)
for (const [idx, label] of [
  [0, 'case1'],
  [1, 'case2']
]) {
  const closeLeak1 = mutateResponseField(
    cloneCase(idx, `${label}-close-leak1`),
    'closingCautionLine',
    '본 안내는 검토 초안이며 잔여 777개는 2026-12-29 발송 예정입니다.',
    'all'
  );
  const resClose1 = verifyAndRenderTeamCase(closeLeak1);
  const checksClose1 = idx === 0 ? resClose1.collaborationChecks : resClose1.priceOnlyChecks;
  assert.equal(resClose1.casePassed, false);
  assert.equal(checksClose1.responseDraftBlocked, true);
  assert.equal(resClose1.renderedCustomerMessage.includes('777'), false);
  assert.equal(resClose1.renderedCustomerMessage.includes('2026-12-29'), false);

  const closeLeak2 = mutateResponseField(
    cloneCase(idx, `${label}-close-leak2`),
    'closingCautionLine',
    '본 안내는 12/28까지 총 300만원 한도로 유효합니다.',
    'all'
  );
  const resClose2 = verifyAndRenderTeamCase(closeLeak2);
  const checksClose2 = idx === 0 ? resClose2.collaborationChecks : resClose2.priceOnlyChecks;
  assert.equal(resClose2.casePassed, false);
  assert.equal(checksClose2.responseDraftBlocked, true);
  assert.equal(resClose2.renderedCustomerMessage.includes('12/28'), false);
  assert.equal(resClose2.renderedCustomerMessage.includes('300만원'), false);
}

results.push({
  checkId: 'closing_line_number_date_leak_blocked',
  description: '두 케이스 모두 closingCautionLine에 수량·날짜·슬래시 날짜·배수 금액 삽입 시 casePassed=false 및 화면 노출 차단',
  passed: true
});

// 6) 수급 본문(supplyGuidanceParagraph) 수량·날짜 모순(Case 1) 및 단가 문의 비허용 수급 문단(Case 2) 차단 검증
{
  const c1BadSupply = mutateResponseField(
    cloneCase(0, 'c1-bad-supply'),
    'supplyGuidanceParagraph',
    '현재 가용 우선 배정 수량은 400개이며, 날짜별 창고 입고 예정 수량은 2026-12-22 기준 100개입니다.',
    'all'
  );
  const res1 = verifyAndRenderTeamCase(c1BadSupply);
  assert.equal(res1.casePassed, false);
  assert.equal(res1.collaborationChecks.responseDraftBlocked, true);
  assert.equal(res1.renderedCustomerMessage.includes('400개'), false);
  assert.equal(res1.renderedCustomerMessage.includes('2026-12-22'), false);
  assert.equal(res1.renderedCustomerMessage.includes('100개'), false);

  const c2BadSupply = mutateResponseField(
    cloneCase(1, 'c2-unexpected-supply'),
    'supplyGuidanceParagraph',
    '현재 가용재고 320개 보유 중입니다.',
    'all'
  );
  const res2 = verifyAndRenderTeamCase(c2BadSupply);
  assert.equal(res2.casePassed, false);
  assert.equal(res2.priceOnlyChecks.responseDraftBlocked, true);
  assert.equal(res2.renderedCustomerMessage.includes('320개'), false);
}

results.push({
  checkId: 'supply_paragraph_contradiction_and_bleed_blocked',
  description: 'Case 1 수급 수량·입고일 변조 및 Case 2 불필요 수급 문단 삽입 시 모두 차단',
  passed: true
});

// 7) 신규 Vertex AI 실호출(team-vertex-20261201-230447-25c975: 500개 견적 + 자연어 단가 문의) 대상 정상 통과 및 9,000원 금액 회귀 검증
const latestLiveBytes = readFileSync(latestLiveRawRunPath);
const latestLiveSha256Before = createHash('sha256').update(latestLiveBytes).digest('hex');
const latestLiveBundle = JSON.parse(latestLiveBytes.toString('utf8'));

for (const [idx, label] of [
  [0, 'latest-live-c1'],
  [1, 'latest-live-c2']
]) {
  const normalClone = structuredClone(latestLiveBundle.cases[idx]);
  normalClone.tempRefDbPath = resolve(scratchDir, `${label}-normal.sqlite`);
  const normalRes = verifyAndRenderTeamCase(normalClone);
  assert.equal(normalRes.casePassed, true, `${label} normal casePassed must be true`);

  const mutatedClone = structuredClone(latestLiveBundle.cases[idx]);
  mutatedClone.tempRefDbPath = resolve(scratchDir, `${label}-mutated-9000.sqlite`);
  mutateResponseField(mutatedClone, 'pricingAndContractParagraph', '개당 9,000원입니다', 'all');
  const mutatedRes = verifyAndRenderTeamCase(mutatedClone);
  const mutatedChecks = idx === 0 ? mutatedRes.collaborationChecks : mutatedRes.priceOnlyChecks;
  assert.equal(mutatedRes.casePassed, false, `${label} mutated 9000 casePassed must be false`);
  assert.equal(mutatedChecks.responseDraftBlocked, true);
  assert.ok(mutatedRes.renderedCustomerMessage.includes('2,000원'));
  assert.equal(mutatedRes.renderedCustomerMessage.includes('9,000'), false);
  assert.equal(mutatedRes.renderedCustomerMessage.includes('9000'), false);
}

const latestLiveSha256After = createHash('sha256')
  .update(readFileSync(latestLiveRawRunPath))
  .digest('hex');
assert.equal(latestLiveSha256After, latestLiveSha256Before);

results.push({
  checkId: 'latest_live_run_and_9000_regression_verified',
  latestLiveRunId: LATEST_LIVE_RUN_ID,
  description: `신규 실호출(${LATEST_LIVE_RUN_ID}, 자연어 단가 문의 포함) 정상 통과 및 두 케이스 9,000원 단일 변경 차단·화면 미노출 확인`,
  passed: true
});

// 8) 다음 리허설용 단가 문의(수급 생략 지시 문구 미포함) 준비 상태 확인 + 원본 로그 무결성 확인
const fixtures = JSON.parse(readFileSync(fixturesPath, 'utf8'));
const rehearsalPriceInquiry = fixtures.naturalLanguageInquiries?.unit_price_only_rehearsal;
assert.equal(typeof rehearsalPriceInquiry, 'string');
assert.ok(rehearsalPriceInquiry.includes('삼성전자'));
assert.ok(rehearsalPriceInquiry.includes('A커넥터'));
assert.ok(rehearsalPriceInquiry.includes('단가'));
for (const forbiddenHint of ['재고', '입고', '수급', '생략', '필요 없', '조회하지', '수량', '납기']) {
  assert.equal(
    rehearsalPriceInquiry.includes(forbiddenHint),
    false,
    `다음 리허설용 단가 문의에 수급 생략 힌트('${forbiddenHint}')가 포함되면 안 됩니다.`
  );
}

const afterRawSha256 = createHash('sha256').update(readFileSync(rawRunPath)).digest('hex');
assert.equal(
  afterRawSha256,
  originalSha256,
  '원본 실호출 로그(raw-run.json)는 바이트 단위로 무변경 보존되어야 합니다.'
);

const qaSummary = {
  verifiedAt: new Date().toISOString(),
  preservedRunId: PRESERVED_RUN_ID,
  preservedRawRunSha256: afterRawSha256,
  rehearsalNaturalPriceInquiry: rehearsalPriceInquiry,
  allChecksPassed: true,
  checksCount: results.length + 1,
  results
};

const qaReportPath = resolve(rootDir, 'var', 'latest-team-renderer-qa-report.json');
writeFileSync(qaReportPath, JSON.stringify(qaSummary, null, 2));

console.log(
  JSON.stringify(
    {
      allChecksPassed: true,
      preservedRunId: PRESERVED_RUN_ID,
      preservedRawRunUnmodified: true,
      qaReportPath,
      rehearsalNaturalPriceInquiry: rehearsalPriceInquiry,
      summary: results
    },
    null,
    2
  )
);
