"""오프라인 무과금 자가검증: 실패 시 callId/responseId 실시간 기록 및 고아·반복 호출 즉시 중단 검증."""
from __future__ import annotations

import asyncio
import json
import os
import sys
from pathlib import Path
from shutil import which

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
os.environ["GOOGLE_GENAI_USE_VERTEXAI"] = "TRUE"

from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_response import LlmResponse
from google.genai import types
from scripts.run_team_collaboration import LoopOrOrphanDetectedError, execute_team_case


class OfflineScriptedLlm(BaseLlm):
    model: str = "gemini-3.8-flash"
    steps: list = []
    idx: int = 0

    @classmethod
    def supported_models(cls):
        return [".*"]

    async def generate_content_async(self, llm_request, stream=False):
        step = self.steps[min(self.idx, len(self.steps) - 1)]
        self.idx += 1
        yield step


async def verify_guards():
    node_bin = os.getenv("QUOTE_OPS_NODE_PATH") or which("node")
    assert node_bin, "node binary required"
    scratch = ROOT / "var" / "guard-selfcheck"

    # 1) 수정 전 결함 시뮬레이션: 하위 에이전트에 transfer_to_agent 허용 시 고아 호출 루프 진입 전 즉시 중단 + 단절 지점(c1 -> responseId=None) 기록 확인
    orphan_dir = scratch / "sim-orphan"
    if orphan_dir.exists():
        for f in orphan_dir.iterdir():
            f.unlink()

    def inject_broken_transfer_models(bundle):
        intake = bundle["sub_agents"]["intake_agent"]
        # 의도적으로 수정 전 결함 상태(disallow_transfer_to_parent=False)를 복원하여 가드 작동 검증
        object.__setattr__(intake, "disallow_transfer_to_parent", False)
        object.__setattr__(
            intake,
            "model",
            OfflineScriptedLlm(
                model="gemini-3.5-flash-lite",
                steps=[
                    LlmResponse(
                        content=types.Content(
                            role="model",
                            parts=[
                                types.Part(
                                    function_call=types.FunctionCall(
                                        id="tx_bad_1",
                                        name="transfer_to_agent",
                                        args={"agent_name": "coordinator_agent"},
                                    )
                                )
                            ],
                        )
                    )
                ],
            ),
        )
        object.__setattr__(
            bundle["coordinator_agent"],
            "model",
            OfflineScriptedLlm(
                model="gemini-3.8-flash",
                steps=[
                    LlmResponse(
                        content=types.Content(
                            role="model",
                            parts=[
                                types.Part(
                                    function_call=types.FunctionCall(
                                        id="call_intake_broken_01",
                                        name="intake_agent",
                                        args={"rawInquiry": "테스트 문의"},
                                    )
                                )
                            ],
                        )
                    )
                ],
            ),
        )

    caught_orphan = False
    try:
        await execute_team_case(
            run_id="guard-sim-orphan",
            case_id="sim_orphan_case",
            case_type="price_only",
            scenario_id="stock_320",
            inquiry_text="테스트 문의",
            run_dir=orphan_dir,
            node_bin=node_bin,
            max_llm_calls=10,
            timeout_sec=20.0,
            model_override_factory=inject_broken_transfer_models,
        )
    except LoopOrOrphanDetectedError:
        caught_orphan = True

    assert caught_orphan, "고아/비허용 transfer 감지가 즉시 예외로 중단되어야 합니다."
    fail_rep_1 = json.loads((orphan_dir / "failure-report.json").read_text(encoding="utf-8"))
    trace_lines_1 = [
        json.loads(line)
        for line in (orphan_dir / "call-trace.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    assert fail_rep_1["modelCallCountSoFar"] < 10, "상한(10회)에 도달하기 전에 즉시 중단되어야 합니다."
    assert fail_rep_1["firstBrokenCall"]["agentName"] == "coordinator_agent"
    assert fail_rep_1["firstBrokenCall"]["toolName"] == "intake_agent"
    assert fail_rep_1["firstBrokenCall"]["callId"] == "call_intake_broken_01"
    assert fail_rep_1["firstBrokenCall"]["correspondingResponseId"] is None
    assert any(t["phase"] == "before_tool" and t["callId"] == "call_intake_broken_01" for t in trace_lines_1)

    # 2) 반복 호출 루프 시뮬레이션: 총괄 에이전트가 동일 하위 에이전트를 2회 연속 위임 시 즉시 중단 + 실패 사유 디스크 기록 확인
    repeat_dir = scratch / "sim-repeat"
    if repeat_dir.exists():
        for f in repeat_dir.iterdir():
            f.unlink()

    def inject_repeat_models(bundle):
        object.__setattr__(
            bundle["sub_agents"]["intake_agent"],
            "model",
            OfflineScriptedLlm(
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
                                            "intentSummary": "단가 문의",
                                        },
                                        ensure_ascii=False,
                                    )
                                )
                            ],
                        )
                    )
                ],
            ),
        )
        object.__setattr__(
            bundle["coordinator_agent"],
            "model",
            OfflineScriptedLlm(
                model="gemini-3.8-flash",
                steps=[
                    LlmResponse(
                        content=types.Content(
                            role="model",
                            parts=[
                                types.Part(
                                    function_call=types.FunctionCall(
                                        id="call_intake_01",
                                        name="intake_agent",
                                        args={"rawInquiry": "단가 문의"},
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
                                        id="call_intake_02",
                                        name="intake_agent",
                                        args={"rawInquiry": "단가 문의"},
                                    )
                                )
                            ],
                        )
                    ),
                ],
            ),
        )

    caught_repeat = False
    try:
        await execute_team_case(
            run_id="guard-sim-repeat",
            case_id="sim_repeat_case",
            case_type="price_only",
            scenario_id="stock_320",
            inquiry_text="단가 문의",
            run_dir=repeat_dir,
            node_bin=node_bin,
            max_llm_calls=10,
            timeout_sec=20.0,
            model_override_factory=inject_repeat_models,
        )
    except LoopOrOrphanDetectedError:
        caught_repeat = True

    assert caught_repeat, "반복 위임 호출 시 즉시 중단되어야 합니다."
    fail_rep_2 = json.loads((repeat_dir / "failure-report.json").read_text(encoding="utf-8"))
    assert "중복 위임" in fail_rep_2["failureReason"]
    assert fail_rep_2["modelCallCountSoFar"] == 3  # coord#1 -> intake#1 -> coord#2 -> before_tool에서 즉시 차단!
    assert fail_rep_2["callResponseLedger"][0]["callId"] == "call_intake_01"
    assert fail_rep_2["callResponseLedger"][0]["correspondingResponseId"] == "call_intake_01"
    assert fail_rep_2["callResponseLedger"][1]["callId"] == "call_intake_02"
    assert fail_rep_2["callResponseLedger"][1]["correspondingResponseId"] is None

    print(
        json.dumps(
            {
                "guardSelfCheckPassed": True,
                "orphanBreakDetectedBeforeModelCall": {
                    "modelCallsUsed": fail_rep_1["modelCallCountSoFar"],
                    "firstBrokenCall": fail_rep_1["firstBrokenCall"],
                    "failureReason": fail_rep_1["failureReason"],
                },
                "repeatCallAbortedImmediately": {
                    "modelCallsUsed": fail_rep_2["modelCallCountSoFar"],
                    "failureReason": fail_rep_2["failureReason"],
                },
            },
            ensure_ascii=False,
            indent=2,
        )
    )


if __name__ == "__main__":
    asyncio.run(verify_guards())
