#!/usr/bin/env python3
"""Step 0: read-only preflight checks for Agri Doctor.

Verifies credentials, space access, model capability, runtime specs, live quota,
and browser CORS behavior before any IBM Cloud resource is created.

Usage:
    python agri-doctor-web/scripts/check_preflight.py [--json-only]

The report is always redacted: key names, regions, model ids and counts are
shown; API keys, bearer tokens, CRNs, account ids, project ids and space ids
are never printed.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

try:
    import requests
except ImportError:  # pragma: no cover
    print(json.dumps({"error": "The 'requests' package is required."}))
    raise SystemExit(2)

IAM_URL = "https://iam.cloud.ibm.com/identity/token"
PLATFORM_URL = "https://api.dataplatform.cloud.ibm.com"
API_VERSION = "2024-05-31"
PREFERRED_RUNTIME = "runtime-25.1-py3.12"
ORIGIN = "http://127.0.0.1:8000"


# ---------------------------------------------------------------------------
# .env loading (UTF-8 BOM safe, no values in the report)
# ---------------------------------------------------------------------------

def _parse_env_file(path: Path) -> dict:
    values = {}
    try:
        text = path.read_text(encoding="utf-8-sig")
    except OSError:
        return values
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key:
            values[key] = value
    return values


def find_env_files() -> list[Path]:
    here = Path(__file__).resolve().parents[1]  # agri-doctor-web/
    candidates = [Path.cwd() / ".env", here / ".env", here.parent / ".env"]
    seen, result = set(), []
    for candidate in candidates:
        resolved = candidate.resolve()
        if resolved not in seen and resolved.is_file():
            seen.add(resolved)
            result.append(resolved)
    return result


def load_env() -> tuple[dict, list[str]]:
    merged = {}
    files = find_env_files()
    # Parent first, then local overrides.
    for path in reversed(files):
        merged.update(_parse_env_file(path))
    return merged, [str(p) for p in files]


def resolve(env: dict, *names: str, default: str = "") -> tuple[str, str]:
    for name in names:
        value = env.get(name)
        if value:
            return value, name
    return default, ""


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _get_token(api_key: str) -> tuple[str | None, int | None]:
    try:
        response = requests.post(
            IAM_URL,
            data={"grant_type": "urn:ibm:params:oauth:grant-type:apikey", "apikey": api_key},
            headers={"Content-Type": "application/x-www-form-urlencoded"},
            timeout=30,
        )
    except requests.RequestException:
        return None, None
    if response.status_code != 200:
        return None, response.status_code
    return response.json().get("access_token"), 200


def _model_lifecycle(spec: dict) -> str:
    lifecycle = spec.get("lifecycle") or []
    ids = []
    if isinstance(lifecycle, list):
        ids = [str(item.get("id", "")).lower() for item in lifecycle if isinstance(item, dict)]
    elif isinstance(lifecycle, dict):
        ids = [str(lifecycle.get("id", "")).lower()]
    for state in ("withdrawn", "deprecated"):
        if state in ids:
            return state
    return "available" if ids else "unknown"


def _redact_url(url: str) -> str:
    """Keep host and path shape, never query values."""
    base = url.split("?", 1)[0]
    return base


def _cors_probe(url: str) -> dict:
    try:
        response = requests.options(
            url,
            headers={
                "Origin": ORIGIN,
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "authorization,content-type",
            },
            timeout=30,
        )
    except requests.RequestException as exc:
        return {"url": _redact_url(url), "reachable": False,
                "error": type(exc).__name__}
    return {
        "url": _redact_url(url),
        "http_status": response.status_code,
        "allow_origin_header": bool(response.headers.get("Access-Control-Allow-Origin")),
        "allow_methods_header": bool(response.headers.get("Access-Control-Allow-Methods")),
    }


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def run() -> tuple[dict, int]:
    env, env_files = load_env()
    api_key, api_key_source = resolve(env, "WATSONX_APIKEY", "IBM_CLOUD_API_KEY")
    url, url_source = resolve(env, "WATSONX_URL", "IBM_ENDPOINT_URL",
                              default="https://us-south.ml.cloud.ibm.com")
    url = url.rstrip("/")
    model_id, model_source = resolve(env, "MODEL_ID", "WATSONX_MODEL_ID")
    project_id, project_source = resolve(env, "PROJECT_ID", "IBM_PROJECT_ID")
    space_id, space_source = resolve(env, "SPACE_ID")
    deployment_id, _ = resolve(env, "WATSONX_DEPLOYMENT_ID")

    report = {
        "step": "preflight",
        "read_only": True,
        "env": {
            "files_found": [str(p) for p in env_files],
            "parsed": bool(env),
            "keys_present": sorted(env.keys()),
            "resolved_from": {
                "api_key": api_key_source or None,
                "url": url_source or "default",
                "model_id": model_source or None,
                "project_id": project_source or None,
                "space_id": space_source or None,
            },
            "api_key_configured": bool(api_key),
            "space_id_configured": bool(space_id),
            "project_id_configured": bool(project_id),
            "watsonx_url": url,
        },
        "iam": {"ok": False},
        "space": {"accessible": False},
        "model": {},
        "runtime": {},
        "quota": {},
        "cors": {},
    }

    if not api_key or not space_id:
        report["error"] = "Missing WATSONX_APIKEY (or IBM_CLOUD_API_KEY) or SPACE_ID."
        return report, 1

    token, iam_status = _get_token(api_key)
    report["iam"] = {"ok": bool(token), "http_status": iam_status}
    if not token:
        return report, 1

    headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}

    # --- Space access -----------------------------------------------------
    try:
        space_response = requests.get(
            f"{PLATFORM_URL}/v2/spaces/{space_id}", headers=headers, timeout=30
        )
        space_meta = space_response.json() if space_response.ok else {}
        entity = space_meta.get("entity", {}) if isinstance(space_meta, dict) else {}
        report["space"] = {
            "accessible": space_response.ok,
            "http_status": space_response.status_code,
            "name": entity.get("name"),
            "type": entity.get("type"),
            "status": (entity.get("status") or {}).get("state") if isinstance(entity.get("status"), dict) else None,
        }
    except requests.RequestException as exc:
        report["space"] = {"accessible": False, "error": type(exc).__name__}

    # --- Deployments ------------------------------------------------------
    deployments = []
    deployments_status = None
    try:
        dep_response = requests.get(
            f"{url}/ml/v4/deployments",
            params={"space_id": space_id, "version": API_VERSION},
            headers=headers, timeout=30,
        )
        deployments_status = dep_response.status_code
        if dep_response.ok:
            deployments = dep_response.json().get("resources", [])
    except requests.RequestException:
        pass
    online = [d for d in deployments
              if str((d.get("entity") or {}).get("status", {}).get("state", "")).lower()
              not in ("deleted",)]
    report["space"]["deployments_http_status"] = deployments_status
    report["space"]["existing_deployments"] = len(deployments)
    report["space"]["existing_online_deployments"] = len(online)
    report["space"]["deployment_states"] = [
        (d.get("entity") or {}).get("status", {}).get("state") for d in deployments
    ]

    # --- Model capability -------------------------------------------------
    try:
        specs_response = requests.get(
            f"{url}/ml/v1/foundation_model_specs",
            params={"version": API_VERSION, "limit": 200},
            headers=headers, timeout=30,
        )
        specs = specs_response.json().get("resources", []) if specs_response.ok else []
        spec = next((m for m in specs if m.get("model_id") == model_id), None)
        vision_models = []
        for m in specs:
            functions = {f.get("id") for f in (m.get("functions") or []) if isinstance(f, dict)}
            if "image_chat" in functions and _model_lifecycle(m) == "available":
                vision_models.append(m.get("model_id"))
        if spec:
            functions = sorted({f.get("id") for f in (spec.get("functions") or []) if isinstance(f, dict)})
            report["model"] = {
                "model_id": model_id,
                "found": True,
                "lifecycle": _model_lifecycle(spec),
                "functions": functions,
                "supports_image_chat": "image_chat" in functions,
                "supports_text_chat": "text_chat" in functions,
                "active_vision_alternatives": vision_models[:12],
            }
        else:
            report["model"] = {
                "model_id": model_id,
                "found": False,
                "active_vision_alternatives": vision_models[:12],
            }
    except requests.RequestException:
        report["model"] = {"model_id": model_id, "found": None, "error": "request_failed"}

    # --- Runtime / software specs ----------------------------------------
    runtime_report = {"python312_specs": [], "preferred": None, "runtime_definitions": None}
    try:
        rd = requests.get(f"{PLATFORM_URL}/v2/runtime_definitions", headers=headers, timeout=30)
        runtime_report["runtime_definitions"] = {
            "http_status": rd.status_code,
            "count": len(rd.json().get("resources", [])) if rd.ok else 0,
        }
    except requests.RequestException:
        runtime_report["runtime_definitions"] = {"http_status": None, "count": 0}
    try:
        specs = requests.get(
            f"{PLATFORM_URL}/v2/software_specifications",
            params={"space_id": space_id, "limit": 200},
            headers=headers, timeout=30,
        )
        resources = specs.json().get("resources", []) if specs.ok else []
        names = [s.get("name", "") for s in resources]
        py312 = sorted(n for n in names if re.search(r"py3\.12", n) and "spark" not in n and "cuda" not in n)
        runtime_report["python312_specs"] = py312
        runtime_report["preferred"] = (
            PREFERRED_RUNTIME if PREFERRED_RUNTIME in py312
            else (py312[0] if py312 else None)
        )
    except requests.RequestException:
        pass
    if not runtime_report["python312_specs"]:
        # SDK listing is the fallback when the raw endpoint shape differs.
        try:
            from ibm_watsonx_ai import APIClient, Credentials
            client = APIClient(
                Credentials(url=url, api_key=api_key), space_id=space_id
            )
            frame = client.software_specifications.list(limit=None)
            names = [str(n) for n in frame["NAME"].tolist()]
            py312 = sorted(n for n in names
                           if re.search(r"py3\.12", n) and "spark" not in n and "cuda" not in n)
            runtime_report["python312_specs"] = py312
            runtime_report["preferred"] = (
                PREFERRED_RUNTIME if PREFERRED_RUNTIME in py312 else (py312[0] if py312 else None)
            )
        except Exception:
            pass
    report["runtime"] = runtime_report

    # --- Live quota probe (1 token max) ----------------------------------
    quota = {"probe": "text_chat max_tokens=1", "http_status": None, "error_code": None, "ok": False}
    try:
        chat = requests.post(
            f"{url}/ml/v1/text/chat",
            params={"version": API_VERSION},
            headers={**headers, "Content-Type": "application/json"},
            json={
                "model_id": model_id,
                "space_id": space_id,
                "messages": [{"role": "user", "content": "ping"}],
                "max_tokens": 1,
            },
            timeout=90,
        )
        quota["http_status"] = chat.status_code
        quota["ok"] = chat.ok
        if not chat.ok:
            try:
                quota["error_code"] = chat.json().get("errors", [{}])[0].get("code")
            except Exception:
                quota["error_code"] = "unknown"
    except requests.RequestException as exc:
        quota["error"] = type(exc).__name__
    report["quota"] = quota

    # --- Direct-browser CORS (informational; proxy avoids the need) ------
    cors = {"origin": ORIGIN, "iam": _cors_probe(IAM_URL)}
    if deployments:
        target = f"{url}/ml/v4/deployments/{deployments[0].get('metadata', {}).get('id')}/ai_service?version={API_VERSION}"
    elif deployment_id:
        target = f"{url}/ml/v4/deployments/{deployment_id}/ai_service?version={API_VERSION}"
    else:
        target = f"{url}/ml/v4/deployments?version={API_VERSION}"
    cors["scoring"] = _cors_probe(target)
    cors["note"] = "Direct browser calls are informational only; serve_local.py proxies same-origin."
    report["cors"] = cors

    # --- Exit status: fail only on blocking issues -----------------------
    blocking = (
        not report["iam"].get("ok")
        or not report["space"].get("accessible")
        or not report["model"].get("found")
        or report["model"].get("lifecycle") != "available"
        or not report["model"].get("supports_image_chat")
    )
    report["summary"] = {
        "env_ok": bool(env),
        "iam_ok": bool(report["iam"].get("ok")),
        "space_ok": bool(report["space"].get("accessible")),
        "model_ok": bool(report["model"].get("found"))
        and report["model"].get("lifecycle") == "available"
        and report["model"].get("supports_image_chat"),
        "quota_status": "ok" if quota["ok"] else (quota.get("error_code") or "unknown"),
        "blocking_issue": blocking,
        "safe_to_deploy": not blocking,
    }
    return report, 1 if blocking else 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Read-only Agri Doctor preflight checks.")
    parser.add_argument("--json-only", action="store_true", help="Print only the JSON report.")
    args = parser.parse_args()
    report, code = run()
    if not args.json_only:
        print("Agri Doctor preflight (read-only, redacted)")
        print("=" * 44)
    print(json.dumps(report, indent=2))
    if not args.json_only:
        print(f"\nExit code: {code} (0 = no blocking issue; quota may still be exhausted)")
    return code


if __name__ == "__main__":
    sys.exit(main())
