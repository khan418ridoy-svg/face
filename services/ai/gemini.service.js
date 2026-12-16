
'use strict';

/**
 * Nishat Fashion
 * Central Gemini AI Service
 *
 * Features:
 * - Multiple Gemini API keys
 * - API key validation
 * - Automatic model discovery
 * - Preferred model priority
 * - Model and API key rotation
 * - Retry and fallback
 * - Text and image support
 * - JSON extraction
 * - Request timeout
 * - No API key exposure
 *
 * Node.js 18+
 */

const BASE_URL =
  'https://generativelanguage.googleapis.com/v1beta';

// --------------------------------------------------
// CONFIGURATION
// --------------------------------------------------

const CONFIG = {
  keyTimeout: Number(process.env.GEMINI_KEY_TIMEOUT_MS) || 10000,

  modelTimeout: Number(process.env.GEMINI_MODEL_TIMEOUT_MS) || 15000,

  requestTimeout: Number(process.env.GEMINI_TIMEOUT_MS) || 30000,

  modelCacheTTL: Number(process.env.GEMINI_MODEL_CACHE_TTL) || 3600000,

  maxAttempts: Math.max(
    0,
    Number(process.env.GEMINI_MAX_ATTEMPTS) || 0
  ),

  maxOutputTokens: Math.max(
    256,
    Number(process.env.GEMINI_MAX_OUTPUT_TOKENS) || 4096
  ),

  temperature: Number.isFinite(Number(process.env.GEMINI_TEMPERATURE))
    ? Number(process.env.GEMINI_TEMPERATURE)
    : 0.2
};

const SKIP_MODELS =
  /embed|aqa|imagen|tts|image|live|audio|robotics|computer-use|veo|learnlm|gemma|transcribe/i;

let modelCache = {
  list: [],
  at: 0
};

let keyCursor = 0;

// --------------------------------------------------
// API KEYS
// --------------------------------------------------

function getKeys() {
  const configured =
    process.env.GEMINI_API_KEYS ||
    process.env.GEMINI_API_KEY ||
    '';

  return [
    ...new Set(
      configured
        .split(',')
        .map(key => key.trim())
        .filter(Boolean)
    )
  ];
}

// --------------------------------------------------
// MODEL CONFIGURATION
// --------------------------------------------------

function normalizeModel(name) {
  return String(name || '')
    .trim()
    .replace(/^models\//i, '');
}

function getPreferredModels() {
  const values = [
    process.env.GEMINI_MODEL || '',
    process.env.GEMINI_MODELS || ''
  ];

  return [
    ...new Set(
      values
        .flatMap(value => value.split(','))
        .map(normalizeModel)
        .filter(Boolean)
    )
  ];
}

function modelRank(name) {
  let rank = /flash-lite/i.test(name)
    ? 1
    : /flash/i.test(name)
      ? 0
      : 2;

  if (/preview|exp/i.test(name)) {
    rank += 3;
  }

  return rank;
}

// --------------------------------------------------
// SAFE ERROR HANDLING
// --------------------------------------------------

function sanitizeError(message, keys = []) {
  let output = String(message || 'Unknown error');

  for (const key of keys) {
    if (key) {
      output = output.split(key).join('[REDACTED]');
    }
  }

  return output.slice(0, 1500);
}

async function readResponseError(response, keys = []) {
  const body = await response.text().catch(() => '');

  return {
    status: response.status,
    body: sanitizeError(body, keys)
  };
}

function isInvalidApiKey(status, body) {
  if (status !== 400 && status !== 403) {
    return false;
  }

  return /API_KEY_INVALID|API key not valid|API key is invalid/i.test(
    String(body || '')
  );
}

// --------------------------------------------------
// VALIDATE API KEYS
// --------------------------------------------------

async function validateApiKeys(keys = getKeys()) {
  const validKeys = [];
  const invalidKeys = [];

  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];

    try {
      const params = new URLSearchParams({
        pageSize: '1',
        key
      });

      const response = await fetch(
        `${BASE_URL}/models?${params.toString()}`,
        {
          signal: AbortSignal.timeout(CONFIG.keyTimeout)
        }
      );

      if (response.ok) {
        validKeys.push(key);
        continue;
      }

      const error = await readResponseError(response, keys);

      if (isInvalidApiKey(error.status, error.body)) {
        invalidKeys.push(i + 1);
        continue;
      }

      // Quota, permission, or temporary API errors
      // do not automatically mean the key is invalid.
      validKeys.push(key);

    } catch (error) {
      // Network/timeout errors are not proof of invalid keys.
      validKeys.push(key);
    }
  }

  return {
    validKeys,
    invalidKeys,
    totalKeys: keys.length
  };
}

// --------------------------------------------------
// MODEL DISCOVERY
// --------------------------------------------------

async function fetchModelsForKey(key) {
  const models = [];

  let pageToken = '';

  for (let page = 0; page < 10; page++) {
    try {
      const params = new URLSearchParams({
        pageSize: '200',
        key
      });

      if (pageToken) {
        params.set('pageToken', pageToken);
      }

      const response = await fetch(
        `${BASE_URL}/models?${params.toString()}`,
        {
          signal: AbortSignal.timeout(CONFIG.modelTimeout)
        }
      );

      if (!response.ok) {
        break;
      }

      const data = await response.json();

      for (const model of data.models || []) {
        const name = normalizeModel(model.name);

        const methods =
          model.supportedGenerationMethods || [];

        if (!/^gemini/i.test(name)) continue;

        if (!methods.includes('generateContent')) continue;

        if (SKIP_MODELS.test(name)) continue;

        models.push(name);
      }

      pageToken = data.nextPageToken || '';

      if (!pageToken) break;

    } catch (error) {
      break;
    }
  }

  return models;
}

// --------------------------------------------------
// LOAD AVAILABLE MODELS
// --------------------------------------------------

async function loadModels(
  keys = getKeys(),
  forceRefresh = false
) {
  if (
    !forceRefresh &&
    modelCache.list.length &&
    Date.now() - modelCache.at < CONFIG.modelCacheTTL
  ) {
    return [...modelCache.list];
  }

  const discovered = new Set();

  for (const key of keys) {
    const models = await fetchModelsForKey(key);

    for (const model of models) {
      discovered.add(model);
    }
  }

  const list = [...discovered].sort(
    (a, b) =>
      modelRank(a) - modelRank(b) ||
      b.localeCompare(a)
  );

  if (list.length) {
    modelCache = {
      list,
      at: Date.now()
    };
  }

  return [...modelCache.list];
}

// --------------------------------------------------
// BUILD MODEL PRIORITY
// --------------------------------------------------

function buildModelList(discovered = []) {
  const preferred = getPreferredModels();

  const models = [
    ...preferred,
    ...discovered
  ];

  return [
    ...new Set(
      models
        .map(normalizeModel)
        .filter(Boolean)
    )
  ];
}

// --------------------------------------------------
// JSON EXTRACTION
// --------------------------------------------------

function extractJSON(responseText) {
  if (!responseText || !String(responseText).trim()) {
    throw new Error('Gemini returned an empty response.');
  }

  let cleaned = String(responseText)
    .replace(/```json/gi, '')
    .replace(/```/g, '')
    .trim();

  // Direct JSON
  try {
    return JSON.parse(cleaned);
  } catch (_) {
    // Try extracting JSON from surrounding text.
  }

  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');

  if (start === -1 || end <= start) {
    throw new Error('Valid JSON object not found in Gemini response.');
  }

  cleaned = cleaned.slice(start, end + 1);

  try {
    return JSON.parse(cleaned);
  } catch (error) {
    throw new Error(
      `Gemini returned invalid JSON: ${error.message}`
    );
  }
}

// --------------------------------------------------
// NORMALIZE REQUEST PARTS
// --------------------------------------------------

function normalizeParts(parts, systemText) {
  if (!Array.isArray(parts) || !parts.length) {
    throw new Error('Gemini request parts must be a non-empty array.');
  }

  const textParts = [];
  const imageParts = [];

  for (const part of parts) {
    if (part && typeof part.text === 'string') {
      textParts.push(part);
      continue;
    }

    if (part && part.inlineData) {
      const mimeType = String(
        part.inlineData.mimeType || ''
      );

      const data = String(
        part.inlineData.data || ''
      );

      if (!mimeType || !data) {
        throw new Error('Invalid Gemini image data.');
      }

      imageParts.push({
        inlineData: {
          mimeType,
          data
        }
      });

      continue;
    }

    throw new Error('Unsupported Gemini request part.');
  }

  const requestParts = [
    {
      text:
        `${String(systemText || '').trim()}\n\n` +
        'IMPORTANT: Follow the instructions carefully. ' +
        'Return only the requested response format.\n\n' +
        textParts.map(part => part.text).join('\n\n')
    },
    ...imageParts
  ];

  return requestParts;
}

// --------------------------------------------------
// GEMINI API REQUEST
// --------------------------------------------------

async function requestGemini(
  model,
  key,
  parts,
  systemText,
  timeoutMs
) {
  const url =
    `${BASE_URL}/models/${encodeURIComponent(model)}` +
    `:generateContent?key=${encodeURIComponent(key)}`;

  const requestParts = normalizeParts(parts, systemText);

  const response = await fetch(url, {
    method: 'POST',

    headers: {
      'Content-Type': 'application/json'
    },

    signal: AbortSignal.timeout(timeoutMs),

    body: JSON.stringify({
      contents: [
        {
          role: 'user',
          parts: requestParts
        }
      ],

      generationConfig: {
        temperature: CONFIG.temperature,
        maxOutputTokens: CONFIG.maxOutputTokens
      }
    })
  });

  if (!response.ok) {
    const error = await readResponseError(
      response,
      [key]
    );

    throw new Error(
      `Gemini HTTP ${error.status}: ${error.body}`
    );
  }

  const result = await response.json();

  const candidate = result?.candidates?.[0];

  if (!candidate) {
    const reason =
      result?.promptFeedback?.blockReason ||
      'No candidate returned';

    throw new Error(`Gemini response: ${reason}`);
  }

  if (
    candidate.finishReason === 'SAFETY' ||
    candidate.finishReason === 'RECITATION'
  ) {
    throw new Error(
      `Gemini response blocked: ${candidate.finishReason}`
    );
  }

  const responseText = (
    candidate.content?.parts || []
  )
    .map(part => part.text || '')
    .join('')
    .trim();

  if (!responseText) {
    throw new Error('Gemini returned no text content.');
  }

  return {
    text: responseText,
    finishReason: candidate.finishReason || '',
    usageMetadata: result.usageMetadata || null
  };
}

// --------------------------------------------------
// CENTRAL GEMINI CALL
// --------------------------------------------------

async function callGemini(
  parts,
  systemText,
  options = {}
) {
  const timeoutMs = Math.max(
    1000,
    Number(options.timeoutMs) || CONFIG.requestTimeout
  );

  const forceRefresh = Boolean(options.forceRefresh);

  const requestedMaxAttempts = Number(options.maxAttempts);

  const maxAttempts = Number.isFinite(requestedMaxAttempts)
    ? Math.max(1, requestedMaxAttempts)
    : CONFIG.maxAttempts;

  const keys = getKeys();

  if (!keys.length) {
    throw new Error(
      'GEMINI_API_KEYS or GEMINI_API_KEY is missing from .env.'
    );
  }

  const validation = await validateApiKeys(keys);

  const validKeys = validation.validKeys;

  if (!validKeys.length) {
    throw new Error(
      'No usable Gemini API key found. Check your API keys.'
    );
  }

  const discovered = await loadModels(
    validKeys,
    forceRefresh
  );

  const models = buildModelList(discovered);

  if (!models.length) {
    throw new Error(
      'No Gemini models found. Configure GEMINI_MODEL or check API access.'
    );
  }

  const errors = [];

  let attempts = 0;

  for (const model of models) {
    for (let i = 0; i < validKeys.length; i++) {
      if (
        maxAttempts > 0 &&
        attempts >= maxAttempts
      ) {
        break;
      }

      const keyIndex =
        (keyCursor + i) % validKeys.length;

      const key = validKeys[keyIndex];

      attempts++;

      try {
        console.log(
          `[Gemini] Attempt ${attempts}: ${model}`
        );

        const result = await requestGemini(
          model,
          key,
          parts,
          systemText,
          timeoutMs
        );

        keyCursor = (
          keyIndex + 1
        ) % validKeys.length;

        console.log(
          `[Gemini] Success: ${model} | Attempts: ${attempts}`
        );

        return {
          text: result.text,
          model,
          attempts,
          finishReason: result.finishReason,
          usageMetadata: result.usageMetadata
        };

      } catch (error) {
        const message = sanitizeError(
          error.message,
          keys
        );

        errors.push({
          model,
          keyNumber: keyIndex + 1,
          error: message
        });

        console.error(
          `[Gemini] Failed: ${model} | Key #${keyIndex + 1} | ${message}`
        );
      }
    }

    if (
      maxAttempts > 0 &&
      attempts >= maxAttempts
    ) {
      break;
    }
  }

  const summary = errors
    .slice(-30)
    .map(item =>
      `${item.model} | Key #${item.keyNumber}: ${item.error}`
    )
    .join('\n');

  throw new Error(
    `All Gemini attempts failed.\n` +
    `Valid keys: ${validKeys.length}/${keys.length}\n` +
    `Invalid keys: ${validation.invalidKeys.length}\n` +
    `Total attempts: ${attempts}\n\n` +
    summary
  );
}

// --------------------------------------------------
// JSON GENERATION HELPER
// --------------------------------------------------

async function generateJSON(
  parts,
  systemText,
  options = {}
) {
  const result = await callGemini(
    parts,
    systemText,
    options
  );

  const json = extractJSON(result.text);

  return {
    json,
    model: result.model,
    attempts: result.attempts,
    finishReason: result.finishReason,
    usageMetadata: result.usageMetadata
  };
}

// --------------------------------------------------
// STATUS / DIAGNOSTICS
// --------------------------------------------------

function getGeminiStatus() {
  const keys = getKeys();

  return {
    configured: keys.length > 0,
    totalKeys: keys.length,
    preferredModels: getPreferredModels(),
    discoveredModels: [...modelCache.list],
    modelCacheAge: modelCache.at
      ? Date.now() - modelCache.at
      : null,
    settings: {
      timeoutMs: CONFIG.requestTimeout,
      modelCacheTTL: CONFIG.modelCacheTTL,
      maxAttempts: CONFIG.maxAttempts,
      maxOutputTokens: CONFIG.maxOutputTokens
    }
  };
}

// --------------------------------------------------
// EXPORTS
// --------------------------------------------------

module.exports = {
  callGemini,
  generateJSON,

  extractJSON,

  getKeys,
  getPreferredModels,
  getGeminiStatus,

  validateApiKeys,
  loadModels,
  buildModelList
};
