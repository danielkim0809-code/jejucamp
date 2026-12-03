"""전자부품 중소기업 견적 운영팀 5개 ADK LlmAgent 실협업 모듈.

기존 단일 에이전트(adk_agent/agent.py)를 수정하지 않고 별도 모듈로 구성합니다.
- 총괄(coordinator_agent): gemini-3.8-flash
- 접수(intake_agent): gemini-3.5-flash-lite
- 수급(supply_agent): gemini-3.8-flash (MCP: get_inventory, 부족 시 get_inbound_schedule)
- 계약(contract_agent): gemini-3.8-flash (MCP: get_customer_unit_price)
- 회신(response_agent): gemini-3.5-flash-lite (수급·계약 결과를 전달받아 초안 문안 작성)

주의:
- mode='single_turn' 하위 에이전트에 ADK 기본값(disallow_transfer_to_parent=False)을 두면
  transfer_to_agent 도구가 자동 노출되어 FunctionResponse 없이 상위 에이전트로 재진입하면서
  'Dropping function calls with no matching function response' 고아 호출 루프가 발생합니다.
  모든 에이전트에 disallow_transfer_to_parent=True, disallow_transfer_to_peers=True를 명시해
  반드시 구조화된 _SingleTurnAgentTool 호출·응답 쌍(callId == responseId)으로만 완결되게 합니다.
- 강제 모의 로그를 생성하지 않으며, 모든 지시문에는 시연 결과값 리터럴을 넣지 않습니다.
"""
from __future__ import annotations

import os
from datetime import datetime, timezone
from pathlib import Path
from shutil import which
from typing import Any, Literal, Optional

from google.adk.agents import LlmAgent
from google.adk.tools.mcp_tool import McpToolset
from google.adk.tools.mcp_tool.mcp_session_manager import StdioConnectionParams
from google.genai import types
from mcp import StdioServerParameters
from pydantic import BaseModel, Field

ROOT = Path(__file__).resolve().parents[1]

TEAM_MODELS = {
    "coordinator_agent": "gemini-3.8-flash",
    "intake_agent": "gemini-3.5-flash-lite",
    "supply_agent": "gemini-3.8-flash",
    "contract_agent": "gemini-3.8-flash",
    "response_agent": "gemini-3.5-flash-lite",
}

SUPPLY_MCP_TOOLS = ["get_inventory", "get_inbound_schedule"]
CONTRACT_MCP_TOOLS = ["get_customer_unit_price"]


# ---------- 위임 입출력 스키마 (일반 자료형·필드명만 정의, 시연 결과값 없음) ----------

class IntakeInput(BaseModel):
    rawInquiry: str = Field(description="고객이 보낸 원문 문의 텍스트")


class IntakeOutput(BaseModel):
    customerName: str = Field(description="문의에서 식별한 거래처명")
    itemName: str = Field(description="문의에서 식별한 품목명 또는 품목코드")
    inquiryType: Literal["quote_with_supply", "price_only"] = Field(
        description="수량·재고·납기 검토가 포함된 견적 문의면 quote_with_supply, 수량·재고·납기 확인 없이 단가·계약 조항만 묻는 문의면 price_only"
    )
    needsSupplyCheck: bool = Field(
        description="재고 및 입고 수급 조회가 필요한 문의인지 여부(price_only면 false)"
    )
    requestedQty: Optional[int] = Field(
        default=None,
        description="요청 수량(양의 정수). 단가만 묻는 문의 등 수량 미지정 시 null",
    )
    requestedDeliveryDate: Optional[str] = Field(
        default=None,
        description="고객 희망 납기일(YYYY-MM-DD). 미지정 시 null",
    )
    intentSummary: str = Field(description="문의 핵심 의도 한 줄 요약")


class SupplyInput(BaseModel):
    itemName: str = Field(description="조회할 품목명 또는 품목코드")
    requestedQty: int = Field(description="고객이 요청한 양의 정수 수량")
    requestedDeliveryDate: Optional[str] = Field(
        default=None, description="고객 희망 납기일(YYYY-MM-DD) 또는 null"
    )


class InboundAllocationItem(BaseModel):
    warehouseInboundDate: str = Field(description="당사 창고 입고 예정일(YYYY-MM-DD)")
    allocatedQty: int = Field(description="해당 입고 예정분에서 배정한 양의 정수 수량")


class SupplyOutput(BaseModel):
    itemCode: str = Field(description="MCP 재고 조회에서 확인된 품목코드")
    itemName: str = Field(description="품목명")
    availableQty: int = Field(description="현재 가용재고 수량")
    requestedQty: int = Field(description="요청 수량")
    stockStatus: Literal["sufficient", "shortage"] = Field(
        description="가용재고가 요청 수량 이상이면 sufficient, 미만이면 shortage"
    )
    inboundLookupPerformed: bool = Field(
        description="get_inbound_schedule 도구를 실제로 추가 호출했는지 여부"
    )
    currentAvailableAllocatedQty: int = Field(description="현재 가용재고에서 우선 배정한 수량")
    scheduledInboundAllocatedQty: int = Field(description="창고 입고 예정 일정에서 배정한 수량 합계")
    unbackedShortageQty: int = Field(description="예정 입고로도 충당되지 않는 근거 없는 부족 잔량")
    inboundDateAllocations: list[InboundAllocationItem] = Field(
        default_factory=list,
        description="날짜순으로 배정된 창고 입고 예정 목록(충분하거나 입고 일정이 없으면 빈 배열)",
    )
    confirmedCustomerDeliveryDate: Optional[str] = Field(
        default=None,
        description="독립된 고객 납품 확정 근거가 있을 때만 기재하며, 창고 입고 예정일이나 희망 납기일은 절대 넣지 않고 null로 유지",
    )
    unbackedShortageStatus: Optional[Literal["undetermined"]] = Field(
        default=None,
        description="unbackedShortageQty > 0이면 undetermined, 0이면 null",
    )
    supplyNote: str = Field(description="수급 및 창고 입고 예정일(납품일 미확정) 검토 요약")


class ContractInput(BaseModel):
    customerName: str = Field(description="조회할 거래처명 또는 거래처 ID")
    itemName: str = Field(description="조회할 품목명 또는 품목코드")
    hasShortage: bool = Field(
        default=False, description="가용재고 부족 발생 여부(단가 단독 문의거나 재고 충분이면 false)"
    )
    hasUnbackedShortage: bool = Field(
        default=False, description="예정 입고로도 충당되지 않는 미확보 잔량 존재 여부"
    )


class AppliedClauseItem(BaseModel):
    clauseId: str = Field(description="계약 조항 ID")
    articleTitle: str = Field(description="조항 제목")
    verbatimQuote: str = Field(description="MCP 응답에 포함된 조항 원문 인용구 그대로")


class ContractOutput(BaseModel):
    customerId: str = Field(description="거래처 ID")
    customerDisplayLabel: str = Field(description="거래처 표시명(시연용 가상 여부 포함)")
    itemCode: str = Field(description="품목코드")
    itemName: str = Field(description="품목명")
    unitPricePreTaxKrw: int = Field(description="개당 세전 단가(정수)")
    currency: str = Field(description="통화 코드")
    taxBasis: str = Field(description="과세 기준(예: pre_tax)")
    contractDocumentId: str = Field(description="계약 문서 ID")
    contractVersion: str = Field(description="계약 문서 버전")
    appliedClauseIds: list[str] = Field(description="실제 적용된 계약 조항 ID 목록")
    appliedClauses: list[AppliedClauseItem] = Field(description="실제 적용된 계약 조항 상세 목록")


class ResponseInput(BaseModel):
    inquiryType: Literal["quote_with_supply", "price_only"] = Field(description="문의 유형")
    customerName: str = Field(description="거래처명")
    itemName: str = Field(description="품목명")
    requestedQty: Optional[int] = Field(default=None, description="요청 수량 또는 null")
    requestedDeliveryDate: Optional[str] = Field(default=None, description="희망 납기일 또는 null")
    supplyResultJson: Optional[str] = Field(
        default=None,
        description="수급 에이전트(supply_agent) 반환 JSON 문자열. 단가 단독 문의(price_only)일 때는 null",
    )
    contractResultJson: str = Field(
        description="계약 에이전트(contract_agent) 반환 JSON 문자열"
    )


class ResponseOutput(BaseModel):
    greetingLine: str = Field(
        description="거래처 문의 접수 인사 및 가상 시연 자료 고지 문장(숫자·수량·금액·날짜 절대 미포함)"
    )
    supplyGuidanceParagraph: Optional[str] = Field(
        default=None,
        description="수급·분할 대응 및 창고 입고 예정일(YYYY-MM-DD 전체 표기, 고객 납품 확정일 아님·별도 협의) 설명 문단(금액 미포함). 단가 단독 문의면 null",
    )
    pricingAndContractParagraph: str = Field(
        description="세전 단가(원 단위 아라비아 숫자)·총 공급가액(견적 문의 시) 및 계약 문서 버전·적용 조항 제목·ID 근거 설명 문단"
    )
    closingCautionLine: str = Field(
        description="본 안내는 검토 초안이며 재고 차감이나 견적 발송이 완료되지 않았다는 마무리 안내 문장(숫자·수량·금액·날짜 절대 미포함)"
    )


# ---------- 일반 업무 지시문 (시연 데이터 값 미포함) ----------

INTAKE_INSTRUCTION = """당신은 전자부품 중소기업 견적 운영팀의 '접수 에이전트(intake_agent)'입니다.
고객 원문 문의를 읽고 거래처명, 품목명, 문의 유형(`inquiryType`), 요청 수량, 희망 납기일을 구조화해 반환하십시오.
- 수량·납기 가능 여부·재고/입고 확인을 포함하는 견적 문의라면 `inquiryType="quote_with_supply"`, `needsSupplyCheck=true`로 설정한다.
- 고객이 발주 수량이나 희망 납기일을 제시하지 않고 품목의 적용 단가·과세 기준·계약 단가 근거만 묻는 문의라면(고객이 별도로 재고 조회 생략을 지시하지 않았더라도) `inquiryType="price_only"`, `needsSupplyCheck=false`, `requestedQty=null`, `requestedDeliveryDate=null`로 설정한다.
- 원문에 없는 숫자나 날짜를 추정하지 않는다.
"""

SUPPLY_INSTRUCTION = """당신은 전자부품 중소기업 견적 운영팀의 '수급 에이전트(supply_agent)'입니다.
위임받은 품목과 요청 수량에 대해 MCP 도구로 가용재고와 입고 일정을 확인하십시오.
1. 먼저 반드시 `get_inventory`를 정확히 한 번 호출해 현재 가용재고(`availableQty`)를 확인한다.
2. `availableQty < requestedQty`이면(재고 부족) 반드시 `get_inbound_schedule`을 정확히 한 번 추가로 호출해 예정된 창고 입고 일정을 확인하고 `inboundLookupPerformed=true`로 기록한다.
3. `availableQty >= requestedQty`이면(재고 충분) `get_inbound_schedule`을 호출하지 않고 `inboundLookupPerformed=false`로 기록한다.
4. 수량 배정 원칙:
   - `currentAvailableAllocatedQty = min(requestedQty, availableQty)`
   - 부족분(`requestedQty - currentAvailableAllocatedQty`)은 조회된 입고 일정을 `warehouseInboundDate` 오름차순으로 순차 배정해 `inboundDateAllocations`와 합계 `scheduledInboundAllocatedQty`를 구한다.
   - 예정 입고량을 모두 배정하고도 남는 수량은 `unbackedShortageQty`로 분리하고, `unbackedShortageQty > 0`이면 `unbackedShortageStatus="undetermined"`, `0`이면 `null`로 둔다.
5. `warehouseInboundDate`는 당사 창고 입고 예정일이며 고객 도착 납품 확정일이 아니다. 독립적인 납품 확정 근거가 없으므로 `confirmedCustomerDeliveryDate`는 반드시 `null`로 둔다.
"""

CONTRACT_INSTRUCTION = """당신은 전자부품 중소기업 견적 운영팀의 '계약 에이전트(contract_agent)'입니다.
위임받은 거래처와 품목에 대해 반드시 `get_customer_unit_price` 도구를 정확히 한 번 호출하여 세전 단가와 계약 조항 원문 근거(`contractEvidence`)를 확인하십시오.
- 단가(`unitPriceKrw`), 통화, 과세 기준(`taxBasis`), 계약 문서 ID, 버전(`contractEvidence.version`)을 도구 응답 그대로 옮긴다.
- 적용 조항(`appliedClauses` 및 `appliedClauseIds`) 선택 규칙:
   1) `priceClause`는 항상 포함한다.
   2) `hasShortage=true`이면 `splitConsultationClause`를 함께 포함한다.
   3) `hasUnbackedShortage=true`이면 `unbackedShortageClause`를 함께 포함한다.
  해당하지 않는 조항은 포함하지 않는다.
"""

RESPONSE_INSTRUCTION = """당신은 전자부품 중소기업 견적 운영팀의 '회신 에이전트(response_agent)'입니다.
전달받은 `contractResultJson`과 (존재할 경우) `supplyResultJson`만을 근거로 한국어 회신 문안 각 문단을 작성하십시오.
- `greetingLine`과 `closingCautionLine`에는 어떠한 숫자(수량, 금액, 단가, 일수, 차수 등)나 날짜도 절대 기재하지 말고 순수 인사말·주의 안내 문장으로만 작성한다.
- 본문 문단에는 위임 입력에 포함된 검증된 아라비아 숫자 수량(`개`), 세전 원화 금액(`원`, 한글 배수 '만원/천원' 표기 금지), 전체 날짜(`YYYY-MM-DD`, 약식 날짜 표기 금지), 계약 문서 버전, 적용 조항 제목·ID만 정확히 사용하고 임의의 숫자나 날짜를 추가하지 않는다.
- `inquiryType == "quote_with_supply"`인 경우:
  - `supplyGuidanceParagraph`에는 금액(`원`)을 적지 않고 수급·납기만 설명한다:
    - `stockStatus == "sufficient"`(재고 충분)이면 반드시 `currentAvailableAllocatedQty`의 정확한 아라비아 숫자(단위 `개` 포함)를 문장에 직접 표기하여 요청 수량 전량 우선 배정 가능함을 적고, 추가 입고 조회를 생략했음과 고객 납품 확정일은 출하·운송 확인 후 별도 확정함을 안내한다.
    - `stockStatus == "shortage"`(재고 부족)이면 반드시 `currentAvailableAllocatedQty` 아라비아 숫자(`개`), 날짜별(`YYYY-MM-DD`) 창고 입고 예정 배정 `allocatedQty` 아라비아 숫자(`개`), 미확보 잔량(`unbackedShortageQty > 0`인 경우 정확한 아라비아 숫자 `개`와 '일정 미정' 문구 필수 명시)을 모두 직접 표기하고, 조회된 창고 입고 예정일은 고객 납품 확정일이 아니므로 검수·출하·운송 일정을 반영해 후속 납품일을 별도 협의해야 함을 분명히 적는다.
  - `pricingAndContractParagraph`에 세전(부가가치세 별도) 개당 단가(`원`), 총 세전 공급가액(`원`), 계약 문서 버전 및 적용된 모든 조항 제목·ID 근거를 빠짐없이 설명한다.
- `inquiryType == "price_only"`인 경우:
  - `supplyGuidanceParagraph`는 반드시 `null`로 둔다(재고나 입고 수치를 임의 언급하지 않는다).
  - `pricingAndContractParagraph`에 세전(부가가치세 별도) 개당 단가(`원`)와 계약 문서 버전·단가 조항 제목·ID 근거만 명확히 설명하고 수량이나 날짜는 적지 않는다.
- 재고 차감 완료나 견적 발송 완료를 주장하지 않으며, 시연용 가상 자료임을 유지한다.
"""

COORDINATOR_INSTRUCTION = """당신은 전자부품 중소기업 견적 운영팀의 '총괄 에이전트(coordinator_agent)'입니다.
직접 추측하지 말고 하위 전문 에이전트들에게 순서대로 한 번씩만 업무를 위임하여 결과를 종합하십시오.

[필수 위임 절차]
1. 항상 먼저 `intake_agent`를 호출해 고객 원문 문의(`rawInquiry`)를 분석한다.
2. `intake_agent`의 결과에 따라 분기한다:
   - `inquiryType == "quote_with_supply"` (수량·납기·재고 포함 견적 문의)인 경우:
     a) `supply_agent`를 호출해 가용재고 및 부족 시 입고 예정 배정 결과를 받는다.
     b) `supply_agent` 결과에서 부족 여부(`stockStatus == "shortage"`)와 미확보 잔량 여부(`unbackedShortageQty > 0`)를 반영해 `contract_agent`를 호출하여 세전 단가와 적용 계약 조항을 받는다.
     c) `supply_agent` 결과 JSON과 `contract_agent` 결과 JSON 두 가지를 모두 `response_agent`에 전달해 회신 초안 문안을 작성하게 한다.
   - `inquiryType == "price_only"` (수량·재고·납기 확인 없이 단가만 묻는 문의)인 경우:
     a) `supply_agent`는 절대 호출하지 않는다(수급 및 입고 조회 생략).
     b) `contract_agent`만 `hasShortage=false`, `hasUnbackedShortage=false`로 호출해 세전 단가와 단가 조항을 확인한다.
     c) `supplyResultJson=null`과 `contract_agent` 결과 JSON을 `response_agent`에 전달해 단가 안내 문안을 작성하게 한다.
3. `response_agent`의 결과가 반환되면 추가 도구 호출 없이 위임 완료 요약을 한국어로 간결히 응답하고 종료한다.
"""


def _make_scoped_mcp_toolset(tool_names: list[str], db_path: Path, scenario_id: str) -> McpToolset:
    node = os.getenv("QUOTE_OPS_NODE_PATH") or which("node")
    if not node:
        raise RuntimeError("Node.js 22.13 이상 또는 QUOTE_OPS_NODE_PATH가 필요합니다.")
    env = {
        "QUOTE_OPS_DB_PATH": str(db_path),
        "QUOTE_OPS_SCENARIO": scenario_id,
    }
    if os.getenv("SystemRoot"):
        env["SystemRoot"] = os.environ["SystemRoot"]

    return McpToolset(
        connection_params=StdioConnectionParams(
            server_params=StdioServerParameters(
                command=node,
                args=[str(ROOT / "src" / "mcp.mjs")],
                env=env,
            ),
            timeout=25,
        ),
        tool_filter=tool_names,
    )


def build_quote_ops_team(
    db_path: Path,
    scenario_id: str,
    model_call_log: Optional[list[dict]] = None,
    trace_recorder: Optional[Any] = None,
):
    """5개 실제 ADK LlmAgent 팀과 격리된 MCP 도구셋을 생성한다."""
    supply_toolset = _make_scoped_mcp_toolset(SUPPLY_MCP_TOOLS, db_path, scenario_id)
    contract_toolset = _make_scoped_mcp_toolset(CONTRACT_MCP_TOOLS, db_path, scenario_id)

    def _make_before_model_hook(agent_name: str, configured_model: str):
        def _hook(callback_context, llm_request):
            if trace_recorder is not None:
                trace_recorder.on_before_model(agent_name, configured_model, llm_request)
            return None
        return _hook

    def _make_after_model_observer(agent_name: str, configured_model: str):
        def _observer(callback_context, llm_response):
            usage = getattr(llm_response, "usage_metadata", None)
            fcs_names = []
            fcs_detailed = []
            has_text = False
            if llm_response.content and llm_response.content.parts:
                for part in llm_response.content.parts:
                    if getattr(part, "text", None) and not getattr(part, "thought", False):
                        has_text = True
                    fc = getattr(part, "function_call", None)
                    if fc and getattr(fc, "name", None):
                        fcs_names.append(fc.name)
                        fcs_detailed.append({
                            "toolName": fc.name,
                            "callId": getattr(fc, "id", None),
                            "args": dict(fc.args) if getattr(fc, "args", None) else {},
                        })

            record = {
                "callIndex": (len(model_call_log) + 1) if model_call_log is not None else None,
                "timestamp": datetime.now(timezone.utc).isoformat(),
                "agentAuthor": agent_name,
                "configuredModel": configured_model,
                "responseModelVersion": getattr(llm_response, "model_version", None) or configured_model,
                "finishReason": str(getattr(llm_response, "finish_reason", None)) if getattr(llm_response, "finish_reason", None) else None,
                "requestedFunctionCalls": fcs_names,
                "requestedFunctionCallsDetailed": fcs_detailed,
                "hasText": has_text,
                "promptTokens": getattr(usage, "prompt_token_count", None) if usage else None,
                "candidateTokens": getattr(usage, "candidates_token_count", None) if usage else None,
                "totalTokens": getattr(usage, "total_token_count", None) if usage else None,
            }
            if model_call_log is not None:
                model_call_log.append(record)
            if trace_recorder is not None:
                trace_recorder.on_after_model(record)
            return None  # 응답을 절대 변조하지 않음
        return _observer

    def _make_before_tool_hook(agent_name: str):
        def _hook(tool, args, tool_context):
            if trace_recorder is not None:
                trace_recorder.on_before_tool(
                    agent_name=agent_name,
                    tool_name=getattr(tool, "name", str(tool)),
                    call_id=getattr(tool_context, "function_call_id", None),
                    args=args,
                )
            return None
        return _hook

    def _make_after_tool_hook(agent_name: str):
        def _hook(tool, args, tool_context, tool_response):
            if trace_recorder is not None:
                trace_recorder.on_after_tool(
                    agent_name=agent_name,
                    tool_name=getattr(tool, "name", str(tool)),
                    call_id=getattr(tool_context, "function_call_id", None),
                    tool_response=tool_response,
                )
            return None
        return _hook

    def _make_tool_error_hook(agent_name: str):
        def _hook(tool, args, tool_context, error):
            if trace_recorder is not None:
                trace_recorder.on_tool_error(
                    agent_name=agent_name,
                    tool_name=getattr(tool, "name", str(tool)),
                    call_id=getattr(tool_context, "function_call_id", None),
                    error=error,
                )
            return None
        return _hook

    flash_config = types.GenerateContentConfig(
        temperature=0.0,
        thinking_config=types.ThinkingConfig(thinking_level=types.ThinkingLevel.LOW),
    )
    lite_config = types.GenerateContentConfig(temperature=0.0)

    def _common_hooks(agent_name: str) -> dict[str, Any]:
        model_name = TEAM_MODELS[agent_name]
        return {
            "before_model_callback": _make_before_model_hook(agent_name, model_name),
            "after_model_callback": _make_after_model_observer(agent_name, model_name),
            "before_tool_callback": _make_before_tool_hook(agent_name),
            "after_tool_callback": _make_after_tool_hook(agent_name),
            "on_tool_error_callback": _make_tool_error_hook(agent_name),
        }

    intake_agent = LlmAgent(
        name="intake_agent",
        model=TEAM_MODELS["intake_agent"],
        mode="single_turn",
        include_contents="none",
        disallow_transfer_to_parent=True,
        disallow_transfer_to_peers=True,
        description="고객 원문 문의에서 거래처, 품목, 문의 유형(견적+수급 vs 단가 단독), 요청 수량, 희망 납기일을 구조화한다.",
        instruction=INTAKE_INSTRUCTION,
        input_schema=IntakeInput,
        output_schema=IntakeOutput,
        generate_content_config=lite_config,
        **_common_hooks("intake_agent"),
    )

    supply_agent = LlmAgent(
        name="supply_agent",
        model=TEAM_MODELS["supply_agent"],
        mode="single_turn",
        include_contents="none",
        disallow_transfer_to_parent=True,
        disallow_transfer_to_peers=True,
        description="품목과 요청 수량에 대해 가용재고를 조회하고, 부족 시 창고 입고 예정 일정을 추가 조회해 날짜별 수량을 배정한다.",
        instruction=SUPPLY_INSTRUCTION,
        input_schema=SupplyInput,
        output_schema=SupplyOutput,
        tools=[supply_toolset],
        generate_content_config=flash_config,
        **_common_hooks("supply_agent"),
    )

    contract_agent = LlmAgent(
        name="contract_agent",
        model=TEAM_MODELS["contract_agent"],
        mode="single_turn",
        include_contents="none",
        disallow_transfer_to_parent=True,
        disallow_transfer_to_peers=True,
        description="거래처와 품목의 세전 단가 및 가상 계약서 버전·적용 조항 원문 근거를 MCP로 조회한다.",
        instruction=CONTRACT_INSTRUCTION,
        input_schema=ContractInput,
        output_schema=ContractOutput,
        tools=[contract_toolset],
        generate_content_config=flash_config,
        **_common_hooks("contract_agent"),
    )

    response_agent = LlmAgent(
        name="response_agent",
        model=TEAM_MODELS["response_agent"],
        mode="single_turn",
        include_contents="none",
        disallow_transfer_to_parent=True,
        disallow_transfer_to_peers=True,
        description="수급 결과(단가 문의 시 생략)와 계약 단가·조항 결과를 전달받아 고객 안내 문안 각 문단을 작성한다.",
        instruction=RESPONSE_INSTRUCTION,
        input_schema=ResponseInput,
        output_schema=ResponseOutput,
        generate_content_config=lite_config,
        **_common_hooks("response_agent"),
    )

    coordinator_agent = LlmAgent(
        name="coordinator_agent",
        model=TEAM_MODELS["coordinator_agent"],
        disallow_transfer_to_parent=True,
        disallow_transfer_to_peers=True,
        description="고객 문의를 받아 접수·수급·계약·회신 전문 에이전트에게 요청 성격에 따라 위임하는 총괄 에이전트",
        instruction=COORDINATOR_INSTRUCTION,
        sub_agents=[intake_agent, supply_agent, contract_agent, response_agent],
        generate_content_config=flash_config,
        **_common_hooks("coordinator_agent"),
    )

    all_instructions = {
        "coordinator_agent": COORDINATOR_INSTRUCTION,
        "intake_agent": INTAKE_INSTRUCTION,
        "supply_agent": SUPPLY_INSTRUCTION,
        "contract_agent": CONTRACT_INSTRUCTION,
        "response_agent": RESPONSE_INSTRUCTION,
    }

    return {
        "coordinator_agent": coordinator_agent,
        "sub_agents": {
            "intake_agent": intake_agent,
            "supply_agent": supply_agent,
            "contract_agent": contract_agent,
            "response_agent": response_agent,
        },
        "toolsets": [supply_toolset, contract_toolset],
        "instructions": all_instructions,
    }
