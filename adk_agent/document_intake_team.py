"""가상 거래문서 접수·업무 분류·도구 선택을 위한 ADK LlmAgent 팀 모듈.

기존 견적 운영 5인 팀(adk_agent/team.py)의 수급·계약·회신 역할과 읽기 전용 MCP(src/mcp.mjs)를
재사용하고, 문서 접수·분류(document_triage_agent), 발주서-견적 대조(po_comparison_agent, 읽기 전용
src/doc-reference-mcp.mjs), 협업·제휴 검토 추출(partnership_review_agent)을 총괄
(doc_ops_coordinator_agent) 아래 연결한다.

원칙:
- 모든 에이전트는 읽기 전용 도구만 사용하며 승인·발주확정·계약약속·외부발송 권한이 0개다.
- 파일 확장자(.xlsx/.pdf/.hwpx/.hwp)로 업무를 추정하지 않고, 추출된 본문·표 텍스트와 위치 근거만으로 분류한다.
- 복합 요청이나 필수 정보 누락 시 중대한 쓰기를 보류하고 근거 위치와 구체적 확인 질문을 반환한다.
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

from adk_agent.team import (
    CONTRACT_INSTRUCTION,
    CONTRACT_MCP_TOOLS,
    RESPONSE_INSTRUCTION,
    SUPPLY_INSTRUCTION,
    SUPPLY_MCP_TOOLS,
    ContractInput,
    ContractOutput,
    ResponseInput,
    ResponseOutput,
    SupplyInput,
    SupplyOutput,
    _make_scoped_mcp_toolset,
)

ROOT = Path(__file__).resolve().parents[1]

DOC_TEAM_MODELS = {
    "doc_ops_coordinator_agent": "gemini-3.8-flash",
    "document_triage_agent": "gemini-3.5-flash-lite",
    "supply_agent": "gemini-3.8-flash",
    "contract_agent": "gemini-3.8-flash",
    "response_agent": "gemini-3.5-flash-lite",
    "po_comparison_agent": "gemini-3.5-flash-lite",
    "partnership_review_agent": "gemini-3.5-flash-lite",
}


class EvidenceCitation(BaseModel):
    field: str = Field(description="추출 항목명")
    locationLabel: str = Field(description="표/셀 또는 페이지/문단/섹션 위치 좌표")
    excerpt: str = Field(description="해당 위치의 원문 근거 발췌")


class DocumentTriageInput(BaseModel):
    documentFormatCode: str = Field(description="바이너리 헤더로 식별된 문서 형식 코드(분류 기준으로 사용 금지)")
    extractedSegmentsJson: str = Field(description="위치 좌표와 추출 텍스트가 담긴 JSON 배열")


class DocumentTriageOutput(BaseModel):
    taskCategory: Literal[
        "RFQ",
        "PURCHASE_ORDER",
        "PARTNERSHIP_PROPOSAL",
        "HOLD_CLARIFICATION_REQUIRED",
    ] = Field(description="본문 내용만으로 판단한 거래처 요청 업무 분류")
    holdReasonCode: Optional[str] = Field(
        default=None,
        description="보류 시 사유 코드(COMPOSITE_MULTI_TASK, MISSING_REQUIRED_FIELDS 등), 정상 분류 시 null",
    )
    customerName: Optional[str] = Field(default=None, description="식별된 거래처/제안기관명")
    itemName: Optional[str] = Field(default=None, description="식별된 품목명 또는 품목코드")
    requestedQty: Optional[int] = Field(default=None, description="견적/발주 수량(정수) 또는 null")
    unitPricePreTaxKrw: Optional[int] = Field(default=None, description="발주서 기재 세전 단가(정수) 또는 null")
    requestedDeliveryDate: Optional[str] = Field(default=None, description="희망/요청 납기일(YYYY-MM-DD) 또는 null")
    referenceQuoteNumber: Optional[str] = Field(default=None, description="발주서가 참조하는 견적번호 또는 null")
    proposalPurpose: Optional[str] = Field(default=None, description="협업·제휴 제안 목적 또는 null")
    consultationDeadline: Optional[str] = Field(default=None, description="협업·제휴 협의 기한(YYYY-MM-DD) 또는 null")
    assignedRoleOrDepartment: Optional[str] = Field(default=None, description="협업·제휴 담당 업무/부서 또는 null")
    evidenceCitations: list[EvidenceCitation] = Field(default_factory=list, description="항목별 원문+위치 근거")
    clarificationQuestions: list[str] = Field(
        default_factory=list, description="복합 요청 또는 정보 누락 시 담당자/거래처 확인 질문"
    )
    classificationSummaryKo: str = Field(description="분류 근거 한 줄 요약")


class PoComparisonInput(BaseModel):
    referenceQuoteNumber: str = Field(description="발주서에 기재된 참조 견적번호")
    poItemCodeOrName: str = Field(description="발주서 기재 품목코드 또는 품목명")
    poOrderedQty: int = Field(description="발주서 기재 수량(정수)")
    poUnitPricePreTaxKrw: int = Field(description="발주서 기재 세전 단가(정수)")
    poRequestedDeliveryDate: str = Field(description="발주서 기재 요청 납기일(YYYY-MM-DD)")


class PoDiffItem(BaseModel):
    field: str = Field(
        description="정규 비교 항목 4종 중 하나(itemCode, quantity, unitPricePreTaxKrw, deliveryDate) — 동일 항목 중복 출력 금지"
    )
    matched: bool = Field(description="일치 여부")
    noteKo: str = Field(description="차이 또는 확인 필요 설명")


class PoComparisonOutput(BaseModel):
    referenceQuoteFound: bool = Field(description="참조 견적 조회 성공 여부")
    referenceQuoteNumber: str = Field(description="조회한 참조 견적번호")
    orderReviewStatus: Literal["PENDING_ORDER_REVIEW", "HOLD_REFERENCE_NOT_FOUND"] = Field(
        description="발주 자동 확정 금지 — 항상 수주 검토 대기 또는 보류"
    )
    differenceCount: int = Field(description="불일치·확인 필요 항목 건수")
    differences: list[PoDiffItem] = Field(default_factory=list, description="비교 차이 목록")
    summaryKo: str = Field(description="수주 검토 대기 요약(발주 확정·납기 약속 없음 명시)")


class PartnershipInput(BaseModel):
    partnerName: str = Field(description="제안 기관/거래처명")
    proposalPurpose: str = Field(description="제안 목적")
    consultationDeadline: str = Field(description="협의 기한(YYYY-MM-DD)")
    assignedRoleOrDepartment: str = Field(description="담당 업무 또는 부서")


class PartnershipOutput(BaseModel):
    reviewStatus: Literal["PENDING_PARTNERSHIP_REVIEW"] = Field(
        description="협업·제휴 검토함 접수 대기 상태"
    )
    proposalPurpose: str = Field(description="정리된 제안 목적")
    consultationDeadline: str = Field(description="협의 기한(YYYY-MM-DD)")
    assignedRoleOrDepartment: str = Field(description="담당 업무/부서")
    summaryKo: str = Field(description="협업·제휴 검토함 등록 요약(계약·회신 자동 처리 없음 명시)")


DOCUMENT_TRIAGE_INSTRUCTION = """당신은 가상 거래문서 접수팀의 '문서 접수·분류 에이전트(document_triage_agent)'입니다.
전달받은 추출 세그먼트(위치 좌표 + 원문 텍스트)만 읽고 거래처가 요청한 실제 업무를 분류하십시오.
1. 절대 파일 형식/확장자(.xlsx/.pdf/.hwpx/.hwp)로 업무를 추정하지 않는다. 오직 본문·표의 내용과 위치 근거로만 분류한다.
2. 업무 분류 기준:
   - `RFQ`: 부품 단가·재고·납기 견적 요청서(필수: 명시된 단일 거래처명, 품목, 양의 정수 수량, 희망 납기일).
   - `PURCHASE_ORDER`: 기존 견적을 참조해 발주를 넣는 구매발주서(필수: 명시된 발주 거래처명, 참조 견적번호, 품목, 발주 수량, 발주 세전 단가, 요청 납기일).
   - `PARTNERSHIP_PROPOSAL`: 물품 견적·발주가 아닌 공동개발·MOU·기술/사업 제휴 제안서(필수: 제안 목적, 협의 기한, 담당 업무/부서).
   - `HOLD_CLARIFICATION_REQUIRED`: 한 문서에 서로 다른 업무(예: 발주 + 신규 제휴 제안)가 혼재된 복합 문서이거나, 발신/발주 거래처가 비어 있거나 모호/복수 혼재인 경우, 또는 필수 항목(수량·납기·참조견적번호·협의기한 등)이 누락/미정인 경우.
3. 발신 거래처가 비어 있거나 미기재·모호하면 절대 다른 기존 거래처나 기본 거래처로 추정하지 말고 `HOLD_CLARIFICATION_REQUIRED`와 확인 질문을 반환한다.
4. 모든 추출 값(`customerName`, `itemName`, `requestedQty`, `unitPricePreTaxKrw`, `requestedDeliveryDate`, `referenceQuoteNumber` 등)에 대해 입력 JSON에 존재하는 실제 `locationLabel`과 원문 발췌(`excerpt`)를 `evidenceCitations`로 남긴다.
5. 보류 시 원문에 없는 숫자·날짜·거래처명을 추정하지 말고, 누락·충돌 위치와 함께 구체적 확인 질문(`clarificationQuestions`)을 작성한다.
"""

PO_COMPARISON_INSTRUCTION = """당신은 '발주서-견적 대조 에이전트(po_comparison_agent)'입니다.
반드시 읽기 전용 MCP 도구 `get_reference_quote_for_po`를 한 번 호출하여 참조 견적을 조회한 뒤,
발주서의 품목(`itemCode`)·수량(`quantity`)·세전 단가(`unitPricePreTaxKrw`)·납기 조건(`deliveryDate`)을 참조 견적과 비교해 수주 검토 대기(`PENDING_ORDER_REVIEW`) 결과를 반환하십시오.
- `differences`에는 정규 비교 항목(`itemCode`, `quantity`, `unitPricePreTaxKrw`, `deliveryDate`)별로 최대 1건씩만 기록한다(예: 요청납기 변경과 확정납기 미정 사유는 하나의 `deliveryDate` 항목 `noteKo`에 통합 기재하고 중복 항목을 만들지 않는다).
- `differenceCount`는 중복이 없는 정규 항목 건수와 일치시킨다.
- 참조 견적의 고객 납품 확정일이 null(미확정)이면 납기 자동 약속을 절대 하지 말고 확인 필요 사항으로 남긴다.
- 발주를 자동 확정하거나 외부 회신을 발송했다고 주장하지 않는다.
"""

PARTNERSHIP_REVIEW_INSTRUCTION = """당신은 '협업·제휴 검토 접수 에이전트(partnership_review_agent)'입니다.
전달받은 제안 목적, 협의 기한, 담당 업무/부서를 검토함 대기 건(`PENDING_PARTNERSHIP_REVIEW`) 형식으로 정리하십시오.
- 재고·단가·발주 도구는 사용하지 않는다.
- 계약 체결이나 외부 회신 약속을 자동 처리하지 않는다.
"""

DOC_COORDINATOR_INSTRUCTION = """당신은 가상 거래문서 접수·처리 총괄 에이전트(doc_ops_coordinator_agent)입니다.
직접 추측하지 말고 문서의 실제 요청 업무에 따라 적합한 하위 에이전트와 도구만 선택해 위임하십시오.

[필수 절차]
1. 항상 먼저 `document_triage_agent`를 호출해 원문+위치 근거 기반으로 요청 업무(`taskCategory`)를 분류한다.
2. 분류 결과에 따라 분기한다:
   - `RFQ`: 기존 견적 흐름과 동일하게 `supply_agent` → `contract_agent` → `response_agent` 순서로 위임한다(`po_comparison_agent`, `partnership_review_agent`는 호출하지 않는다).
   - `PURCHASE_ORDER`: 오직 `po_comparison_agent`만 호출해 참조 견적과 품목·수량·단가·납기를 비교한다(`supply_agent`, `contract_agent`, `partnership_review_agent`는 호출하지 않는다).
   - `PARTNERSHIP_PROPOSAL`: 오직 `partnership_review_agent`만 호출해 검토함 1건을 정리한다(`supply_agent`, `contract_agent`, `po_comparison_agent`는 호출하지 않는다).
   - `HOLD_CLARIFICATION_REQUIRED`: 하위 업무 도구를 일절 호출하지 않고 보류 사유, 근거 위치, 구체적 확인 질문을 한국어로 요약해 즉시 종료한다.
3. 어떤 경우에도 발주 자동 확정, 계약 체결, 고객 납품일 확정 약속, 외부 발송 완료를 주장하지 않는다.
"""


def _make_doc_reference_mcp_toolset(
    workflow_db_path: Optional[Path] = None,
    reference_quotes_json_path: Optional[Path] = None,
) -> McpToolset:
    node = os.getenv("QUOTE_OPS_NODE_PATH") or which("node")
    if not node:
        raise RuntimeError("Node.js 22.13 이상 또는 QUOTE_OPS_NODE_PATH가 필요합니다.")
    env: dict[str, str] = {}
    if workflow_db_path is not None:
        env["QUOTE_OPS_WORKFLOW_DB_PATH"] = str(workflow_db_path)
    if reference_quotes_json_path is not None:
        env["QUOTE_OPS_REFERENCE_QUOTES_JSON"] = str(reference_quotes_json_path)
    if os.getenv("SystemRoot"):
        env["SystemRoot"] = os.environ["SystemRoot"]

    return McpToolset(
        connection_params=StdioConnectionParams(
            server_params=StdioServerParameters(
                command=node,
                args=[str(ROOT / "src" / "doc-reference-mcp.mjs")],
                env=env,
            ),
            timeout=25,
        ),
        tool_filter=["get_reference_quote_for_po"],
    )


def build_document_intake_adk_team(
    reference_db_path: Path,
    scenario_id: str = "stock_320",
    workflow_db_path: Optional[Path] = None,
    reference_quotes_json_path: Optional[Path] = None,
    model_call_log: Optional[list[dict]] = None,
    trace_recorder: Optional[Any] = None,
):
    """문서 접수 역할 + 기존 수급·계약·회신 + PO 대조 + 제휴 검토 ADK 팀을 생성한다."""
    supply_toolset = _make_scoped_mcp_toolset(SUPPLY_MCP_TOOLS, reference_db_path, scenario_id)
    contract_toolset = _make_scoped_mcp_toolset(CONTRACT_MCP_TOOLS, reference_db_path, scenario_id)
    po_ref_toolset = _make_doc_reference_mcp_toolset(
        workflow_db_path=workflow_db_path,
        reference_quotes_json_path=reference_quotes_json_path,
    )

    def _make_before_model(agent_name: str, configured_model: str):
        def _hook(callback_context, llm_request):
            if trace_recorder is not None:
                trace_recorder.on_before_model(agent_name, configured_model, llm_request)
            return None
        return _hook

    def _make_after_model(agent_name: str, configured_model: str):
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
                "requestedFunctionCalls": fcs_names,
                "requestedFunctionCallsDetailed": fcs_detailed,
                "hasText": has_text,
                "totalTokens": getattr(usage, "total_token_count", None) if usage else None,
            }
            if model_call_log is not None:
                model_call_log.append(record)
            if trace_recorder is not None:
                trace_recorder.on_after_model(record)
            return None
        return _observer

    def _make_before_tool(agent_name: str):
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

    def _make_after_tool(agent_name: str):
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

    flash_config = types.GenerateContentConfig(
        temperature=0.0,
        thinking_config=types.ThinkingConfig(thinking_level=types.ThinkingLevel.LOW),
    )
    lite_config = types.GenerateContentConfig(temperature=0.0)

    def _hooks(name: str) -> dict[str, Any]:
        model_name = DOC_TEAM_MODELS[name]
        return {
            "before_model_callback": _make_before_model(name, model_name),
            "after_model_callback": _make_after_model(name, model_name),
            "before_tool_callback": _make_before_tool(name),
            "after_tool_callback": _make_after_tool(name),
        }

    document_triage_agent = LlmAgent(
        name="document_triage_agent",
        model=DOC_TEAM_MODELS["document_triage_agent"],
        mode="single_turn",
        include_contents="none",
        disallow_transfer_to_parent=True,
        disallow_transfer_to_peers=True,
        description="추출된 거래문서 본문과 위치 좌표만을 근거로 요청 업무(RFQ/PO/제휴/보류)를 분류한다.",
        instruction=DOCUMENT_TRIAGE_INSTRUCTION,
        input_schema=DocumentTriageInput,
        output_schema=DocumentTriageOutput,
        generate_content_config=lite_config,
        **_hooks("document_triage_agent"),
    )

    supply_agent = LlmAgent(
        name="supply_agent",
        model=DOC_TEAM_MODELS["supply_agent"],
        mode="single_turn",
        include_contents="none",
        disallow_transfer_to_parent=True,
        disallow_transfer_to_peers=True,
        description="견적문의(RFQ) 시 품목의 가용재고와 부족 시 입고 일정을 조회한다.",
        instruction=SUPPLY_INSTRUCTION,
        input_schema=SupplyInput,
        output_schema=SupplyOutput,
        tools=[supply_toolset],
        generate_content_config=flash_config,
        **_hooks("supply_agent"),
    )

    contract_agent = LlmAgent(
        name="contract_agent",
        model=DOC_TEAM_MODELS["contract_agent"],
        mode="single_turn",
        include_contents="none",
        disallow_transfer_to_parent=True,
        disallow_transfer_to_peers=True,
        description="견적문의(RFQ) 시 거래처 계약 세전 단가 및 적용 조항 원문 근거를 조회한다.",
        instruction=CONTRACT_INSTRUCTION,
        input_schema=ContractInput,
        output_schema=ContractOutput,
        tools=[contract_toolset],
        generate_content_config=flash_config,
        **_hooks("contract_agent"),
    )

    response_agent = LlmAgent(
        name="response_agent",
        model=DOC_TEAM_MODELS["response_agent"],
        mode="single_turn",
        include_contents="none",
        disallow_transfer_to_parent=True,
        disallow_transfer_to_peers=True,
        description="수급·계약 결과를 전달받아 고객용 견적 회신 초안 문단을 작성한다.",
        instruction=RESPONSE_INSTRUCTION,
        input_schema=ResponseInput,
        output_schema=ResponseOutput,
        generate_content_config=lite_config,
        **_hooks("response_agent"),
    )

    po_comparison_agent = LlmAgent(
        name="po_comparison_agent",
        model=DOC_TEAM_MODELS["po_comparison_agent"],
        mode="single_turn",
        include_contents="none",
        disallow_transfer_to_parent=True,
        disallow_transfer_to_peers=True,
        description="고객 발주서(PO)를 참조 견적과 비교해 수주 검토 대기 및 차이 항목을 산출한다.",
        instruction=PO_COMPARISON_INSTRUCTION,
        input_schema=PoComparisonInput,
        output_schema=PoComparisonOutput,
        tools=[po_ref_toolset],
        generate_content_config=lite_config,
        **_hooks("po_comparison_agent"),
    )

    partnership_review_agent = LlmAgent(
        name="partnership_review_agent",
        model=DOC_TEAM_MODELS["partnership_review_agent"],
        mode="single_turn",
        include_contents="none",
        disallow_transfer_to_parent=True,
        disallow_transfer_to_peers=True,
        description="협업·제휴 제안서에서 목적·협의기한·담당업무를 정리해 검토함 대기 건으로 분류한다.",
        instruction=PARTNERSHIP_REVIEW_INSTRUCTION,
        input_schema=PartnershipInput,
        output_schema=PartnershipOutput,
        generate_content_config=lite_config,
        **_hooks("partnership_review_agent"),
    )

    coordinator_agent = LlmAgent(
        name="doc_ops_coordinator_agent",
        model=DOC_TEAM_MODELS["doc_ops_coordinator_agent"],
        disallow_transfer_to_parent=True,
        disallow_transfer_to_peers=True,
        description="가상 거래문서의 요청 업무를 분류하고 적합한 전문 에이전트·도구로 분기하는 총괄 에이전트",
        instruction=DOC_COORDINATOR_INSTRUCTION,
        sub_agents=[
            document_triage_agent,
            supply_agent,
            contract_agent,
            response_agent,
            po_comparison_agent,
            partnership_review_agent,
        ],
        generate_content_config=flash_config,
        **_hooks("doc_ops_coordinator_agent"),
    )

    return {
        "coordinator_agent": coordinator_agent,
        "sub_agents": {
            "document_triage_agent": document_triage_agent,
            "supply_agent": supply_agent,
            "contract_agent": contract_agent,
            "response_agent": response_agent,
            "po_comparison_agent": po_comparison_agent,
            "partnership_review_agent": partnership_review_agent,
        },
        "toolsets": [supply_toolset, contract_toolset, po_ref_toolset],
    }
