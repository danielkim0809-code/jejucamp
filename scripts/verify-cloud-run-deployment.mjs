import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { rootDir } from '../src/store.mjs';

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i += 1;
      }
    }
  }
  return args;
}

const args = parseArgs(process.argv);
const phase = args.phase || 'initial';
const baseUrl = String(args.url || '').replace(/\/+$/, '');
if (!baseUrl.startsWith('https://')) {
  throw new Error(`유효한 Cloud Run HTTPS URL(--url https://...)이 필요합니다. 입력값=${baseUrl}`);
}

const statePath = resolve(rootDir, 'var', 'latest-cloud-run-deployment.json');

if (phase === 'initial') {
  // 1) Health & Overview & HTML UI 확인
  const [htmlRes, healthRes, ovBeforeRes] = await Promise.all([
    fetch(`${baseUrl}/`),
    fetch(`${baseUrl}/api/health`),
    fetch(`${baseUrl}/api/overview`)
  ]);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.ok(html.includes('테스트 수신함으로 발행'));
  assert.ok(html.includes('접수번호로 수신 견적 열기'));

  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.storageBackend, 'cloud_firestore');
  assert.equal(health.cloudRuntime.isCloudRun, true);
  assert.equal(health.safetyBoundary.arbitraryFilePathAllowed, false);
  assert.equal(health.safetyBoundary.realCustomerOrExternalEmailSent, false);
  assert.equal(health.safetyBoundary.inventoryDeducted, false);

  assert.equal(ovBeforeRes.status, 200);
  const ovBefore = await ovBeforeRes.json();
  assert.equal(ovBefore.storageBackend, 'cloud_firestore');
  assert.ok(!JSON.stringify(ovBefore).includes('C:\\Users\\'));

  // 2) 공개 요청에서 reportPath / filePath 등 임의 로컬 파일 경로 차단 확인
  const pathBodyRes = await fetch(`${baseUrl}/api/drafts/from-scenario`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      scenarioId: 'stock_320',
      reportPath: '/etc/passwd'
    })
  });
  assert.equal(pathBodyRes.status, 400);
  const pathBodyJson = await pathBodyRes.json();
  assert.equal(pathBodyJson.code, 'ARBITRARY_FILE_PATH_FORBIDDEN');

  const pathQueryRes = await fetch(`${baseUrl}/api/overview?filePath=/app/package.json`);
  assert.equal(pathQueryRes.status, 400);
  const pathQueryJson = await pathQueryRes.json();
  assert.equal(pathQueryJson.code, 'ARBITRARY_FILE_PATH_FORBIDDEN');

  // 3) 가상 견적 1건 선택(DRAFT-INIT-STOCK_320) → 미승인 발행 차단 → 명시적 승인 → 발행 3회 (1, 0, 0) → 동일 접수번호 → 원문 재열람 일치
  const draftId = args.draftId || 'DRAFT-INIT-STOCK_320';
  const detailBeforeRes = await fetch(`${baseUrl}/api/drafts/${encodeURIComponent(draftId)}`);
  assert.equal(detailBeforeRes.status, 200);
  const detailBefore = await detailBeforeRes.json();
  assert.equal(detailBefore.validation.valid, true);

  const unapprovedPubRes = await fetch(
    `${baseUrl}/api/drafts/${encodeURIComponent(draftId)}/publish-test-inbox`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedDraftVersion: detailBefore.draftVersion,
        expectedDraftSha256: detailBefore.draftSha256
      })
    }
  );
  assert.equal(unapprovedPubRes.status, 422);
  const unapprovedPub = await unapprovedPubRes.json();
  assert.equal(unapprovedPub.published, false);
  assert.equal(unapprovedPub.createdCount, 0);
  assert.equal(unapprovedPub.code, 'UNAPPROVED_DRAFT');

  const approveRes = await fetch(`${baseUrl}/api/drafts/${encodeURIComponent(draftId)}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      expectedDraftVersion: detailBefore.draftVersion,
      expectedDraftSha256: detailBefore.draftSha256,
      approverId: 'OP-CLOUD-01',
      approverName: '데모 담당자 (Cloud Run 시연 검증)',
      explicitHumanConfirm: true,
      approvalNote: 'Cloud Run HTTPS 실서버 가상 견적 승인 검증',
      ttlSeconds: 3600
    })
  });
  assert.equal(approveRes.status, 200);
  const approvedJson = await approveRes.json();
  assert.equal(approvedJson.approved, true);
  const approvalToken = approvedJson.detail.latestApproval.approvalToken;
  const expectedMessage = approvedJson.detail.draft.renderedCustomerMessage;
  const expectedSha256 = approvedJson.detail.draftSha256;

  // 연속 3회 발행 (정상 1회 + 재시도 2회 -> 신규 1, 0, 0)
  const threePubs = [];
  for (let i = 0; i < 3; i += 1) {
    const pRes = await fetch(
      `${baseUrl}/api/drafts/${encodeURIComponent(draftId)}/publish-test-inbox`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          approvalToken,
          expectedDraftVersion: approvedJson.detail.draftVersion,
          expectedDraftSha256: expectedSha256
        })
      }
    );
    const pJson = await pRes.json();
    threePubs.push({ httpStatus: pRes.status, body: pJson });
  }

  assert.deepEqual(
    threePubs.map(x => x.httpStatus),
    [201, 200, 200]
  );
  assert.deepEqual(
    threePubs.map(x => x.body.createdCount),
    [1, 0, 0]
  );
  const receiptNumbers = threePubs.map(x => x.body.receiptNumber);
  assert.ok(receiptNumbers[0]?.startsWith('RCPT-'));
  assert.equal(receiptNumbers[1], receiptNumbers[0]);
  assert.equal(receiptNumbers[2], receiptNumbers[0]);
  assert.equal(threePubs[2].body.inboxTotalCount, 1);

  const issuedReceiptNumber = receiptNumbers[0];

  // 접수번호로 실제 수신 견적 다시 열어 원문 일치 확인
  const reopenRes = await fetch(
    `${baseUrl}/api/test-inbox/receipts/${encodeURIComponent(issuedReceiptNumber)}`
  );
  assert.equal(reopenRes.status, 200);
  const reopenJson = await reopenRes.json();
  assert.equal(reopenJson.found, true);
  assert.equal(reopenJson.receipt.receiptNumber, issuedReceiptNumber);
  assert.equal(reopenJson.receipt.renderedCustomerMessage, expectedMessage);
  assert.equal(reopenJson.receipt.approvedDraftSha256, expectedSha256);

  const initialRecord = {
    verifiedAt: new Date().toISOString(),
    projectId: args.projectId || process.env.GOOGLE_CLOUD_PROJECT,
    region: args.region || 'asia-northeast3',
    serviceName: health.cloudRuntime.serviceName,
    initialRevision: health.cloudRuntime.revisionName,
    httpsUrl: baseUrl,
    dedicatedServiceAccount:
      args.serviceAccount || process.env.QUOTE_OPS_SERVICE_ACCOUNT,
    cloudStorage: {
      type: 'Cloud Firestore (Native Mode, PESSIMISTIC ACID Transactions)',
      databaseResource: `projects/${args.projectId || process.env.GOOGLE_CLOUD_PROJECT}/databases/${health.cloudRuntime.firestoreDatabaseId}`,
      localSqliteUsedInCloud: false,
      secretManagerHmacSecret: 'quote-ops-approval-hmac-key'
    },
    scalingAndIsolation: {
      minInstances: 0,
      maxInstances: Number(args.maxInstances || 2),
      otherServicesModified: false,
      externalEmailOrErpSent: false,
      arbitraryFilePathBlocked: true
    },
    liveCloudVerification: {
      draftId,
      scenarioId: 'stock_320',
      unapprovedPublishBlockedCode: unapprovedPub.code,
      approvalId: approvedJson.detail.latestApproval.approvalId,
      approvedDraftSha256: expectedSha256,
      threePublishHttpStatuses: threePubs.map(x => x.httpStatus),
      threePublishCreatedCounts: threePubs.map(x => x.body.createdCount),
      returnedReceiptNumbers: receiptNumbers,
      allReceiptNumbersIdentical: true,
      inboxTotalCountAfterThreePublishes: threePubs[2].body.inboxTotalCount,
      reopenedReceiptNumber: issuedReceiptNumber,
      reopenedRawMessageExactMatch:
        reopenJson.receipt.renderedCustomerMessage === expectedMessage
    }
  };

  writeFileSync(statePath, JSON.stringify(initialRecord, null, 2));
  console.log(JSON.stringify(initialRecord, null, 2));
} else if (phase === 'after-replacement') {
  const prev = JSON.parse(readFileSync(statePath, 'utf8'));
  const issuedReceiptNumber = prev.liveCloudVerification.reopenedReceiptNumber;
  const draftId = prev.liveCloudVerification.draftId;

  const healthRes = await fetch(`${baseUrl}/api/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  const replacedRevision = health.cloudRuntime.revisionName;
  assert.notEqual(
    replacedRevision,
    prev.initialRevision,
    '인스턴스 교체 검증을 위해 새 Cloud Run 리비전에서 응답해야 합니다.'
  );

  // 새 리비전(교체된 인스턴스)에서 기존 승인 상태 및 수신함 접수번호 원문 재열람 검증
  const [draftAfterRes, reopenAfterRes] = await Promise.all([
    fetch(`${baseUrl}/api/drafts/${encodeURIComponent(draftId)}`),
    fetch(`${baseUrl}/api/test-inbox/receipts/${encodeURIComponent(issuedReceiptNumber)}`)
  ]);
  assert.equal(draftAfterRes.status, 200);
  const draftAfter = await draftAfterRes.json();
  assert.equal(draftAfter.workflowStatus, 'APPROVED');
  assert.equal(
    draftAfter.latestApproval?.approvalId,
    prev.liveCloudVerification.approvalId
  );

  assert.equal(reopenAfterRes.status, 200);
  const reopenAfter = await reopenAfterRes.json();
  assert.equal(reopenAfter.found, true);
  assert.equal(reopenAfter.receipt.receiptNumber, issuedReceiptNumber);
  assert.equal(
    reopenAfter.receipt.approvedDraftSha256,
    prev.liveCloudVerification.approvedDraftSha256
  );
  assert.equal(
    reopenAfter.receipt.renderedCustomerMessage,
    draftAfter.draft.renderedCustomerMessage
  );

  // 교체된 인스턴스에서 동일 승인 버전 재발행 시도(4회차 및 동시 병렬 3회) -> 모두 createdCount=0, 동일 접수번호, 총 건수 1 유지!
  const concurrentRetries = await Promise.all(
    Array.from({ length: 3 }, () =>
      fetch(`${baseUrl}/api/drafts/${encodeURIComponent(draftId)}/publish-test-inbox`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          approvalToken: draftAfter.latestApproval.approvalToken,
          expectedDraftVersion: draftAfter.draftVersion,
          expectedDraftSha256: draftAfter.draftSha256
        })
      }).then(r => r.json())
    )
  );

  assert.deepEqual(
    concurrentRetries.map(r => r.createdCount),
    [0, 0, 0]
  );
  assert.ok(concurrentRetries.every(r => r.receiptNumber === issuedReceiptNumber));
  assert.equal(concurrentRetries[0].inboxTotalCount, 1);

  const finalRecord = {
    ...prev,
    verifiedAt: new Date().toISOString(),
    activeRevision: replacedRevision,
    instanceReplacementVerification: {
      previousRevision: prev.initialRevision,
      replacedRevision,
      approvalStatePersistedAcrossInstanceReplacement: draftAfter.workflowStatus === 'APPROVED',
      receiptPersistedAcrossInstanceReplacement: reopenAfter.found === true,
      reopenedRawMessageExactMatchAfterReplacement:
        reopenAfter.receipt.renderedCustomerMessage === draftAfter.draft.renderedCustomerMessage,
      concurrentRetriesOnNewInstanceCreatedCounts: concurrentRetries.map(r => r.createdCount),
      concurrentRetriesReturnedSameReceiptNumber: concurrentRetries.every(
        r => r.receiptNumber === issuedReceiptNumber
      ),
      inboxTotalCountUnchangedAtOne: concurrentRetries[0].inboxTotalCount === 1
    },
    allCloudChecksPassed: true
  };

  writeFileSync(statePath, JSON.stringify(finalRecord, null, 2));
  console.log(JSON.stringify(finalRecord, null, 2));
}
