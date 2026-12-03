# 전자부품 중소기업 견적 운영팀 (`quote-ops`)

소규모 전자부품 업체의 납기·견적 문의 검토를 위한 MCP 조회·계약 근거 연결·ADK 자연어 문의 실행 및 채점 프로젝트입니다.  
기준 문서는 [prd.md](prd.md), [spec.md](spec.md), [plan.md](plan.md), [tasks.md](tasks.md), [prompt.md](prompt.md)에 있습니다.

## 데모 실행

Node.js 22.13 이상에서 저장소 루트의 `npm ci`로 의존성을 설치하고 `npm run review:serve`로 시작합니다. 브라우저에서 `http://127.0.0.1:4173/workspace`를 엽니다. 로그인에는 직접 설정한 `QUOTE_OPS_OPERATOR_PASSCODE`와 별도의 `QUOTE_OPS_CEO_PASSCODE`가 필요합니다. 클라우드 사용 시에는 본인의 `GOOGLE_CLOUD_PROJECT`와 `QUOTE_OPS_PUBLIC_ORIGIN`을 지정합니다. 원격 실험의 실행 기록과 저장소는 로컬에서 생성됩니다.

[가상 거래문서 14개](demo-documents/) 중 13번 엑셀은 530개 견적과 미확보 30개를, 08번 한글 파일은 협업 제안과 12월 23일 협의 기한을 시연합니다.

## 1. 핵심 원칙 및 현재 검증 범위

- **시연용 가상 데이터**: `삼성전자 (시연용 가상 고객)`, `A커넥터 500개`(희망 납기 `2026-12-11`), 가상 계약서([CONTRACT-SAMSUNG-SYNTH-2026-v1.2.md](data/contracts/CONTRACT-SAMSUNG-SYNTH-2026-v1.2.md), 버전 `2026.11-v1.2`, 세전 `2,000원`) 및 재고·입고 데이터는 모두 시연용 가상 자료입니다.
- **날짜별 수량 배정 및 입고일≠납품일 분리**:
  - `stock_600` (가용 600): 현재 가용 `500개` 대응(입고 미조회)
  - `stock_320` (가용 320, `12/14` 입고 180): 현재 `320개` 우선 + `2026-12-14` 창고 입고예정 `180개`(고객 납품일 `null` 미확정·후속 협의)
  - `partial_inbound_50` (가용 320, `12/14` 입고 50): 현재 `320개` + `2026-12-14` 창고 입고예정 `50개` + **근거 없는 부족 잔량 `130개`(`일정 미정`)**
  - 빈 입고(`empty_inbound`) 및 복수 입고(`multi_inbound`) 날짜순 배정·절삭 포함
- **모의·사전검증과 실모델 분리**:
  - 규칙 단위 테스트(`6/6`), stdio MCP 회귀(`5/5`), 채점기 정·오답 자가검증(`4/4`), 공식 `google-adk[mcp]==2.15.1` ↔ Node MCP 오프라인 사전검증이 완료되었습니다.
  - **5개 에이전트 Vertex AI 실협업 및 시나리오 비교 검증 완료**: 기존 단일 에이전트([adk_agent/agent.py](adk_agent/agent.py))와 어제 실호출(`team-vertex-20261201-230447-25c975`)을 보존한 채, 동일 500개 문의에서 `stock_600` 입고 조회 생략(`team-vertex-20261202-101134-753864`) vs `stock_320` 입고 추가 조회(`team-vertex-20261201-230447-25c975-quote`) 실모델 비교 및 `partial_inbound_50` `130개 일정 미정`·`고객 납품일 null`(`team-vertex-20261202-101221-582ffa`) 검증을 완료했습니다.
  - **가변 수량·희망 납기 서버 원본 저장 및 독립 검산**: 고정 예시(`500개·2026-12-11`)에 묶이지 않고 삼성전자(가상)·A커넥터의 요청 수량·희망 납기를 직접 입력해 서버 원본(`INQ-CUSTOM-...`)으로 영속화하며(누락·오류 시 `500개` 자동 채움 절대 금지), `275개`(입고 불필요·세전 `550,000원`), `450개`(`320+130` 협의·`900,000원`), `530개`(`320+180+30 일정 미정`·`1,060,000원`) 등 요청별 독립 검산과 웹 결정론적 계산 vs 발표자 ADK 실모델 조회 출처 구분을 지원합니다.
  - **4·5단계 가상 사내 ERP(견적대장·생산 가계획)·직급별 서버 인증 결재·내부 전용 실행 MCP 및 보안 감사 완료**:
    - **전결 규정(시연용 데모 기본값 명시)**: 서버 원본 재검산 세전 `≤ 1,000,000원`(`500개=100만원`)은 인증된 `OPERATOR`(담당자) 전결, `> 1,000,000원`(`501개=100만2천원`, `530개=106만원`)은 담당자 검토·상신 후 별도 **대표 승인 요청함**에서 인증된 `CEO`(대표) 승인 시에만 최종 승인됩니다(반려 시 사내 반영·이전 발행 경로 모두 차단).
    - **격리된 서버 서명 데모 신원 인증(비밀·토큰 비노출)**: 임의 이름/역할 입력이나 공개 드롭다운 변경으로는 승인할 수 없으며, Secret Manager(로컬은 환경변수) 기반 역할 인증코드를 검증해 서버 서명 `HttpOnly` 세션 쿠키를 발급합니다(일반 창 `OPERATOR` + 시크릿 창 `CEO`로 동시 시연).
    - **서버 내부 전용 실행 MCP 경계 및 사내 ERP 영속화**: 에이전트용 읽기 전용 MCP([src/mcp.mjs](src/mcp.mjs))는 승인·쓰기 권한 없이 유지하고, 최종 승인 완료 건만 서버 내부 전용 실행 MCP([src/internal-erp-mcp.mjs](src/internal-erp-mcp.mjs))가 Firestore(`quote-ops-db`)/SQLite에 **확정 사내 견적대장(`QT-...`)**, **미확보 부족 잔량 전용 생산 가계획(`MP-...`, 작업일·일일 계획 가능 수량 근거 반영, 근거 없으면 `미정·확인 필요`, 창고 입고일·고객 납품 확정일과 구별)**, **테스트 수신함(`RCPT-...`)**을 원자적·멱등적으로 등재합니다.
    - **구조화 보안 감사와 상용 Sentinel 구분**: 상용 Microsoft Sentinel / 외부 SIEM 제품 실연동은 임의 가정하지 않으며(`commercialSentinelConnected: false`), 서버 영속 저장소에 인증 실패·권한 오남용 차단·결재·반려·실행·멱등 재시도 구조화 보안 감사 로그를 기록합니다.

## 2. 실행 명령

```powershell
npm ci

# 1) 전체 로컬 회귀 일괄 실행 (11개 스위트 전체 통합)
npm test

# 개별 검증 명령
npm run test:live-compare     # stock_600 vs 보존 stock_320 vs partial_inbound_50 실모델 로그 비교 검증
npm run test:approval         # 초안 서버 검산·승인 전/후·오류/변조/만료 차단 및 HTTP 콘솔 검증 (11/11)
npm run test:inbox            # 영속 테스트 수신함 1·0·0 발행·접수번호 재열람·동시성·서버 재시작·UI 흐름 검증 (8/8)
npm run test:agent-trace      # 공개 ADK 행동 관찰 요약·민감정보 무유출·초안 연결 오프라인 검증 (4/4)
npm run test:custom-quote     # 가변 수량·희망 납기 입력검증(500 대체 금지)·275/450/530·서버원본 대조 검증 (6/6)
npm run test:stage45          # 4·5단계 500/501 경계·530 가계획·대표 반려·3회 재시도·근거없음·부분실패 복구·보안감사 검증
npm run check:vertex-search   # 선택 Vertex AI Search 가용 여부 읽기 점검 및 계약 원문 직접 대조 기록

# 2) 로컬 담당자·대표 결재 및 사내 ERP 콘솔 실행 (기본 http://127.0.0.1:4173 · 비밀코드 환경변수 주입)
$env:QUOTE_OPS_OPERATOR_PASSCODE="<비공개_담당자_코드>"; $env:QUOTE_OPS_CEO_PASSCODE="<비공개_대표_코드>"
npm run review:serve

# 3) 캠프 Cloud Run 실서버(quote-ops-demo) 4·5단계 종단간 검증 (ADC로 Secret Manager 메모리 로드, 비밀 무노출)
node scripts/verify-stage45.mjs --url https://quote-ops.example.invalid

# 4) 발표자 단일 명령 실호출 → Cloud Run 공개 화면 실시간·완료 기록 게시 (맞춤 요청 ID 연동 가능)
npm run demo:live             # 기본 600/320 비교 실행 (맞춤 요청: npm run demo:live -- --inquiry-id INQ-CUSTOM-...)

# 2) 5개 LlmAgent 캠프 Vertex AI 실협업 2건(stock_320 견적 + 수급 생략 미지시 자연어 단가 문의) 실행
$env:GOOGLE_GENAI_USE_VERTEXAI='TRUE'; $env:GOOGLE_CLOUD_PROJECT='your-project-id'; $env:GOOGLE_CLOUD_LOCATION='global'
npm run team:live

# 저장된 최신 실호출 원시 기록(raw-run.json)을 모델 재호출 없이 독립 재채점
node scripts/grade-team-run.mjs --input var/team-vertex-20261201-230447-25c975/raw-run.json

# 3) 보존된 단일 에이전트 오프라인 ADK ↔ Node MCP 사전검증
npm run adk:preflight
```
