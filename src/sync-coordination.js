// Shared-sheet handshake with the portal. The bot publishes its lease before
// reading member rows; the portal publishes Started before checking that lease.
// Each side then checks the other, so overlapping work yields before mutation.
const LEASE_MS = 10 * 60 * 1000;
const SYNC_STATE_SHEET = 'Discord_Sync_State';
const SYNC_STATE_HEADERS = ['Run ID', 'State', 'Started At UTC', 'Lease Until UTC'];

function hasActivePortalControl(loaded, now = Date.now()) {
  if (!loaded?.values?.length) return false;
  const headers = loaded.values[0].map(value => String(value).trim().toLowerCase());
  const status = headers.indexOf('status');
  const started = headers.indexOf('started at utc');
  return loaded.values.slice(1).some(row => String(row[status]) === 'Started'
    && Date.parse(row[started]) + LEASE_MS > now);
}

function hasActiveSyncLease(loaded, now = Date.now()) {
  const row = loaded?.values?.[1];
  return Boolean(row && row[1] === 'Running' && Date.parse(row[3]) > now);
}

function hasUnfinishedQuarterTransition(loaded) {
  const values=loaded?.values||[];
  const headers=(values[0]||[]).map(value=>String(value).trim().toLowerCase());
  return values.slice(1).some(row=>row[headers.indexOf('portal committed')]==='Yes'&&['Pending','Running','Failed'].includes(row[headers.indexOf('state')]));
}

async function acquireSyncLease({ readAudit, readState, readQuarterRuns, writeState, runId, now = Date.now }) {
  if (hasActivePortalControl(await readAudit(), now()) || hasActiveSyncLease(await readState(), now()) || (readQuarterRuns&&hasUnfinishedQuarterTransition(await readQuarterRuns()))) return false;
  const startedAt = now();
  await writeState([runId, 'Running', new Date(startedAt).toISOString(), new Date(startedAt + LEASE_MS).toISOString()]);
  if (hasActivePortalControl(await readAudit(), now()) || (readQuarterRuns&&hasUnfinishedQuarterTransition(await readQuarterRuns()))) {
    await writeState([runId, 'Idle', new Date(startedAt).toISOString(), '']);
    return false;
  }
  return true;
}

module.exports = { SYNC_STATE_SHEET, SYNC_STATE_HEADERS, hasActivePortalControl, hasActiveSyncLease, hasUnfinishedQuarterTransition, acquireSyncLease };
