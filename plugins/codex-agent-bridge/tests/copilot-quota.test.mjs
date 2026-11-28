import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const { normalizeCopilotQuotas } = await import('../src/copilot-quota.mjs');

const OBSERVED = '2026-11-29T01:02:03Z';
const OBSERVED_ISO = '2026-11-29T01:02:03.000Z';

function unknown(observedAt = OBSERVED_ISO) {
  return {
    status: 'unknown',
    source: 'github-copilot-sdk',
    observedAt,
    entitlements: [],
  };
}

// ---------------------------------------------------------------------------
// Zero values are data, not absence
// ---------------------------------------------------------------------------

test('zero percentage and zero usage stay available instead of becoming unknown', () => {
  const raw = {
    quotaSnapshots: {
      premium_interactions: {
        entitlementRequests: 300,
        usedRequests: 0,
        remainingPercentage: 0,
        resetDate: '2026-12-01T00:00:00Z',
      },
    },
  };
  assert.deepEqual(normalizeCopilotQuotas(raw, OBSERVED), {
    status: 'available',
    source: 'github-copilot-sdk',
    observedAt: OBSERVED_ISO,
    entitlements: [
      {
        type: 'premium_interactions',
        entitlementRequests: 300,
        usedRequests: 0,
        remainingPercentage: 0,
        resetAt: '2026-12-01T00:00:00.000Z',
        unlimited: false,
      },
    ],
  });
});

test('the provider can flag an unlimited entitlement with zero-valued counts', () => {
  const result = normalizeCopilotQuotas({
    quotaSnapshots: {
      chat: { isUnlimitedEntitlement: true, entitlementRequests: 0, usedRequests: 0, remainingPercentage: 100 },
    },
  }, OBSERVED);
  assert.equal(result.entitlements[0].unlimited, true);
  assert.equal(result.entitlements[0].remainingPercentage, null);
});

// ---------------------------------------------------------------------------
// Validation and skips
// ---------------------------------------------------------------------------

test('missing or invalid remaining percentage skips the bucket', () => {
  const invalid = [undefined, null, -1, 100.01, '0', NaN, Infinity];
  for (const remainingPercentage of invalid) {
    const bucket = { entitlementRequests: 20, usedRequests: 4 };
    if (remainingPercentage !== undefined) bucket.remainingPercentage = remainingPercentage;
    assert.deepEqual(
      normalizeCopilotQuotas({ quotaSnapshots: { chat: bucket } }, OBSERVED),
      unknown(),
      String(remainingPercentage),
    );
  }
});

test('invalid entitlement or usage counts skip the bucket', () => {
  const cases = [
    { entitlementRequests: -2, usedRequests: 0, remainingPercentage: 50 },
    { entitlementRequests: 1.5, usedRequests: 0, remainingPercentage: 50 },
    { entitlementRequests: '10', usedRequests: 0, remainingPercentage: 50 },
    { entitlementRequests: 10, usedRequests: -1, remainingPercentage: 50 },
    { entitlementRequests: 10, usedRequests: 2.5, remainingPercentage: 50 },
    { entitlementRequests: 10, usedRequests: '2', remainingPercentage: 50 },
    { entitlementRequests: 10, remainingPercentage: 50 },
    { usedRequests: 2, remainingPercentage: 50 },
    { entitlementRequests: -1 },
    { entitlementRequests: Number.MAX_SAFE_INTEGER + 1, usedRequests: 0, remainingPercentage: 50 },
  ];
  for (const bucket of cases) {
    assert.deepEqual(
      normalizeCopilotQuotas({ quotaSnapshots: { completions: bucket } }, OBSERVED),
      unknown(),
      JSON.stringify(bucket),
    );
  }
});

test('buckets with partial or invalid fields are skipped individually', () => {
  const raw = {
    quotaSnapshots: {
      premium_interactions: { entitlementRequests: 300, usedRequests: 12 },
      chat: { entitlementRequests: 50, usedRequests: 0, remainingPercentage: 80 },
      completions: { entitlementRequests: 100, usedRequests: -1, remainingPercentage: 50 },
    },
  };
  assert.deepEqual(normalizeCopilotQuotas(raw, OBSERVED), {
    status: 'available',
    source: 'github-copilot-sdk',
    observedAt: OBSERVED_ISO,
    entitlements: [
      {
        type: 'chat',
        entitlementRequests: 50,
        usedRequests: 0,
        remainingPercentage: 80,
        resetAt: null,
        unlimited: false,
      },
    ],
  });
});

// ---------------------------------------------------------------------------
// Unlimited entitlements
// ---------------------------------------------------------------------------

test('-1 entitlement means unlimited with a null percentage', () => {
  const raw = {
    quotaSnapshots: {
      premium_interactions: {
        entitlementRequests: -1,
        usedRequests: 42,
        resetDate: '2026-12-05T00:00:00Z',
      },
      chat: {
        entitlementRequests: -1,
        usedRequests: 0,
        remainingPercentage: 21,
        resetDate: 'not a date',
      },
    },
  };
  assert.deepEqual(normalizeCopilotQuotas(raw, OBSERVED), {
    status: 'available',
    source: 'github-copilot-sdk',
    observedAt: OBSERVED_ISO,
    entitlements: [
      {
        type: 'premium_interactions',
        entitlementRequests: -1,
        usedRequests: 42,
        remainingPercentage: null,
        resetAt: '2026-12-05T00:00:00.000Z',
        unlimited: true,
      },
      {
        type: 'chat',
        entitlementRequests: -1,
        usedRequests: 0,
        remainingPercentage: null,
        resetAt: null,
        unlimited: true,
      },
    ],
  });
});

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

test('only valid reset date strings become ISO timestamps', () => {
  const base = { entitlementRequests: 100, usedRequests: 1, remainingPercentage: 99 };
  const raw = {
    quotaSnapshots: {
      premium_interactions: { ...base, resetDate: '2026-12-01T08:30:00+08:00' },
      chat: { ...base, resetDate: '2026-12-01' },
      completions: { ...base, resetDate: 1764547200000 },
    },
  };
  assert.deepEqual(
    normalizeCopilotQuotas(raw, OBSERVED).entitlements.map((entry) => entry.resetAt),
    ['2026-12-01T00:30:00.000Z', '2026-12-01T00:00:00.000Z', null],
  );
});

test('observedAt is normalized like any other date string', () => {
  const raw = {
    quotaSnapshots: { chat: { entitlementRequests: 1, usedRequests: 0, remainingPercentage: 100 } },
  };
  assert.equal(
    normalizeCopilotQuotas(raw, '2026-11-29T09:00:00+09:00').observedAt,
    '2026-11-29T00:00:00.000Z',
  );
  assert.equal(normalizeCopilotQuotas(raw).observedAt, null);
  assert.equal(normalizeCopilotQuotas(raw, 1764378000000).observedAt, null);
  assert.equal(normalizeCopilotQuotas(raw, 'not a date').observedAt, null);
});

// ---------------------------------------------------------------------------
// Privacy and allowlisting
// ---------------------------------------------------------------------------

test('only documented keys survive and account/error data never leaks', () => {
  const raw = {
    account: 'octocat@example.com',
    errors: [{ message: 'token ghp_secret expired' }],
    quotaSnapshots: {
      premium_interactions: {
        entitlementRequests: 100,
        usedRequests: 5,
        remainingPercentage: 95,
        resetDate: '2026-12-01T00:00:00Z',
        accountName: 'octocat',
        organization: 'secret-org',
        error: 'boom',
      },
      mystery_type: {
        entitlementRequests: 999,
        usedRequests: 0,
        remainingPercentage: 100,
      },
    },
  };
  const out = normalizeCopilotQuotas(raw, OBSERVED);
  assert.deepEqual(out, {
    status: 'available',
    source: 'github-copilot-sdk',
    observedAt: OBSERVED_ISO,
    entitlements: [
      {
        type: 'premium_interactions',
        entitlementRequests: 100,
        usedRequests: 5,
        remainingPercentage: 95,
        resetAt: '2026-12-01T00:00:00.000Z',
        unlimited: false,
      },
    ],
  });
  const serialized = JSON.stringify(out);
  for (const secret of ['octocat', 'ghp_secret', 'secret-org', 'boom', 'mystery_type']) {
    assert.equal(serialized.includes(secret), false, `leaked ${secret}`);
  }
  assert.notEqual(out.entitlements[0], raw.quotaSnapshots.premium_interactions);
});

// ---------------------------------------------------------------------------
// Payload shape and ordering
// ---------------------------------------------------------------------------

test('invalid or missing quota payloads normalize to unknown with no entitlements', () => {
  const payloads = [
    undefined,
    null,
    0,
    'quota',
    [],
    {},
    { quotaSnapshots: null },
    { quotaSnapshots: [] },
    { quotaSnapshots: 'nope' },
    { quotaSnapshots: { premium_interactions: null, chat: [], completions: 'x' } },
    { quotaSnapshots: { premium_interactions: {} } },
  ];
  for (const payload of payloads) {
    assert.deepEqual(
      normalizeCopilotQuotas(payload, OBSERVED),
      unknown(),
      JSON.stringify(payload),
    );
  }
});

test('several distinct entitlements normalize in documented order', () => {
  const raw = {
    quotaSnapshots: {
      completions: {
        entitlementRequests: 2000,
        usedRequests: 200,
        remainingPercentage: 90,
        resetDate: '2026-12-02T00:00:00Z',
      },
      mystery: { entitlementRequests: 5, usedRequests: 0, remainingPercentage: 100 },
      premium_interactions: {
        entitlementRequests: 300,
        usedRequests: 30,
        remainingPercentage: 0,
        resetDate: '2026-12-03T00:00:00Z',
      },
      chat: { entitlementRequests: -1, usedRequests: 3 },
    },
  };
  assert.deepEqual(normalizeCopilotQuotas(raw, OBSERVED).entitlements, [
    {
      type: 'premium_interactions',
      entitlementRequests: 300,
      usedRequests: 30,
      remainingPercentage: 0,
      resetAt: '2026-12-03T00:00:00.000Z',
      unlimited: false,
    },
    {
      type: 'chat',
      entitlementRequests: -1,
      usedRequests: 3,
      remainingPercentage: null,
      resetAt: null,
      unlimited: true,
    },
    {
      type: 'completions',
      entitlementRequests: 2000,
      usedRequests: 200,
      remainingPercentage: 90,
      resetAt: '2026-12-02T00:00:00.000Z',
      unlimited: false,
    },
  ]);
});

// ---------------------------------------------------------------------------
// Module hygiene
// ---------------------------------------------------------------------------

test('module has no runtime imports and exports only the normalizer', async () => {
  const source = fs.readFileSync(new URL('../src/copilot-quota.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /^[ \t]*import\b/m);
  assert.doesNotMatch(source, /\brequire\s*\(/);
  assert.doesNotMatch(source, /\bimport\s*\(/);
  const mod = await import('../src/copilot-quota.mjs');
  assert.deepEqual(Object.keys(mod), ['normalizeCopilotQuotas']);
});
