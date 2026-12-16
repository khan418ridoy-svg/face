
'use strict';

const crypto = require('crypto');
const db = require('../../config/firebase');

const {
  Timestamp,
  FieldValue,
} = require('firebase-admin/firestore');

// --------------------------------------------------
// CONFIGURATION
// --------------------------------------------------

const COLLECTION = 'webhookEventQueue';

const MAX_PAYLOAD_BYTES = 200 * 1024;
const MAX_ATTEMPTS = 5;

// Worker must renew its lease before this period expires.
const LEASE_MS = 2 * 60 * 1000;

// Recommended worker heartbeat interval: 45 seconds.
// The worker must call renewLease() periodically.
const BASE_RETRY_MS = 30 * 1000;
const MAX_RETRY_MS = 60 * 60 * 1000;

const COMPLETED_RETENTION_MS =
  3 * 24 * 60 * 60 * 1000;

const FAILED_RETENTION_MS =
  7 * 24 * 60 * 60 * 1000;

const collection = db.collection(COLLECTION);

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

function timestampAfter(milliseconds) {
  return Timestamp.fromMillis(Date.now() + milliseconds);
}

function cleanError(error) {
  return String(
    error?.message ||
    error ||
    'Unknown processing error'
  ).slice(0, 500);
}

function getLeaseUntilMs(data) {
  return data.leaseUntil?.toMillis?.() || 0;
}

function getNextAttemptMs(data) {
  return data.nextAttemptAt?.toMillis?.() || 0;
}

function getAttempts(data) {
  const attempts = Number(data.attempts || 0);

  if (!Number.isFinite(attempts) || attempts < 0) {
    return 0;
  }

  return Math.floor(attempts);
}

// --------------------------------------------------
// ENQUEUE EVENT
// --------------------------------------------------

/**
 * Save one webhook event.
 *
 * eventId must be a stable unique ID.
 *
 * Examples:
 * - Messenger: message.mid
 * - Comment: comment_id
 *
 * Important:
 * If one webhook delivery contains multiple events,
 * the caller must provide a unique ID for each event.
 *
 * Returns:
 * {
 *   queued: true,
 *   duplicate: false,
 *   queueId: '...'
 * }
 */
async function enqueueEvent({ eventId, payload }) {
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
  const ref = collection.doc(queueId);

  const result = await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);

    // Existing event means duplicate delivery.
    if (snapshot.exists) {
      return {
        duplicate: true,
      };
    }

    transaction.create(ref, {
      status: 'queued',
      payload,
      payloadBytes,
      attempts: 0,
      maxAttempts: MAX_ATTEMPTS,
      nextAttemptAt: Timestamp.now(),
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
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

// --------------------------------------------------
// CLAIM EVENT
// --------------------------------------------------

/**
 * Atomically claim one queue event.
 *
 * A unique leaseToken is generated for each claim.
 *
 * Another worker can reclaim the event only when
 * the previous worker's lease has expired.
 *
 * Returns:
 * {
 *   queueId,
 *   payload,
 *   attempts,
 *   maxAttempts,
 *   leaseToken,
 *   leaseUntil
 * }
 *
 * Returns null if the event is not ready.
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
    const now = Date.now();

    const status = data.status;
    const attempts = getAttempts(data);

    const isReady =
      status === 'queued' ||
      status === 'retry';

    const isExpiredProcessing =
      status === 'processing' &&
      getLeaseUntilMs(data) <= now;

    if (!isReady && !isExpiredProcessing) {
      return null;
    }

    if (
      isReady &&
      getNextAttemptMs(data) > now
    ) {
      return null;
    }

    // Do not process an event beyond the attempt limit.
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
      now + LEASE_MS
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
      leaseUntil: leaseUntil.toMillis(),
    };
  });
}

// --------------------------------------------------
// RENEW LEASE
// --------------------------------------------------

/**
 * Extend the current worker's lease.
 *
 * Worker must call this periodically during processing.
 *
 * Recommended heartbeat interval: 45 seconds.
 *
 * Returns:
 * { success: true, leaseUntil: timestamp }
 *
 * Returns stale_lease or lease_expired if ownership
 * is no longer valid.
 */
async function renewLease(queueId, leaseToken) {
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

    const now = Date.now();

    if (getLeaseUntilMs(data) <= now) {
      return {
        success: false,
        status: 'lease_expired',
      };
    }

    const leaseUntil = Timestamp.fromMillis(
      now + LEASE_MS
    );

    transaction.update(ref, {
      leaseUntil,
      updatedAt: FieldValue.serverTimestamp(),
    });

    return {
      success: true,
      leaseUntil: leaseUntil.toMillis(),
    };
  });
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

    if (getLeaseUntilMs(data) <= Date.now()) {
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

// --------------------------------------------------
// FAIL EVENT / RETRY
// --------------------------------------------------

/**
 * Mark an event failed or schedule a retry.
 *
 * Requires the current worker's leaseToken.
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

    if (data.leaseToken !== token) {
      return {
        success: false,
        status: 'stale_lease',
      };
    }

    if (getLeaseUntilMs(data) <= Date.now()) {
      return {
        success: false,
        status: 'lease_expired',
      };
    }

    const attempts = getAttempts(data);

    // Final failure after maximum attempts.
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

    const delayMs = Math.min(
      BASE_RETRY_MS *
        Math.pow(2, Math.max(0, attempts - 1)),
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
      nextAttemptAt: nextAttemptAt.toMillis(),
    };
  });
}

// --------------------------------------------------
// EXPORTS
// --------------------------------------------------

module.exports = {
  enqueueEvent,
  claimEvent,
  renewLease,
  completeEvent,
  failEvent,
};
