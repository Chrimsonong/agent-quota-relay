/**
 * Normalization for GitHub Copilot SDK quota snapshots.
 *
 * Pure and dependency-free: no runtime imports, no clock, no I/O. The caller
 * supplies `observedAt`. Only the documented quota types and fields are
 * copied into fresh objects, so unknown SDK fields, account identifiers, and
 * error payloads never reach the normalized result.
 */

const SOURCE = 'github-copilot-sdk';
const QUOTA_TYPES = ['premium_interactions', 'chat', 'completions'];
const UNLIMITED_ENTITLEMENT = -1;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isValidPercentage(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
}

function canonicalZero(value) {
  return value === 0 ? 0 : value;
}

function toIsoOrNull(value) {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function normalizeEntitlement(type, bucket) {
  if (!isRecord(bucket)) return null;

  const entitlementRequests = bucket.entitlementRequests;
  if (
    !Number.isSafeInteger(entitlementRequests) ||
    (entitlementRequests !== UNLIMITED_ENTITLEMENT && entitlementRequests < 0)
  ) {
    return null;
  }

  const usedRequests = bucket.usedRequests;
  if (!isNonNegativeSafeInteger(usedRequests)) return null;

  const unlimited = bucket.isUnlimitedEntitlement === true || entitlementRequests === UNLIMITED_ENTITLEMENT;
  let remainingPercentage = null;
  if (!unlimited) {
    if (!isValidPercentage(bucket.remainingPercentage)) return null;
    remainingPercentage = canonicalZero(bucket.remainingPercentage);
  }

  return {
    type,
    entitlementRequests: canonicalZero(entitlementRequests),
    usedRequests: canonicalZero(usedRequests),
    remainingPercentage,
    resetAt: toIsoOrNull(bucket.resetDate),
    unlimited,
  };
}

/**
 * Normalize a raw Copilot SDK quota result into the bridge's stable shape.
 * Returns `status: 'available'` when at least one documented quota bucket is
 * valid and `status: 'unknown'` otherwise. Invalid buckets are skipped
 * individually rather than failing the whole result.
 */
export function normalizeCopilotQuotas(result, observedAt) {
  const entitlements = [];
  const snapshots = isRecord(result) ? result.quotaSnapshots : null;
  if (isRecord(snapshots)) {
    for (const type of QUOTA_TYPES) {
      const entitlement = normalizeEntitlement(type, snapshots[type]);
      if (entitlement !== null) entitlements.push(entitlement);
    }
  }

  return {
    status: entitlements.length > 0 ? 'available' : 'unknown',
    source: SOURCE,
    observedAt: toIsoOrNull(observedAt),
    entitlements,
  };
}
