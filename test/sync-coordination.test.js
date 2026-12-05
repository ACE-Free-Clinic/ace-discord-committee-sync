const test = require('node:test');
const assert = require('node:assert/strict');
const { hasActivePortalControl, hasActiveSyncLease, acquireSyncLease } = require('../src/sync-coordination');
const now = Date.parse('2026-12-05T20:00:00Z');
const audit = (status = 'Started', started = now) => ({ values: [['Started At UTC', 'Status'], [new Date(started).toISOString(), status]] });
const state = (until = now + 600000) => ({ values: [['Run ID', 'State', 'Started At UTC', 'Lease Until UTC'], ['previous', 'Running', new Date(now).toISOString(), new Date(until).toISOString()]] });

test('only recent Started portal actions and unexpired Running bot leases block sync', () => {
  assert.equal(hasActivePortalControl(null, now), false);
  assert.equal(hasActivePortalControl(audit(), now), true);
  assert.equal(hasActivePortalControl(audit('Completed'), now), false);
  assert.equal(hasActivePortalControl(audit('Failed'), now), false);
  assert.equal(hasActivePortalControl(audit('Started', now - 600001), now), false);
  assert.equal(hasActiveSyncLease(state(), now), true);
  assert.equal(hasActiveSyncLease(state(now - 1), now), false);
});

test('scheduled work yields before acquiring a lease when a portal action or another sync is active', async () => {
  for (const activePortal of [true, false]) {
    const writes = [];
    const result = await acquireSyncLease({ runId: 'new', now: () => now,
      readAudit: async () => activePortal ? audit() : null,
      readState: async () => activePortal ? null : state(),
      writeState: async row => writes.push(row)
    });
    assert.equal(result, false);
    assert.equal(writes.length, 0);
  }
});

test('the second portal check closes the gap between the first check and claiming the sync lease', async () => {
  let reads = 0;
  const writes = [];
  const result = await acquireSyncLease({ runId: 'new', now: () => now,
    readAudit: async () => ++reads === 1 ? null : audit(), readState: async () => null,
    writeState: async row => writes.push(row)
  });
  assert.equal(result, false);
  assert.deepEqual(writes.map(row => row[1]), ['Running', 'Idle']);
});

test('sync claims a bounded lease before reading members and can recover from an expired run', async () => {
  const writes = [];
  const result = await acquireSyncLease({ runId: 'new', now: () => now,
    readAudit: async () => null, readState: async () => state(now - 1), writeState: async row => writes.push(row)
  });
  assert.equal(result, true);
  assert.equal(writes[0][0], 'new');
  assert.equal(Date.parse(writes[0][3]), now + 600000);
});
