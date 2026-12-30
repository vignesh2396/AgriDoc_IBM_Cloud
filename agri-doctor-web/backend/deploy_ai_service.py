#!/usr/bin/env python3
"""Deploy the Agri Doctor AI Service into an IBM watsonx.ai Deployment Space.

What it does (idempotently):
  1. Reads credentials from ./.env or ../.env (UTF-8 BOM safe).
  2. Reuses (or with --redeploy, updates) the AI service asset in SPACE_ID.
  3. Reuses (or with --redeploy, recreates) the online AI service deployment.
  4. Waits for the deployment to become ready and prints clean diagnostics.
  5. Writes non-secret metadata (deployment id + scoring URL) to deployment.json.
  6. Runs live smoke tests for health, preview, and diagnose.

Usage:
    python agri-doctor-web/backend/deploy_ai_service.py --dry-run
    python agri-doctor-web/backend/deploy_ai_service.py
    python agri-doctor-web/backend/deploy_ai_service.py --redeploy

No ibmcloud, docker, or podman CLI is required. No secret is ever printed or
written to deployment.json.
"""

from __future__ import annotations

import argparse
import ast
import base64
import gzip
import json
import re
import sys
import tempfile
import textwrap
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]  # agri-doctor-web/
SERVICE_FILE = ROOT / "backend" / "ai_service.py"
DEPLOYMENT_FILE = ROOT / "deployment.json"
SAMPLE_IMAGE = ROOT / "frontend" / "assets" / "samples" / "early_blight.jpg"
API_VERSION = "2024-05-31"
PREFERRED_RUNTIME = "runtime-25.1-py3.12"
DEFAULT_NAME = "agri-doctor-ai-service"
DEFAULT_DEPLOYMENT_NAME = "agri-doctor-ai-service-deployment"


# ---------------------------------------------------------------------------
# Redaction-safe logging
# ---------------------------------------------------------------------------

_UUID_RE = re.compile(r"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b")
_BEARER_RE = re.compile(r"Bearer\s+[^\s\"']+", re.IGNORECASE)
_LONG_B64_RE = re.compile(r"\b[A-Za-z0-9+/_]{40,}={0,2}\b")
_CRN_RE = re.compile(r"crn:v\d+:[^\s\"']+", re.IGNORECASE)
_SECRET_VALUES: set[str] = set()


def register_secret(value: str) -> None:
    """Register an exact secret value so it can never appear in output."""
    if value and len(value) >= 8:
        _SECRET_VALUES.add(value)


def redact(text: str) -> str:
    """Mask exact secret values, bearer tokens, and CRNs in log text."""
    text = str(text)
    for secret in sorted(_SECRET_VALUES, key=len, reverse=True):
        text = text.replace(secret, "<redacted>")
    text = _BEARER_RE.sub("Bearer <redacted>", text)
    text = _CRN_RE.sub("<redacted-crn>", text)
    return text[:500]


def redact_error(text: str) -> str:
    """Stronger redaction for raw upstream error text (also hides ids)."""
    text = redact(text)
    text = _UUID_RE.sub("<redacted-id>", text)
    text = _LONG_B64_RE.sub("<redacted>", text)
    return text[:500]


def log(message: str = "") -> None:
    print(redact(message) if message else "")


# ---------------------------------------------------------------------------
# .env loading
# ---------------------------------------------------------------------------

def find_env_files() -> list[Path]:
    candidates = [Path.cwd() / ".env", ROOT / ".env", ROOT.parent / ".env"]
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
    for path in reversed(files):
        try:
            text = path.read_text(encoding="utf-8-sig")
        except OSError:
            continue
        for line in text.splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, value = line.partition("=")
            key = key.strip()
            if key:
                merged[key] = value.strip().strip('"').strip("'")
    return merged, [str(p) for p in files]


def resolve(env: dict, *names: str, default: str = "") -> tuple[str, str]:
    for name in names:
        if env.get(name):
            return env[name], name
    return default, ""


def region_from_url(url: str) -> str:
    match = re.search(r"https?://([a-z]{2}-[a-z]+)\.ml\.", url)
    return match.group(1) if match else "us-south"


# ---------------------------------------------------------------------------
# Deployment helpers
# ---------------------------------------------------------------------------

def _row_id(frame, name: str) -> str | None:
    try:
        matches = frame[frame["NAME"] == name]
        if len(matches):
            return str(matches.iloc[0]["ID"])
    except Exception:
        pass
    return None


def _find_runtime(client) -> tuple[str, str]:
    frame = client.software_specifications.list(limit=None)
    rows = []
    for _, row in frame.iterrows():
        name = str(row.get("NAME", ""))
        if re.search(r"py3\.12", name) and "spark" not in name and "cuda" not in name:
            rows.append((name, str(row.get("ID", ""))))
    if not rows:
        raise RuntimeError("No Python 3.12 runtime software specification was found in this space.")
    for name, spec_id in rows:
        if name == PREFERRED_RUNTIME:
            return name, spec_id
    return rows[0]


def _documentation() -> dict:
    request_schema = {
        "application/json": {
            "$schema": "http://json-schema.org/draft-07/schema#",
            "type": "object",
            "properties": {
                "mode": {"type": "string", "enum": ["health", "preview", "diagnose"]},
                "image_base64": {"type": "string"},
                "image_mime": {"type": "string", "enum": ["image/jpeg", "image/png", "image/webp"]},
                "crop_hint": {"type": "string"},
                "notes": {"type": "string"},
            },
            "required": ["mode"],
        }
    }
    response_schema = {
        "application/json": {
            "$schema": "http://json-schema.org/draft-07/schema#",
            "type": "object",
            "properties": {
                "status": {"type": "string"},
                "execution_mode": {"type": "string"},
                "diagnosis": {"type": "object"},
                "advisory": {"type": "object"},
                "guardrails": {"type": "object"},
                "metrics": {"type": "object"},
                "error_code": {"type": "string"},
                "stage": {"type": "string"},
                "message": {"type": "string"},
            },
        }
    }
    return {
        "request": request_schema,
        "response": response_schema,
    }


def build_deployable_source(source_path: Path = SERVICE_FILE) -> str:
    """Nest every helper inside one top-level ``deployable_ai_service``.

    The watsonx.ai AI Service runtime accepts exactly one deployable function
    per uploaded module. Keeping the library flat makes it testable locally;
    this packaging step produces the single-function artifact that is uploaded
    (the same shape as the SDK's own RAG inference service).
    """
    source = source_path.read_text(encoding="utf-8")
    tree = ast.parse(source)
    lines = source.splitlines()
    functions = [
        node for node in tree.body
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
    ]
    if not functions:
        raise RuntimeError("ai_service.py has no functions to package.")

    excluded = {"deployable_ai_service", "run_ai_service_request"}
    helpers = [node for node in functions if node.name not in excluded]
    removed_lines = set()
    for node in functions:
        removed_lines.update(range(node.lineno - 1, node.end_lineno))
    base_lines = [line for index, line in enumerate(lines) if index not in removed_lines]
    helper_blocks = [
        textwrap.indent("\n".join(lines[node.lineno - 1:node.end_lineno]), "    ")
        for node in helpers
    ]

    wrapper = [
        "def deployable_ai_service(context, params=None, **kwargs):",
        '    """watsonx.ai AI Service: returns the generate(context) entrypoint."""',
        *helper_blocks,
        "",
        "    config = resolve_config(params or {})",
        "    outer_context = context",
        "",
        "    def generate(context):",
        "        return _run_pipeline(context, config, token_context=outer_context)",
        "",
        "    return generate",
        "",
    ]
    return "\n".join(base_lines).rstrip() + "\n\n\n" + "\n".join(wrapper)


# A minimal valid 64x64 PNG for the offline bundle self-check.
_SELF_CHECK_PNG_B64 = (
    "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAJUlEQVR42u3OMQEAAAgDoJnc"
    "aBpjDzcgObdVAAAAAAAAAAAAAAAAAOAtAyYAAZkGvVQAAAAASUVORK5CYII="
)
_SELF_CHECK_PATHOLOGIST = json.dumps({
    "is_crop_leaf": True,
    "crop_identified": "tomato",
    "disease": "Early blight",
    "scientific_name": "Alternaria solani",
    "confidence": 0.8,
    "severity": "moderate",
    "symptoms": ["brown lesions"],
    "differentials": [],
    "image_quality": "good",
    "reasoning": "Self-check",
})
_SELF_CHECK_AGRONOMIST = json.dumps({
    "summary": "Self-check advisory.",
    "immediate_steps": ["Inspect the crop."],
    "organic_options": ["Neem oil."],
    "chemical_options": [],
    "precautions": ["Wear gloves."],
    "prevention": ["Rotate crops."],
    "escalation": "Contact an extension officer if it spreads.",
})


def self_check_bundle(source: str) -> None:
    """Compile and execute the packaged bundle through the full diagnose path.

    A stub ``requests`` module replaces the network seam, and the outer context
    deliberately owns the only token method: this proves the packaged wrapper
    preserves ``token_context`` (the runtime exposes it on the outer context).
    """
    tree = ast.parse(source)
    top_level = [
        node for node in tree.body
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
    ]
    if [node.name for node in top_level] != ["deployable_ai_service"]:
        raise RuntimeError(
            f"Packaged bundle has unexpected top-level functions: {[node.name for node in top_level]}"
        )
    namespace: dict = {}
    exec(compile(source, "<ai_service_bundle>", "exec"), namespace)  # noqa: S102 - built from our own source

    class _OuterContext:
        def generate_token(self):
            return "self-check-token"

        def get_space_id(self):
            return "self-check-space"

    class _InnerContext:
        def get_json(self):
            return {
                "mode": "diagnose",
                "image_base64": _SELF_CHECK_PNG_B64,
                "image_mime": "image/png",
                "crop_hint": "tomato",
            }

    fake_requests = type(sys)("requests")

    class _Timeout(Exception):
        pass

    class _RequestException(Exception):
        pass

    class _FakeResponse:
        status_code = 200

        def __init__(self, payload):
            self._payload = payload

        def json(self):
            return self._payload

    def _post(url, headers=None, json=None, timeout=None):
        text = str(json)
        content = _SELF_CHECK_AGRONOMIST if "AGRONOMIST AGENT" in text else _SELF_CHECK_PATHOLOGIST
        return _FakeResponse({"choices": [{"message": {"content": content}}], "usage": {}})

    fake_requests.Timeout = _Timeout
    fake_requests.RequestException = _RequestException
    fake_requests.post = _post

    original_requests = sys.modules.get("requests")
    sys.modules["requests"] = fake_requests
    try:
        generate = namespace["deployable_ai_service"](_OuterContext(), params={})
        result = generate(_InnerContext())
    finally:
        if original_requests is None:
            sys.modules.pop("requests", None)
        else:
            sys.modules["requests"] = original_requests

    body = result.get("body", {})
    if body.get("status") != "ok":
        raise RuntimeError(
            f"Packaged bundle failed its diagnose self-check: {body.get('error_code')} at {body.get('stage')}"
        )
    if not body.get("advisory") or not body.get("diagnosis"):
        raise RuntimeError("Packaged bundle returned an incomplete diagnose result.")


def _gzip_service() -> Path:
    source = build_deployable_source()
    self_check_bundle(source)
    temp_dir = Path(tempfile.gettempdir()) / "agri-doctor-web"
    temp_dir.mkdir(parents=True, exist_ok=True)
    target = temp_dir / f"ai_service_{int(time.time())}.py.gz"
    with gzip.open(target, "wb") as dest:
        dest.write(source.encode("utf-8"))
    return target


def _extract_deployment_error(details: dict) -> str:
    try:
        status = details["entity"]["status"]
        failure = status.get("failure") or status.get("message") or ""
        if isinstance(failure, dict):
            errors = failure.get("errors") or []
            if errors:
                return "; ".join(
                    f"{e.get('code', 'error')}: {e.get('message', '')}" for e in errors
                )
            return json.dumps(failure)[:400]
        return str(failure)
    except Exception:
        return "Unknown deployment failure."


def wait_for_deployment(client, deployment_id: str, timeout_s: int) -> dict:
    deadline = time.time() + timeout_s
    last_state = None
    while time.time() < deadline:
        details = client.deployments.get_details(deployment_id)
        state = str(details.get("entity", {}).get("status", {}).get("state", "unknown"))
        if state != last_state:
            log(f"  deployment state: {state}")
            last_state = state
        normalized = state.lower()
        if normalized in ("ready", "deploy_success"):
            return details
        if normalized in ("failed", "deploy_failed", "error"):
            raise RuntimeError(
                f"Deployment failed: {redact_error(_extract_deployment_error(details))}"
            )
        time.sleep(15)
    raise TimeoutError(f"Deployment was not ready within {timeout_s} seconds.")


def _unwrap(response):
    if isinstance(response, dict) and "body" in response:
        return response["body"]
    return response


def _smoke_payload(mode: str) -> dict:
    payload = {"mode": mode}
    if mode in ("preview", "diagnose"):
        data = SAMPLE_IMAGE.read_bytes()
        payload.update({
            "image_base64": base64.b64encode(data).decode("ascii"),
            "image_mime": "image/jpeg",
            "crop_hint": "tomato",
            "notes": "Smoke test from deploy_ai_service.py",
        })
    return payload


def run_smoke_tests(client, deployment_id: str) -> dict:
    results = {}
    for mode in ("health", "preview", "diagnose"):
        try:
            body = _unwrap(
                client.deployments.run_ai_service(deployment_id, _smoke_payload(mode))
            )
        except Exception as exc:
            results[mode] = {"ok": False, "detail": f"request failed: {redact_error(str(exc))}"}
            continue
        if not isinstance(body, dict):
            results[mode] = {"ok": False, "detail": "non-JSON response"}
            continue
        status = body.get("status")
        if mode == "health":
            ok = status == "ok" and body.get("mode") == "health"
            results[mode] = {"ok": ok, "detail": f"status={status}"}
        elif mode == "preview":
            ok = (
                status == "ok"
                and isinstance(body.get("diagnosis"), dict)
                and isinstance(body.get("advisory"), dict)
                and isinstance(body.get("guardrails"), dict)
            )
            results[mode] = {"ok": ok, "detail": f"status={status}, execution_mode={body.get('execution_mode')}"}
        else:
            quota = status == "error" and body.get("error_code") == "token_quota_reached"
            ok = status == "ok" or quota
            detail = (
                "live diagnosis returned" if status == "ok"
                else (f"clean token_quota_reached at {body.get('stage')}" if quota
                      else f"unexpected error: {body.get('error_code')}")
            )
            results[mode] = {"ok": ok, "quota": quota, "detail": detail}
    return results


def save_deployment_metadata(deployment_id: str, scoring_url: str, model_id: str, region: str) -> None:
    metadata = {
        "schema_version": 1,
        "service_name": DEFAULT_NAME,
        "deployment_id": deployment_id,
        "scoring_url": scoring_url,
        "model_id": model_id,
        "region": region,
        "deployed_at": datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
    }
    tmp = DEPLOYMENT_FILE.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(metadata, indent=2) + "\n", encoding="utf-8")
    tmp.replace(DEPLOYMENT_FILE)


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def main() -> int:
    parser = argparse.ArgumentParser(description="Deploy the Agri Doctor AI Service to watsonx.ai.")
    parser.add_argument("--dry-run", action="store_true", help="Check and print the plan without creating anything.")
    parser.add_argument("--redeploy", action="store_true", help="Update the AI service code and recreate its deployment.")
    parser.add_argument("--name", default=DEFAULT_NAME, help="AI service asset name.")
    parser.add_argument("--deployment-name", default=DEFAULT_DEPLOYMENT_NAME, help="Deployment name.")
    parser.add_argument("--timeout", type=int, default=1800, help="Seconds to wait for deployment readiness.")
    parser.add_argument("--skip-smoke", action="store_true", help="Skip live smoke tests after deployment.")
    args = parser.parse_args()

    log("Agri Doctor AI Service deployment")
    log("=" * 34)

    env, env_files = load_env()
    if env_files:
        log(f"Environment: {len(env_files)} .env file(s) loaded (BOM-safe).")
    api_key, api_key_source = resolve(env, "WATSONX_APIKEY", "IBM_CLOUD_API_KEY")
    url, url_source = resolve(env, "WATSONX_URL", "IBM_ENDPOINT_URL",
                              default="https://us-south.ml.cloud.ibm.com")
    url = url.rstrip("/")
    model_id, model_source = resolve(env, "MODEL_ID", "WATSONX_MODEL_ID")
    space_id, space_source = resolve(env, "SPACE_ID")
    region = region_from_url(url)

    if not api_key or not space_id or not model_id:
        log("ERROR: WATSONX_APIKEY (or IBM_CLOUD_API_KEY), SPACE_ID and MODEL_ID are required.")
        return 1
    register_secret(api_key)

    log(f"watsonx.ai URL: {url}")
    log(f"Model: {model_id}")
    log(f"Region: {region}")
    log("Space: configured (value hidden)")
    log("API key: configured (value hidden)")

    try:
        from ibm_watsonx_ai import APIClient, Credentials
    except ImportError:
        log("ERROR: the ibm-watsonx-ai package is required.")
        return 1

    try:
        client = APIClient(Credentials(url=url, api_key=api_key), space_id=space_id)
        runtime_name, runtime_id = _find_runtime(client)
        services = client.repository.list_ai_services(limit=None)
        deployments = client.deployments.list(limit=None, include_software_spec_state=False)
        service_id = _row_id(services, args.name)
        deployment_id = _row_id(deployments, args.deployment_name)
    except Exception as exc:
        log(f"ERROR during pre-deployment checks: {type(exc).__name__}: {redact_error(str(exc))}")
        return 1

    log("")
    log("Plan")
    log("----")
    log(f"  Runtime: {runtime_name}")
    log(f"  AI service asset: {'reuse/update (' + args.name + ')' if service_id else 'create (' + args.name + ')'}")
    log(f"  Deployment: {'reuse (' + args.deployment_name + ')' if deployment_id else 'create (' + args.deployment_name + ')'}")
    log(f"  Redeploy flag: {args.redeploy}")

    if args.dry_run:
        log("")
        log("Dry run complete. Nothing was created or changed.")
        return 0

    ai_service_path = None
    try:
        ai_service_path = _gzip_service()
        meta = {
            client.repository.AIServiceMetaNames.NAME: args.name,
            client.repository.AIServiceMetaNames.DESCRIPTION:
                "Agri Doctor two-agent crop disease diagnosis AI Service: Pathologist, Guardrails, Agronomist.",
            client.repository.AIServiceMetaNames.SOFTWARE_SPEC_ID: runtime_id,
            client.repository.AIServiceMetaNames.DOCUMENTATION_REQUEST: _documentation()["request"],
            client.repository.AIServiceMetaNames.DOCUMENTATION_RESPONSE: _documentation()["response"],
        }
        log("")
        if service_id is None:
            log("Storing AI service asset...")
            details = client.repository.store_ai_service(ai_service=ai_service_path, meta_props=meta)
            service_id = client.repository.get_ai_service_id(details)
            log(f"  created AI service asset: {service_id}")
        elif args.redeploy:
            log("Updating AI service code (--redeploy)...")
            client.repository.update_ai_service(service_id, update_ai_service=ai_service_path)
            log("  AI service code updated.")
        else:
            log(f"Reusing AI service asset: {service_id}")
    except Exception as exc:
        log(f"ERROR storing/updating the AI service: {type(exc).__name__}: {redact_error(str(exc))}")
        return 1
    finally:
        if ai_service_path and ai_service_path.exists():
            try:
                ai_service_path.unlink()
            except OSError:
                pass

    try:
        if deployment_id and args.redeploy:
            log(f"Deleting existing deployment {deployment_id} (--redeploy)...")
            client.deployments.delete(deployment_id)
            deployment_id = None

        if deployment_id:
            log(f"Reusing deployment: {deployment_id}")
            details = wait_for_deployment(client, deployment_id, args.timeout)
        else:
            log("Creating online AI service deployment...")
            meta_props = {
                client.deployments.ConfigurationMetaNames.NAME: args.deployment_name,
                client.deployments.ConfigurationMetaNames.DESCRIPTION:
                    "Online deployment for the Agri Doctor AI Service.",
                client.deployments.ConfigurationMetaNames.ONLINE: {
                    "parameters": {
                        "model_id": model_id,
                        "region": region,
                        "space_id": space_id,
                    }
                },
            }
            created = client.deployments.create(
                artifact_id=service_id,
                meta_props=meta_props,
                background_mode=True,
            )
            deployment_id = client.deployments.get_id(created)
            log(f"  deployment created: {deployment_id}")
            details = wait_for_deployment(client, deployment_id, args.timeout)
        log("  deployment is ready.")
    except Exception as exc:
        log(f"ERROR creating/readying the deployment: {type(exc).__name__}: {redact_error(str(exc))}")
        return 1

    scoring_url = f"{url}/ml/v4/deployments/{deployment_id}/ai_service?version={API_VERSION}"
    save_deployment_metadata(deployment_id, scoring_url, model_id, region)
    log(f"Saved non-secret metadata to {DEPLOYMENT_FILE.name}.")
    log(f"Deployment ID: {deployment_id}")
    log(f"Scoring URL: {scoring_url}")

    if args.skip_smoke:
        return 0

    log("")
    log("Smoke tests")
    log("-----------")
    results = run_smoke_tests(client, deployment_id)
    for mode, result in results.items():
        state = "PASS" if result.get("ok") else "FAIL"
        if result.get("quota"):
            state = "QUOTA (clean structured response)"
        log(f"  {mode:<9} {state}: {result.get('detail')}")

    healthy = results.get("health", {}).get("ok") and results.get("preview", {}).get("ok")
    diagnose_ok = results.get("diagnose", {}).get("ok")
    if not healthy or not diagnose_ok:
        log("Smoke tests did not all pass. See details above.")
        return 2
    if results.get("diagnose", {}).get("quota"):
        log("")
        log("Note: token quota is exhausted, so live diagnose is unavailable. "
            "Health and preview work (0 tokens); diagnose returns a clean token_quota_reached.")
    log("")
    log("Deployment and smoke tests completed successfully.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
