"""ADK/Gemini 자연어 문의 실행 진입점 및 오프라인 ADK↔MCP 사전검증 스크립트.

- 로컬 셸에 이미 인가된 캠프 모델 인증(GOOGLE_API_KEY / GEMINI_API_KEY 또는 Vertex AI ADC)이 있을 때만 실제 Gemini 호출을 수행합니다.
- 다른 프로젝트/계정의 키를 탐색하거나 가져오지 않으며, 인증이 없으면 `liveModelVerified: false`를 명시하고 오프라인 ADK↔MCP 도구 연결·조회 직렬화·지시문 무유출 사전검증만 수행합니다.
"""
import argparse
import asyncio
import json
import os
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from shutil import which

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

FIXTURES = json.loads((ROOT / "data" / "synthetic-fixtures.json").read_text(encoding="utf-8"))
DEFAULT_INQUIRY = FIXTURES["naturalLanguageInquiries"]["default_500"]

FORBIDDEN_DEMO_LITERALS_IN_PROMPT = [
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


def resolve_scenario_inquiry(scenario_id: str, cli_inquiry: str | None):
    override = FIXTURES["scenarioOverrides"].get(scenario_id)
    if not override:
        raise ValueError(f"지원하지 않는 시나리오입니다: {scenario_id}")
    inquiry_meta = override.get("inquiry") or FIXTURES["inquiry"]
    if cli_inquiry:
        nl_text = cli_inquiry
    else:
        nl_text = FIXTURES["naturalLanguageInquiries"].get(scenario_id, DEFAULT_INQUIRY)
    return inquiry_meta, nl_text


def detect_authorized_camp_model_auth():
    """현재 프로세스에 이미 인가된 모델 인증이 있는지 비침습적으로 확인한다."""
    if os.getenv("GOOGLE_API_KEY"):
        return {"authorized": True, "authType": "GOOGLE_API_KEY_env"}
    if os.getenv("GEMINI_API_KEY"):
        return {"authorized": True, "authType": "GEMINI_API_KEY_env"}

    use_vertex = (os.getenv("GOOGLE_GENAI_USE_VERTEXAI") or "").strip().lower() in ("1", "true", "yes")
    project = os.getenv("GOOGLE_CLOUD_PROJECT")
    if use_vertex and project:
        adc_env = os.getenv("GOOGLE_APPLICATION_CREDENTIALS")
        if adc_env and Path(adc_env).is_file():
            return {"authorized": True, "authType": "vertex_adc_env_file", "project": project}
        appdata = os.getenv("APPDATA")
        default_adc = Path(appdata) / "gcloud" / "application_default_credentials.json" if appdata else None
        if default_adc and default_adc.is_file():
            return {"authorized": True, "authType": "vertex_gcloud_default_adc", "project": project}

    return {
        "authorized": False,
        "authType": None,
        "reason": "로컬 셸에 인가된 캠프 모델 인증(GOOGLE_API_KEY/GEMINI_API_KEY 또는 GOOGLE_GENAI_USE_VERTEXAI+ADC)이 설정되어 있지 않습니다.",
    }


def seed_isolated_db(node_bin: str, db_path: Path, scenario_id: str):
    proc = subprocess.run(
        [node_bin, str(ROOT / "scripts" / "seed-db.mjs"), str(db_path), scenario_id],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
    )
    return json.loads(proc.stdout.strip())


def parse_mcp_tool_result(result):
    if isinstance(result, dict):
        if result.get("structuredContent"):
            return result["structuredContent"]
        content = result.get("content", [])
        for item in content:
            if isinstance(item, dict) and item.get("type") == "text":
                return json.loads(item["text"])
    return result


def verify_prompt_has_no_demo_values(instruction_text: str):
    leaked = [tok for tok in FORBIDDEN_DEMO_LITERALS_IN_PROMPT if tok in instruction_text]
    if leaked:
        raise AssertionError(f"AGENT_INSTRUCTION에 시연 결과값이 남아 있습니다: {leaked}")


async def run_live_inquiry_once(scenario_id: str, inquiry_text: str, run_dir: Path, node_bin: str, model_name: str | None):
    from google.adk.runners import InMemoryRunner
    from google.genai import types
    from adk_agent.agent import AGENT_INSTRUCTION, READ_TOOLS, build_agent, make_toolset

    verify_prompt_has_no_demo_values(AGENT_INSTRUCTION)

    db_path = run_dir / f"live-{scenario_id}.sqlite"
    ref_db_path = run_dir / f"ref-{scenario_id}.sqlite"
    seed_isolated_db(node_bin, db_path, scenario_id)

    toolset = make_toolset(db_path=db_path, scenario_id=scenario_id)
    try:
        tools = await toolset.get_tools()
        assert sorted(t.name for t in tools) == sorted(READ_TOOLS)

        agent = build_agent(toolset, model_name=model_name)
        runner = InMemoryRunner(agent=agent, app_name="quote_ops_inquiry_eval")
        session = await runner.session_service.create_session(
            app_name="quote_ops_inquiry_eval",
            user_id="camp-eval-user",
        )

        tool_calls = []
        tool_responses = []
        text_chunks = []

        message = types.Content(role="user", parts=[types.Part.from_text(text=inquiry_text)])
        async for event in runner.run_async(
            user_id="camp-eval-user",
            session_id=session.id,
            new_message=message,
        ):
            for fc in event.get_function_calls() or []:
                tool_calls.append({
                    "step": len(tool_calls) + 1,
                    "tool": fc.name,
                    "arguments": dict(fc.args) if fc.args else {},
                })
            for fr in event.get_function_responses() or []:
                tool_responses.append({
                    "tool": fr.name,
                    "response": dict(fr.response) if isinstance(fr.response, dict) else str(fr.response),
                })
            if event.is_final_response() and event.content and event.content.parts:
                for part in event.content.parts:
                    if getattr(part, "text", None):
                        text_chunks.append(part.text)

        return {
            "scenarioId": scenario_id,
            "inquiryText": inquiry_text,
            "tempRefDbPath": str(ref_db_path),
            "toolCalls": tool_calls,
            "toolResponsesCount": len(tool_responses),
            "responseText": "\n".join(text_chunks).strip(),
        }
    finally:
        await toolset.close()


async def run_offline_preflight(scenarios: list[str], cli_inquiry: str | None, run_dir: Path, node_bin: str, auth_info: dict):
    from adk_agent.agent import AGENT_INSTRUCTION, READ_TOOLS, build_agent, make_toolset

    verify_prompt_has_no_demo_values(AGENT_INSTRUCTION)

    scenario_checks = []
    for scenario_id in scenarios:
        inquiry_meta, inquiry_text = resolve_scenario_inquiry(scenario_id, cli_inquiry)
        db_path = run_dir / f"preflight-{scenario_id}.sqlite"
        seed_isolated_db(node_bin, db_path, scenario_id)
        toolset = make_toolset(db_path=db_path, scenario_id=scenario_id)
        try:
            agent = build_agent(toolset)
            tools = await toolset.get_tools()
            tool_names = sorted(t.name for t in tools)
            assert tool_names == sorted(READ_TOOLS), f"ADK 노출 도구 불일치: {tool_names}"

            session = await toolset._mcp_session_manager.create_session()
            advertised = (await session.list_tools()).tools
            assert sorted(t.name for t in advertised) == sorted(READ_TOOLS)
            assert all(t.annotations and t.annotations.read_only_hint for t in advertised)
            assert not any(
                k in t.name.lower() for t in advertised for k in ("deduct", "reserve", "send", "issue", "approve", "save")
            )

            by_name = {t.name: t for t in tools}
            inv = parse_mcp_tool_result(
                await by_name["get_inventory"].run_async(
                    args={"item": inquiry_meta["itemName"]},
                    tool_context=None,
                )
            )
            price = parse_mcp_tool_result(
                await by_name["get_customer_unit_price"].run_async(
                    args={"customer": inquiry_meta["customerName"], "item": inquiry_meta["itemName"]},
                    tool_context=None,
                )
            )
            inbound = None
            if inv["availableQty"] < inquiry_meta["requestedQty"]:
                inbound = parse_mcp_tool_result(
                    await by_name["get_inbound_schedule"].run_async(
                        args={"item": inquiry_meta["itemName"]},
                        tool_context=None,
                    )
                )

            assert isinstance(price["unitPriceKrw"], int) and price["unitPriceKrw"] > 0
            assert price["taxBasis"] == "pre_tax"
            assert bool(price["contractEvidence"]["version"])

            scenario_checks.append({
                "scenarioId": scenario_id,
                "agentName": agent.name,
                "configuredModel": agent.model,
                "promptZeroDemoLiteralLeakVerified": True,
                "packagedInquiryPreview": inquiry_text[:80] + "...",
                "adkExposedReadTools": tool_names,
                "serverWriteToolCount": 0,
                "requestedQty": inquiry_meta["requestedQty"],
                "verifiedInventoryQty": inv["availableQty"],
                "verifiedUnitPricePreTaxKrw": price["unitPriceKrw"],
                "verifiedInboundLotCount": len(inbound["schedules"]) if inbound else None,
                "verifiedContractVersion": price["contractEvidence"]["version"],
            })
        finally:
            await toolset.close()

    return {
        "executedAt": datetime.now(timezone.utc).isoformat(),
        "executionMode": "offline_adk_mcp_preflight",
        "modelCalled": False,
        "liveModelVerified": False,
        "promptLiteralLeakCheckPassed": True,
        "authStatus": auth_info,
        "scenariosChecked": scenario_checks,
        "disclosure": (
            "로컬 셸에 인가된 캠프 모델 인증이 없어 실제 Gemini 모델 호출은 수행하지 않았습니다(liveModelVerified: false). "
            "대신 지시문 결과값 무유출 검증, 공식 ADK LlmAgent·McpToolset 진입점 구성, 시연·타단가 시나리오의 Node stdio MCP 3개 읽기 전용 도구 연결·직렬화를 사전 검증했습니다."
        ),
    }


async def async_main():
    parser = argparse.ArgumentParser(description="quote-ops ADK 자연어 문의 실행 및 사전검증 진입점")
    parser.add_argument("--mode", choices=["auto", "live", "preflight"], default="auto")
    parser.add_argument(
        "--scenarios",
        default="stock_600,stock_320",
        help="쉼표로 구분한 시나리오 목록 (기본: 최소 가상 문의 2건 stock_600,stock_320)",
    )
    parser.add_argument("--inquiry", default=None, help="실행할 자연어 문의 문장(미지정 시 시나리오별 기본 문의 사용)")
    parser.add_argument("--model", default=None, help="Gemini 모델 ID 재정의")
    args = parser.parse_args()

    node_bin = os.getenv("QUOTE_OPS_NODE_PATH") or which("node")
    if not node_bin:
        raise RuntimeError("Node.js 실행 파일을 찾을 수 없습니다.")

    scenarios = [s.strip() for s in args.scenarios.split(",") if s.strip()]
    auth_info = detect_authorized_camp_model_auth()

    ts = datetime.now().strftime("%Y%m%d%H%M%S")
    if args.mode == "live" and not auth_info["authorized"]:
        error_payload = {
            "executedAt": datetime.now(timezone.utc).isoformat(),
            "executionMode": "live_aborted_no_auth",
            "modelCalled": False,
            "liveModelVerified": False,
            "authStatus": auth_info,
        }
        print(json.dumps(error_payload, ensure_ascii=False, indent=2))
        sys.exit(2)

    if args.mode == "preflight" or (args.mode == "auto" and not auth_info["authorized"]):
        preflight_scenarios = list(dict.fromkeys([*scenarios, "partial_inbound_50", "alt_b_relay_250"]))
        run_dir = ROOT / "var" / f"adk-preflight-{ts}"
        run_dir.mkdir(parents=True, exist_ok=True)
        report = await run_offline_preflight(preflight_scenarios, args.inquiry, run_dir, node_bin, auth_info)
        report_path = run_dir / "report.json"
        latest_path = ROOT / "var" / "latest-adk-report.json"
        report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        latest_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(json.dumps({**report, "reportPath": str(report_path)}, ensure_ascii=False, indent=2))
        return

    run_dir = ROOT / "var" / f"adk-live-{ts}"
    run_dir.mkdir(parents=True, exist_ok=True)
    runs = []
    for scenario_id in scenarios:
        _, inquiry_text = resolve_scenario_inquiry(scenario_id, args.inquiry)
        runs.append(await run_live_inquiry_once(scenario_id, inquiry_text, run_dir, node_bin, args.model))

    raw_trace = {
        "executedAt": datetime.now(timezone.utc).isoformat(),
        "executionMode": "live_gemini_model",
        "modelCalled": True,
        "liveModelVerified": True,
        "authStatus": auth_info,
        "runs": runs,
    }
    raw_path = run_dir / "raw-runs.json"
    grade_path = run_dir / "graded-report.json"
    raw_path.write_text(json.dumps(raw_trace, ensure_ascii=False, indent=2), encoding="utf-8")

    proc = subprocess.run(
        [node_bin, str(ROOT / "scripts" / "grade-adk-report.mjs"), str(raw_path), str(grade_path)],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    graded = json.loads(proc.stdout.strip()) if proc.stdout.strip() else {"error": proc.stderr}
    combined = {
        **raw_trace,
        "grading": graded,
        "reportPath": str(grade_path),
    }
    (ROOT / "var" / "latest-adk-report.json").write_text(
        json.dumps(combined, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    print(json.dumps(combined, ensure_ascii=False, indent=2))
    if proc.returncode != 0:
        sys.exit(proc.returncode)


if __name__ == "__main__":
    asyncio.run(async_main())
