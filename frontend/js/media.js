/**
 * Media helpers: file loading, drag/drop data, webcam capture, and
 * Canvas-based resize + JPEG compression. No external libraries.
 */

import { APP_CONFIG } from './config.js';
import { validateImageFile } from './guardrails.js';

export function fileToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Could not read the image file.'));
    reader.readAsDataURL(blob);
  });
}

export function dataUrlToBase64(dataUrl) {
  const index = String(dataUrl).indexOf(',');
  return index >= 0 ? String(dataUrl).slice(index + 1) : '';
}

export function loadImageFromUrl(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('The image could not be decoded.'));
    img.src = url;
  });
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Image compression failed.'))),
      type,
      quality
    );
  });
}

/**
 * Validate, downscale, and compress an image.
 * Returns { blob, mime, width, height, originalBytes, compressedBytes, base64,
 *           dataUrl, previewUrl, name, resized }.
 */
export async function prepareImage(file, limits = APP_CONFIG.limits) {
  const validation = validateImageFile(file);
  if (!validation.ok) {
    throw new Error(validation.errors[0]);
  }

  const objectUrl = URL.createObjectURL(file);
  let image;
  try {
    image = await loadImageFromUrl(objectUrl);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }

  const naturalWidth = image.naturalWidth || image.width;
  const naturalHeight = image.naturalHeight || image.height;
  if (!naturalWidth || !naturalHeight) {
    throw new Error('The image has no readable dimensions.');
  }

  const scale = Math.min(1, limits.maxDimension / Math.max(naturalWidth, naturalHeight));
  const width = Math.max(1, Math.round(naturalWidth * scale));
  const height = Math.max(1, Math.round(naturalHeight * scale));
  const alreadySmall = scale === 1 && file.size <= 1.5 * 1024 * 1024;

  let blob = file;
  let mime = file.type;
  if (!alreadySmall) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas is not available in this browser.');
    // JPEG has no alpha channel: paint a neutral backdrop first.
    ctx.fillStyle = '#f7f8f4';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(image, 0, 0, width, height);
    blob = await canvasToBlob(canvas, 'image/jpeg', limits.jpegQuality);
    mime = 'image/jpeg';
  }

  const dataUrl = await fileToDataUrl(blob);
  return {
    blob,
    mime,
    width,
    height,
    naturalWidth,
    naturalHeight,
    originalBytes: file.size,
    compressedBytes: blob.size,
    base64: dataUrlToBase64(dataUrl),
    dataUrl,
    previewUrl: URL.createObjectURL(blob),
    name: file.name || `capture-${Date.now()}.jpg`,
    resized: !alreadySmall,
  };
}

export async function fetchSample(sample) {
  const response = await fetch(sample.src, { cache: 'force-cache' });
  if (!response.ok) throw new Error('The sample image could not be loaded.');
  const blob = await response.blob();
  const name = sample.src.split('/').pop() || `${sample.id}.jpg`;
  return new File([blob], name, { type: sample.mime || blob.type || 'image/jpeg' });
}

/* ------------------------------------------------------------------ */
/* Webcam                                                              */
/* ------------------------------------------------------------------ */

export async function startCamera(videoElement) {
  if (!window.isSecureContext) {
    throw new Error('Camera access needs a secure context. Open http://127.0.0.1:8000 (not a LAN IP).');
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('This browser does not expose camera access.');
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
  } catch (error) {
    const names = {
      NotAllowedError: 'Camera permission was denied. Allow it in the browser and retry.',
      NotFoundError: 'No camera was found on this device.',
      NotReadableError: 'The camera is busy in another application.',
      SecurityError: 'Camera access is blocked in this context.',
    };
    throw new Error(names[error?.name] || 'The camera could not be started.');
  }
  videoElement.srcObject = stream;
  await videoElement.play();
  return stream;
}

export function stopCamera(stream) {
  if (!stream) return;
  for (const track of stream.getTracks()) track.stop();
}

export async function captureFrame(videoElement, limits = APP_CONFIG.limits) {
  const sourceWidth = videoElement.videoWidth;
  const sourceHeight = videoElement.videoHeight;
  if (!sourceWidth || !sourceHeight) {
    throw new Error('The camera is not ready yet.');
  }
  const scale = Math.min(1, limits.maxDimension / Math.max(sourceWidth, sourceHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(sourceWidth * scale);
  canvas.height = Math.round(sourceHeight * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas is not available in this browser.');
  ctx.drawImage(videoElement, 0, 0, canvas.width, canvas.height);
  const blob = await canvasToBlob(canvas, 'image/jpeg', limits.jpegQuality);
  return new File([blob], `camera-${Date.now()}.jpg`, { type: 'image/jpeg' });
}

export function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(2)} MB`;
}
