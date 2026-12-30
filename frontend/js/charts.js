/**
 * Dependency-free Canvas charts for the dashboard.
 * Colors are read from CSS custom properties so light/dark themes stay in sync.
 */

function cssVar(name, fallback) {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || fallback;
}

export function chartPalette(count) {
  const fallbacks = ['#146b3a', '#6a994e', '#b9891f', '#a93f55', '#457b9d', '#8d6e63', '#7b5ea7'];
  return Array.from({ length: Math.max(1, count) }, (_, index) =>
    cssVar(`--chart-${(index % 7) + 1}`, fallbacks[index % 7])
  );
}

function setupCanvas(canvas, height) {
  const parentWidth = canvas.parentElement ? canvas.parentElement.clientWidth : 0;
  const width = Math.max(canvas.getBoundingClientRect().width || parentWidth || 280, 220);
  const h = height || Number(canvas.getAttribute('height')) || 220;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(h * dpr);
  canvas.style.height = `${h}px`;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, h);
  return { ctx, width, height: h };
}

function roundRect(ctx, x, y, w, h, r) {
  const radius = Math.min(r, h / 2, w / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function emptyState(ctx, width, height, message) {
  ctx.fillStyle = cssVar('--muted', '#61736a');
  ctx.font = '500 13px ui-sans-serif, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(message, width / 2, height / 2);
}

function truncate(ctx, text, maxWidth) {
  let value = String(text);
  if (ctx.measureText(value).width <= maxWidth) return value;
  while (value.length > 1 && ctx.measureText(`${value}…`).width > maxWidth) {
    value = value.slice(0, -1);
  }
  return `${value}…`;
}

export function drawBarChart(canvas, items, options = {}) {
  const setup = setupCanvas(canvas, options.height);
  if (!setup) return;
  const { ctx, width, height } = setup;
  const data = (items || []).filter((item) => Number(item.value) > 0);
  if (!data.length) {
    emptyState(ctx, width, height, options.emptyText || 'No data yet');
    return;
  }

  const colors = chartPalette(data.length);
  const ink = cssVar('--ink-2', '#35473a');
  const muted = cssVar('--muted', '#61736a');
  const grid = cssVar('--border', '#d9e3d3');
  const max = Math.max(...data.map((item) => Number(item.value) || 0), 1);
  const labelWidth = Math.min(150, Math.max(84, width * 0.34));
  const valueWidth = 64;
  const right = width - valueWidth - 8;
  const rowHeight = Math.min(38, Math.max(22, (height - 8) / data.length));
  const barHeight = Math.min(18, rowHeight - 8);

  ctx.font = '600 12px ui-sans-serif, system-ui, sans-serif';
  ctx.textBaseline = 'middle';

  data.forEach((item, index) => {
    const y = 4 + index * rowHeight + rowHeight / 2;
    ctx.fillStyle = ink;
    ctx.textAlign = 'right';
    ctx.fillText(truncate(ctx, item.label, labelWidth - 10), labelWidth - 10, y);

    const trackX = labelWidth;
    const trackWidth = right - trackX;
    ctx.fillStyle = grid;
    roundRect(ctx, trackX, y - barHeight / 2, Math.max(4, trackWidth), barHeight, barHeight / 2);
    ctx.fill();

    const value = Number(item.value) || 0;
    const barWidth = Math.max(4, (value / max) * trackWidth);
    ctx.fillStyle = colors[index % colors.length];
    roundRect(ctx, trackX, y - barHeight / 2, barWidth, barHeight, barHeight / 2);
    ctx.fill();

    ctx.fillStyle = muted;
    ctx.textAlign = 'left';
    const label = options.valueFormat ? options.valueFormat(value) : String(value);
    ctx.fillText(label, right + 8, y);
  });
}

export function drawDonutChart(canvas, items, options = {}) {
  const setup = setupCanvas(canvas, options.height);
  if (!setup) return;
  const { ctx, width, height } = setup;
  const data = (items || []).filter((item) => Number(item.value) > 0);
  if (!data.length) {
    emptyState(ctx, width, height, options.emptyText || 'No data yet');
    return;
  }

  const colors = chartPalette(data.length);
  const total = data.reduce((sum, item) => sum + (Number(item.value) || 0), 0);
  const cx = width / 2;
  const cy = height / 2;
  const outer = Math.min(width, height) / 2 - 10;
  const inner = Math.max(outer * 0.62, outer - 26);
  let angle = -Math.PI / 2;

  data.forEach((item, index) => {
    const slice = ((Number(item.value) || 0) / total) * Math.PI * 2;
    ctx.beginPath();
    ctx.arc(cx, cy, outer, angle, angle + slice - 0.02);
    ctx.arc(cx, cy, inner, angle + slice - 0.02, angle, true);
    ctx.closePath();
    ctx.fillStyle = colors[index % colors.length];
    ctx.fill();
    angle += slice;
  });

  ctx.fillStyle = cssVar('--ink', '#17251a');
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '700 22px "Iowan Old Style", Georgia, serif';
  ctx.fillText(String(total), cx, cy - 7);
  ctx.fillStyle = cssVar('--muted', '#61736a');
  ctx.font = '600 10px ui-sans-serif, system-ui, sans-serif';
  ctx.fillText(String(options.centerLabel || 'scans').toUpperCase(), cx, cy + 14);
}

export function drawLatencyChart(canvas, stages, options = {}) {
  return drawBarChart(
    canvas,
    (stages || []).map((stage) => ({ label: stage.label, value: Math.round(stage.value || 0) })),
    {
      ...options,
      valueFormat: (value) => `${value} ms`,
      emptyText: 'No latency recorded yet',
    }
  );
}

export function renderLegend(container, items) {
  if (!container) return;
  container.replaceChildren();
  const colors = chartPalette(items.length);
  items.forEach((item, index) => {
    const span = document.createElement('span');
    span.className = 'legend-item';
    const swatch = document.createElement('span');
    swatch.className = 'legend-swatch';
    swatch.style.background = colors[index % colors.length];
    const label = document.createElement('span');
    label.textContent = `${item.label} (${item.value})`;
    span.append(swatch, label);
    container.append(span);
  });
}
