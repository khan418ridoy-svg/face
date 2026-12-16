
'use strict';

const crypto = require('crypto');

// --------------------------------------------------
// CONFIGURATION
// --------------------------------------------------

const MAX_PAYLOAD_BYTES = 200 * 1024;
const MAX_ATTEMPTS = 5;

const LEASE_MS = 2 * 60 * 1000;

const BASE_RETRY_MS = 30 * 1000;
const MAX_RETRY_MS = 60 * 60 * 1000;

const COMPLETED_RETENTION_MS =
  3 * 24 * 60 * 60 * 1000;

const FAILED_RETENTION_MS =
  7 * 24 * 60 * 60 * 1000;

// All queue records are stored in server memory.
const queue = new Map();

// --------------------------------------------------
// VALIDATION
// --------------------------------------------------

function validateQueueId(queueId) {
  const id = String(queueId || '').trim();

  if (!/^[a-f0-9]{64}$/i.test(id)) {
    throw new Error('Invalid queueId.');
  }

  return id;
}

function validateLeaseToken(leaseToken) {
  const token = String(leaseToken || '').trim();

  if (!token || token.length > 200) {
    throw new Error('A valid leaseToken is required.');
  }

  return token;
}

function createQueueId(eventId) {
  const value = String(eventId || '').trim();

  if (!value || value.length > 1000) {
    throw new Error('A valid webhook eventId is required.');
  }

  return crypto
    .createHash('sha256')
    .update(value)
    .digest('hex');
}

function getPayloadSize(payload) {
  let serialized;

  try {
    serialized = JSON.stringify(payload);
  } catch {
    throw new Error('Webhook payload must be valid JSON.');
  }

  if (typeof serialized !== 'string') {
    throw new Error('Webhook payload is not serializable.');
  }

  return Buffer.byteLength(serialized, 'utf8');
}

function cleanError(error) {
  return String(
    error?.message ||
    error ||
    'Unknown processing error'
  ).slice(0, 500);
}

function getAttempts(data) {
  const attempts = Number(data.attempts || 0);

  if (!Number.isFinite(attempts) || attempts < 0) {
    return 0;
  }

  return Math.floor(attempts);
}

// --------------------------------------------------
// CLEANUP
// --------------------------------------------------

function cleanupExpiredEvents() {
  const now = Date.now();

  for (const [queueId, data] of queue.entries()) {
    if (
      (data.status === 'completed' ||
        data.status === 'failed') &&
      data.expireAt <= now
    ) {
      queue.delete(queueId);
    }
  }
}

// --------------------------------------------------
// ENQUEUE EVENT
// --------------------------------------------------

/**
 * Save one webhook event in server memory.
 *
 * eventId must be a stable unique ID.
 *
 * Examples:
 * - Messenger: message.mid
 * - Comment: comment_id
 *
 * Returns:
 * {
 *   queued: true,
 *   duplicate: false,
 *   queueId: '...'
 * }
 */
async function enqueueEvent({ eventId, payload }) {
  cleanupExpiredEvents();

  if (
    !payload ||
    typeof payload !== 'object' ||
    Array.isArray(payload)
  ) {
    throw new Error('Webhook payload must be an object.');
  }

  const payloadBytes = getPayloadSize(payload);

  if (payloadBytes > MAX_PAYLOAD_BYTES) {
    throw new Error(
      `Webhook payload is too large (${payloadBytes} bytes).`
    );
  }

  const queueId = createQueueId(eventId);

  // Existing event means duplicate delivery.
  if (queue.has(queueId)) {
    return {
      queued: true,
      duplicate: true,
      queueId,
    };
  }

  // Store a separate copy to avoid external mutation.
  const safePayload = JSON.parse(JSON.stringify(payload));

  const now = Date.now();

  queue.set(queueId, {
    status: 'queued',
    payload: safePayload,
    payloadBytes,
    attempts: 0,
    maxAttempts: MAX_ATTEMPTS,
    nextAttemptAt: now,
    createdAt: now,
    updatedAt: now,
    leaseToken: null,
    leaseUntil: 0,
    expireAt: 0,
    lastError: null,
  });

  return {
    queued: true,
    duplicate: false,
    queueId,
  };
}

// --------------------------------------------------
// LIST READY EVENT IDS
// --------------------------------------------------

/**
 * Return IDs ready for processing.
 *
 * Includes:
 * - queued events
 * - retry events whose retry time has arrived
 * - processing events whose lease has expired
 *
 * The route worker uses this method to discover jobs.
 */
function listReadyEventIds(limit = 20) {
  cleanupExpiredEvents();

  const safeLimit = Math.max(
    1,
    Math.min(Number(limit) || 20, 100)
  );

  const now = Date.now();
  const readyIds = [];

  for (const [queueId, data] of queue.entries()) {
    if (readyIds.length >= safeLimit) {
      break;
    }

    const isQueued =
      data.status === 'queued';

    const isRetryReady =
      data.status === 'retry' &&
      data.nextAttemptAt <= now;

    const isExpiredProcessing =
      data.status === 'processing' &&
      data.leaseUntil <= now;

    if (
      isQueued ||
      isRetryReady ||
      isExpiredProcessing
    ) {
      readyIds.push(queueId);
    }
  }

  return readyIds;
}

// --------------------------------------------------
// CLAIM EVENT
// --------------------------------------------------

/**
 * Claim one queue event.
 *
 * A unique leaseToken is generated for each claim.
 *
 * Returns null if the event is not ready.
 */
async function claimEvent(queueId) {
  cleanupExpiredEvents();

  const id = validateQueueId(queueId);
  const data = queue.get(id);

  if (!data) {
    return null;
  }

  const now = Date.now();
  const attempts = getAttempts(data);

  const isReady =
    data.status === 'queued' ||
    data.status === 'retry';

  const isExpiredProcessing =
    data.status === 'processing' &&
    data.leaseUntil <= now;

  if (!isReady && !isExpiredProcessing) {
    return null;
  }

  if (
    isReady &&
    data.nextAttemptAt > now
  ) {
    return null;
  }

  // Do not process beyond the attempt limit.
  if (attempts >= MAX_ATTEMPTS) {
    data.status = 'failed';
    data.lastError = 'Maximum retry attempts reached.';
    data.failedAt = now;
    data.updatedAt = now;
    data.expireAt = now + FAILED_RETENTION_MS;
    data.leaseToken = null;
    data.leaseUntil = 0;

    return null;
  }

  const nextAttempts = attempts + 1;
  const leaseToken = crypto.randomUUID();
  const leaseUntil = now + LEASE_MS;

  data.status = 'processing';
  data.attempts = nextAttempts;
  data.leaseToken = leaseToken;
  data.leaseUntil = leaseUntil;
  data.updatedAt = now;
  data.expireAt = 0;

  return {
    queueId: id,
    payload: data.payload,
    attempts: nextAttempts,
    maxAttempts: MAX_ATTEMPTS,
    leaseToken,
    leaseUntil,
  };
}

// --------------------------------------------------
// RENEW LEASE
// --------------------------------------------------

/**
 * Extend the current worker's lease.
 *
 * Recommended heartbeat interval: 45 seconds.
 */
async function renewLease(queueId, leaseToken) {
  const id = validateQueueId(queueId);
  const token = validateLeaseToken(leaseToken);

  const data = queue.get(id);

  if (!data) {
    return {
      success: false,
      status: 'not_found',
    };
  }

  if (data.status !== 'processing') {
    return {
      success: false,
      status: data.status || 'unknown',
    };
  }

  if (data.leaseToken !== token) {
    return {
      success: false,
      status: 'stale_lease',
    };
  }

  const now = Date.now();

  if (data.leaseUntil <= now) {
    return {
      success: false,
      status: 'lease_expired',
    };
  }

  const leaseUntil = now + LEASE_MS;

  data.leaseUntil = leaseUntil;
  data.updatedAt = now;

  return {
    success: true,
    leaseUntil,
  };
}

// --------------------------------------------------
// COMPLETE EVENT
// --------------------------------------------------

/**
 * Complete an event only if the current worker
 * still owns the valid lease.
 */
async function completeEvent(queueId, leaseToken) {
  const id = validateQueueId(queueId);
  const token = validateLeaseToken(leaseToken);

  const data = queue.get(id);

  if (!data) {
    return {
      success: false,
      status: 'not_found',
    };
  }

  if (data.status !== 'processing') {
    return {
      success: false,
      status: data.status || 'unknown',
    };
  }

  if (data.leaseToken !== token) {
    return {
      success: false,
      status: 'stale_lease',
    };
  }

  const now = Date.now();

  if (data.leaseUntil <= now) {
    return {
      success: false,
      status: 'lease_expired',
    };
  }

  data.status = 'completed';
  data.completedAt = now;
  data.updatedAt = now;
  data.expireAt = now + COMPLETED_RETENTION_MS;
  data.leaseToken = null;
  data.leaseUntil = 0;
  data.lastError = null;

  return {
    success: true,
    status: 'completed',
  };
}

// --------------------------------------------------
// FAIL EVENT / RETRY
// --------------------------------------------------

/**
 * Mark an event failed or schedule a retry.
 *
 * Retry delay:
 * Attempt 1: 30 seconds
 * Attempt 2: 60 seconds
 * Attempt 3: 120 seconds
 * Attempt 4: 240 seconds
 * Attempt 5: terminal failure
 */
async function failEvent(queueId, leaseToken, error) {
  const id = validateQueueId(queueId);
  const token = validateLeaseToken(leaseToken);

  const data = queue.get(id);
  const message = cleanError(error);

  if (!data) {
    return {
      success: false,
      status: 'not_found',
    };
  }

  if (data.status !== 'processing') {
    return {
      success: false,
      status: data.status || 'unknown',
    };
  }

  if (data.leaseToken !== token) {
    return {
      success: false,
      status: 'stale_lease',
    };
  }

  const now = Date.now();

  if (data.leaseUntil <= now) {
    return {
      success: false,
      status: 'lease_expired',
    };
  }

  const attempts = getAttempts(data);

  // Final failure after maximum attempts.
  if (attempts >= MAX_ATTEMPTS) {
    data.status = 'failed';
    data.lastError = message;
    data.failedAt = now;
    data.updatedAt = now;
    data.expireAt = now + FAILED_RETENTION_MS;
    data.leaseToken = null;
    data.leaseUntil = 0;

    return {
      success: true,
      status: 'failed',
      attempts,
    };
  }

  const delayMs = Math.min(
    BASE_RETRY_MS *
      Math.pow(2, Math.max(0, attempts - 1)),
    MAX_RETRY_MS
  );

  const nextAttemptAt = now + delayMs;

  data.status = 'retry';
  data.lastError = message;
  data.nextAttemptAt = nextAttemptAt;
  data.updatedAt = now;
  data.leaseToken = null;
  data.leaseUntil = 0;
  data.expireAt = 0;

  return {
    success: true,
    status: 'retry',
    attempts,
    retryAfterMs: delayMs,
    nextAttemptAt,
  };
}

// --------------------------------------------------
// EXPORTS
// --------------------------------------------------

module.exports = {
  enqueueEvent,
  listReadyEventIds,
  claimEvent,
  renewLease,
  completeEvent,
  failEvent,
};
