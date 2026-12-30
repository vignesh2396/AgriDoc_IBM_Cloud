/**
 * Agri Doctor SPA controller.
 *
 * Vanilla ES modules only: hash router, diagnose flow, dashboard, config,
 * localStorage persistence, and the local Offline Preview heuristic.
 */

import { APP_CONFIG } from './config.js';
import {
  sessionCredentials, themeStore, getHistory, addScan, deleteScan, clearHistory,
  importHistory, summarizeHistory, downloadJSON, downloadText,
} from './storage.js';
import {
  validateImageFile, validateNotes, detectPromptInjection, looksLikeNonCropHint,
  isAllowedHttpsUrl, validateImportPayload, normalizeResponseBody,
} from './guardrails.js';
import {
  prepareImage, fetchSample, startCamera, stopCamera, captureFrame, formatBytes,
  loadImageFromUrl,
} from './media.js';
import { fetchHealth, scoreRequest, checkDirectCors } from './api.js';
import { drawBarChart, drawDonutChart, drawLatencyChart, renderLegend } from './charts.js';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
const ROUTES = ['diagnose', 'dashboard', 'config'];

const state = {
  image: null,
  result: null,
  busy: false,
  cameraStream: null,
  mode: 'preview',
  health: null,
  stepperTimers: [],
  lastSavedId: null,
};

/* ------------------------------------------------------------------ */
/* Safe DOM helpers                                                    */
/* ------------------------------------------------------------------ */

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2), value);
    } else if (key === 'attrs') {
      for (const [attr, attrValue] of Object.entries(value)) node.setAttribute(attr, attrValue);
    } else {
      node.setAttribute(key, value === true ? '' : value);
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function icon(name, className = 'icon') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', className);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#icon-${name}`);
  svg.append(use);
  return svg;
}

function badge(text, kind = 'neutral') {
  return el('span', { class: `badge badge-${kind}` }, text);
}

function severityKind(severity) {
  return { none: 'ok', low: 'info', moderate: 'warn', high: 'error', critical: 'error' }[severity] || 'neutral';
}

function guardrailKind(status) {
  return { pass: 'ok', warn: 'warn', fail: 'error' }[status] || 'neutral';
}

function toast(message, type = 'info') {
  const region = $('#toast-region');
  const node = el('div', { class: 'toast', 'data-type': type, role: 'status' }, message);
  region.append(node);
  setTimeout(() => node.remove(), 5400);
}

function redactForDisplay(value, depth = 0) {
  if (depth > 5) return '[depth limit]';
  if (Array.isArray(value)) return value.map((item) => redactForDisplay(item, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      if (/token|api[_-]?key|secret|password|authorization|bearer|crn|account/i.test(key)) {
        out[key] = '[redacted]';
      } else {
        out[key] = redactForDisplay(child, depth + 1);
      }
    }
    return out;
  }
  if (typeof value === 'string' && /^Bearer\s+/i.test(value)) return 'Bearer [redacted]';
  return value;
}

/* ------------------------------------------------------------------ */
/* Theme                                                               */
/* ------------------------------------------------------------------ */

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const button = $('#theme-toggle');
  button.setAttribute('aria-pressed', String(theme === 'dark'));
  button.setAttribute('aria-label', theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
  const use = $('#theme-icon use');
  if (use) use.setAttribute('href', theme === 'dark' ? '#icon-sun' : '#icon-moon');
}

function initTheme() {
  const stored = themeStore.get();
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  applyTheme(stored || (media.matches ? 'dark' : 'light'));
  $('#theme-toggle').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    themeStore.set(next);
    applyTheme(next);
    redrawCharts();
  });
  media.addEventListener?.('change', (event) => {
    if (!themeStore.get()) {
      applyTheme(event.matches ? 'dark' : 'light');
      redrawCharts();
    }
  });
}

/* ------------------------------------------------------------------ */
/* Router + primary tabs                                               */
/* ------------------------------------------------------------------ */

function currentRoute() {
  const route = location.hash.replace(/^#/, '');
  return ROUTES.includes(route) ? route : 'diagnose';
}

function navigate() {
  const route = currentRoute();
  for (const name of ROUTES) {
    const panel = $(`#panel-${name}`);
    const tab = $(`#tab-${name}`);
    const active = name === route;
    panel.classList.toggle('is-active', active);
    panel.hidden = !active;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
  }
  if (route === 'dashboard') renderDashboard();
  if (route === 'config') refreshConfigSummary();
}

function initRouter() {
  if (!location.hash) history.replaceState(null, '', '#diagnose');
  window.addEventListener('hashchange', navigate);
  $('#primary-tabs').addEventListener('keydown', (event) => {
    const tabs = $$('#primary-tabs .tab');
    const index = tabs.indexOf(document.activeElement);
    if (index < 0) return;
    let next = null;
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
    if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
    if (event.key === 'Home') next = 0;
    if (event.key === 'End') next = tabs.length - 1;
    if (next !== null) {
      event.preventDefault();
      tabs[next].focus();
      tabs[next].click();
    }
  });
  navigate();
}

/* ------------------------------------------------------------------ */
/* Diagnose: image input                                               */
/* ------------------------------------------------------------------ */

function populateCrops() {
  const list = $('#crop-options');
  for (const crop of APP_CONFIG.crops) list.append(el('option', { value: crop }));
}

function renderSamples() {
  const container = $('#sample-list');
  for (const sample of APP_CONFIG.samples) {
    const button = el('button', {
      type: 'button',
      class: 'sample',
      'aria-label': `Use sample image: ${sample.label}`,
      onclick: async () => {
        try {
          const file = await fetchSample(sample);
          await handleFile(file);
          if (!$('#crop-hint').value) $('#crop-hint').value = sample.crop;
        } catch (error) {
          toast(error.message, 'error');
        }
      },
    });
    button.append(
      el('img', { src: sample.src, alt: '', loading: 'lazy', width: '160', height: '120' }),
      el('span', {}, sample.label)
    );
    container.append(button);
  }
}

function setAnalyzeEnabled(enabled) {
  $('#analyze-btn').disabled = !enabled || state.busy;
}

function clearImage() {
  if (state.image?.previewUrl) URL.revokeObjectURL(state.image.previewUrl);
  state.image = null;
  $('#image-preview-wrap').hidden = true;
  $('#image-preview').removeAttribute('src');
  $('#image-meta').replaceChildren();
  $('#compression-note').textContent = '';
  $('#image-state-pill').textContent = 'No image';
  $('#clear-image').disabled = true;
  setAnalyzeEnabled(false);
}

async function handleFile(file) {
  try {
    const validation = validateImageFile(file);
    if (!validation.ok) throw new Error(validation.errors[0]);
    const prepared = await prepareImage(file);
    if (state.image?.previewUrl) URL.revokeObjectURL(state.image.previewUrl);
    state.image = prepared;
    $('#image-preview').src = prepared.previewUrl;
    $('#image-preview').alt = `Selected leaf image: ${prepared.name}`;
    $('#image-preview-wrap').hidden = false;
    $('#image-state-pill').textContent = 'Ready';

    const meta = $('#image-meta');
    meta.replaceChildren();
    const entries = [
      ['File', prepared.name],
      ['Dimensions', `${prepared.width} x ${prepared.height}px`],
      ['Original', formatBytes(prepared.originalBytes)],
      ['Compressed', formatBytes(prepared.compressedBytes)],
      ['Type', prepared.mime],
    ];
    for (const [label, value] of entries) {
      meta.append(el('div', {}, el('dt', {}, label), el('dd', {}, value)));
    }
    const saved = prepared.originalBytes - prepared.compressedBytes;
    $('#compression-note').textContent = prepared.resized
      ? `Resized on Canvas and recompressed${saved > 0 ? ` (${formatBytes(saved)} smaller)` : ''}.`
      : 'Already within limits; original file kept.';
    $('#clear-image').disabled = false;
    setAnalyzeEnabled(true);
  } catch (error) {
    toast(error.message || 'That image could not be used.', 'error');
  }
}

function initDropzone() {
  const dropzone = $('#dropzone');
  const input = $('#file-input');
  dropzone.addEventListener('click', () => input.click());
  dropzone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      input.click();
    }
  });
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    input.value = '';
    if (file) await handleFile(file);
  });
  for (const type of ['dragenter', 'dragover']) {
    dropzone.addEventListener(type, (event) => {
      event.preventDefault();
      dropzone.classList.add('is-dragover');
    });
  }
  for (const type of ['dragleave', 'drop']) {
    dropzone.addEventListener(type, (event) => {
      event.preventDefault();
      dropzone.classList.remove('is-dragover');
    });
  }
  dropzone.addEventListener('drop', async (event) => {
    const file = event.dataTransfer?.files?.[0];
    if (file) await handleFile(file);
  });
  document.addEventListener('paste', async (event) => {
    const item = Array.from(event.clipboardData?.items || []).find((entry) => entry.type.startsWith('image/'));
    if (!item) return;
    const file = item.getAsFile();
    if (file) await handleFile(file);
  });
}

function stopCameraStream() {
  stopCamera(state.cameraStream);
  state.cameraStream = null;
  const video = $('#webcam');
  video.srcObject = null;
  $('#webcam-wrap').hidden = true;
  $('#webcam-toggle').textContent = 'Use camera';
  $('#webcam-toggle').prepend(icon('camera'));
}

async function initCamera() {
  const toggle = $('#webcam-toggle');
  toggle.addEventListener('click', async () => {
    if (state.cameraStream) {
      stopCameraStream();
      return;
    }
    try {
      state.cameraStream = await startCamera($('#webcam'));
      $('#webcam-wrap').hidden = false;
      toggle.textContent = 'Stop camera';
      toggle.prepend(icon('camera'));
    } catch (error) {
      toast(error.message, 'error');
    }
  });
  $('#stop-camera').addEventListener('click', stopCameraStream);
  $('#capture-btn').addEventListener('click', async () => {
    try {
      const file = await captureFrame($('#webcam'));
      stopCameraStream();
      await handleFile(file);
    } catch (error) {
      toast(error.message, 'error');
    }
  });
}

function initDiagnose() {
  populateCrops();
  renderSamples();
  initDropzone();
  initCamera();
  $('#clear-image').addEventListener('click', clearImage);
  $('#notes').addEventListener('input', (event) => {
    const value = event.target.value;
    const injections = detectPromptInjection(value);
    $('#notes-count').textContent = injections.length
      ? `${value.length} / ${APP_CONFIG.limits.maxNotes} - instruction-like text will be blocked`
      : `${value.length} / ${APP_CONFIG.limits.maxNotes}`;
  });
  $('#mode-select').addEventListener('change', (event) => {
    state.mode = event.target.value;
    $('#mode-hint').textContent = APP_CONFIG.modes[state.mode].hint;
    const label = state.mode === 'diagnose' ? 'Analyze leaf' : state.mode === 'preview' ? 'Run server preview' : 'Run offline preview';
    const button = $('#analyze-btn');
    button.replaceChildren(icon('spark'), document.createTextNode(` ${label}`));
  });
  $('#analyze-btn').addEventListener('click', () => runAnalysis());
  $('#quota-preview-btn').addEventListener('click', () => {
    $('#mode-select').value = 'preview';
    state.mode = 'preview';
    runAnalysis({ forceMode: 'preview' });
  });
  initResultTabs();
  $('#download-txt').addEventListener('click', () => {
    if (!state.result) return;
    downloadText(`agri-doctor-${timestampSlug()}.txt`, resultAsText(state.result));
  });
  $('#download-json').addEventListener('click', () => {
    if (!state.result) return;
    downloadJSON(`agri-doctor-${timestampSlug()}.json`, state.result);
  });
}

/* ------------------------------------------------------------------ */
/* Diagnose: stepper                                                   */
/* ------------------------------------------------------------------ */

function setStage(stage, value) {
  const node = $(`#stepper li[data-stage="${stage}"]`);
  if (node) node.dataset.state = value;
}

function resetStepper() {
  for (const timer of state.stepperTimers) clearTimeout(timer);
  state.stepperTimers = [];
  for (const stage of ['pathologist', 'guardrails', 'agronomist']) setStage(stage, 'pending');
}

function startStepper(mode) {
  resetStepper();
  $('#progress-card').hidden = false;
  $('#progress-mode').textContent = APP_CONFIG.modes[mode].label;
  if (mode === 'offline') {
    setStage('pathologist', 'skipped');
    setStage('guardrails', 'active');
    setStage('agronomist', 'skipped');
    return;
  }
  setStage('pathologist', 'active');
  state.stepperTimers.push(setTimeout(() => {
    if ($('#stepper li[data-stage="pathologist"]').dataset.state === 'active') {
      setStage('pathologist', 'done');
      setStage('guardrails', 'active');
    }
  }, 2600));
  state.stepperTimers.push(setTimeout(() => {
    if ($('#stepper li[data-stage="guardrails"]').dataset.state === 'active') {
      setStage('guardrails', 'done');
      setStage('agronomist', 'active');
    }
  }, 6200));
}

function completeStepper(result, mode) {
  for (const timer of state.stepperTimers) clearTimeout(timer);
  state.stepperTimers = [];
  if (mode === 'offline') {
    setStage('pathologist', 'skipped');
    setStage('guardrails', 'done');
    setStage('agronomist', 'skipped');
    return;
  }
  const isError = result?.status === 'error';
  const stage = result?.stage;
  if (!isError) {
    for (const name of ['pathologist', 'guardrails', 'agronomist']) setStage(name, 'done');
    return;
  }
  if (stage === 'guardrails') {
    setStage('pathologist', 'done');
    setStage('guardrails', 'error');
    setStage('agronomist', 'skipped');
  } else if (stage === 'agronomist') {
    setStage('pathologist', 'done');
    setStage('guardrails', 'done');
    setStage('agronomist', 'error');
  } else {
    setStage('pathologist', 'error');
    setStage('guardrails', 'skipped');
    setStage('agronomist', 'skipped');
  }
}

/* ------------------------------------------------------------------ */
/* Diagnose: run + offline engine                                      */
/* ------------------------------------------------------------------ */

async function runAnalysis({ forceMode } = {}) {
  if (state.busy) return;
  const mode = forceMode || state.mode;
  if (!state.image) {
    toast('Add a leaf image first.', 'warn');
    return;
  }
  const notesCheck = validateNotes($('#notes').value);
  if (!notesCheck.ok) {
    toast(notesCheck.errors[0], 'error');
    return;
  }
  const cropHint = $('#crop-hint').value.trim();
  if (looksLikeNonCropHint(cropHint)) {
    toast('Agri Doctor only analyzes crop and plant leaves.', 'error');
    return;
  }

  state.busy = true;
  setAnalyzeEnabled(false);
  $('#analyze-btn').textContent = 'Analyzing...';
  $('#analyze-status').textContent = '';
  $('#analyze-status').dataset.state = '';
  $('#save-note').textContent = '';
  startStepper(mode);
  $('#result-card').hidden = true;

  try {
    let result;
    if (mode === 'offline') {
      result = await runOfflinePreview();
    } else {
      const payload = {
        mode: mode === 'preview' ? 'preview' : 'diagnose',
        image_base64: state.image.base64,
        image_mime: state.image.mime,
        crop_hint: cropHint,
        notes: $('#notes').value.trim(),
      };
      const response = await scoreRequest(payload);
      result = response.ok
        ? normalizeResponseBody(response.body)
        : (response.body && typeof response.body === 'object' && response.body.status
            ? response.body
            : {
                status: 'error',
                execution_mode: mode === 'preview' ? 'preview' : 'live',
                error_code: response.code || 'request_failed',
                stage: 'client',
                message: response.message || 'The request failed.',
                guardrails: { overall: 'fail', checks: [] },
                metrics: {},
                disclaimer: APP_CONFIG.disclaimer,
              });
    }
    state.result = result;
    completeStepper(result, mode);
    renderResult(result, mode);
    autoSave(result, mode);
  } catch (error) {
    completeStepper({ status: 'error', stage: 'server' }, mode);
    toast(error.message || 'Analysis failed.', 'error');
  } finally {
    state.busy = false;
    setAnalyzeEnabled(Boolean(state.image));
    const label = mode === 'diagnose' ? 'Analyze leaf' : mode === 'preview' ? 'Run server preview' : 'Run offline preview';
    $('#analyze-btn').replaceChildren(icon('spark'), document.createTextNode(` ${label}`));
  }
}

async function runOfflinePreview() {
  const started = performance.now();
  const img = await loadImageFromUrl(state.image.dataUrl);
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas is not available in this browser.');
  ctx.drawImage(img, 0, 0, 64, 64);
  const { data } = ctx.getImageData(0, 0, 64, 64);

  let effective = 0, green = 0, brown = 0, yellow = 0, dark = 0;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const brightness = (r + g + b) / 3;
    if (brightness > 232 && Math.max(r, g, b) - Math.min(r, g, b) < 18) continue; // background
    effective += 1;
    if (g > r + 10 && g > b + 6) green += 1;
    else if (r > 70 && r > g + 12 && g > b + 5 && r > b + 25) brown += 1;
    else if (r > 135 && g > 115 && b < 115) yellow += 1;
    if (brightness < 70) dark += 1;
  }
  const total = Math.max(1, effective);
  const ratios = { green: green / total, brown: brown / total, yellow: yellow / total, dark: dark / total };
  let severity = 'none';
  if (ratios.brown > 0.2 || ratios.dark > 0.3) severity = 'high';
  else if (ratios.brown > 0.09 || ratios.yellow > 0.16) severity = 'moderate';
  else if (ratios.brown > 0.03 || ratios.yellow > 0.06) severity = 'low';

  let disease = 'Inconclusive leaf appearance';
  let reasoning = 'The local heuristic found mixed color signals that do not clearly match a disease pattern.';
  if (ratios.brown > 0.09) {
    disease = 'Probable fungal leaf spot or blight';
    reasoning = 'Brown, low-brightness lesion pixels dominate the leaf area, which often accompanies fungal spotting.';
  } else if (ratios.yellow > 0.16) {
    disease = 'Probable chlorosis or nutrient stress';
    reasoning = 'Yellowing pixels are widespread without a matching brown lesion area.';
  } else if (ratios.green > 0.58 && ratios.brown < 0.03) {
    disease = 'No obvious disease detected';
    reasoning = 'The leaf is mostly green with few lesion-colored pixels.';
  }
  const confidence = Math.min(0.62, Math.max(0.3, 0.34 + ratios.brown * 0.7 + ratios.yellow * 0.25));
  const symptoms = [];
  if (ratios.brown > 0.03) symptoms.push('brown or dark lesion area');
  if (ratios.yellow > 0.06) symptoms.push('yellowing / chlorosis');
  if (ratios.dark > 0.08) symptoms.push('dark necrotic patches');
  if (!symptoms.length) symptoms.push('mostly uniform green surface');

  const severityAdvice = {
    none: 'Keep monitoring the crop and maintain good airflow.',
    low: 'Remove affected leaves and avoid overhead watering.',
    moderate: 'Remove affected leaves, improve airflow, and consider a labeled fungicide.',
    high: 'Act quickly: isolate affected plants and consult an extension officer.',
  }[severity];

  return {
    status: 'ok',
    execution_mode: 'offline_preview',
    simulated: true,
    service: { name: 'agri-doctor-offline-heuristic', version: APP_CONFIG.version },
    model_id: 'local-color-heuristic',
    region: 'browser',
    timestamp: new Date().toISOString(),
    diagnosis: {
      is_crop_leaf: true,
      crop_identified: $('#crop-hint').value.trim() || 'unknown',
      disease,
      scientific_name: '',
      confidence: Number(confidence.toFixed(3)),
      severity,
      symptoms,
      differentials: [
        { disease: 'Nutrient deficiency', confidence: 0.2, note: 'Yellowing can also come from nutrients.' },
        { disease: 'Fungal leaf spot', confidence: 0.2, note: 'Brown lesions overlap with several pathogens.' },
      ],
      image_quality: 'fair',
      reasoning,
      raw_report: 'Generated locally by the Agri Doctor offline heuristic. No model was called.',
      source: 'offline_heuristic',
    },
    advisory: {
      summary: `${severityAdvice} This is a local heuristic, not an AI diagnosis.`,
      immediate_steps: [severityAdvice, 'Photograph the whole plant and the leaf underside for a better assessment.'],
      organic_options: ['Neem oil at dusk, following the label.', 'Improve spacing and airflow.'],
      chemical_options: severity === 'high' || severity === 'moderate'
        ? [{ name: 'Consult a local product', active_ingredient: 'varies', safety: 'Follow the label; wear gloves, eye protection, and a mask.' }]
        : [],
      precautions: [
        'Wear gloves, eye protection, and a mask when handling any plant-protection product.',
        'Follow the product label exactly; never mix or over-apply chemicals.',
      ],
      prevention: ['Rotate crops.', 'Mulch to reduce soil splash.', 'Water at the base, not overhead.'],
      escalation: 'Contact your local extension officer if lesions spread within a week.',
      raw_text: '',
      source: 'offline_heuristic',
    },
    guardrails: {
      overall: 'warn',
      checks: [
        { id: 'image_valid', label: 'Image validated in browser', status: 'pass', details: 'MIME and size were checked.' },
        { id: 'client_heuristic', label: 'Local heuristic', status: 'pass', details: 'No network call was made.' },
        { id: 'no_model', label: 'No AI model used', status: 'warn', details: 'Offline Preview is a color/lesion heuristic, not a diagnosis.' },
        { id: 'disclaimer', label: 'Safety disclaimer', status: 'pass', details: 'Disclaimer included.' },
      ],
    },
    metrics: {
      pathologist_ms: 0,
      guardrails_ms: Math.round(performance.now() - started),
      agronomist_ms: 0,
      total_ms: Math.round(performance.now() - started),
      model_calls: 0,
      image_bytes: state.image.compressedBytes,
      image_mime: state.image.mime,
      image_dimensions: `${state.image.width}x${state.image.height}`,
    },
    disclaimer: APP_CONFIG.disclaimer,
    simulation_notice: 'OFFLINE PREVIEW: a local color heuristic ran in your browser. No AI model was called and no image was uploaded.',
  };
}

/* ------------------------------------------------------------------ */
/* Diagnose: result rendering                                          */
/* ------------------------------------------------------------------ */

function initResultTabs() {
  const tabs = $$('#result-tabs [role="tab"]');
  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => selectResultTab(tab.dataset.resultTab));
    tab.addEventListener('keydown', (event) => {
      let next = null;
      if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
      if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
      if (event.key === 'Home') next = 0;
      if (event.key === 'End') next = tabs.length - 1;
      if (next !== null) {
        event.preventDefault();
        tabs[next].focus();
        selectResultTab(tabs[next].dataset.resultTab);
      }
    });
  });
}

function selectResultTab(name) {
  const tabs = $$('#result-tabs [role="tab"]');
  tabs.forEach((tab) => {
    const active = tab.dataset.resultTab === name;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
  });
  $$('.result-panel').forEach((panel) => {
    const active = panel.id === `result-${name}`;
    panel.classList.toggle('is-active', active);
    panel.hidden = !active;
  });
}

function summarySection(diagnosis, result) {
  if (!diagnosis) {
    return el('div', { class: 'result-summary' },
      el('p', {}, 'No diagnosis was returned. Check the alert above and the Guardrails & Trace tab.'));
  }
  const confidence = Math.round((Number(diagnosis.confidence) || 0) * 100);
  const meterFill = el('span');
  meterFill.style.width = `${confidence}%`;
  const summary = el('div', { class: 'result-summary' },
    el('div', { class: 'summary-main' },
      el('h3', {}, diagnosis.disease || 'Unidentified leaf condition'),
      diagnosis.scientific_name ? el('span', { class: 'summary-sub' }, diagnosis.scientific_name) : null,
      badge(`${diagnosis.severity || 'unknown'} severity`, severityKind(diagnosis.severity))
    ),
    el('div', { class: 'confidence' },
      el('div', { class: 'confidence-label' }, el('span', {}, 'Confidence'), el('span', {}, `${confidence}%`)),
      el('div', {
        class: 'meter', role: 'progressbar', 'aria-valuenow': String(confidence),
        'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-label': 'Diagnosis confidence',
      }, meterFill)
    )
  );
  if (diagnosis.symptoms?.length) {
    summary.append(el('div', { class: 'chip-row' },
      ...diagnosis.symptoms.map((symptom) => el('span', { class: 'chip' }, symptom))));
  }
  if (result.execution_mode === 'preview' || result.simulated) {
    summary.append(el('p', { class: 'hint' }, result.simulation_notice || 'Simulated output; no model was called.'));
  }
  return summary;
}

function advisoryBlock(title, children) {
  if (!children) return null;
  return el('section', { class: 'advisory-block' }, el('h3', {}, title), children);
}

function bulletList(items, ordered = false) {
  if (!items || !items.length) return null;
  const list = el(ordered ? 'ol' : 'ul');
  for (const item of items) list.append(el('li', {}, item));
  return list;
}

function renderAdvisory(advisory) {
  if (!advisory) {
    return el('p', { class: 'hint' }, 'No advisory was returned for this run.');
  }
  const fragment = document.createDocumentFragment();
  if (advisory.summary) fragment.append(el('p', {}, advisory.summary));
  if (advisory.source === 'template_fallback') {
    fragment.append(el('div', { class: 'alert alert-warn' },
      icon('alert'),
      el('div', {}, el('strong', {}, 'Template fallback'),
        el('p', {}, 'The agronomist agent returned unreadable output, so a safe template was used.'))));
  }
  fragment.append(
    advisoryBlock('Immediate steps', bulletList(advisory.immediate_steps, true)),
    advisoryBlock('Organic options', bulletList(advisory.organic_options)),
    advisoryBlock('Chemical options', advisory.chemical_options?.length
      ? el('ul', {}, ...advisory.chemical_options.map((option) =>
          el('li', {}, el('strong', {}, option.name),
            option.active_ingredient ? ` (${option.active_ingredient})` : '',
            el('div', { class: 'hint' }, option.safety))))
      : null),
    advisoryBlock('Precautions', bulletList(advisory.precautions)),
    advisoryBlock('Prevention', bulletList(advisory.prevention)),
    advisoryBlock('When to escalate', advisory.escalation ? el('p', {}, advisory.escalation) : null)
  );
  return fragment;
}

function renderReport(diagnosis) {
  if (!diagnosis) return el('p', { class: 'hint' }, 'No pathologist report was returned.');
  const fragment = document.createDocumentFragment();
  fragment.append(
    el('dl', { class: 'meta-grid' },
      el('div', {}, el('dt', {}, 'Disease'), el('dd', {}, diagnosis.disease || 'Unknown')),
      el('div', {}, el('dt', {}, 'Scientific name'), el('dd', {}, diagnosis.scientific_name || 'n/a')),
      el('div', {}, el('dt', {}, 'Crop identified'), el('dd', {}, diagnosis.crop_identified || 'unknown')),
      el('div', {}, el('dt', {}, 'Confidence'), el('dd', {}, `${Math.round((Number(diagnosis.confidence) || 0) * 100)}%`)),
      el('div', {}, el('dt', {}, 'Severity'), el('dd', {}, diagnosis.severity || 'unknown')),
      el('div', {}, el('dt', {}, 'Image quality'), el('dd', {}, diagnosis.image_quality || 'n/a'))
    ),
    el('h3', {}, 'Symptoms'),
    bulletList(diagnosis.symptoms) || el('p', { class: 'hint' }, 'No symptoms listed.'),
    el('h3', {}, 'Differential diagnoses'),
    diagnosis.differentials?.length
      ? el('ul', {}, ...diagnosis.differentials.map((item) =>
          el('li', {}, `${item.disease} - ${Math.round((Number(item.confidence) || 0) * 100)}%`,
            item.note ? el('span', { class: 'hint' }, ` (${item.note})`) : '')))
      : el('p', { class: 'hint' }, 'No differentials listed.'),
    el('h3', {}, 'Reasoning'),
    el('p', {}, diagnosis.reasoning || 'No reasoning provided.')
  );
  if (diagnosis.raw_report) {
    fragment.append(el('details', {},
      el('summary', {}, 'Raw pathologist output'),
      el('pre', { class: 'output' }, diagnosis.raw_report)));
  }
  return fragment;
}

function renderTrace(result) {
  const checks = result.guardrails?.checks || [];
  const metrics = result.metrics || {};
  const fragment = document.createDocumentFragment();
  fragment.append(el('div', { class: 'badge-row' },
    badge(`guardrails: ${result.guardrails?.overall || 'n/a'}`, guardrailKind(result.guardrails?.overall)),
    badge(`mode: ${result.execution_mode || 'unknown'}`, 'neutral'),
    result.simulated ? badge('simulated', 'warn') : badge('model output', 'info')
  ));
  fragment.append(el('h3', {}, 'Guardrail checks'));
  fragment.append(checks.length
    ? el('div', { class: 'guardrail-list' }, ...checks.map((check) =>
        el('div', { class: 'guardrail-row' },
          badge(check.status, guardrailKind(check.status)),
          el('div', {}, el('strong', {}, check.label || check.id), el('p', {}, check.details || '')))))
    : el('p', { class: 'hint' }, 'No guardrail checks were recorded.'));

  fragment.append(el('h3', {}, 'Metrics'));
  const metricEntries = [
    ['Pathologist', metrics.pathologist_ms],
    ['Guardrails', metrics.guardrails_ms],
    ['Agronomist', metrics.agronomist_ms],
    ['Total', metrics.total_ms],
    ['Model calls', metrics.model_calls],
    ['Image size', metrics.image_bytes ? formatBytes(metrics.image_bytes) : null],
    ['Image dimensions', metrics.image_dimensions],
    ['Image type', metrics.image_mime],
  ].filter(([, value]) => value !== undefined && value !== null && value !== '');
  fragment.append(metricEntries.length
    ? el('dl', { class: 'metric-grid' }, ...metricEntries.map(([label, value]) =>
        el('div', { class: 'metric' }, el('dt', {}, label), el('dd', {}, `${value}${String(label).includes('ms') || ['Pathologist', 'Guardrails', 'Agronomist', 'Total'].includes(label) ? ' ms' : ''}`))))
    : el('p', { class: 'hint' }, 'No metrics recorded.'));

  fragment.append(el('h3', {}, 'Execution'));
  fragment.append(el('dl', { class: 'meta-grid' },
    el('div', {}, el('dt', {}, 'Model'), el('dd', {}, result.model_id || 'n/a')),
    el('div', {}, el('dt', {}, 'Region'), el('dd', {}, result.region || 'n/a')),
    el('div', {}, el('dt', {}, 'Timestamp'), el('dd', {}, result.timestamp || 'n/a')),
    el('div', {}, el('dt', {}, 'Service'), el('dd', {}, result.service?.name || 'n/a'))
  ));
  if (result.status === 'error') {
    fragment.append(el('h3', {}, 'Error'),
      el('p', {}, `${result.error_code || 'error'} at ${result.stage || 'unknown stage'}: ${result.message || ''}`));
  }
  fragment.append(el('h3', {}, 'Disclaimer'), el('p', { class: 'hint' }, result.disclaimer || APP_CONFIG.disclaimer));
  return fragment;
}

function renderResult(result, mode) {
  const card = $('#result-card');
  card.hidden = false;
  $('#result-mode').textContent = `${APP_CONFIG.modes[mode]?.label || mode} · ${new Date().toLocaleString()}`;

  const diagnosis = result.diagnosis;
  const badges = $('#result-badges');
  badges.replaceChildren();
  if (diagnosis) {
    badges.append(badge(diagnosis.severity || 'unknown', severityKind(diagnosis.severity)));
    badges.append(badge(`${Math.round((Number(diagnosis.confidence) || 0) * 100)}% confidence`, 'info'));
  }
  if (result.guardrails?.overall) {
    badges.append(badge(`guardrails ${result.guardrails.overall}`, guardrailKind(result.guardrails.overall)));
  }
  if (result.execution_mode) badges.append(badge(result.execution_mode, 'neutral'));

  const alert = $('#result-alert');
  alert.hidden = true;
  alert.className = 'alert';
  if (result.status === 'error') {
    alert.hidden = false;
    alert.classList.add('alert-error');
    alert.replaceChildren(icon('alert'), el('div', {},
      el('strong', {}, result.error_code || 'Request failed'),
      el('p', {}, result.message || 'The request failed.')));
  } else if (result.guardrails?.overall === 'warn') {
    alert.hidden = false;
    alert.classList.add('alert-warn');
    alert.replaceChildren(icon('alert'), el('div', {},
      el('strong', {}, 'Completed with warnings'),
      el('p', {}, 'Some guardrail checks need attention. Review the Guardrails & Trace tab.')));
  }

  $('#quota-alert').hidden = result.error_code !== 'token_quota_reached';
  $('#result-summary').replaceChildren(summarySection(diagnosis, result));
  $('#result-advisory').replaceChildren(renderAdvisory(result.advisory));
  $('#result-report').replaceChildren(renderReport(diagnosis));
  $('#result-trace').replaceChildren(renderTrace(result));

  selectResultTab(result.status === 'error' ? 'trace' : 'advisory');
  $('#result-title').focus({ preventScroll: false });
}

/* ------------------------------------------------------------------ */
/* Persistence                                                         */
/* ------------------------------------------------------------------ */

function timestampSlug() {
  return new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
}

function autoSave(result, mode) {
  const diagnosis = result.diagnosis || {};
  const scan = {
    id: `scan_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    createdAt: new Date().toISOString(),
    status: result.status || 'unknown',
    executionMode: result.execution_mode || mode,
    disease: diagnosis.disease || 'No diagnosis',
    crop: diagnosis.crop_identified || $('#crop-hint').value.trim() || 'unknown',
    severity: diagnosis.severity || 'none',
    confidence: diagnosis.confidence ?? null,
    guardrails: {
      overall: result.guardrails?.overall || 'unknown',
      checks: result.guardrails?.checks || [],
    },
    metrics: result.metrics || {},
    errorCode: result.error_code || null,
    stage: result.stage || null,
    fileName: state.image?.name || '',
    modelId: result.model_id || '',
    region: result.region || '',
    advisorySummary: result.advisory?.summary || '',
  };
  addScan(scan);
  state.lastSavedId = scan.id;
  $('#save-note').textContent = 'Saved to local history.';
  renderDashboard();
}

function resultAsText(result) {
  const lines = [];
  const diag = result.diagnosis || {};
  const adv = result.advisory || {};
  lines.push('AGRI DOCTOR REPORT', '='.repeat(18), `Generated: ${result.timestamp || new Date().toISOString()}`,
    `Mode: ${result.execution_mode || 'unknown'}${result.simulated ? ' (simulated)' : ''}`,
    `Model: ${result.model_id || 'n/a'}  Region: ${result.region || 'n/a'}`, '');
  if (result.status === 'error') {
    lines.push(`ERROR: ${result.error_code || 'error'} (${result.stage || 'unknown stage'})`, result.message || '', '');
  }
  lines.push('DIAGNOSIS', '-'.repeat(9),
    `Disease: ${diag.disease || 'n/a'}`,
    `Scientific name: ${diag.scientific_name || 'n/a'}`,
    `Crop: ${diag.crop_identified || 'unknown'}`,
    `Confidence: ${Math.round((Number(diag.confidence) || 0) * 100)}%`,
    `Severity: ${diag.severity || 'n/a'}`,
    `Symptoms: ${(diag.symptoms || []).join('; ') || 'n/a'}`,
    `Reasoning: ${diag.reasoning || 'n/a'}`, '');
  lines.push('FARMER ADVISORY', '-'.repeat(15), adv.summary || 'n/a', '');
  const addList = (title, items) => {
    if (!items || !items.length) return;
    lines.push(title);
    for (const item of items) lines.push(`  - ${item}`);
    lines.push('');
  };
  addList('Immediate steps', adv.immediate_steps);
  addList('Organic options', adv.organic_options);
  if (adv.chemical_options?.length) {
    lines.push('Chemical options');
    for (const option of adv.chemical_options) lines.push(`  - ${option.name}: ${option.safety}`);
    lines.push('');
  }
  addList('Precautions', adv.precautions);
  addList('Prevention', adv.prevention);
  if (adv.escalation) lines.push(`Escalation: ${adv.escalation}`, '');
  lines.push('GUARDRAILS', '-'.repeat(10), `Overall: ${result.guardrails?.overall || 'n/a'}`);
  for (const check of result.guardrails?.checks || []) lines.push(`  [${check.status}] ${check.label}: ${check.details || ''}`);
  lines.push('', 'DISCLAIMER', '-'.repeat(10), result.disclaimer || APP_CONFIG.disclaimer);
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* Dashboard                                                           */
/* ------------------------------------------------------------------ */

function countBy(items, keyFn) {
  const map = new Map();
  for (const item of items) {
    const key = keyFn(item);
    map.set(key, (map.get(key) || 0) + 1);
  }
  return [...map.entries()].sort((a, b) => b[1] - a[1]);
}

function average(values) {
  const numbers = values.map(Number).filter((value) => Number.isFinite(value) && value > 0);
  return numbers.length ? Math.round(numbers.reduce((sum, value) => sum + value, 0) / numbers.length) : 0;
}

function renderDashboard() {
  const history = getHistory();
  const summary = summarizeHistory(history);
  $('#kpi-total').textContent = String(summary.total);
  $('#kpi-total-foot').textContent = summary.total ? `${summary.completed} completed diagnosis runs` : 'No scans yet';
  $('#kpi-live').textContent = `${summary.live} / ${summary.preview}`;
  $('#kpi-latency').textContent = summary.avgLatency === null ? '-' : `${summary.avgLatency} ms`;
  $('#kpi-guardrail').textContent = summary.passRate === null ? '-' : `${summary.passRate}%`;
  $('#kpi-guardrail-foot').textContent = summary.passRate === null ? 'No completed scans' : `${summary.completed} completed scans`;
  $('#history-count').textContent = `${history.length} ${history.length === 1 ? 'scan' : 'scans'}`;
  renderHistoryList(history);
  if (currentRoute() === 'dashboard') requestAnimationFrame(redrawCharts);
}

function renderHistoryList(history) {
  const container = $('#history-list');
  const empty = $('#history-empty');
  const query = $('#history-search').value.trim().toLowerCase();
  const mode = $('#history-mode').value;
  const severity = $('#history-severity').value;

  const filtered = history.filter((scan) => {
    if (mode !== 'all' && scan.executionMode !== mode) return false;
    if (severity !== 'all' && scan.severity !== severity) return false;
    if (!query) return true;
    return [scan.disease, scan.crop, scan.fileName, scan.advisorySummary, scan.errorCode]
      .filter(Boolean).join(' ').toLowerCase().includes(query);
  });

  container.replaceChildren();
  empty.hidden = filtered.length > 0;
  if (!history.length) {
    empty.querySelector('p').textContent = 'No scans yet. Diagnose a leaf and it will appear here automatically.';
  } else if (!filtered.length) {
    empty.hidden = false;
    empty.querySelector('p').textContent = 'No scans match these filters.';
  }
  if (!filtered.length) return;

  for (const scan of filtered) {
    const modeBadge = badge(scan.executionMode || 'unknown',
      scan.executionMode === 'live' ? 'info' : scan.executionMode === 'preview' ? 'warn' : 'neutral');
    const item = el('article', { class: 'history-item' },
      el('div', {},
        el('div', { class: 'history-main' },
          el('h3', {}, scan.disease || 'No diagnosis'),
          modeBadge,
          badge(`${scan.severity || 'unknown'}`, severityKind(scan.severity)),
          scan.status === 'error' ? badge(scan.errorCode || 'error', 'error') : null
        ),
        el('div', { class: 'history-meta' },
          el('span', {}, new Date(scan.createdAt).toLocaleString()),
          el('span', {}, `crop: ${scan.crop || 'unknown'}`),
          Number.isFinite(scan.confidence) ? el('span', {}, `confidence: ${Math.round(scan.confidence * 100)}%`) : null,
          scan.metrics?.total_ms ? el('span', {}, `${scan.metrics.total_ms} ms`) : null,
          scan.fileName ? el('span', {}, scan.fileName) : null
        )
      ),
      el('div', { class: 'history-actions' },
        el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => openScanModal(scan) }, 'Details'),
        el('button', {
          type: 'button', class: 'btn btn-danger btn-sm', 'aria-label': `Delete scan ${scan.disease}`,
          onclick: () => {
            deleteScan(scan.id);
            renderDashboard();
            toast('Scan deleted.', 'ok');
          },
        }, 'Delete')
      )
    );
    container.append(item);
  }
}

function openScanModal(scan) {
  const body = el('div', { class: 'modal-body' },
    el('dl', { class: 'meta-grid' },
      el('div', {}, el('dt', {}, 'Date'), el('dd', {}, new Date(scan.createdAt).toLocaleString())),
      el('div', {}, el('dt', {}, 'Mode'), el('dd', {}, scan.executionMode || 'unknown')),
      el('div', {}, el('dt', {}, 'Crop'), el('dd', {}, scan.crop || 'unknown')),
      el('div', {}, el('dt', {}, 'Severity'), el('dd', {}, scan.severity || 'unknown')),
      el('div', {}, el('dt', {}, 'Confidence'), el('dd', {}, Number.isFinite(scan.confidence) ? `${Math.round(scan.confidence * 100)}%` : 'n/a')),
      el('div', {}, el('dt', {}, 'Guardrails'), el('dd', {}, scan.guardrails?.overall || 'n/a'))
    ),
    scan.advisorySummary ? el('h3', {}, 'Advisory summary') : null,
    scan.advisorySummary ? el('p', {}, scan.advisorySummary) : null,
    el('h3', {}, 'Guardrail checks'),
    scan.guardrails?.checks?.length
      ? el('div', { class: 'guardrail-list' }, ...scan.guardrails.checks.map((check) =>
          el('div', { class: 'guardrail-row' },
            badge(check.status, guardrailKind(check.status)),
            el('div', {}, el('strong', {}, check.label || check.id), el('p', {}, check.details || '')))))
      : el('p', { class: 'hint' }, 'No checks stored.'),
    el('h3', {}, 'Metrics'),
    el('pre', { class: 'output' }, JSON.stringify(scan.metrics || {}, null, 2)),
    scan.errorCode ? el('p', { class: 'hint' }, `Error: ${scan.errorCode} at ${scan.stage || 'unknown stage'}`) : null
  );
  openModal(scan.disease || 'Scan details', body);
}

function openModal(title, content) {
  const root = $('#modal-root');
  const previousFocus = document.activeElement;
  const overlay = el('div', { class: 'modal-overlay' });
  const titleId = `modal-title-${Date.now()}`;
  const modal = el('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId });
  const close = () => {
    overlay.remove();
    document.removeEventListener('keydown', onKeydown);
    if (previousFocus && previousFocus.focus) previousFocus.focus();
  };
  const onKeydown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = $$('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])', modal)
      .filter((node) => !node.disabled && node.offsetParent !== null);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };
  const head = el('div', { class: 'modal-head' },
    el('h2', { id: titleId }, title),
    el('button', { type: 'button', class: 'icon-button', 'aria-label': 'Close details', onclick: close }, icon('x'))
  );
  modal.append(head, content);
  overlay.append(modal);
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) close();
  });
  document.addEventListener('keydown', onKeydown);
  root.append(overlay);
  $('button', head).focus();
}

function redrawCharts() {
  const history = getHistory();
  const completed = history.filter((scan) => scan.status === 'ok');
  const diseases = countBy(completed, (scan) => scan.disease || 'Unknown');
  drawBarChart($('#chart-disease'), diseases.map(([label, value]) => ({ label, value })));
  renderLegend($('#legend-disease'), diseases.map(([label, value]) => ({ label, value })));

  const severities = countBy(completed, (scan) => scan.severity || 'unknown');
  drawDonutChart($('#chart-severity'), severities.map(([label, value]) => ({ label, value })),
    { centerLabel: 'scans' });
  renderLegend($('#legend-severity'), severities.map(([label, value]) => ({ label, value })));

  const stages = [
    { label: 'Pathologist', value: average(completed.map((scan) => scan.metrics?.pathologist_ms)) },
    { label: 'Guardrails', value: average(completed.map((scan) => scan.metrics?.guardrails_ms)) },
    { label: 'Agronomist', value: average(completed.map((scan) => scan.metrics?.agronomist_ms)) },
  ];
  drawLatencyChart($('#chart-latency'), stages);
  renderLegend($('#legend-latency'), stages.map((stage) => ({ label: stage.label, value: `${stage.value} ms` })));
}

function initDashboard() {
  $('#history-search').addEventListener('input', () => renderHistoryList(getHistory()));
  $('#history-mode').addEventListener('change', () => renderHistoryList(getHistory()));
  $('#history-severity').addEventListener('change', () => renderHistoryList(getHistory()));
  $('#export-history').addEventListener('click', () => {
    downloadJSON(`agri-doctor-history-${timestampSlug()}.json`, {
      app: APP_CONFIG.appName,
      version: APP_CONFIG.version,
      exportedAt: new Date().toISOString(),
      history: getHistory(),
    });
    toast('History exported.', 'ok');
  });
  $('#import-history').addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const result = validateImportPayload(parsed);
      if (!result.scans.length) throw new Error(result.errors[0] || 'No valid scans found.');
      importHistory(result.scans, { merge: true });
      renderDashboard();
      toast(`Imported ${result.scans.length} scan(s).${result.errors.length ? ' Some entries were skipped.' : ''}`,
        result.errors.length ? 'warn' : 'ok');
    } catch (error) {
      toast(error.message || 'Import failed.', 'error');
    }
  });
  $('#clear-history').addEventListener('click', () => {
    if (!getHistory().length) return;
    if (!window.confirm('Delete all local scan history? This cannot be undone.')) return;
    clearHistory();
    renderDashboard();
    toast('History cleared.', 'ok');
  });
  window.addEventListener('resize', () => {
    clearTimeout(initDashboard.timer);
    initDashboard.timer = setTimeout(redrawCharts, 180);
  });
}

/* ------------------------------------------------------------------ */
/* Config                                                              */
/* ------------------------------------------------------------------ */

function setConnection(ok, text) {
  const pill = $('#connection-pill');
  pill.dataset.state = ok ? 'ok' : 'error';
  $('#connection-text').textContent = text;
}

async function checkProxyHealth() {
  const response = await fetchHealth();
  if (response.ok && response.body) {
    state.health = response.body;
    const deployment = response.body.deployment?.id ? ` - deployment ${response.body.deployment.id}` : '';
    setConnection(true, `Local proxy ready${deployment}`);
  } else {
    state.health = null;
    setConnection(false, 'Static mode: proxy offline');
  }
  refreshConfigSummary();
  return response;
}

function refreshConfigSummary() {
  const summary = $('#config-summary');
  if (!summary) return;
  const health = state.health;
  const deploymentId = health?.deployment?.id || sessionCredentials.getDirect().deploymentId || 'not configured';
  const entries = [
    ['Proxy base', window.location.origin],
    ['Score endpoint', APP_CONFIG.proxy.score],
    ['Deployment ID', deploymentId],
    ['Model', health?.deployment?.model_id || 'unknown (start the proxy)'],
    ['Region', health?.deployment?.region || 'unknown'],
    ['Auth mode', sessionCredentials.getAuthMode() === 'direct' ? 'Direct Endpoint' : 'Local Proxy'],
  ];
  summary.replaceChildren();
  for (const [label, value] of entries) {
    summary.append(el('div', {}, el('dt', {}, label), el('dd', {}, value)));
  }
}

function showConfigOutput(value) {
  const output = $('#config-output');
  output.textContent = typeof value === 'string' ? value : JSON.stringify(redactForDisplay(value), null, 2);
}

function initConfig() {
  const direct = sessionCredentials.getDirect();
  $('#direct-base').value = direct.baseUrl;
  $('#direct-deployment').value = direct.deploymentId;
  const authMode = sessionCredentials.getAuthMode();
  const radio = $(`#auth-mode input[value="${authMode}"]`);
  if (radio) radio.checked = true;
  updateTokenState();
  refreshConfigSummary();

  for (const input of $$('#auth-mode input[name="auth-mode"]')) {
    input.addEventListener('change', () => {
      if (!input.checked) return;
      sessionCredentials.setAuthMode(input.value);
      refreshConfigSummary();
      toast(`Connection mode: ${input.value === 'direct' ? 'Direct Endpoint' : 'Local Proxy'}.`, 'ok');
    });
  }

  $('#save-direct').addEventListener('click', () => {
    const baseUrl = $('#direct-base').value.trim();
    const deploymentId = $('#direct-deployment').value.trim();
    const token = $('#direct-token').value;
    if (!isAllowedHttpsUrl(baseUrl)) {
      toast('Use an HTTPS watsonx.ai URL (for example https://us-south.ml.cloud.ibm.com).', 'error');
      return;
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(deploymentId)) {
      toast('Enter a valid deployment ID.', 'error');
      return;
    }
    sessionCredentials.setDirect({ baseUrl, deploymentId });
    if (token.trim()) sessionCredentials.setBearer(token.trim());
    $('#direct-token').value = '';
    updateTokenState();
    refreshConfigSummary();
    toast('Direct endpoint settings saved for this session.', 'ok');
  });

  $('#clear-session').addEventListener('click', () => {
    sessionCredentials.clearAll();
    $('#direct-token').value = '';
    const proxyRadio = $('#auth-mode input[value="proxy"]');
    if (proxyRadio) proxyRadio.checked = true;
    updateTokenState();
    refreshConfigSummary();
    toast('Session credential cleared. Connection mode reset to Local Proxy.', 'ok');
  });

  $('#ping-health').addEventListener('click', async () => {
    const response = await checkProxyHealth();
    showConfigOutput(response.ok ? response.body : { error: response.message, code: response.code });
  });

  $('#test-preview').addEventListener('click', async () => {
    try {
      if (!state.image) {
        const sample = APP_CONFIG.samples[0];
        await handleFile(await fetchSample(sample));
      }
      const payload = {
        mode: 'preview',
        image_base64: state.image.base64,
        image_mime: state.image.mime,
        crop_hint: $('#crop-hint').value.trim(),
        notes: 'Config page preview test',
      };
      const response = await scoreRequest(payload);
      showConfigOutput(response.ok
        ? {
            status: response.body?.status,
            execution_mode: response.body?.execution_mode,
            disease: response.body?.diagnosis?.disease,
            guardrails: response.body?.guardrails?.overall,
            metrics: response.body?.metrics,
          }
        : { error: response.message, code: response.code, body: response.body });
      toast(response.ok ? 'Server preview succeeded.' : 'Server preview failed.', response.ok ? 'ok' : 'error');
    } catch (error) {
      showConfigOutput({ error: error.message });
      toast(error.message, 'error');
    }
  });

  $('#check-cors').addEventListener('click', async () => {
    const results = await checkDirectCors();
    showConfigOutput({ origin: window.location.origin, results,
      note: 'Direct browser calls need CORS headers from the endpoint. The local proxy avoids this.' });
  });
}

function updateTokenState() {
  $('#token-state').textContent = sessionCredentials.hasBearer()
    ? 'A bearer token is stored in sessionStorage for this tab.'
    : 'No bearer token in this session.';
}

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

function init() {
  initTheme();
  initRouter();
  initDiagnose();
  initDashboard();
  initConfig();
  checkProxyHealth();
}

init();
