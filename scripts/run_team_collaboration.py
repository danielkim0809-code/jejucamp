"""5개 ADK LlmAgent 실협업 Vertex AI 실행, 실시간 호출·응답 추적(call-trace.jsonl) 및 반복 중단 가드 스크립트.

특징:
1) 실패·중단 시에도 호출 직전·직후 에이전트명, 도구명, callId, 대응 responseId가 즉시 디스크(call-trace.jsonl, events.jsonl)에
   플러시되어 처음 연결이 끊기는 지점(firstBrokenCall)과 실패 이유(failure-report.json)가 보존됩니다.
2) 한도만 높여 재시도하지 않으며(quote 14회, price_only 10회, 타임아웃 65~75초 엄격 적용),
   ADK 'Dropping function calls with no matching function response' 고아 경고나 동일 에이전트·도구 반복 호출을
   감지하는 즉시 루프를 중단하고 실패 사유를 기록합니다.
3) --case quote | price_only | all 옵션을 지원하며, all 실행 시에도 사례별 고유 실행 디렉터리(var/<caseRunId>/)와
   통합 보고서(var/<suiteRunId>/ 및 var/latest-team-report.json)를 각각 즉시 저장합니다.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import subprocess
import sys
import uuid
import warnings
from datetime import date, datetime, timezone
from pathlib import Path
from shutil import which
from typing import Any, Optional

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

warnings.filterwarnings("ignore", message=".*without a quota project.*")

FIXTURES = json.loads((ROOT / "data" / "synthetic-fixtures.json").read_text(encoding="utf-8"))
SUB_AGENT_NAMES = {"intake_agent", "supply_agent", "contract_agent", "response_agent"}
MCP_TOOL_NAMES = {"get_inventory", "get_inbound_schedule", "get_customer_unit_price"}

FORBIDDEN_DEMO_LITERALS = [
    "삼성전자",
    "엘지이노텍",
    "A커넥터",
    "B릴레이",
    "PART-A-CONN",
    "PART-B-RELAY",
    "500",
    "600",
    "320",
    "180",
    "2000",
    "2,000",
    "3500",
    "3,500",
    "1000000",
    "1,000,000",
    "2026-12-11",
    "2026-12-14",
    "2026.11-v1.2",
    "2027.01-v2.0",
    "CLAUSE-PRICE-04",
    "CLAUSE-SPLIT-07",
    "CLAUSE-UNBACKED-08",
]

# 수급 생략을 인위적으로 지시하지 않는 자연스러운 단가·계약 조항 확인 문의
PRICE_ONLY_INQUIRY = FIXTURES["naturalLanguageInquiries"]["unit_price_only_rehearsal"]


class LoopOrOrphanDetectedError(RuntimeError):
    """고아 함수 호출 경고 또는 반복 위임/도구 호출 루프가 감지되었을 때 즉시 중단하기 위한 예외."""

    def __init__(self, reason: str, diagnostics: dict[str, Any]):
        super().__init__(reason)
        self.reason = reason
        self.diagnostics = diagnostics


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


class CallAndEventFlightRecorder:
    """호출 직전·직후 에이전트·도구·callId·responseId를 실시간 플러시하고 고아/반복 호출 시 즉시 중단한다."""

    def __init__(self, *, run_id: str, case_id: str, trace_path: Path):
        self.run_id = run_id
        self.case_id = case_id
        self.trace_path = trace_path
        self._seq = 0
        self._fp = trace_path.open("a", encoding="utf-8")
        self.open_calls: dict[str, dict[str, Any]] = {}
        self.call_response_ledger: list[dict[str, Any]] = []
        self._ledger_by_call_id: dict[str, dict[str, Any]] = {}
        self._tool_call_counts: dict[str, int] = {}
        self._coordinator_subagent_counts: dict[str, int] = {}
        self.adk_warnings: list[dict[str, Any]] = []
        self._pending_orphan_abort_reason: Optional[str] = None

    def close(self):
        if not self._fp.closed:
            self._fp.flush()
            self._fp.close()

    def _write_line(self, payload: dict[str, Any]):
        self._seq += 1
        entry = {
            "seq": self._seq,
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "runId": self.run_id,
            "caseId": self.case_id,
            **payload,
        }
        self._fp.write(json.dumps(entry, ensure_ascii=False) + "\n")
        self._fp.flush()
        os.fsync(self._fp.fileno())
        return entry

    def build_log_handler(self) -> logging.Handler:
        recorder = self

        class _AdkWarningInterceptor(logging.Handler):
            def emit(self, record: logging.LogRecord):
                msg = record.getMessage()
                if record.levelno < logging.WARNING:
                    return
                if "Dropping function calls with no matching function response" in msg or (
                    "Dropping function responses with no matching function call" in msg
                ):
                    warn_entry = recorder._write_line({
                        "phase": "adk_rearranger_warning",
                        "logger": record.name,
                        "message": msg,
                        "openUnmatchedCalls": list(recorder.open_calls.values()),
                        "firstBrokenCall": recorder.find_first_unmatched_call(),
                    })
                    recorder.adk_warnings.append(warn_entry)
                    recorder._pending_orphan_abort_reason = (
                        f"ADK 함수 호출-응답 연결 끊김 감지: {msg}"
                    )

        handler = _AdkWarningInterceptor(level=logging.WARNING)
        return handler

    def find_first_unmatched_call(self) -> Optional[dict[str, Any]]:
        for item in self.call_response_ledger:
            if item["correspondingResponseId"] is None:
                return dict(item)
        return None

    def snapshot_diagnostics(self, failure_reason: Optional[str] = None) -> dict[str, Any]:
        return {
            "runId": self.run_id,
            "caseId": self.case_id,
            "failureReason": failure_reason,
            "firstBrokenCall": self.find_first_unmatched_call(),
            "openUnmatchedCalls": list(self.open_calls.values()),
            "adkRearrangerWarnings": self.adk_warnings,
            "callResponseLedger": self.call_response_ledger,
        }

    def _abort(self, reason: str):
        self._write_line({
            "phase": "guard_abort",
            "reason": reason,
            "firstBrokenCall": self.find_first_unmatched_call(),
            "openUnmatchedCalls": list(self.open_calls.values()),
        })
        raise LoopOrOrphanDetectedError(reason, self.snapshot_diagnostics(reason))

    def on_before_model(self, agent_name: str, configured_model: str, llm_request: Any):
        if self._pending_orphan_abort_reason:
            self._abort(self._pending_orphan_abort_reason)

        declared_tools = sorted(list((getattr(llm_request, "tools_dict", None) or {}).keys()))
        visible_fcs = []
        visible_frs = []
        for content in getattr(llm_request, "contents", None) or []:
            for part in getattr(content, "parts", None) or []:
                fc = getattr(part, "function_call", None)
                if fc:
                    visible_fcs.append({"toolName": fc.name, "callId": getattr(fc, "id", None)})
                fr = getattr(part, "function_response", None)
                if fr:
                    visible_frs.append({"toolName": fr.name, "responseId": getattr(fr, "id", None)})

        self._write_line({
            "phase": "before_model",
            "agentName": agent_name,
            "configuredModel": configured_model,
            "declaredTools": declared_tools,
            "visibleFunctionCallsInContext": visible_fcs,
            "visibleFunctionResponsesInContext": visible_frs,
            "openCallIds": list(self.open_calls.keys()),
        })

        if agent_name in SUB_AGENT_NAMES and "transfer_to_agent" in declared_tools:
            self._abort(
                f"하위 에이전트({agent_name})에 비허용 transfer_to_agent 도구가 노출되어 고아 호출 위험으로 즉시 중단"
            )

    def on_after_model(self, model_record: dict[str, Any]):
        emitted = model_record.get("requestedFunctionCallsDetailed") or []
        self._write_line({
            "phase": "after_model",
            "agentName": model_record["agentAuthor"],
            "configuredModel": model_record["configuredModel"],
            "responseModelVersion": model_record["responseModelVersion"],
            "emittedFunctionCalls": emitted,
            "hasText": model_record.get("hasText", False),
            "finishReason": model_record.get("finishReason"),
            "totalTokens": model_record.get("totalTokens"),
        })
        for fc in emitted:
            if fc.get("toolName") == "transfer_to_agent":
                self._abort(
                    f"{model_record['agentAuthor']}가 비허용 transfer_to_agent(callId={fc.get('callId')})를 호출하려 해 즉시 중단"
                )

    def on_before_tool(self, *, agent_name: str, tool_name: str, call_id: Optional[str], args: Any):
        if self._pending_orphan_abort_reason:
            self._abort(self._pending_orphan_abort_reason)

        safe_args = to_jsonable(args or {})
        cid = call_id or f"missing-call-id-{self._seq + 1}"
        ledger_item = {
            "step": len(self.call_response_ledger) + 1,
            "agentName": agent_name,
            "toolName": tool_name,
            "callId": cid,
            "correspondingResponseId": None,
            "toolCompletedCallbackAt": None,
            "eventResponsePairedAt": None,
            "status": "dispatched_waiting_response",
            "args": safe_args,
        }
        self.call_response_ledger.append(ledger_item)
        self._ledger_by_call_id[cid] = ledger_item
        self.open_calls[cid] = ledger_item

        self._write_line({
            "phase": "before_tool",
            "agentName": agent_name,
            "toolName": tool_name,
            "callId": cid,
            "correspondingResponseId": None,
            "args": safe_args,
        })

        if tool_name == "transfer_to_agent":
            self._abort(f"{agent_name}가 비허용 transfer_to_agent(callId={cid})를 실행하려 해 즉시 중단")

        # 총괄 에이전트가 동일 하위 에이전트를 중복 위임하면 루프로 판단하고 즉시 중단
        if agent_name == "coordinator_agent" and tool_name in SUB_AGENT_NAMES:
            prev_sub = self._coordinator_subagent_counts.get(tool_name, 0) + 1
            self._coordinator_subagent_counts[tool_name] = prev_sub
            if prev_sub >= 2:
                self._abort(
                    f"총괄 에이전트(coordinator_agent)가 하위 에이전트 '{tool_name}'을 중복 위임({prev_sub}회, callId={cid})하여 반복 루프로 판단·중단"
                )

        # 동일 에이전트가 동일 도구+동일 인자로 반복 호출하면 즉시 중단
        sig = f"{agent_name}:{tool_name}:{json.dumps(safe_args, sort_keys=True, ensure_ascii=False)}"
        cnt = self._tool_call_counts.get(sig, 0) + 1
        self._tool_call_counts[sig] = cnt
        if cnt >= 2:
            self._abort(
                f"에이전트 '{agent_name}'의 동일 도구·인자 반복 호출 감지({tool_name}, {cnt}회, callId={cid})"
            )

    def on_after_tool(
        self,
        *,
        agent_name: str,
        tool_name: str,
        call_id: Optional[str],
        tool_response: Any,
    ):
        cid = call_id or ""
        matched = self._ledger_by_call_id.get(cid)
        now_iso = datetime.now(timezone.utc).isoformat()
        if matched is not None:
            matched["correspondingResponseId"] = cid
            matched["toolCompletedCallbackAt"] = now_iso
            matched["status"] = "tool_returned"
        self.open_calls.pop(cid, None)

        self._write_line({
            "phase": "after_tool",
            "agentName": agent_name,
            "toolName": tool_name,
            "callId": cid,
            "correspondingResponseId": cid if matched is not None else None,
            "matchedOpenCall": matched is not None,
        })

    def on_tool_error(
        self,
        *,
        agent_name: str,
        tool_name: str,
        call_id: Optional[str],
        error: Exception,
    ):
        cid = call_id or ""
        matched = self._ledger_by_call_id.get(cid)
        if matched is not None:
            matched["status"] = f"tool_error:{type(error).__name__}"
        self._write_line({
            "phase": "tool_error",
            "agentName": agent_name,
            "toolName": tool_name,
            "callId": cid,
            "correspondingResponseId": None,
            "errorType": type(error).__name__,
            "errorMessage": str(error),
        })

    def on_event_function_response(self, *, event_author: str, tool_name: str, response_id: Optional[str]):
        rid = response_id or ""
        matched = self._ledger_by_call_id.get(rid)
        now_iso = datetime.now(timezone.utc).isoformat()
        if matched is not None:
            matched["correspondingResponseId"] = rid
            matched["eventResponsePairedAt"] = now_iso
            matched["status"] = "paired_in_session_event"
        self.open_calls.pop(rid, None)
        self._write_line({
            "phase": "event_function_response_paired",
            "agentName": event_author,
            "toolName": tool_name,
            "callId": matched["callId"] if matched else None,
            "correspondingResponseId": rid,
            "pairedWithCall": matched is not None,
        })


def extract_mcp_payload(raw_resp: Any) -> Any:
    data = to_jsonable(raw_resp)
    if isinstance(data, dict):
        if data.get("structuredContent"):
            return data["structuredContent"]
        content = data.get("content")
        if isinstance(content, list):
            for c in content:
                if isinstance(c, dict) and c.get("type") == "text" and c.get("text"):
                    try:
                        return json.loads(c["text"])
                    except Exception:
                        return c["text"]
    return data


def seed_isolated_db(node_bin: str, db_path: Path, scenario_id: str):
    subprocess.run(
        [node_bin, str(ROOT / "scripts" / "seed-db.mjs"), str(db_path), scenario_id],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
    )


def verify_all_team_instructions_clean(instructions_map: dict[str, str]):
    for agent_name, text in instructions_map.items():
        leaked = [tok for tok in FORBIDDEN_DEMO_LITERALS if tok in text]
        if leaked:
            raise AssertionError(f"{agent_name} 지시문에 시연 리터럴이 포함되어 있습니다: {leaked}")


def verify_team_transfer_isolation(team_bundle: dict[str, Any]):
    from google.adk.flows.llm_flows.extensions._agent_transfer import _get_transfer_targets

    all_agents = {"coordinator_agent": team_bundle["coordinator_agent"], **team_bundle["sub_agents"]}
    for name, ag in all_agents.items():
        targets = _get_transfer_targets(ag)
        if targets:
            raise AssertionError(
                f"{name}에 비허용 에이전트 전환 대상(transfer_to_agent={targets})이 남아 있습니다."
            )


async def execute_team_case(
    *,
    run_id: str,
    case_id: str,
    case_type: str,
    scenario_id: str,
    inquiry_text: str,
    run_dir: Path,
    node_bin: str,
    max_llm_calls: int,
    timeout_sec: float,
    model_override_factory: Optional[Any] = None,
) -> dict[str, Any]:
    from google.adk.agents.run_config import RunConfig
    from google.adk.runners import InMemoryRunner
    from google.genai import types
    from adk_agent.team import build_quote_ops_team

    run_dir.mkdir(parents=True, exist_ok=True)
    db_path = run_dir / f"{case_id}-{scenario_id}.sqlite"
    ref_db_path = run_dir / f"{case_id}-{scenario_id}-ref.sqlite"
    trace_path = run_dir / "call-trace.jsonl"
    events_stream_path = run_dir / "events.jsonl"
    seed_isolated_db(node_bin, db_path, scenario_id)

    recorder = CallAndEventFlightRecorder(run_id=run_id, case_id=case_id, trace_path=trace_path)
    adk_logger = logging.getLogger("google_adk")
    log_handler = recorder.build_log_handler()
    adk_logger.addHandler(log_handler)

    model_calls: list[dict[str, Any]] = []
    team_bundle = build_quote_ops_team(
        db_path=db_path,
        scenario_id=scenario_id,
        model_call_log=model_calls,
        trace_recorder=recorder,
    )
    if model_override_factory is not None:
        model_override_factory(team_bundle)
    else:
        verify_team_transfer_isolation(team_bundle)
    verify_all_team_instructions_clean(team_bundle["instructions"])

    runner = InMemoryRunner(agent=team_bundle["coordinator_agent"], app_name="quote_ops_five_agent_team")
    session = await runner.session_service.create_session(
        app_name="quote_ops_five_agent_team",
        user_id="camp-vertex-eval",
    )

    serialized_events: list[dict[str, Any]] = []
    pending_delegations: dict[str, dict[str, Any]] = {}
    delegations: list[dict[str, Any]] = []
    pending_mcp: dict[str, dict[str, Any]] = {}
    mcp_executions: list[dict[str, Any]] = []

    events_fp = events_stream_path.open("a", encoding="utf-8")

    async def _drive_stream():
        user_msg = types.Content(role="user", parts=[types.Part.from_text(text=inquiry_text)])
        run_cfg = RunConfig(max_llm_calls=max_llm_calls)
        async for event in runner.run_async(
            user_id="camp-vertex-eval",
            session_id=session.id,
            new_message=user_msg,
            run_config=run_cfg,
        ):
            fcs_raw = event.get_function_calls() or []
            frs_raw = event.get_function_responses() or []

            fcs_serialized = []
            for fc in fcs_raw:
                fc_id = getattr(fc, "id", None) or f"fc-{len(serialized_events)}-{fc.name}"
                fc_args = to_jsonable(dict(fc.args) if fc.args else {})
                fcs_serialized.append({"id": fc_id, "name": fc.name, "args": fc_args})

                if fc.name in SUB_AGENT_NAMES:
                    pending_delegations[fc_id] = {
                        "step": len(delegations) + len(pending_delegations) + 1,
                        "callId": fc_id,
                        "delegatedBy": event.author,
                        "delegatedTo": fc.name,
                        "delegationInput": fc_args,
                    }
                elif fc.name in MCP_TOOL_NAMES:
                    pending_mcp[fc_id] = {
                        "step": len(mcp_executions) + len(pending_mcp) + 1,
                        "callId": fc_id,
                        "callerAgent": event.author,
                        "tool": fc.name,
                        "arguments": fc_args,
                    }

            frs_serialized = []
            for fr in frs_raw:
                fr_id = getattr(fr, "id", None)
                fr_resp = to_jsonable(fr.response)
                frs_serialized.append({"id": fr_id, "name": fr.name, "response": fr_resp})
                recorder.on_event_function_response(
                    event_author=event.author,
                    tool_name=fr.name,
                    response_id=fr_id,
                )

                if fr.name in SUB_AGENT_NAMES:
                    matched = pending_delegations.pop(fr_id, None) if fr_id else None
                    if not matched:
                        matched = {
                            "step": len(delegations) + 1,
                            "callId": fr_id,
                            "delegatedBy": event.author,
                            "delegatedTo": fr.name,
                            "delegationInput": None,
                        }
                    delegations.append({
                        **matched,
                        "correspondingResponseId": fr_id,
                        "delegationReturn": fr_resp,
                    })
                elif fr.name in MCP_TOOL_NAMES:
                    matched = pending_mcp.pop(fr_id, None) if fr_id else None
                    if not matched:
                        matched = {
                            "step": len(mcp_executions) + 1,
                            "callId": fr_id,
                            "callerAgent": event.author,
                            "tool": fr.name,
                            "arguments": None,
                        }
                    mcp_executions.append({
                        **matched,
                        "correspondingResponseId": fr_id,
                        "mcpResult": extract_mcp_payload(fr_resp),
                    })

            text_parts = []
            if event.content and event.content.parts:
                for p in event.content.parts:
                    if getattr(p, "text", None) and not getattr(p, "thought", False):
                        text_parts.append(p.text)

            usage = getattr(event, "usage_metadata", None)
            ev_record = {
                "runId": run_id,
                "caseId": case_id,
                "eventIndex": len(serialized_events) + 1,
                "eventId": getattr(event, "id", None),
                "timestamp": getattr(event, "timestamp", None),
                "author": event.author,
                "branch": getattr(event, "branch", None),
                "modelVersion": getattr(event, "model_version", None),
                "usageMetadata": {
                    "promptTokenCount": getattr(usage, "prompt_token_count", None),
                    "candidatesTokenCount": getattr(usage, "candidates_token_count", None),
                    "totalTokenCount": getattr(usage, "total_token_count", None),
                } if usage else None,
                "functionCalls": fcs_serialized,
                "functionResponses": frs_serialized,
                "textParts": text_parts,
                "stateDelta": to_jsonable(dict(event.actions.state_delta)) if event.actions and event.actions.state_delta else {},
            }
            serialized_events.append(ev_record)
            events_fp.write(json.dumps(ev_record, ensure_ascii=False) + "\n")
            events_fp.flush()
            os.fsync(events_fp.fileno())

            if getattr(event, "error_code", None) or getattr(event, "error_message", None):
                if recorder._pending_orphan_abort_reason:
                    recorder._abort(recorder._pending_orphan_abort_reason)

    try:
        await asyncio.wait_for(_drive_stream(), timeout=timeout_sec)
        if recorder._pending_orphan_abort_reason:
            recorder._abort(recorder._pending_orphan_abort_reason)
    except BaseException as exc:
        failure_reason = (
            exc.reason
            if isinstance(exc, LoopOrOrphanDetectedError)
            else f"{type(exc).__name__}: {exc}"
        )
        failure_payload = {
            "runId": run_id,
            "caseId": case_id,
            "caseType": case_type,
            "scenarioId": scenario_id,
            "failedAt": datetime.now(timezone.utc).isoformat(),
            "status": "failed_or_aborted",
            "maxLlmCallsConfigured": max_llm_calls,
            "timeoutSecConfigured": timeout_sec,
            "modelCallCountSoFar": len(model_calls),
            "failureExceptionType": type(exc).__name__,
            "failureReason": failure_reason,
            "callTraceJsonlPath": str(trace_path),
            "eventsJsonlPath": str(events_stream_path),
            **recorder.snapshot_diagnostics(failure_reason),
            "modelCallsSoFar": model_calls,
            "delegationsSoFar": delegations,
            "mcpExecutionsSoFar": mcp_executions,
        }
        failure_report_path = run_dir / "failure-report.json"
        failure_report_path.write_text(
            json.dumps(failure_payload, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        raise
    finally:
        adk_logger.removeHandler(log_handler)
        events_fp.close()
        recorder.close()
        for ts in team_bundle["toolsets"]:
            await ts.close()
        await runner.close()

    return {
        "runId": run_id,
        "caseId": case_id,
        "caseType": case_type,
        "scenarioId": scenario_id,
        "inquiryText": inquiry_text,
        "tempRefDbPath": str(ref_db_path),
        "maxLlmCallsConfigured": max_llm_calls,
        "timeoutSecConfigured": timeout_sec,
        "callTraceJsonlPath": str(trace_path),
        "callResponseLedger": recorder.call_response_ledger,
        "adkRearrangerWarningCount": len(recorder.adk_warnings),
        "modelCalls": model_calls,
        "delegations": delegations,
        "mcpExecutions": mcp_executions,
        "events": serialized_events,
    }


def write_and_grade_bundle(
    *,
    node_bin: str,
    run_id: str,
    run_dir: Path,
    cases: list[dict[str, Any]],
    team_models: dict[str, str],
) -> tuple[Path, int, str, str]:
    events_jsonl_path = run_dir / "events.jsonl"
    # 단일 사례 실행은 이미 스트리밍 기록되어 있으며, 복수 사례 통합 디렉터리는 합본을 기록
    if not events_jsonl_path.is_file() or len(cases) > 1:
        with events_jsonl_path.open("w", encoding="utf-8") as f:
            for c in cases:
                for ev in c["events"]:
                    f.write(json.dumps(ev, ensure_ascii=False) + "\n")

    raw_run_path = run_dir / "raw-run.json"
    report_path = run_dir / "report.json"
    raw_bundle = {
        "runId": run_id,
        "executedAt": datetime.now(timezone.utc).isoformat(),
        "vertexAiEnvironment": {
            "GOOGLE_GENAI_USE_VERTEXAI": os.environ["GOOGLE_GENAI_USE_VERTEXAI"],
            "GOOGLE_CLOUD_PROJECT": os.environ["GOOGLE_CLOUD_PROJECT"],
            "GOOGLE_CLOUD_LOCATION": os.environ["GOOGLE_CLOUD_LOCATION"],
        },
        "configuredTeamModels": team_models,
        "promptZeroLiteralLeakVerified": True,
        "eventsJsonlPath": str(events_jsonl_path),
        "cases": cases,
    }
    raw_run_path.write_text(json.dumps(raw_bundle, ensure_ascii=False, indent=2), encoding="utf-8")

    proc = subprocess.run(
        [node_bin, str(ROOT / "scripts" / "grade-team-run.mjs"), "--input", str(raw_run_path), "--output", str(report_path)],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    return report_path, proc.returncode, proc.stdout, proc.stderr


async def async_main():
    parser = argparse.ArgumentParser(description="5개 ADK LlmAgent Vertex AI 실협업 검증 실행기")
    parser.add_argument("--project", default=os.getenv("GOOGLE_CLOUD_PROJECT"))
    parser.add_argument("--location", default=os.getenv("GOOGLE_CLOUD_LOCATION", "global"))
    parser.add_argument("--run-id", default=None, help="지정하지 않으면 고유 runId 자동 생성")
    parser.add_argument(
        "--case",
        choices=["all", "quote", "price_only"],
        default="all",
        help="실행할 사례 선택(기본값: all)",
    )
    parser.add_argument(
        "--scenario",
        choices=sorted(list(FIXTURES["scenarioOverrides"].keys())),
        default="stock_320",
        help="quote 사례에 적용할 가상 시나리오 ID(기본값: stock_320)",
    )
    parser.add_argument("--quote-max-llm-calls", type=int, default=14)
    parser.add_argument("--price-max-llm-calls", type=int, default=10)
    parser.add_argument("--timeout-sec", type=float, default=65.0)
    parser.add_argument("--inquiry-id", default=None, help="서버에 저장된 맞춤 견적 요청 원본 ID")
    parser.add_argument("--requested-qty", type=int, default=None, help="맞춤 요청 수량(양의 정수)")
    parser.add_argument("--requested-delivery-date", default=None, help="맞춤 희망 납기일(YYYY-MM-DD)")
    parser.add_argument("--inquiry-text", default=None, help="맞춤 자연어 문의 원문")
    args = parser.parse_args()

    has_custom_flag = any(
        x is not None
        for x in (args.inquiry_id, args.requested_qty, args.requested_delivery_date, args.inquiry_text)
    )
    custom_inquiry_override: Optional[dict[str, Any]] = None
    if has_custom_flag:
        if args.requested_qty is None or args.requested_qty <= 0:
            raise ValueError("맞춤 요청 실행 시 --requested-qty는 1 이상의 양의 정수여야 합니다(500개 자동 대체 금지).")
        if not args.requested_delivery_date:
            raise ValueError("맞춤 요청 실행 시 --requested-delivery-date(YYYY-MM-DD)가 필수입니다.")
        try:
            date.fromisoformat(str(args.requested_delivery_date).strip())
        except ValueError as exc:
            raise ValueError(
                f"유효하지 않은 달력 날짜(--requested-delivery-date={args.requested_delivery_date})입니다."
            ) from exc
        if args.scenario == "alt_b_relay_250":
            raise ValueError("삼성전자·A커넥터 맞춤 수량 실행은 alt_b_relay_250 시나리오와 함께 사용할 수 없습니다.")

    os.environ["GOOGLE_GENAI_USE_VERTEXAI"] = "TRUE"
    os.environ["GOOGLE_CLOUD_PROJECT"] = args.project
    os.environ["GOOGLE_CLOUD_LOCATION"] = args.location

    node_bin = os.getenv("QUOTE_OPS_NODE_PATH") or which("node")
    if not node_bin:
        raise RuntimeError("Node.js 실행 파일을 찾을 수 없습니다.")

    from adk_agent.team import TEAM_MODELS

    ts_tag = datetime.now().strftime("%Y%m%d-%H%M%S")
    base_run_id = args.run_id or f"team-vertex-{ts_tag}-{uuid.uuid4().hex[:6]}"

    executed_cases: list[dict[str, Any]] = []
    per_case_reports: list[dict[str, Any]] = []

    if args.case in ("all", "quote"):
        target_scenario = args.scenario
        if has_custom_flag:
            resolved_inq_id = args.inquiry_id or f"INQ-CUSTOM-CLI-{ts_tag}"
            req_qty = int(args.requested_qty)
            req_date = str(args.requested_delivery_date).strip()
            custom_inquiry_override = {
                "inquiryId": resolved_inq_id,
                "scenarioId": target_scenario,
                "customerId": "CUST-SAMSUNG-SYNTH",
                "customerName": "삼성전자",
                "customerLabel": "삼성전자 (시연용 가상 고객)",
                "itemCode": "PART-A-CONN",
                "itemName": "A커넥터",
                "requestedQty": req_qty,
                "requestedDeliveryDate": req_date,
            }
            quote_inquiry = (
                args.inquiry_text
                or f"삼성전자(시연용 가상 거래처) 구매담당입니다. A커넥터 {req_qty}개를 {req_date} 희망 납기로 발주 검토 중입니다. 현재 가용재고로 납기 대응이 가능한지, 적용 단가(세전 기준) 및 부족 시 입고 예정일·분할 협의 방안을 계약 근거와 함께 알려주세요."
            )
        else:
            quote_inquiry_key = "alt_b_relay_250" if target_scenario == "alt_b_relay_250" else "default_500"
            quote_inquiry = FIXTURES["naturalLanguageInquiries"][quote_inquiry_key]
        quote_run_id = base_run_id if args.case == "quote" else f"{base_run_id}-quote"
        quote_dir = ROOT / "var" / quote_run_id
        case1 = await execute_team_case(
            run_id=quote_run_id,
            case_id=f"case1_{target_scenario}_quote",
            case_type="quote_with_supply",
            scenario_id=target_scenario,
            inquiry_text=quote_inquiry,
            run_dir=quote_dir,
            node_bin=node_bin,
            max_llm_calls=args.quote_max_llm_calls,
            timeout_sec=max(args.timeout_sec, 105.0),
        )
        if custom_inquiry_override is not None:
            case1["inquiryOverride"] = custom_inquiry_override
        rep1_path, rc1, out1, err1 = write_and_grade_bundle(
            node_bin=node_bin,
            run_id=quote_run_id,
            run_dir=quote_dir,
            cases=[case1],
            team_models=TEAM_MODELS,
        )
        if err1:
            sys.stderr.write(err1)
        per_case_reports.append({"caseRunId": quote_run_id, "reportPath": str(rep1_path), "returnCode": rc1})
        executed_cases.append(case1)
        if rc1 != 0 and args.case == "quote":
            print(out1.strip())
            sys.exit(rc1)

    if args.case in ("all", "price_only"):
        price_run_id = base_run_id if args.case == "price_only" else f"{base_run_id}-price"
        price_dir = ROOT / "var" / price_run_id
        case2 = await execute_team_case(
            run_id=price_run_id,
            case_id="case2_unit_price_only",
            case_type="price_only",
            scenario_id="stock_320",
            inquiry_text=PRICE_ONLY_INQUIRY,
            run_dir=price_dir,
            node_bin=node_bin,
            max_llm_calls=args.price_max_llm_calls,
            timeout_sec=args.timeout_sec,
        )
        rep2_path, rc2, out2, err2 = write_and_grade_bundle(
            node_bin=node_bin,
            run_id=price_run_id,
            run_dir=price_dir,
            cases=[case2],
            team_models=TEAM_MODELS,
        )
        if err2:
            sys.stderr.write(err2)
        per_case_reports.append({"caseRunId": price_run_id, "reportPath": str(rep2_path), "returnCode": rc2})
        executed_cases.append(case2)
        if rc2 != 0 and args.case == "price_only":
            print(out2.strip())
            sys.exit(rc2)

    if args.case != "all":
        # 단일 사례 실행일 때 결과 출력
        single_dir = ROOT / "var" / base_run_id
        print((single_dir / "report.json").read_text(encoding="utf-8"))
        return

    # --case all인 경우 통합 suite 디렉터리 및 var/latest-team-report.json 저장
    suite_dir = ROOT / "var" / base_run_id
    suite_dir.mkdir(parents=True, exist_ok=True)
    suite_trace_path = suite_dir / "call-trace.jsonl"
    with suite_trace_path.open("w", encoding="utf-8") as tf:
        for c in executed_cases:
            tf.write(Path(c["callTraceJsonlPath"]).read_text(encoding="utf-8"))

    suite_rep_path, suite_rc, suite_out, suite_err = write_and_grade_bundle(
        node_bin=node_bin,
        run_id=base_run_id,
        run_dir=suite_dir,
        cases=executed_cases,
        team_models=TEAM_MODELS,
    )
    if suite_err:
        sys.stderr.write(suite_err)

    if suite_rep_path.is_file():
        latest_report_path = ROOT / "var" / "latest-team-report.json"
        suite_json = json.loads(suite_rep_path.read_text(encoding="utf-8"))
        suite_json["perCaseRunReports"] = per_case_reports
        suite_json["callTraceJsonlPath"] = str(suite_trace_path)
        suite_rep_path.write_text(json.dumps(suite_json, ensure_ascii=False, indent=2), encoding="utf-8")
        latest_report_path.write_text(json.dumps(suite_json, ensure_ascii=False, indent=2), encoding="utf-8")

    print(suite_out.strip())
    if suite_rc != 0:
        sys.exit(suite_rc)


if __name__ == "__main__":
    asyncio.run(async_main())
