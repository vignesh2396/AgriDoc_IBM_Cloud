/**
 * API client.
 *
 * Default: same-origin local proxy (/api/score, /api/health) so the API key
 * never reaches the browser. Optional: Direct Endpoint with an in-memory /
 * sessionStorage bearer token (subject to the endpoint's CORS behavior).
 */

import { APP_CONFIG } from './config.js';
import { sessionCredentials } from './storage.js';
import { isAllowedHttpsUrl, normalizeResponseBody } from './guardrails.js';

export class ApiError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.details = details;
  }
}

const QUOTA_MESSAGE =
  'Token quota reached on this watsonx.ai plan. Live diagnosis is unavailable until the quota resets or a paid plan is enabled. Server Preview still works with 0 tokens.';

function friendlyForCode(code, fallback) {
  const messages = {
    token_quota_reached: QUOTA_MESSAGE,
    auth_failed: 'Authentication failed. Check the deployment credentials or bearer token.',
    forbidden: 'The request was refused (403). The token may lack access to this deployment.',
    rate_limited: 'The model is rate limited. Wait a moment and retry.',
    model_unavailable: 'The configured model is not available in this region.',
    model_timeout: 'The model took too long to respond. Try a smaller image.',
    network_or_cors: 'The request failed before a response arrived. In Direct mode this is usually CORS.',
    missing_bearer: 'Paste an IAM bearer token in Config before using Direct Endpoint mode.',
    invalid_endpoint: 'The Direct endpoint must be an HTTPS watsonx.ai URL without embedded credentials.',
    invalid_deployment: 'Enter a valid deployment ID.',
    timeout: 'The request timed out. Check the local service and retry.',
    proxy_unreachable: 'The local proxy is not reachable. Start it with: python agri-doctor-web/scripts/serve_local.py',
  };
  return messages[code] || fallback || 'The request failed.';
}

export function classifyUpstream(httpStatus, data) {
  const body = normalizeResponseBody(data);
  const upstreamCode =
    (body && body.error_code) ||
    (body && Array.isArray(body.errors) && body.errors[0] && body.errors[0].code) ||
    '';
  if (upstreamCode === 'token_quota_reached') {
    return { code: 'token_quota_reached', message: QUOTA_MESSAGE };
  }
  // Transport status wins over an unrecognized upstream code so a 401 never
  // degrades into a generic "request failed" message.
  if (httpStatus === 401) return { code: 'auth_failed', message: friendlyForCode('auth_failed') };
  if (httpStatus === 403) return { code: 'forbidden', message: friendlyForCode('forbidden') };
  if (httpStatus === 429) return { code: 'rate_limited', message: friendlyForCode('rate_limited') };
  if (upstreamCode) {
    return { code: upstreamCode, message: friendlyForCode(upstreamCode, body.message) };
  }
  if (httpStatus >= 500) {
    return { code: 'upstream_error', message: 'The AI service returned a server error. Check the deployment logs.' };
  }
  if (httpStatus >= 400) {
    return { code: 'request_failed', message: `The request was rejected (HTTP ${httpStatus}).` };
  }
  return { code: '', message: '' };
}

async function parseResponseBody(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 1000) };
  }
}

async function request(url, options = {}, timeoutMs = APP_CONFIG.limits.requestTimeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  let data;
  try {
    response = await fetch(url, {
      ...options,
      signal: controller.signal,
      credentials: 'same-origin',
      cache: 'no-store',
    });
    // Keep the timeout armed while the body streams in, not just for headers.
    data = await parseResponseBody(response);
  } catch (error) {
    const aborted = error && error.name === 'AbortError';
    return {
      ok: false,
      httpStatus: null,
      code: aborted ? 'timeout' : 'network_or_cors',
      message: friendlyForCode(aborted ? 'timeout' : 'network_or_cors'),
      body: null,
    };
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    const classified = classifyUpstream(response.status, data);
    return {
      ok: false,
      httpStatus: response.status,
      code: classified.code || 'request_failed',
      message: classified.message,
      body: normalizeResponseBody(data),
    };
  }

  const body = normalizeResponseBody(data);
  if (body && typeof body === 'object' && body.error_code) {
    const classified = classifyUpstream(response.status, data);
    return {
      ok: false,
      httpStatus: response.status,
      code: classified.code || body.error_code,
      message: classified.message || body.message,
      body,
    };
  }
  return { ok: true, httpStatus: response.status, code: null, message: null, body };
}

export async function fetchHealth() {
  return request(APP_CONFIG.proxy.health, { method: 'GET' }, 15000);
}

export function buildDirectUrl(baseUrl, deploymentId) {
  if (!isAllowedHttpsUrl(baseUrl)) {
    throw new ApiError('invalid_endpoint', friendlyForCode('invalid_endpoint'));
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(String(deploymentId || ''))) {
    throw new ApiError('invalid_deployment', friendlyForCode('invalid_deployment'));
  }
  const base = baseUrl.replace(/\/+$/, '');
  return `${base}/ml/v4/deployments/${encodeURIComponent(deploymentId)}/ai_service?version=${APP_CONFIG.apiVersion}`;
}

export async function scoreRequest(payload) {
  const authMode = sessionCredentials.getAuthMode();
  if (authMode === 'direct') {
    const { baseUrl, deploymentId } = sessionCredentials.getDirect();
    const token = sessionCredentials.getBearer();
    if (!token) {
      return { ok: false, code: 'missing_bearer', message: friendlyForCode('missing_bearer'), body: null, httpStatus: null };
    }
    let url;
    try {
      url = buildDirectUrl(baseUrl, deploymentId);
    } catch (error) {
      return { ok: false, code: error.code || 'invalid_endpoint', message: error.message, body: null, httpStatus: null };
    }
    return request(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }
  return request(APP_CONFIG.proxy.score, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/**
 * Informational CORS probe for Direct mode. A resolved fetch means the
 * browser accepted the response; a TypeError almost always means missing
 * Access-Control-Allow-Origin headers (watsonx endpoints do not send them).
 */
export async function checkDirectCors() {
  const { baseUrl, deploymentId } = sessionCredentials.getDirect();
  const results = [];
  const targets = [];
  if (baseUrl && deploymentId) {
    try {
      targets.push({ label: 'AI service endpoint', url: buildDirectUrl(baseUrl, deploymentId) });
    } catch (error) {
      results.push({ label: 'AI service endpoint', ok: false, detail: error.message });
    }
  }
  targets.push({ label: 'IAM token endpoint', url: 'https://iam.cloud.ibm.com/identity/token' });

  for (const target of targets) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(target.url, { method: 'OPTIONS', signal: controller.signal, cache: 'no-store' });
      results.push({
        label: target.label,
        ok: true,
        status: response.status,
        detail: 'The browser received a response. CORS headers may still be missing for POST.',
      });
    } catch (error) {
      results.push({
        label: target.label,
        ok: false,
        status: null,
        detail:
          error && error.name === 'AbortError'
            ? 'Timed out.'
            : 'Blocked by the browser (likely CORS). Use the Local Proxy mode instead.',
      });
    } finally {
      clearTimeout(timer);
    }
  }
  return results;
}

export { QUOTA_MESSAGE };
