"""오프라인 검증: 실패·반복·미매칭 함수 호출 시 실시간 디스크 추적 및 즉시 중단 가드 확인 스크립트.

실제 Vertex AI 호출을 수행하지 않으며(BaseLlm 모의 응답), 다음 3가지를 검증합니다:
1. 수정 전 결함 조건(`disallow_subagent_transfers=False`)에서 하위 에이전트가 `transfer_to_agent`를 호출하면
   첫 번째 `Dropping function calls with no matching function response` 경고 즉시 루프를 중단하고,
   디스크(`failure-report.json`, `call-trace.jsonl`)에 최초 단절 지점(`coordinator_agent` -> `intake_agent`, `callId`, `responseId=None`)을 남김.
2. 동일 에이전트가 같은 인자로 도구를 반복 호출하면 2회차 진입 직전(`before_tool`) 즉시 중단하고 실패 사유를 기록함.
3. 수정 후 기본 조건(`disallow_subagent_transfers=True`)에서는 하위 에이전트 도구 선언에 `transfer_to_agent`가 아예 노출되지 않음.
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import time
from pathlib import Path
from shutil import which

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
os.environ["GOOGLE_GENAI_USE_VERTEXAI"] = "TRUE"

from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_response import LlmResponse
from google.genai import types

from adk_agent.team import CollaborationLoopAbortError, build_quote_ops_team
from scripts.run_team_collaboration import execute_team_case


class ScriptedMockLlm(BaseLlm):
    model: str = "gemini-3.8-flash"
    steps: list = []
    idx: int = 0
    seen_tool_lists: list = []

    @classmethod
    def supported_models(cls):
        return [".*"]

    async def generate_content_async(self, llm_request, stream=False):
        self.seen_tool_lists.append(list((llm_request.tools_dict or {}).keys()))
        step = self.steps[min(self.idx, len(self.steps) - 1)]
        self.idx += 1
        yield step


async def main():
    node_bin = os.getenv("QUOTE_OPS_NODE_PATH") or which("node")
    assert node_bin, "Node.js가 필요합니다."

    scratch_dir = ROOT / "var" / f"guard-selfcheck-{int(time.time() * 1000)}"
    scratch_dir.mkdir(parents=True, exist_ok=True)

    # 1) 수정 전 결함 재현: disallow_subagent_transfers=False일 때 transfer_to_agent로 인한 최초 단절 지점 포착·즉시 중단
    orphan_dir = scratch_dir / "orphan-case"
    orphan_dir.mkdir(parents=True, exist_ok=True)
    coord_mock = ScriptedMockLlm(
        steps=[
            LlmResponse(
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part(
                            function_call=types.FunctionCall(
                                id="call_orphan_root_1",
                                name="intake_agent",
                                args={"rawInquiry": "테스트 문의"},
                            )
                        )
                    ],
                )
            )
        ],
        seen_tool_lists=[],
    )
    intake_bad_mock = ScriptedMockLlm(
        model="gemini-3.5-flash-lite",
        steps=[
            LlmResponse(
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part(
                            function_call=types.FunctionCall(
                                id="call_bad_transfer_1",
                                name="transfer_to_agent",
                                args={"agent_name": "coordinator_agent"},
                            )
                        )
                    ],
                )
            )
        ],
        seen_tool_lists=[],
    )
    unused_mock = ScriptedMockLlm(steps=[], seen_tool_lists=[])

    caught_orphan = None
    try:
        await execute_team_case(
            run_id="guard-test-orphan",
            case_id="orphan_check",
            case_type="price_only",
            scenario_id="stock_320",
            inquiry_text="테스트 문의",
            run_dir=orphan_dir,
            node_bin=node_bin,
            max_llm_calls=10,
            timeout_sec=20.0,
            model_overrides={
                "coordinator_agent": coord_mock,
                "intake_agent": intake_bad_mock,
                "supply_agent": unused_mock,
                "contract_agent": unused_mock,
                "response_agent": unused_mock,
            },
            disallow_subagent_transfers=False,
        )
    except CollaborationLoopAbortError as exc:
        caught_orphan = exc

    assert caught_orphan is not None, "고아 함수 호출 발생 시 즉시 중단되어야 합니다."
    assert caught_orphan.failure_code == "ORPHANED_FUNCTION_CALL_DROPPED"
    failure_report = json.loads((orphan_dir / "failure-report.json").read_text(encoding="utf-8"))
    broken = failure_report["firstBrokenCallLink"]
    assert broken["callerAgent"] == "coordinator_agent"
    assert broken["toolName"] == "intake_agent"
    assert broken["callId"] == "call_orphan_root_1"
    assert broken["responseId"] is None
    assert broken["paired"] is False
    # 한도(10회)까지 소진하지 않고 첫 경고 시점(3회 이내)에서 즉시 중단되었는지 확인
    assert failure_report["modelCallCountAtFailure"] <= 3, (
        f"반복 호출 없이 즉시 중단되어야 합니다: 실제 호출 수={failure_report['modelCallCountAtFailure']}"
    )
    assert (orphan_dir / "orphan_check-call-trace.jsonl").is_file()

    # 2) 동일 인자 도구 반복 호출 감지 즉시 중단 검증
    repeat_dir = scratch_dir / "repeat-case"
    repeat_dir.mkdir(parents=True, exist_ok=True)
    coord_repeat_mock = ScriptedMockLlm(
        steps=[
            LlmResponse(
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part(
                            function_call=types.FunctionCall(
                                id="call_intake_first",
                                name="intake_agent",
                                args={"rawInquiry": "동일 문의"},
                            )
                        )
                    ],
                )
            ),
            LlmResponse(
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part(
                            function_call=types.FunctionCall(
                                id="call_intake_duplicate",
                                name="intake_agent",
                                args={"rawInquiry": "동일 문의"},
                            )
                        )
                    ],
                )
            ),
        ],
        seen_tool_lists=[],
    )
    intake_valid_mock = ScriptedMockLlm(
        model="gemini-3.5-flash-lite",
        steps=[
            LlmResponse(
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part(
                            text=json.dumps(
                                {
                                    "customerName": "삼성전자",
                                    "itemName": "A커넥터",
                                    "inquiryType": "price_only",
                                    "needsSupplyCheck": False,
                                    "requestedQty": None,
                                    "requestedDeliveryDate": None,
                                    "intentSummary": "단가 확인",
                                }
                            )
                        )
                    ],
                )
            )
        ],
        seen_tool_lists=[],
    )

    caught_repeat = None
    try:
        await execute_team_case(
            run_id="guard-test-repeat",
            case_id="repeat_check",
            case_type="price_only",
            scenario_id="stock_320",
            inquiry_text="동일 문의",
            run_dir=repeat_dir,
            node_bin=node_bin,
            max_llm_calls=10,
            timeout_sec=20.0,
            model_overrides={
                "coordinator_agent": coord_repeat_mock,
                "intake_agent": intake_valid_mock,
                "supply_agent": unused_mock,
                "contract_agent": unused_mock,
                "response_agent": unused_mock,
            },
            disallow_subagent_transfers=True,
        )
    except CollaborationLoopAbortError as exc:
        caught_repeat = exc

    assert caught_repeat is not None, "동일 도구 반복 호출 시 즉시 중단되어야 합니다."
    assert caught_repeat.failure_code == "REPEATED_IDENTICAL_TOOL_CALL"
    # 수정 후(disallow_subagent_transfers=True)에는 intake_agent의 선언 도구 목록에 transfer_to_agent가 없어야 함
    assert intake_valid_mock.seen_tool_lists == [[]], (
        f"intake_agent에 transfer_to_agent가 노출되면 안 됩니다: {intake_valid_mock.seen_tool_lists}"
    )

    # 3) 기본 build_quote_ops_team 에이전트 4개 모두 SingleFlow(전이 차단) 확인
    bundle = build_quote_ops_team(db_path=scratch_dir / "dummy.sqlite", scenario_id="stock_320")
    try:
        for sub_name, sub_agent in bundle["sub_agents"].items():
            assert sub_agent.disallow_transfer_to_parent is True, f"{sub_name} disallow_transfer_to_parent 누락"
            assert sub_agent.disallow_transfer_to_peers is True, f"{sub_name} disallow_transfer_to_peers 누락"
            assert type(sub_agent._llm_flow).__name__ == "SingleFlow", f"{sub_name} flow={type(sub_agent._llm_flow).__name__}"
    finally:
        for ts in bundle["toolsets"]:
            await ts.close()

    print(
        json.dumps(
            {
                "guardChecksPassed": True,
                "orphanFirstBrokenLinkVerified": {
                    "callerAgent": broken["callerAgent"],
                    "toolName": broken["toolName"],
                    "callId": broken["callId"],
                    "responseId": broken["responseId"],
                    "abortedAtModelCallCount": failure_report["modelCallCountAtFailure"],
                },
                "repeatCallAbortVerified": True,
                "allSubAgentsLockedToSingleFlow": True,
            },
            ensure_ascii=False,
            indent=2,
        )
    )


if __name__ == "__main__":
    asyncio.run(main())
