# Agri Doctor Web

Two-agent AI crop-disease diagnosis with a **100% vanilla** frontend
(HTML5 + CSS3 + ES6 modules, no npm, no build step, no CDNs) and a Python
**AI Service** deployed to an IBM watsonx.ai Deployment Space.

The browser app runs locally. Only the AI Service runs in IBM Cloud, and the
default local proxy keeps the API key out of the browser.

```text
Browser (vanilla SPA)                Local proxy (Python stdlib)          IBM watsonx.ai
+----------------------+   same-   +---------------------------+  HTTPS  +--------------------------+
| index.html/styles/js |  origin   | serve_local.py            |         | AI Service deployment    |
| Canvas compression   |---------->| /api/score, /api/health   |-------->| Pathologist (vision)     |
| localStorage history |           | caches a short-lived IAM  |         |   -> guardrails          |
| offline heuristic    |           | token; API key stays here |         |   -> Agronomist (text)    |
+----------------------+           +---------------------------+         +--------------------------+
```

## Folder map

```text
agri-doctor-web/
├── frontend/               # vanilla SPA (served locally, no cloud hosting)
│   ├── index.html          # hash routes, strict CSP meta, inline SVG icons
│   ├── styles.css          # light/dark emerald botanical theme
│   ├── js/config.js        # non-secret defaults
│   ├── js/storage.js       # session credentials + localStorage history
│   ├── js/guardrails.js    # client-side validation
│   ├── js/media.js         # drag/drop, webcam, Canvas compression
│   ├── js/api.js           # proxy/direct calls + error classifier
│   ├── js/charts.js        # dependency-free Canvas charts
│   ├── js/app.js           # router, UI, offline preview, exports
│   └── assets/samples/     # bundled synthetic leaf images
├── backend/
│   ├── ai_service.py       # deployable generate(context) pipeline
│   └── deploy_ai_service.py# idempotent deploy + smoke tests
├── scripts/
│   ├── check_preflight.py  # read-only Step 0 checks
│   └── serve_local.py      # static server + same-origin scoring proxy
├── tests/test_backend.py   # unit tests (no credentials needed)
├── .env.example
├── .gitignore
└── README.md
```

## Quickstart

Requirements: Python 3.12 with `requests`, `python-dotenv`, `Pillow`,
`ibm-cloud-sdk-core`, and `ibm-watsonx-ai`. No `ibmcloud`, `docker`, or
`podman` CLI is needed.

1. **Configure credentials** in the repository-root `.env` (or
   `agri-doctor-web/.env`). See `.env.example`. Supported names and aliases:

   | Purpose | Primary | Aliases |
   |---|---|---|
   | API key | `WATSONX_APIKEY` | `IBM_CLOUD_API_KEY` |
   | Endpoint | `WATSONX_URL` | `IBM_ENDPOINT_URL` |
   | Model | `MODEL_ID` | `WATSONX_MODEL_ID` |
   | Project | `PROJECT_ID` | `IBM_PROJECT_ID` |
   | Space | `SPACE_ID` | - |
   | Deployment | `WATSONX_DEPLOYMENT_ID` | (written to `deployment.json`) |

   Files are read with `utf-8-sig`, so a UTF-8 BOM is harmless.

2. **Preflight (read-only)**

   ```bash
   python agri-doctor-web/scripts/check_preflight.py
   ```

   Checks env parsing, IAM exchange, space access, model `image_chat` support,
   Python 3.12 runtimes, live quota (1-token probe), and informational CORS.

3. **Deploy**

   ```bash
   python agri-doctor-web/backend/deploy_ai_service.py --dry-run   # plan only
   python agri-doctor-web/backend/deploy_ai_service.py             # create/reuse
   python agri-doctor-web/backend/deploy_ai_service.py --redeploy  # update + recreate
   ```

   The script stores the AI Service asset, creates an online deployment,
   waits until `ready`, writes **non-secret** metadata to `deployment.json`
   (`deployment_id`, `scoring_url`, model, region), and runs smoke tests for
   `health`, `preview`, and `diagnose`.

4. **Run the web app**

   ```bash
   python agri-doctor-web/scripts/serve_local.py
   # open http://127.0.0.1:8000
   ```

   Loopback is a secure context, so webcam access works. The proxy reads
   `deployment.json` automatically.

5. **Test**

   ```bash
   python agri-doctor-web/tests/test_backend.py
   python -m py_compile agri-doctor-web/backend/ai_service.py
   ```

## The two agents

1. **Pathologist (vision chat)** - inspects the leaf image and returns a
   structured report: disease, scientific name, confidence, severity,
   symptoms, differentials, crop identification, and reasoning.
2. **Server-side guardrails** - MIME/signature match, base64 decode, decoded
   size, dimensions, prompt-injection screen, crop-subject screen, model and
   region allowlists, output schema, advisory safety, and disclaimer.
3. **Agronomist (text chat)** - converts validated findings into immediate
   steps, organic and chemical options with precautions, prevention tips, and
   escalation guidance.

## Modes

| Mode | Tokens | What happens |
|---|---|---|
| `health` | 0 | Reports service status, model, region, timestamp. |
| `preview` | 0 | Runs real schema/image/guardrail validation, then returns clearly labeled simulated agent output. |
| `diagnose` | live | Runs Pathologist -> Guardrails -> Agronomist against the model. |

The frontend also has an **Offline Preview** mode: a local Canvas color/lesion
heuristic that never uploads the image. It is labeled as a heuristic, not an AI
diagnosis.

### AI Service payload

```json
{
  "mode": "diagnose",
  "image_base64": "<raw base64, no data: prefix>",
  "image_mime": "image/jpeg",
  "crop_hint": "tomato",
  "notes": "spreading brown spots after rain"
}
```

`input_data.values` envelopes and `input_data.fields`/`values` pairs are also
accepted. The response contains `status`, `execution_mode`, `diagnosis`,
`advisory`, `guardrails.checks`, `metrics`, and a `disclaimer`; failures add
`error_code`, `stage`, and `message`.

## Quota troubleshooting

If preflight or a live request reports `403 token_quota_reached`:

- The plan's token quota is exhausted. `health` and `preview` still work
  because they use 0 tokens.
- `diagnose` returns a clean structured `token_quota_reached` response (no
  crash, no fake output), and the UI offers a one-click Preview fallback.
- Wait for the quota to reset, or upgrade to a Pay-As-You-Go plan for live
  diagnosis. No redeploy is needed after the quota resets.

Other failures: `401` means the key/token is invalid; `404` means the model or
deployment does not exist; `429` means rate limiting. The Guardrails & Trace
tab shows the stage and error code.

## Static mode and Direct Endpoint mode

The frontend also works under a plain static server:

```bash
python -m http.server 8000 --directory agri-doctor-web/frontend
```

In that case `/api/health` and `/api/score` are unavailable, so the app shows
"Static mode: proxy offline". You can still use **Offline Preview** and the
**Direct Endpoint** mode in Config with a short-lived IAM bearer token.

Direct mode is subject to CORS. `iam.cloud.ibm.com` and
`*.ml.cloud.ibm.com` do **not** return `Access-Control-Allow-Origin`, and
`OPTIONS` may return `405`. The **Check Direct CORS** button demonstrates this
and explains why the local proxy is the recommended path. The proxy exists to
avoid both the missing CORS headers and putting the API key in the browser.

## Security notes

- **No secrets in the frontend.** `WATSONX_APIKEY`, bearer tokens, CRNs,
  account IDs, and space IDs are never written to `frontend/`, logs, or
  `deployment.json`.
- **Credentials in the browser:** bearer tokens (Direct mode only) live in
  `sessionStorage` with an in-memory fallback; never `localStorage`, cookies,
  URLs, or JS files. "Clear session credential" removes them.
- **Strict CSP** (`script-src 'self'`, no CDNs) and no inline scripts.
- **Local persistence:** scan history, guardrail summaries, and metrics are in
  `localStorage`, with JSON export/import and delete/clear-all controls.
  Imported files are rejected if they contain credential-like fields.
- **Proxy hardening:** `/api/*` accepts only loopback `Host` headers, same-origin
  (or non-browser) requests, and `application/json` POST bodies. This blocks
  cross-site requests and DNS rebinding while the proxy holds your API key.
- **Image handling:** the server checks the declared MIME against magic bytes,
  enforces a 5 MB decoded limit and dimension bounds, and never logs image data.
- **`.env` hygiene:** `agri-doctor-web/.gitignore` ignores `.env`. The
  repository root has no `.gitignore` yet, so before committing at the root,
  make sure root `.env` is ignored (it currently shows as untracked).

## Design notes

- Frontend: semantic landmarks, ARIA tabs/alerts, keyboard navigation, focus
  rings, skip link, mobile-first with 2-column desktop layouts, and a
  `prefers-color-scheme` theme with a persistent toggle.
- Charts: hand-drawn on Canvas with theme-aware CSS variables.
- Backend packaging: the tested library is flat, but the watsonx.ai runtime
  accepts exactly one deployable function per module. `deploy_ai_service.py`
  therefore nests all helpers inside a single top-level
  `deployable_ai_service` before upload and self-checks the generated bundle
  through a stubbed (no-network) `health` and `diagnose` path, including the
  outer-context token handoff.
- Privacy: no analytics, no telemetry, no external requests from the frontend
  except the configured AI endpoint in server/direct modes.

## Known limitations

- Live diagnosis requires available model quota (currently the blocker).
- The vision message format follows the watsonx.ai chat-completions shape
  (`image_url` with a data URI). If a future runtime changes the shape, only
  `build_pathologist_messages` needs updating.
- Direct browser mode depends on endpoint CORS behavior that IBM endpoints do
  not currently provide; use the local proxy.
- The bundled sample leaves are synthetic illustrations, not photographs.
