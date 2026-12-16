
'use strict';

const crypto = require('crypto');
const db = require('../../config/firebase');

const COLLECTION = 'webhookEventQueue';

// Queue safety limits
const MAX_PAYLOAD_BYTES = 200 * 1024;
const MAX_ATTEMPTS = 5;
const LEASE_MS = 2 * 60 * 1000;
const BASE_RETRY_MS = 30 * 1000;
const MAX_RETRY_MS = 60 * 60 * 1000;

// Terminal documents are retained briefly for debugging,
// then removed automatically by Firestore TTL.
const COMPLETED_RETENTION_MS = 3 * 24 * 60 * 60 * 1000;
const FAILED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const Timestamp = db.constructor.Timestamp;
const FieldValue = db.constructor.FieldValue;

const collection = db.collection(COLLECTION);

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
  return Buffer.byteLength(
    JSON.stringify(payload),
    'utf8'
  );
}

function getRetentionDate(milliseconds) {
  return Timestamp.fromDate(
    new Date(Date.now() + milliseconds)
  );
}

function cleanError(error) {
  return String(
    error?.message || error || 'Unknown processing error'
  ).slice(0, 500);
}

/**
 * Save one webhook event.
 *
 * eventId must be a stable unique ID from the Meta event,
 * such as a Messenger message mid or Facebook comment ID.
 *
 * Returns:
 * { queued: true, duplicate: false, queueId }
 * or
 * { queued: true, duplicate: true, queueId }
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
 * A processing event can be reclaimed after its lease expires.
 * This protects the queue if the server crashes mid-processing.
 */
async function claimEvent(queueId) {
  const id = String(queueId || '').trim();

  if (!/^[a-f0-9]{64}$/i.test(id)) {
    throw new Error('Invalid queueId.');
  }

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

    if (attempts >= MAX_ATTEMPTS) {
      transaction.update(ref, {
        status: 'failed',
        lastError: 'Maximum retry attempts reached.',
        failedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
        expireAt: getRetentionDate(FAILED_RETENTION_MS),
        leaseUntil: FieldValue.delete(),
      });

      return null;
    }

    const nextAttempts = attempts + 1;

    transaction.update(ref, {
      status: 'processing',
      attempts: nextAttempts,
      leaseUntil: Timestamp.fromDate(
        new Date(nowMs + LEASE_MS)
      ),
      updatedAt: FieldValue.serverTimestamp(),
      expireAt: FieldValue.delete(),
    });

    return {
      queueId: id,
      payload: data.payload,
      attempts: nextAttempts,
      maxAttempts: MAX_ATTEMPTS,
    };
  });
}

/**
 * Mark a successfully processed event.
 */
async function completeEvent(queueId) {
  const id = String(queueId || '').trim();

  if (!/^[a-f0-9]{64}$/i.test(id)) {
    throw new Error('Invalid queueId.');
  }

  await collection.doc(id).update({
    status: 'completed',
    completedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
    expireAt: getRetentionDate(COMPLETED_RETENTION_MS),
    leaseUntil: FieldValue.delete(),
    lastError: FieldValue.delete(),
  });

  return {
    success: true,
    status: 'completed',
  };
}

/**
 * Record a failure and schedule a retry.
 *
 * Retry delay grows exponentially:
 * 30 seconds, 60 seconds, 120 seconds, etc.
 */
async function failEvent(queueId, error) {
  const id = String(queueId || '').trim();

  if (!/^[a-f0-9]{64}$/i.test(id)) {
    throw new Error('Invalid queueId.');
  }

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

    const attempts = Number(data.attempts || 0);

    if (attempts >= MAX_ATTEMPTS) {
      transaction.update(ref, {
        status: 'failed',
        lastError: message,
        failedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
        expireAt: getRetentionDate(FAILED_RETENTION_MS),
        leaseUntil: FieldValue.delete(),
      });

      return {
        success: true,
        status: 'failed',
        attempts,
      };
    }

    const delayMs = Math.min(
      BASE_RETRY_MS * Math.pow(2, Math.max(0, attempts - 1)),
      MAX_RETRY_MS
    );

    const nextAttemptAt = Timestamp.fromDate(
      new Date(Date.now() + delayMs)
    );

    transaction.update(ref, {
      status: 'retry',
      lastError: message,
      nextAttemptAt,
      updatedAt: FieldValue.serverTimestamp(),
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
