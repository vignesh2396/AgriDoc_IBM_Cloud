/**
 * Non-secret application defaults.
 *
 * Nothing in this file is a credential. The deployment id is discovered from
 * the local proxy's /api/health response (or entered by hand in Direct mode).
 */

export const APP_CONFIG = Object.freeze({
  appName: 'Agri Doctor',
  version: '1.0.0',
  apiVersion: '2024-05-31',

  proxy: Object.freeze({
    health: '/api/health',
    score: '/api/score',
  }),

  limits: Object.freeze({
    maxBytes: 5 * 1024 * 1024,
    maxDimension: 1600,
    minDimension: 64,
    jpegQuality: 0.82,
    maxNotes: 500,
    maxHistory: 100,
    requestTimeoutMs: 180000,
  }),

  allowedMime: Object.freeze(['image/jpeg', 'image/png', 'image/webp']),

  storageKeys: Object.freeze({
    history: 'agri.history.v1',
    metrics: 'agri.metrics.v1',
    guardrails: 'agri.guardrails.v1',
    theme: 'agri.theme',
    authMode: 'agri.authMode',
    direct: 'agri.direct',
    bearer: 'agri.bearer',
  }),

  modes: Object.freeze({
    diagnose: Object.freeze({
      label: 'Live Diagnose',
      short: 'Live',
      hint: 'Runs the live two-agent pipeline. Uses model tokens and requires available quota.',
      endpointMode: 'diagnose',
    }),
    preview: Object.freeze({
      label: 'Server Preview',
      short: 'Preview',
      hint: 'Validates the image and guardrails, then returns clearly labeled simulated output. Uses 0 model tokens.',
      endpointMode: 'preview',
    }),
    offline: Object.freeze({
      label: 'Offline Preview',
      short: 'Offline',
      hint: 'Runs a local color/lesion heuristic in this browser. No image leaves your device and no tokens are used.',
      endpointMode: 'offline',
    }),
  }),

  samples: Object.freeze([
    Object.freeze({
      id: 'healthy',
      label: 'Healthy leaf',
      src: 'assets/samples/healthy_leaf.jpg',
      mime: 'image/jpeg',
      crop: 'tomato',
    }),
    Object.freeze({
      id: 'early-blight',
      label: 'Early blight',
      src: 'assets/samples/early_blight.jpg',
      mime: 'image/jpeg',
      crop: 'tomato',
    }),
    Object.freeze({
      id: 'leaf-spot',
      label: 'Leaf spot',
      src: 'assets/samples/leaf_spot.jpg',
      mime: 'image/jpeg',
      crop: 'tomato',
    }),
  ]),

  crops: Object.freeze([
    'apple', 'banana', 'barley', 'bean', 'brinjal', 'cabbage', 'chickpea',
    'chilli', 'citrus', 'cocoa', 'coconut', 'coffee', 'corn', 'cotton',
    'cucumber', 'garlic', 'ginger', 'grape', 'groundnut', 'horse gram',
    'horseradish', 'jute', 'lentil',
    'maize', 'mango', 'millet', 'oats', 'okra', 'onion', 'papaya', 'pea',
    'pepper', 'pigeon pea', 'pineapple', 'potato', 'pumpkin', 'rice',
    'rubber', 'sorghum', 'soybean', 'spinach', 'strawberry', 'sugarcane',
    'sunflower', 'sweet potato', 'tea', 'tomato', 'turmeric', 'watermelon',
    'wheat',
  ]),

  disclaimer:
    'Agri Doctor is an AI-assisted screening tool, not a substitute for a ' +
    'certified agronomist, plant pathologist, or local extension service. ' +
    'Always verify a diagnosis before applying chemicals, and follow the ' +
    'product label and local regulations.',
});

export const MODE_KEYS = Object.freeze(Object.keys(APP_CONFIG.modes));
