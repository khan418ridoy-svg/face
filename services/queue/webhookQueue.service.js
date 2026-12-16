
'use strict';

const crypto = require('crypto');
const db = require('../../config/firebase');

const {
  Timestamp,
  FieldValue,
} = require('firebase-admin/firestore');

const COLLECTION = 'webhookEventQueue';

// Queue safety limits
const MAX_PAYLOAD_BYTES = 200 * 1024;
const MAX_ATTEMPTS = 5;
const LEASE_MS = 2 * 60 * 1000;
const BASE_RETRY_MS = 30 * 1000;
const MAX_RETRY_MS = 60 * 60 * 1000;

// Terminal document retention
const COMPLETED_RETENTION_MS = 3 * 24 * 60 * 60 * 1000;
const FAILED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const collection = db.collection(COLLECTION);

/**
 * Validate and create a deterministic queue document ID.
 */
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

/**
 * Safely calculate JSON payload size.
 */
function getPayloadSize(payload) {
  let serialized;

  try {
    serialized = JSON.stringify(payload);
  } catch {
    throw new Error('Webhook payload must be valid JSON.');
  }

  if (typeof serialized !== 'string') {
    throw new Error('Webhook payload must be serializable JSON.');
  }

  return Buffer.byteLength(serialized, 'utf8');
}

/**
 * Generate a Firestore timestamp.
 */
function timestampAfter(milliseconds) {
  return Timestamp.fromMillis(Date.now() + milliseconds);
}

/**
 * Normalize error messages before storing.
 */
function cleanError(error) {
  return String(
    error?.message || error || 'Unknown processing error'
  ).slice(0, 500);
}

/**
 * Validate queue document ID.
 */
function validateQueueId(queueId) {
  const id = String(queueId || '').trim();

  if (!/^[a-f0-9]{64}$/i.test(id)) {
    throw new Error('Invalid queueId.');
  }

  return id;
}

/**
 * Validate worker lease token.
 */
function validateLeaseToken(leaseToken) {
  const token = String(leaseToken || '').trim();

  if (!token || token.length > 200) {
    throw new Error('A valid leaseToken is required.');
  }

  return token;
}

/**
 * Save one webhook event.
 *
 * eventId must be a stable unique ID from Meta,
 * such as a Messenger message mid or Facebook comment ID.
 *
 * Returns:
 * {
 *   queued: true,
 *   duplicate: false,
 *   queueId
 * }
 */
async function enqueueEvent({ eventId, payload }) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Webhook payload must be an object.');
  }

  const payloadBytes = getPayloadSize(payload);

  if (payloadBytes > MAX_PAYLOAD_BYTES) {
    throw new Error(
      `Webhook payload is too large (${payloadBytes} bytes).`
    );
  }

  const queueId = createQueueId(eventId);
  const ref = collection.doc(queueId);

  const result = await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);

    if (snapshot.exists) {
      return {
        duplicate: true,
      };
    }

    const now = Timestamp.now();

    transaction.create(ref, {
      status: 'queued',
      payload,
      attempts: 0,
      maxAttempts: MAX_ATTEMPTS,
      nextAttemptAt: now,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      payloadBytes,
    });

    return {
      duplicate: false,
    };
  });

  return {
    queued: true,
    duplicate: result.duplicate,
    queueId,
  };
}

/**
 * Atomically claim one queue document.
 *
 * A unique leaseToken is generated for every successful claim.
 * Only the worker holding the current token can complete or fail it.
 *
 * Expired processing events can be reclaimed by another worker.
 *
 * Returns:
 * {
 *   queueId,
 *   payload,
 *   attempts,
 *   maxAttempts,
 *   leaseToken
 * }
 *
 * Returns null when the event is not ready.
 */
async function claimEvent(queueId) {
  const id = validateQueueId(queueId);
  const ref = collection.doc(id);

  return db.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);

    if (!snapshot.exists) {
      return null;
    }

    const data = snapshot.data();
    const nowMs = Date.now();

    const status = data.status;

    const nextAttemptMs =
      data.nextAttemptAt?.toMillis?.() || 0;

    const leaseUntilMs =
      data.leaseUntil?.toMillis?.() || 0;

    const isReady =
      status === 'queued' ||
      status === 'retry';

    const isExpiredLease =
      status === 'processing' &&
      leaseUntilMs <= nowMs;

    if (!isReady && !isExpiredLease) {
      return null;
    }

    if (isReady && nextAttemptMs > nowMs) {
      return null;
    }

    const attempts = Number(data.attempts || 0);

    // Stop events that have exhausted their retry limit.
    if (attempts >= MAX_ATTEMPTS) {
      transaction.update(ref, {
        status: 'failed',
        lastError: 'Maximum retry attempts reached.',
        failedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
        expireAt: timestampAfter(FAILED_RETENTION_MS),
        leaseToken: FieldValue.delete(),
        leaseUntil: FieldValue.delete(),
      });

      return null;
    }

    const nextAttempts = attempts + 1;
    const leaseToken = crypto.randomUUID();

    const leaseUntil = Timestamp.fromMillis(
      nowMs + LEASE_MS
    );

    transaction.update(ref, {
      status: 'processing',
      attempts: nextAttempts,
      leaseToken,
      leaseUntil,
      updatedAt: FieldValue.serverTimestamp(),
      expireAt: FieldValue.delete(),
    });

    return {
      queueId: id,
      payload: data.payload,
      attempts: nextAttempts,
      maxAttempts: MAX_ATTEMPTS,
      leaseToken,
    };
  });
}

/**
 * Mark a successfully processed event.
 *
 * IMPORTANT:
 * leaseToken must be the token returned by claimEvent().
 *
 * A stale worker cannot complete an event claimed by another worker.
 */
async function completeEvent(queueId, leaseToken) {
  const id = validateQueueId(queueId);
  const token = validateLeaseToken(leaseToken);

  const ref = collection.doc(id);

  return db.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);

    if (!snapshot.exists) {
      return {
        success: false,
        status: 'not_found',
      };
    }

    const data = snapshot.data();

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

    const leaseUntilMs =
      data.leaseUntil?.toMillis?.() || 0;

    if (leaseUntilMs <= Date.now()) {
      return {
        success: false,
        status: 'lease_expired',
      };
    }

    transaction.update(ref, {
      status: 'completed',
      completedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      expireAt: timestampAfter(COMPLETED_RETENTION_MS),
      leaseToken: FieldValue.delete(),
      leaseUntil: FieldValue.delete(),
      lastError: FieldValue.delete(),
    });

    return {
      success: true,
      status: 'completed',
    };
  });
}

/**
 * Record a processing failure and schedule a retry.
 *
 * IMPORTANT:
 * leaseToken must be the token returned by claimEvent().
 *
 * Retry delay:
 * 30 seconds, 60 seconds, 120 seconds, etc.
 *
 * Maximum attempts: 5
 */
async function failEvent(queueId, leaseToken, error) {
  const id = validateQueueId(queueId);
  const token = validateLeaseToken(leaseToken);

  const ref = collection.doc(id);
  const message = cleanError(error);

  return db.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);

    if (!snapshot.exists) {
      return {
        success: false,
        status: 'not_found',
      };
    }

    const data = snapshot.data();

    if (data.status !== 'processing') {
      return {
        success: false,
        status: data.status || 'unknown',
      };
    }

    // Reject a worker whose claim has been replaced.
    if (data.leaseToken !== token) {
      return {
        success: false,
        status: 'stale_lease',
      };
    }

    const leaseUntilMs =
      data.leaseUntil?.toMillis?.() || 0;

    if (leaseUntilMs <= Date.now()) {
      return {
        success: false,
        status: 'lease_expired',
      };
    }

    const attempts = Number(data.attempts || 0);

    // No more retries.
    if (attempts >= MAX_ATTEMPTS) {
      transaction.update(ref, {
        status: 'failed',
        lastError: message,
        failedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
        expireAt: timestampAfter(FAILED_RETENTION_MS),
        leaseToken: FieldValue.delete(),
        leaseUntil: FieldValue.delete(),
      });

      return {
        success: true,
        status: 'failed',
        attempts,
      };
    }

    // Exponential backoff.
    const delayMs = Math.min(
      BASE_RETRY_MS * Math.pow(2, Math.max(0, attempts - 1)),
      MAX_RETRY_MS
    );

    const nextAttemptAt = Timestamp.fromMillis(
      Date.now() + delayMs
    );

    transaction.update(ref, {
      status: 'retry',
      lastError: message,
      nextAttemptAt,
      updatedAt: FieldValue.serverTimestamp(),
      leaseToken: FieldValue.delete(),
      leaseUntil: FieldValue.delete(),
      expireAt: FieldValue.delete(),
    });

    return {
      success: true,
      status: 'retry',
      attempts,
      retryAfterMs: delayMs,
    };
  });
}

module.exports = {
  enqueueEvent,
  claimEvent,
  completeEvent,
  failEvent,
};
