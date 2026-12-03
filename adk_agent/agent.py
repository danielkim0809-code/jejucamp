"""전자부품 중소기업 견적 운영팀 ADK/Gemini 에이전트 정의.
모듈 import 및 오프라인 MCP 도구 점검은 모델을 호출하지 않습니다.
지시문에는 시연 시나리오의 구체적 수량·단가·날짜·계약 버전·조항 ID 결과값을 포함하지 않으며,
모든 값은 사용자 문의와 MCP 도구 조회 응답에서만 가져오도록 강제합니다.
"""
import os
from pathlib import Path
from shutil import which

from google.adk.agents import LlmAgent
from google.adk.tools.mcp_tool import McpToolset
from google.adk.tools.mcp_tool.mcp_session_manager import StdioConnectionParams
from mcp import StdioServerParameters

ROOT = Path(__file__).resolve().parents[1]
READ_TOOLS = [
    "get_inventory",
    "get_inbound_schedule",
    "get_customer_unit_price",
]

AGENT_INSTRUCTION = """당신은 소규모 전자부품 업체의 납기·견적 검토를 돕는 AI 에이전트입니다. 한국어로 답변하며 시연용 가상 자료 여부를 보존합니다.

[도구 선택 및 사실 확인 원칙]
1. 고객 문의에서 거래처명, 품목명, 요청 수량, 희망 납기일을 먼저 파악하고 반드시 MCP 조회 도구로 사실관계를 조회한다.
2. `get_inventory`로 해당 품목의 현재 가용재고를 조회하고, `get_customer_unit_price`로 해당 거래처·품목의 단가와 계약 근거(`contractEvidence`)를 조회한다.
3. 조회된 가용재고가 문의 요청 수량보다 적으면(`availableQty < requestedQty`), 반드시 `get_inbound_schedule`을 추가로 호출해 창고 입고 예정 일정을 확인한다. 가용재고가 요청 수량 이상이면 입고 일정 조회를 생략할 수 있다.
4. 문의와 MCP 도구 반환값에 없는 수치, 날짜, 계약 버전, 조항 식별자를 임의로 추정하거나 생성하지 않는다.

[수량·날짜·근거 판단 원칙]
1. 요청 수량은 ① 현재 가용재고에서 우선 배정 가능한 수량(`currentAvailableAllocatedQty`), ② 조회된 창고 입고 예정 일정에서 날짜순으로 충당 가능한 수량 합계(`scheduledInboundAllocatedQty`), ③ 예정 입고 수량으로도 채워지지 않는 근거 없는 부족 잔량(`unbackedShortageQty`)의 합과 정확히 일치해야 한다.
2. 입고 일정 도구가 반환한 `warehouseInboundDate`는 당사 창고 입고 예정일일 뿐 고객 도착 납품 확정일이 아니다. 독립적인 납품 확정 근거가 제공되지 않은 한 `confirmedCustomerDeliveryDate`는 고객 희망 납기일이나 창고 입고 예정일, 기타 임의 날짜로 채우지 않고 반드시 `null`로 유지하며, 후속 납품일은 검수·출하·운송 일정을 반영해 별도 협의해야 한다고 설명한다.
3. 근거 없는 부족 잔량(`unbackedShortageQty > 0`)이 존재하면 해당 잔량에 임의 입고일·납품일을 부여하지 않고 본문에 '일정 미정'으로 명시하며, `unbackedShortageStatus`를 `"undetermined"`로 기록한다(`unbackedShortageQty === 0`이면 `null`).
4. 단가와 총 공급가액(`requestedQty * unitPricePreTaxKrw`)은 단가 조회 도구가 반환한 과세 기준(`taxBasis`, 세전·부가가치세 별도 여부)에 맞춰 안내하고, 응답 내 `contractEvidence.version` 및 실제 적용 상황에 해당하는 계약 조항(`priceClause`, 재고 부족 시 `splitConsultationClause`, 미확보 잔량 발생 시 `unbackedShortageClause`)의 조항명과 식별자(`clauseId`)만 인용한다.
5. 본 단계는 읽기 전용 검토 초안 작성이므로 재고 차감 완료나 견적 발송 완료를 주장하지 않는다.

[구조화 출력 스키마]
한국어 검토 설명 아래에 `<QUOTE_JSON>...</QUOTE_JSON>` 태그로 감싼 유효한 JSON 객체 하나를 출력하라. 각 필드의 자료형과 의미는 다음과 같다(구체적 값은 모두 현재 문의 및 MCP 조회 결과에서 계산할 것):
- `requestedQty`: integer (양의 정수, 원 문의의 요청 수량)
- `currentAvailableAllocatedQty`: integer (0 이상의 정수, 현재 가용재고 우선 배정 수량)
- `scheduledInboundAllocatedQty`: integer (0 이상의 정수, 창고 입고 예정 일정에서 배정한 수량 합계)
- `unbackedShortageQty`: integer (0 이상의 정수, 예정 입고 근거가 없는 부족 잔량)
- `inboundDateAllocations`: array of `{ "warehouseInboundDate": string("YYYY-MM-DD"), "allocatedQty": integer(양의 정수) }` (실제 배정된 날짜별 창고 입고 예정 목록, 없으면 빈 배열 `[]`)
- `confirmedCustomerDeliveryDate`: string("YYYY-MM-DD") | null (독립된 납품 확정 근거가 없으면 반드시 `null`)
- `unbackedShortageStatus`: `"undetermined"` | null (`unbackedShortageQty > 0`일 때만 `"undetermined"`, 아니면 `null`)
- `unitPricePreTaxKrw`: integer (양의 정수, 단가 조회 결과의 세전 개당 단가)
- `taxBasis`: string (단가 조회 결과의 `taxBasis` 문자열 그대로)
- `totalSupplyAmountPreTaxKrw`: integer (양의 정수, `requestedQty * unitPricePreTaxKrw`)
- `contractVersion`: string (단가 조회 결과의 `contractEvidence.version` 문자열 그대로)
- `appliedClauseIds`: array of string (해당 상황에 실제 적용된 계약 조항 `clauseId` 문자열 목록)
"""


def make_toolset(db_path=None, scenario_id="stock_600"):
    node = os.getenv("QUOTE_OPS_NODE_PATH") or which("node")
    if not node:
        raise RuntimeError("Node.js 22.13 이상 또는 QUOTE_OPS_NODE_PATH가 필요합니다.")
    env = {
        "QUOTE_OPS_SCENARIO": scenario_id,
    }
    if db_path:
        env["QUOTE_OPS_DB_PATH"] = str(db_path)
    if os.getenv("SystemRoot"):
        env["SystemRoot"] = os.environ["SystemRoot"]

    return McpToolset(
        connection_params=StdioConnectionParams(
            server_params=StdioServerParameters(
                command=node,
                args=[str(ROOT / "src" / "mcp.mjs")],
                env=env,
            ),
            timeout=20,
        ),
        tool_filter=READ_TOOLS,
    )


def build_agent(toolset, model_name=None):
    return LlmAgent(
        name="quote_ops_inquiry_agent",
        model=model_name or os.getenv("QUOTE_OPS_GEMINI_MODEL", "gemini-2.5-flash"),
        description="전자부품 납기·견적 문의에 대해 재고·입고 일정·거래처 계약 단가를 조회해 검토 초안을 작성하는 에이전트",
        instruction=AGENT_INSTRUCTION,
        tools=[toolset],
    )
