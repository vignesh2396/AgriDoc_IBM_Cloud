#!/usr/bin/env python3
"""Local web app + zero-CORS runner for Agri Doctor.

Serves the vanilla frontend from ./frontend and exposes same-origin
``GET /api/health`` and ``POST /api/score`` endpoints. The proxy exchanges
WATSONX_APIKEY for a short-lived IAM token server-side (cached), then forwards
scoring calls to WATSONX_DEPLOYMENT_ID. The API key never reaches the browser.

Standard library only (urllib/http.server); an optional certifi CA bundle is
used when present to avoid Windows TLS trust issues.

Usage:
    python agri-doctor-web/scripts/serve_local.py
    python agri-doctor-web/scripts/serve_local.py --port 8080
"""

from __future__ import annotations

import argparse
import json
import mimetypes
import re
import ssl
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]  # agri-doctor-web/
FRONTEND = ROOT / "frontend"
DEPLOYMENT_FILE = ROOT / "deployment.json"
IAM_URL = "https://iam.cloud.ibm.com/identity/token"
API_VERSION = "2024-05-31"
MAX_BODY_BYTES = 8 * 1024 * 1024
ALLOWED_MODES = {"health", "preview", "diagnose"}

CSP = (
    "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; "
    "form-action 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' https:; "
    "font-src 'self'; worker-src 'none'"
)

CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
}


# ---------------------------------------------------------------------------
# Configuration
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


def load_env() -> dict:
    merged = {}
    for path in reversed(find_env_files()):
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
    return merged


def resolve(env: dict, *names: str, default: str = "") -> str:
    for name in names:
        if env.get(name):
            return env[name]
    return default


def region_from_url(url: str) -> str:
    match = re.search(r"https?://([a-z]{2}-[a-z]+)\.ml\.", url)
    return match.group(1) if match else "us-south"


LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1", "[::1]"}


def host_name(header_value: str) -> str:
    value = (header_value or "").strip().lower()
    if value.startswith("["):
        return value.split("]", 1)[0] + "]"
    return value.split(":", 1)[0]


def is_loopback_host(header_value: str) -> bool:
    """Reject DNS-rebinding Host headers on the credential-holding proxy."""
    return host_name(header_value) in LOOPBACK_HOSTS


def is_allowed_origin(origin: str, port: int) -> bool:
    if not origin:
        return True  # non-browser clients and same-origin navigation
    allowed = {
        f"http://127.0.0.1:{port}",
        f"http://localhost:{port}",
        f"http://[::1]:{port}",
    }
    return origin.rstrip("/").lower() in allowed


def resolve_static_path(path: str, frontend_root: Path = FRONTEND) -> Path | None:
    """Resolve a URL path inside the frontend root, or None if unsafe/missing."""
    decoded = urllib.parse.unquote(path)
    if "\x00" in decoded:
        return None
    if decoded in ("", "/"):
        decoded = "/index.html"
    try:
        root = frontend_root.resolve()
        candidate = (frontend_root / decoded.lstrip("/")).resolve()
        if candidate != root and root not in candidate.parents:
            return None
        if candidate.is_dir():
            candidate = candidate / "index.html"
        return candidate if candidate.is_file() else None
    except (ValueError, OSError):
        return None


class Settings:
    def __init__(self, env: dict):
        self.watsonx_url = resolve(
            env, "WATSONX_URL", "IBM_ENDPOINT_URL", default="https://us-south.ml.cloud.ibm.com"
        ).rstrip("/")
        self.api_key = resolve(env, "WATSONX_APIKEY", "IBM_CLOUD_API_KEY")
        self.model_id = resolve(env, "MODEL_ID", "WATSONX_MODEL_ID")
        self.space_id = resolve(env, "SPACE_ID")
        self.project_id = resolve(env, "PROJECT_ID", "IBM_PROJECT_ID")
        self.region = region_from_url(self.watsonx_url)
        self.deployment_id = resolve(env, "WATSONX_DEPLOYMENT_ID")
        self.scoring_url = ""
        self.deployment_source = "none"

        metadata = {}
        if DEPLOYMENT_FILE.is_file():
            try:
                metadata = json.loads(DEPLOYMENT_FILE.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                metadata = {}
        if metadata:
            self.deployment_source = "deployment.json"
            self.deployment_id = self.deployment_id or str(metadata.get("deployment_id") or "")
            self.scoring_url = str(metadata.get("scoring_url") or "")
            self.model_id = self.model_id or str(metadata.get("model_id") or "")
            self.region = str(metadata.get("region") or self.region)
        if self.deployment_id and not self.scoring_url:
            self.scoring_url = (
                f"{self.watsonx_url}/ml/v4/deployments/"
                f"{urllib.parse.quote(self.deployment_id)}/ai_service?version={API_VERSION}"
            )
        self.model_id = self.model_id or "mistralai/mistral-small-3-1-24b-instruct-2503"

    def public_summary(self) -> dict:
        return {
            "deployment": {
                "id": self.deployment_id or None,
                "source": self.deployment_source,
                "model_id": self.model_id,
                "region": self.region,
                "scoring_url_configured": bool(self.scoring_url),
            },
            "credentials": {
                "api_key_configured": bool(self.api_key),
                "space_configured": bool(self.space_id),
                "project_configured": bool(self.project_id),
            },
        }


# ---------------------------------------------------------------------------
# IAM token cache + upstream calls
# ---------------------------------------------------------------------------

class ProxyError(Exception):
    def __init__(self, code: str, message: str, status: int = 502):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status


def _ssl_context() -> ssl.SSLContext | None:
    try:
        return ssl.create_default_context()
    except Exception:
        return None


def _urlopen(request: urllib.request.Request, timeout: int):
    context = _ssl_context()
    if context is not None:
        try:
            return urllib.request.urlopen(request, timeout=timeout, context=context)
        except ssl.SSLCertVerificationError:
            try:
                import certifi  # optional; ships with requests
                context = ssl.create_default_context(cafile=certifi.where())
                return urllib.request.urlopen(request, timeout=timeout, context=context)
            except Exception:
                raise
    return urllib.request.urlopen(request, timeout=timeout)


class IAMTokenCache:
    def __init__(self):
        self._lock = threading.Lock()
        self._token = ""
        self._expires_at = 0.0

    def get(self, api_key: str) -> str:
        with self._lock:
            if self._token and time.time() < self._expires_at - 60:
                return self._token
            data = urllib.parse.urlencode({
                "grant_type": "urn:ibm:params:oauth:grant-type:apikey",
                "apikey": api_key,
            }).encode("utf-8")
            request = urllib.request.Request(
                IAM_URL, data=data, method="POST",
                headers={
                    "Content-Type": "application/x-www-form-urlencoded",
                    "Accept": "application/json",
                },
            )
            try:
                with _urlopen(request, 30) as response:
                    body = json.loads(response.read().decode("utf-8"))
            except urllib.error.HTTPError as exc:
                raise ProxyError(
                    "iam_auth_failed",
                    f"IAM token exchange failed (HTTP {exc.code}). Check WATSONX_APIKEY.",
                    502,
                ) from exc
            except (urllib.error.URLError, TimeoutError, ValueError) as exc:
                raise ProxyError("iam_unreachable", "Could not reach the IAM token service.", 502) from exc
            token = body.get("access_token")
            if not token:
                raise ProxyError("iam_auth_failed", "IAM did not return an access token.", 502)
            self._token = token
            self._expires_at = time.time() + float(body.get("expires_in") or 3600)
            return token

    def clear(self):
        with self._lock:
            self._token = ""
            self._expires_at = 0.0


def call_ai_service(settings: Settings, cache: IAMTokenCache, payload: dict) -> tuple[int, dict]:
    if not settings.api_key:
        raise ProxyError("missing_api_key", "WATSONX_APIKEY is not configured in .env.", 503)
    if not settings.scoring_url:
        raise ProxyError(
            "missing_deployment",
            "No deployment is configured. Run deploy_ai_service.py or set WATSONX_DEPLOYMENT_ID.",
            503,
        )
    token = cache.get(settings.api_key)
    request = urllib.request.Request(
        settings.scoring_url,
        data=json.dumps(payload).encode("utf-8"),
        method="POST",
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
    )
    try:
        with _urlopen(request, 180) as response:
            return response.status, json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", "replace")
        try:
            body = json.loads(raw)
        except ValueError:
            body = {"errors": [{"code": "upstream_error", "message": "The AI service returned an error."}]}
        return exc.code, body
    except (urllib.error.URLError, TimeoutError) as exc:
        raise ProxyError("upstream_unreachable", "Could not reach the AI service endpoint.", 502) from exc
    except ValueError as exc:
        raise ProxyError("invalid_upstream_response", "The AI service returned invalid JSON.", 502) from exc


# ---------------------------------------------------------------------------
# HTTP handler
# ---------------------------------------------------------------------------

class Handler(BaseHTTPRequestHandler):
    server_version = "AgriDoctorLocal/1.0"
    sys_version = ""

    # -- helpers ------------------------------------------------------
    @property
    def settings(self) -> Settings:
        return self.server.settings

    @property
    def token_cache(self) -> IAMTokenCache:
        return self.server.token_cache

    def log_message(self, fmt, *args):
        # Never log query strings, headers, or bodies.
        path = urllib.parse.urlsplit(self.path).path
        sys.stderr.write(f"[serve_local] {self.command} {path} -> {args[1] if len(args) > 1 else ''}\n")

    def _send(self, status: int, body: bytes, content_type: str, extra: dict | None = None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def send_json(self, status: int, value: dict):
        body = json.dumps(value, indent=2).encode("utf-8")
        self._send(status, body, "application/json; charset=utf-8", {"Cache-Control": "no-store"})

    def api_request_allowed(self) -> bool:
        """Block cross-site and DNS-rebinding requests to the proxy API."""
        if not is_loopback_host(self.headers.get("Host", "")):
            self.send_json(403, {
                "status": "error", "error_code": "forbidden_host",
                "message": "The local proxy API is available only through a loopback host.",
            })
            return False
        origin = self.headers.get("Origin", "")
        if not is_allowed_origin(origin, self.server.server_address[1]):
            self.send_json(403, {
                "status": "error", "error_code": "forbidden_origin",
                "message": "Cross-origin requests to the local proxy are not allowed.",
            })
            return False
        return True

    def read_json_body(self) -> dict:
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0:
            raise ProxyError("empty_body", "Request body is empty.", 400)
        if length > MAX_BODY_BYTES:
            raise ProxyError("payload_too_large", "Request body is too large.", 413)
        raw = self.rfile.read(length)
        try:
            value = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError) as exc:
            raise ProxyError("invalid_json", "Request body must be valid JSON.", 400) from exc
        if not isinstance(value, dict):
            raise ProxyError("invalid_json", "Request body must be a JSON object.", 400)
        return value

    # -- routes -------------------------------------------------------
    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        if path.startswith("/api/") and not self.api_request_allowed():
            return
        if path == "/api/health":
            summary = self.settings.public_summary()
            self.send_json(200, {
                "status": "ok",
                "service": "agri-doctor-local-proxy",
                "version": "1.0.0",
                "time": datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
                "proxy": {"bind": self.server.server_address[0], "port": self.server.server_address[1]},
                **summary,
                "modes": ["health", "preview", "diagnose"],
            })
            return
        if path.startswith("/api/"):
            self.send_json(404, {"status": "error", "error_code": "not_found", "message": "Unknown API route."})
            return
        self.serve_static(path)

    def do_HEAD(self):
        self.do_GET()

    def do_OPTIONS(self):
        path = urllib.parse.urlsplit(self.path).path
        if path.startswith("/api/"):
            if not self.api_request_allowed():
                return
            self.send_response(204)
            self.send_header("Allow", "GET, POST, OPTIONS")
            self.send_header("Content-Length", "0")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            return
        self.send_error(404)

    def do_POST(self):
        path = urllib.parse.urlsplit(self.path).path
        if path != "/api/score":
            self.send_json(404, {"status": "error", "error_code": "not_found", "message": "Unknown API route."})
            return
        if not self.api_request_allowed():
            return
        content_type = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        if content_type != "application/json":
            self.send_json(415, {
                "status": "error", "error_code": "unsupported_media_type",
                "message": "Content-Type must be application/json.",
            })
            return
        try:
            payload = self.read_json_body()
            mode = str(payload.get("mode") or "").strip().lower()
            if mode not in ALLOWED_MODES:
                raise ProxyError("invalid_mode", "mode must be health, preview, or diagnose.", 400)
            payload["mode"] = mode
            for key, limit in (("notes", 2000), ("crop_hint", 200)):
                if payload.get(key) is not None and not isinstance(payload.get(key), str):
                    raise ProxyError("invalid_payload", f"{key} must be a string.", 400)
                if isinstance(payload.get(key), str) and len(payload[key]) > limit:
                    raise ProxyError("invalid_payload", f"{key} is too long.", 400)
            if mode != "health" and not payload.get("image_base64"):
                raise ProxyError("missing_image", "An image is required for this mode.", 400)
            status, body = call_ai_service(self.settings, self.token_cache, payload)
            self.send_json(status, body)
        except ProxyError as exc:
            self.send_json(exc.status, {"status": "error", "error_code": exc.code, "message": exc.message})

    # -- static files -------------------------------------------------
    def serve_static(self, path: str):
        candidate = resolve_static_path(path)
        if candidate is None:
            self._send(404, b"Not found", "text/plain; charset=utf-8")
            return
        suffix = candidate.suffix.lower()
        content_type = CONTENT_TYPES.get(suffix) or mimetypes.guess_type(candidate.name)[0] or "application/octet-stream"
        try:
            body = candidate.read_bytes()
        except OSError:
            self._send(500, b"Could not read file", "text/plain; charset=utf-8")
            return
        cache = "no-cache" if suffix in (".html", ".js", ".css", ".json") else "public, max-age=3600"
        self._send(200, body, content_type, {
            "Content-Security-Policy": CSP,
            "Cache-Control": cache,
        })


class AgriServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address, handler, settings: Settings):
        super().__init__(address, handler)
        self.settings = settings
        self.token_cache = IAMTokenCache()


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def main() -> int:
    parser = argparse.ArgumentParser(description="Serve Agri Doctor locally with a same-origin scoring proxy.")
    parser.add_argument("--bind", default="127.0.0.1", help="Bind address (default: loopback for camera access).")
    parser.add_argument("--port", type=int, default=8000, help="Port (default: 8000).")
    parser.add_argument("--allow-remote", action="store_true", help="Allow binding to a non-loopback address (not recommended).")
    args = parser.parse_args()

    if args.bind not in ("127.0.0.1", "localhost", "::1") and not args.allow_remote:
        print("Refusing to bind to a non-loopback address without --allow-remote.", file=sys.stderr)
        return 2

    settings = Settings(load_env())
    try:
        server = AgriServer((args.bind, args.port), Handler, settings)
    except OSError as exc:
        print(f"Could not start on {args.bind}:{args.port}: {exc}", file=sys.stderr)
        return 7

    host = "127.0.0.1" if args.bind in ("0.0.0.0", "::") else args.bind
    print("Agri Doctor local web app")
    print(f"  Open:      http://{host}:{args.port}")
    print(f"  Frontend:  {FRONTEND}")
    print(f"  API key:   {'configured (hidden)' if settings.api_key else 'MISSING'}")
    print(f"  Deployment:{' configured' if settings.deployment_id else ' not configured (deploy first)'}")
    print(f"  Model:     {settings.model_id}")
    print(f"  Region:    {settings.region}")
    print("  Camera:    available because the app is served on loopback (secure context).")
    print("Press Ctrl+C to stop.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping...")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
