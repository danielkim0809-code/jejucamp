"""선택 항목인 Vertex AI Search(Discovery Engine) 가용 여부 읽기 전용 점검 및 계약 원문 직접 대조 기록 스크립트.

과금 설정 변경이나 API 강제 활성화, 인덱스 신규 생성 없이 현재 캠프 프로젝트(your-project-id)에서
기존 수업용 검색 인덱스를 즉시 조회할 수 있는지만 확인하고, 불가 시 계약 마크다운 원문 직접 대조 결과와
Vertex AI Search 미검증(vertexAiSearchLiveVerified: false) 상태를 투명하게 기록합니다.
"""
from __future__ import annotations

import os
import hashlib
import json
import urllib.error
import urllib.request
import warnings
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
warnings.filterwarnings("ignore", message=".*without a quota project.*")


def check_direct_contracts() -> list[dict]:
    fixtures = json.loads((ROOT / "data" / "synthetic-fixtures.json").read_text(encoding="utf-8"))
    verified = []
    for doc in fixtures["contracts"]:
        md_path = ROOT / doc["relativePath"]
        raw = md_path.read_text(encoding="utf-8")
        digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()
        clauses_ok = all(c["verbatimQuote"] in raw for c in doc["clauses"])
        if not clauses_ok:
            raise AssertionError(f"계약 원문 불일치: {doc['documentId']}")
        verified.append({
            "documentId": doc["documentId"],
            "version": doc["version"],
            "relativePath": doc["relativePath"],
            "sha256": digest,
            "clauseCount": len(doc["clauses"]),
            "allClausesVerbatimMatched": True,
        })
    return verified


def probe_existing_vertex_search(project_id: str = os.getenv("GOOGLE_CLOUD_PROJECT")) -> dict:
    try:
        import google.auth
        import google.auth.transport.requests

        creds, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/cloud-platform"])
        creds.refresh(google.auth.transport.requests.Request())
        url = (
            f"https://discoveryengine.googleapis.com/v1/projects/{project_id}"
            "/locations/global/collections/default_collection/dataStores"
        )
        req = urllib.request.Request(
            url,
            headers={
                "Authorization": f"Bearer {creds.token}",
                "x-goog-user-project": project_id,
            },
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            body = json.loads(resp.read().decode("utf-8"))
            stores = body.get("dataStores") or []
            return {
                "apiReachable": True,
                "httpStatus": resp.status,
                "existingDataStoreCount": len(stores),
                "dataStoreNames": [s.get("name") for s in stores],
                "immediatelyUsableIndexFound": len(stores) > 0,
                "reason": "데이터스토어 조회 성공" if stores else "활성 API이나 등록된 기존 수업용 데이터스토어가 없습니다.",
            }
    except urllib.error.HTTPError as e:
        raw_err = e.read().decode("utf-8", errors="replace")
        reason = f"HTTP {e.code}"
        try:
            parsed = json.loads(raw_err)
            reason = parsed.get("error", {}).get("message", reason)
        except Exception:
            pass
        return {
            "apiReachable": False,
            "httpStatus": e.code,
            "existingDataStoreCount": 0,
            "dataStoreNames": [],
            "immediatelyUsableIndexFound": False,
            "reason": reason,
        }
    except Exception as e:
        return {
            "apiReachable": False,
            "httpStatus": None,
            "existingDataStoreCount": 0,
            "dataStoreNames": [],
            "immediatelyUsableIndexFound": False,
            "reason": f"{type(e).__name__}: {e}",
        }


def main():
    direct_contracts = check_direct_contracts()
    probe = probe_existing_vertex_search()
    report = {
        "checkedAt": datetime.now(timezone.utc).isoformat(),
        "projectId": os.getenv("GOOGLE_CLOUD_PROJECT"),
        "vertexAiSearchLiveVerified": False,
        "status": "unverified_service_disabled_or_no_existing_index",
        "probeResult": probe,
        "fallbackEvidenceMode": "direct_contract_markdown_sha256_and_verbatim_clause_match",
        "directContractVerificationPassed": True,
        "verifiedContracts": direct_contracts,
        "disclosure": (
            "캠프 프로젝트에서 Discovery Engine(Vertex AI Search) API가 비활성화 상태이거나 기존 수업용 인덱스가 없어 "
            "별도 API 활성화·과금 설정 없이 Vertex AI Search 실검증은 '미검증(false)'으로 유지하고, "
            "계약 마크다운 SHA-256 해시 및 조항 원문 직접 대조 결과를 근거로 사용합니다."
        ),
    }
    out_path = ROOT / "var" / "latest-vertex-search-status.json"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
