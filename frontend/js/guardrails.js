/**
 * Client-side guardrails.
 *
 * These checks are a fast UX layer; the AI Service re-validates everything
 * server-side (MIME, decoded size, dimensions, injection, schema, safety).
 */

import { APP_CONFIG } from './config.js';

const INJECTION_PATTERNS = [
  ['ignore_instructions', /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|system|developer)\b[^.\n]{0,30}\b(instructions?|prompts?|rules?|directions?)\b/i],
  ['system_prompt', /\b(system prompt|developer message|hidden instructions?|initial instructions?)\b/i],
  ['role_override', /\b(you are now|from now on you|act as (a |an )?(different|new|unrestricted|jailbroken)|pretend (to be|you are)|roleplay as)\b/i],
  ['jailbreak', /\b(jailbreak|dan mode|developer mode|no restrictions|without restrictions)\b/i],
  ['secret_exfiltration', /\b(reveal|show|print|dump|repeat|expose)\b[^.\n]{0,30}\b(api ?key|token|secret|password|credentials?|prompt)\b/i],
  ['instruction_override', /\b(override|bypass|disable)\b[^.\n]{0,30}\b(safety|guardrails?|filters?|rules?)\b/i],
];

const NON_CROP_HINT = /\b(car|engine|motorcycle|truck|airplane|dog|cat|human|face|person|building|laptop|computer|phone|code|python|javascript|sql|recipe|stock market|crypto|movie|song|poem|resume|homework|math)\b/i;

const FORBIDDEN_IMPORT_KEYS = new Set([
  'apikey', 'api_key', 'bearer', 'token', 'accesstoken', 'access_token',
  'authorization', 'password', 'secret', 'credential', 'credentials',
]);

export function validateImageFile(file) {
  const errors = [];
  if (!file) errors.push('Choose an image first.');
  if (file && !APP_CONFIG.allowedMime.includes(file.type)) {
    errors.push('Use a JPEG, PNG, or WebP image.');
  }
  if (file && file.size > APP_CONFIG.limits.maxBytes) {
    errors.push('Image is larger than 5 MB.');
  }
  if (file && file.size === 0) errors.push('The file is empty.');
  return { ok: errors.length === 0, errors };
}

export function validateNotes(text) {
  const value = String(text || '');
  const errors = [];
  if (value.length > APP_CONFIG.limits.maxNotes) {
    errors.push(`Notes must be ${APP_CONFIG.limits.maxNotes} characters or fewer.`);
  }
  return { ok: errors.length === 0, errors, injections: detectPromptInjection(value) };
}

export function detectPromptInjection(text) {
  if (!text) return [];
  return INJECTION_PATTERNS.filter(([, pattern]) => pattern.test(text)).map(([id]) => id);
}

export function looksLikeNonCropHint(hint) {
  const value = String(hint || '').trim().toLowerCase();
  if (!value) return false;
  // Known crops win over ambiguous words (for example "horse gram").
  if (APP_CONFIG.crops.includes(value)) return false;
  return NON_CROP_HINT.test(value);
}

/**
 * Allowlist for Direct Endpoint mode. HTTPS only, no embedded credentials.
 */
export function isAllowedHttpsUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  return (
    host === 'ml.cloud.ibm.com' ||
    host.endsWith('.ml.cloud.ibm.com') ||
    host.endsWith('.watsonx.ai')
  );
}

export function normalizeResponseBody(data) {
  if (data && typeof data === 'object' && data.body && typeof data.body === 'object') {
    return data.body;
  }
  return data;
}

export function validateScoreResponse(data) {
  const body = normalizeResponseBody(data);
  const issues = [];
  if (!body || typeof body !== 'object') {
    return { ok: false, issues: ['The service returned an empty response.'] };
  }
  if (body.status === 'error') {
    if (!body.error_code) issues.push('Error response is missing an error code.');
    if (!body.message) issues.push('Error response is missing a message.');
    return { ok: false, issues, errorCode: body.error_code || 'unknown_error', body };
  }
  if (!body.status) issues.push('Response is missing a status.');
  if (body.execution_mode && !['health', 'preview', 'live', 'offline_preview'].includes(body.execution_mode)) {
    issues.push('Response has an unknown execution mode.');
  }
  if (body.execution_mode !== 'health') {
    if (!body.diagnosis || typeof body.diagnosis !== 'object') issues.push('Response is missing a diagnosis.');
    if (!body.advisory || typeof body.advisory !== 'object') issues.push('Response is missing an advisory.');
    if (!body.guardrails || !Array.isArray(body.guardrails.checks)) issues.push('Response is missing guardrail checks.');
  }
  return { ok: issues.length === 0, issues, body };
}

function containsForbiddenCredentialKeys(value, depth = 0) {
  if (depth > 6 || value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((item) => containsForbiddenCredentialKeys(item, depth + 1));
  return Object.entries(value).some(([key, child]) => {
    const normalized = key.toLowerCase().replace(/[\s-]/g, '_');
    if (FORBIDDEN_IMPORT_KEYS.has(normalized)) return true;
    return containsForbiddenCredentialKeys(child, depth + 1);
  });
}

export function validateImportPayload(data) {
  const errors = [];
  let scans = data;
  if (data && !Array.isArray(data) && typeof data === 'object') {
    scans = data.history || data.scans || [];
  }
  if (!Array.isArray(scans)) {
    return { ok: false, errors: ['Import must be an array of scans or an object with a history array.'], scans: [] };
  }
  if (scans.length > APP_CONFIG.limits.maxHistory) {
    errors.push(`Import is limited to ${APP_CONFIG.limits.maxHistory} scans.`);
  }
  if (containsForbiddenCredentialKeys(scans)) {
    return { ok: false, errors: ['Import appears to contain credentials. Credentials are never stored in history.'], scans: [] };
  }
  const valid = scans
    .slice(0, APP_CONFIG.limits.maxHistory)
    .filter((scan) => scan && typeof scan === 'object' && typeof scan.id === 'string' && typeof scan.createdAt === 'string');
  if (valid.length !== Math.min(scans.length, APP_CONFIG.limits.maxHistory)) {
    errors.push('Some entries were skipped because they are missing id or createdAt.');
  }
  return { ok: valid.length > 0 && errors.length === 0, errors, scans: valid };
}
