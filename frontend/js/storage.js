/**
 * Storage layer.
 *
 * - Credentials: sessionStorage only (with an in-memory fallback), never
 *   localStorage, cookies, URLs, or JS files.
 * - History/metrics/guardrails: localStorage, user-exportable and deletable.
 */

import { APP_CONFIG } from './config.js';

const KEYS = APP_CONFIG.storageKeys;
const memoryFallback = new Map();

function getStore(kind) {
  try {
    const store = kind === 'session' ? window.sessionStorage : window.localStorage;
    const probe = '__agri_probe__';
    store.setItem(probe, '1');
    store.removeItem(probe);
    return store;
  } catch {
    return null;
  }
}

function readRaw(kind, key) {
  const store = getStore(kind);
  if (!store) return memoryFallback.get(`${kind}:${key}`) ?? null;
  try {
    return store.getItem(key);
  } catch {
    return null;
  }
}

function writeRaw(kind, key, value) {
  const store = getStore(kind);
  if (!store) {
    memoryFallback.set(`${kind}:${key}`, value);
    return;
  }
  try {
    store.setItem(key, value);
  } catch {
    memoryFallback.set(`${kind}:${key}`, value);
  }
}

function removeRaw(kind, key) {
  const store = getStore(kind);
  if (store) {
    try {
      store.removeItem(key);
    } catch {
      /* ignore */
    }
  }
  memoryFallback.delete(`${kind}:${key}`);
}

function readJSON(kind, key, fallback) {
  const raw = readRaw(kind, key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJSON(kind, key, value) {
  writeRaw(kind, key, JSON.stringify(value));
}

/* ------------------------------------------------------------------ */
/* Session credentials (never localStorage)                            */
/* ------------------------------------------------------------------ */

export const sessionCredentials = {
  getBearer() {
    return readRaw('session', KEYS.bearer) || '';
  },
  setBearer(token) {
    if (!token) {
      removeRaw('session', KEYS.bearer);
      return;
    }
    writeRaw('session', KEYS.bearer, token);
  },
  clearBearer() {
    removeRaw('session', KEYS.bearer);
  },
  hasBearer() {
    return Boolean(this.getBearer());
  },

  getAuthMode() {
    const mode = readRaw('session', KEYS.authMode);
    return mode === 'direct' ? 'direct' : 'proxy';
  },
  setAuthMode(mode) {
    writeRaw('session', KEYS.authMode, mode === 'direct' ? 'direct' : 'proxy');
  },

  getDirect() {
    const value = readJSON('session', KEYS.direct, {});
    return {
      baseUrl: typeof value.baseUrl === 'string' ? value.baseUrl : '',
      deploymentId: typeof value.deploymentId === 'string' ? value.deploymentId : '',
    };
  },
  setDirect({ baseUrl, deploymentId }) {
    writeJSON('session', KEYS.direct, {
      baseUrl: baseUrl || '',
      deploymentId: deploymentId || '',
    });
  },
  clearAll() {
    removeRaw('session', KEYS.bearer);
    removeRaw('session', KEYS.direct);
    removeRaw('session', KEYS.authMode);
  },
};

/* ------------------------------------------------------------------ */
/* Theme (non-secret preference)                                       */
/* ------------------------------------------------------------------ */

export const themeStore = {
  get() {
    const value = readRaw('local', KEYS.theme);
    return value === 'light' || value === 'dark' ? value : '';
  },
  set(theme) {
    writeRaw('local', KEYS.theme, theme === 'dark' ? 'dark' : 'light');
  },
};

/* ------------------------------------------------------------------ */
/* Scan history                                                        */
/* ------------------------------------------------------------------ */

function isValidScan(scan) {
  return Boolean(
    scan &&
      typeof scan === 'object' &&
      typeof scan.id === 'string' &&
      typeof scan.createdAt === 'string'
  );
}

export function getHistory() {
  const value = readJSON('local', KEYS.history, []);
  if (!Array.isArray(value)) return [];
  return value.filter(isValidScan);
}

export function saveHistory(history) {
  const trimmed = history.slice(0, APP_CONFIG.limits.maxHistory);
  writeJSON('local', KEYS.history, trimmed);
  return trimmed;
}

export function addScan(scan) {
  if (!isValidScan(scan)) return getHistory();
  const history = getHistory().filter((item) => item.id !== scan.id);
  return saveHistory([scan, ...history]);
}

export function deleteScan(id) {
  return saveHistory(getHistory().filter((item) => item.id !== id));
}

export function clearHistory() {
  removeRaw('local', KEYS.history);
  removeRaw('local', KEYS.metrics);
  removeRaw('local', KEYS.guardrails);
}

export function importHistory(scans, { merge = true } = {}) {
  const incoming = (Array.isArray(scans) ? scans : []).filter(isValidScan);
  if (!incoming.length) return getHistory();
  if (!merge) return saveHistory(incoming);
  const byId = new Map(getHistory().map((item) => [item.id, item]));
  for (const scan of incoming) byId.set(scan.id, scan);
  const merged = [...byId.values()].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
  return saveHistory(merged);
}

export function summarizeHistory(history) {
  const scans = history.filter((item) => item.status === 'ok');
  const total = history.length;
  const live = history.filter((item) => item.executionMode === 'live').length;
  const preview = total - live;
  const latencies = scans
    .map((item) => Number(item.metrics?.total_ms))
    .filter((value) => Number.isFinite(value) && value > 0);
  const avgLatency = latencies.length
    ? Math.round(latencies.reduce((sum, value) => sum + value, 0) / latencies.length)
    : null;
  const guarded = scans.filter((item) => item.guardrails?.overall);
  const passed = guarded.filter((item) => item.guardrails.overall !== 'fail').length;
  const passRate = guarded.length ? Math.round((passed / guarded.length) * 100) : null;
  return { total, live, preview, avgLatency, passRate, completed: scans.length };
}

/* ------------------------------------------------------------------ */
/* Downloads                                                           */
/* ------------------------------------------------------------------ */

export function downloadBlob(filename, blob) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadJSON(filename, data) {
  downloadBlob(filename, new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
}

export function downloadText(filename, text) {
  downloadBlob(filename, new Blob([text], { type: 'text/plain;charset=utf-8' }));
}
