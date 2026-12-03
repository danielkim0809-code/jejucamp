"""발표자 인증 전용 가상 거래문서 ADK 실모델 실행기.

공개 웹 방문자는 이 스크립트를 호출할 수 없으며, 발표자 PC의 인증된 Vertex AI 환경에서
상한(max_llm_calls, timeout_sec) 안에서 가상 거래문서 1건을 ADK 팀으로 실행해
하위 에이전트 구조화 출력·위임 이력·읽기 MCP 도구 호출 결과를 JSON으로 반환한다.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
import warnings
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from uuid import uuid4

warnings.filterwarnings("ignore", message=".*without a quota project.*")

from google.adk.agents.run_config import RunConfig
from google.adk.runners import Runner
from google.adk.sessions import InMemorySessionService
from google.genai import types

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from adk_agent.document_intake_team import build_document_intake_adk_team

DOC_SUB_AGENT_NAMES = {
    "document_triage_agent",
    "supply_agent",
    "contract_agent",
    "response_agent",
    "po_comparison_agent",
    "partnership_review_agent",
}

MCP_TOOL_NAMES = {
    "get_inventory",
    "get_inbound_schedule",
    "get_customer_unit_price",
    "get_reference_quote_for_po",
}


def to_jsonable(obj: Any) -> Any:
    if obj is None or isinstance(obj, (str, int, float, bool)):
        return obj
    if hasattr(obj, "model_dump"):
        return to_jsonable(obj.model_dump())
    if isinstance(obj, dict):
        return {str(k): to_jsonable(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple, set)):
        return [to_jsonable(x) for x in obj]
    return str(obj)


def unwrap_structured_output(val: Any) -> Any:
    data = to_jsonable(val)
    if isinstance(data, str):
        s = data.strip()
        if s.startswith("{") or s.startswith("["):
            try:
                return json.loads(s)
            except Exception:
                return data
        return data
    if isinstance(data, dict):
        if "result" in data and len(data) <= 2:
            return unwrap_structured_output(data["result"])
        if "structuredContent" in data:
            return unwrap_structured_output(data["structuredContent"])
        content = data.get("content")
        if isinstance(content, list):
            for c in content:
                if isinstance(c, dict) and c.get("type") == "text" and c.get("text"):
                    return unwrap_structured_output(c["text"])
        return data
    return data


async def run_doc_adk_once(
    parsed_json_path: Path,
    reference_db_path: Path,
    scenario_id: str,
    workflow_db_path: Path | None,
    reference_quotes_json_path: Path | None,
    max_llm_calls: int,
    timeout_sec: float,
) -> dict:
    parsed = json.loads(parsed_json_path.read_text(encoding="utf-8"))
    segments = [
        {"kind": s.get("kind"), "locationLabel": s.get("locationLabel"), "text": s.get("text")}
        for s in (parsed.get("segments") or [])[:40]
    ]
    fmt_code = (parsed.get("format") or {}).get("formatCode") or "UNKNOWN"

    model_call_log: list[dict] = []
    tool_events: list[dict] = []
    delegated_agents: list[str] = []
    agent_outputs: dict[str, Any] = {}
    mcp_tool_results: list[dict] = []

    def _record_agent(name: str | None):
        if name and name != "user" and name not in delegated_agents:
            delegated_agents.append(name)

    class SimpleRecorder:
        def on_before_model(self, agent_name, configured_model, llm_request):
            _record_agent(agent_name)

        def on_after_model(self, record):
            pass

        def on_before_tool(self, agent_name, tool_name, call_id, args):
            _record_agent(agent_name)
            if tool_name in DOC_SUB_AGENT_NAMES:
                _record_agent(tool_name)
            tool_events.append({
                "phase": "call",
                "agent": agent_name,
                "toolName": tool_name,
                "callId": call_id,
                "args": to_jsonable(args or {}) if tool_name in MCP_TOOL_NAMES else None,
                "timestamp": datetime.now(timezone.utc).isoformat(),
            })

        def on_after_tool(self, agent_name, tool_name, call_id, tool_response):
            unwrapped = unwrap_structured_output(tool_response)
            if tool_name in DOC_SUB_AGENT_NAMES:
                _record_agent(tool_name)
                if isinstance(unwrapped, dict):
                    agent_outputs[tool_name] = unwrapped
            elif tool_name in MCP_TOOL_NAMES:
                safe_result: dict[str, Any] = {
                    "agent": agent_name,
                    "toolName": tool_name,
                    "callId": call_id,
                }
                if isinstance(unwrapped, dict):
                    for k in (
                        "found",
                        "source",
                        "quoteNumber",
                        "itemCode",
                        "availableQty",
                        "unitPricePreTaxKrw",
                        "contractDocumentId",
                    ):
                        if k in unwrapped:
                            safe_result[k] = unwrapped[k]
                    if isinstance(unwrapped.get("quote"), dict):
                        safe_result["quoteCustomerId"] = (
                            (unwrapped["quote"].get("customer") or {}).get("customerId")
                        )
                        safe_result["quoteUnitPricePreTaxKrw"] = (
                            (unwrapped["quote"].get("pricing") or {}).get("unitPricePreTaxKrw")
                        )
                        safe_result["quoteRequestedQty"] = (
                            (unwrapped["quote"].get("quantityBreakdown") or {}).get("requestedQty")
                        )
                mcp_tool_results.append(safe_result)
            tool_events.append({
                "phase": "response",
                "agent": agent_name,
                "toolName": tool_name,
                "callId": call_id,
                "timestamp": datetime.now(timezone.utc).isoformat(),
            })

    built = build_document_intake_adk_team(
        reference_db_path=reference_db_path,
        scenario_id=scenario_id,
        workflow_db_path=workflow_db_path,
        reference_quotes_json_path=reference_quotes_json_path,
        model_call_log=model_call_log,
        trace_recorder=SimpleRecorder(),
    )

    session_service = InMemorySessionService()
    app_name = "quote_ops_doc_intake"
    user_id = "presenter-demo-user"
    session_id = f"doc-live-{uuid4().hex[:8]}"
    await session_service.create_session(app_name=app_name, user_id=user_id, session_id=session_id)

    runner = Runner(
        agent=built["coordinator_agent"],
        app_name=app_name,
        session_service=session_service,
    )

    user_prompt = (
        "아래 가상 거래문서에서 추출된 위치 좌표와 원문 텍스트를 검토하여 "
        "document_triage_agent로 요청 업무를 분류하고, 업무 성격에 맞는 전문 에이전트와 도구만 선택해 처리하십시오.\n"
        f"- 참고용 형식 코드(업무 분류 기준으로 쓰지 말 것): {fmt_code}\n"
        f"- 추출 세그먼트 JSON:\n{json.dumps(segments, ensure_ascii=False)}"
    )

    final_texts: list[str] = []

    async def _collect():
        async for event in runner.run_async(
            user_id=user_id,
            session_id=session_id,
            new_message=types.Content(role="user", parts=[types.Part(text=user_prompt)]),
            run_config=RunConfig(max_llm_calls=max_llm_calls),
        ):
            author = getattr(event, "author", None)
            _record_agent(author)

            for fc in event.get_function_calls() or []:
                if getattr(fc, "name", None) in DOC_SUB_AGENT_NAMES:
                    _record_agent(fc.name)

            for fr in event.get_function_responses() or []:
                fr_name = getattr(fr, "name", None)
                if fr_name in DOC_SUB_AGENT_NAMES:
                    _record_agent(fr_name)
                    parsed_resp = unwrap_structured_output(getattr(fr, "response", None))
                    if isinstance(parsed_resp, dict):
                        agent_outputs[fr_name] = parsed_resp

            content = getattr(event, "content", None)
            if content and getattr(content, "parts", None):
                for part in content.parts:
                    txt = getattr(part, "text", None)
                    if txt and not getattr(part, "thought", False):
                        if author == "doc_ops_coordinator_agent":
                            final_texts.append(txt)
                        elif author in DOC_SUB_AGENT_NAMES:
                            parsed_txt = unwrap_structured_output(txt)
                            if isinstance(parsed_txt, dict):
                                agent_outputs[author] = parsed_txt
                            elif author not in agent_outputs:
                                agent_outputs[author] = txt

    timed_out = False
    runtime_error = None
    try:
        await asyncio.wait_for(_collect(), timeout=timeout_sec)
    except asyncio.TimeoutError:
        timed_out = True
        runtime_error = f"ADK execution timed out after {timeout_sec}s"
    except Exception as exc:
        runtime_error = f"{type(exc).__name__}: {exc}"
    finally:
        for ts in built["toolsets"]:
            try:
                await asyncio.wait_for(ts.close(), timeout=3.0)
            except Exception:
                pass

    mcp_calls = [
        f"{e['agent']}:{e['toolName']}"
        for e in tool_events
        if e["phase"] == "call" and e["toolName"] in MCP_TOOL_NAMES
    ]

    model_calls_summary = [
        {
            "callIndex": m.get("callIndex"),
            "agentAuthor": m.get("agentAuthor"),
            "configuredModel": m.get("configuredModel"),
            "responseModelVersion": m.get("responseModelVersion"),
            "requestedFunctionCalls": m.get("requestedFunctionCalls") or [],
            "totalTokens": m.get("totalTokens"),
        }
        for m in model_call_log
    ]

    return {
        "liveModelUsed": len(model_call_log) > 0,
        "provider": "vertex_ai",
        "project": os.getenv("GOOGLE_CLOUD_PROJECT"),
        "location": os.getenv("GOOGLE_CLOUD_LOCATION", "global"),
        "timedOut": timed_out,
        "runtimeError": runtime_error,
        "modelCallCount": len(model_call_log),
        "modelCallsSummary": model_calls_summary,
        "mcpCallCount": len(mcp_calls),
        "mcpToolSequence": mcp_calls,
        "mcpToolResults": mcp_tool_results,
        "delegatedAgents": delegated_agents,
        "agentOutputs": agent_outputs,
        "coordinatorSummaryKo": "\n".join(final_texts).strip(),
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--parsed-json", required=True)
    parser.add_argument("--reference-db", required=True)
    parser.add_argument("--workflow-db", default=None)
    parser.add_argument("--reference-quotes-json", default=None)
    parser.add_argument("--scenario", default="stock_320")
    parser.add_argument("--max-llm-calls", type=int, default=14)
    parser.add_argument("--timeout", type=float, default=120.0)
    args = parser.parse_args()

    os.environ.setdefault("GOOGLE_GENAI_USE_VERTEXAI", "TRUE")
    os.environ.setdefault("GOOGLE_CLOUD_QUOTA_PROJECT", os.environ["GOOGLE_CLOUD_PROJECT"])
    os.environ.setdefault("GOOGLE_CLOUD_LOCATION", "global")

    out = asyncio.run(
        run_doc_adk_once(
            parsed_json_path=Path(args.parsed_json),
            reference_db_path=Path(args.reference_db),
            scenario_id=args.scenario,
            workflow_db_path=Path(args.workflow_db) if args.workflow_db else None,
            reference_quotes_json_path=(
                Path(args.reference_quotes_json) if args.reference_quotes_json else None
            ),
            max_llm_calls=args.max_llm_calls,
            timeout_sec=args.timeout,
        )
    )
    print(json.dumps(out, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
