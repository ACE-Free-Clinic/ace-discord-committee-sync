const { gzipSync } = require('node:zlib');
const { google } = require('googleapis');
const { SYNC_STATE_SHEET, SYNC_STATE_HEADERS } = require('./sync-coordination');
const { fetchQuarterDiscordSnapshot, createQuarterDiscordClient, runQuarterTransitionsFromEnv } = require('./quarter-transition');

const QUEUE_SHEET = 'Discord_Control_Transport';
const WORKER_SHEET = 'Discord_Control_Worker';
const REQUEST_HEADERS = ['Request ID', 'Created At UTC', 'Requestor UID', 'Guild ID', 'Method', 'Path', 'Reason', 'State', 'HTTP Status', 'Result Encoding'];
const CHUNK_SIZE = 32000;
const RESULT_COLUMNS = 64;
const MAX_AGE = 180000;

function validateControlRequest(row, guildId, now = Date.now()) {
  const [id, created, uid, requestedGuild, rawMethod, path, reason, state] = row.map(value => String(value ?? ''));
  if (state !== 'Pending') throw new Error('Request is not pending.');
  if (!/^[a-zA-Z0-9-]{1,80}$/.test(id) || !uid) throw new Error('Invalid request identity.');
  const createdAt = Date.parse(created);
  if (!Number.isFinite(createdAt) || createdAt > now + 10000 || createdAt + MAX_AGE < now) throw new Error('The request expired. Refresh the portal and try again.');
  if (requestedGuild !== guildId || !/^\d{17,20}$/.test(guildId)) throw new Error('The portal server ID does not match the bot server ID.');
  const method = rawMethod.toLowerCase();
  const base = `/guilds/${guildId}`;
  const memberId = '\\d{17,20}';
  const read = path === '/users/@me' || path === base || path === `${base}/roles`
    || new RegExp(`^${base}/members/${memberId}$`).test(path)
    || new RegExp(`^${base}/members\\?limit=1000&after=(?:0|${memberId})$`).test(path);
  const roleChange = new RegExp(`^${base}/members/${memberId}/roles/${memberId}$`).test(path);
  const quarterPreview = method === 'quarter_preview' && path === '/quarter-transition';
  if (!(method === 'get' && read) && !(['put', 'delete'].includes(method) && roleChange) && !quarterPreview) throw new Error('This Discord operation is not allowed by the portal worker.');
  if (reason.length > 400) throw new Error('Invalid audit reason.');
  return { id, uid, method, path, reason, guildId };
}

function encodeControlResult(status, bodyText) {
  const encoded = gzipSync(Buffer.from(String(bodyText || '{}'), 'utf8')).toString('base64');
  if (encoded.length > CHUNK_SIZE * RESULT_COLUMNS) throw new Error('Discord response is too large for the portal transport.');
  const chunks = Array.from({ length: RESULT_COLUMNS }, (_, i) => encoded.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE));
  return ['Completed', status, 'gzip-base64', ...chunks];
}

function assertRequestorIsAdmin(values, uid) {
  const headers = (values[0] || []).map(value => String(value).trim().toLowerCase());
  const uidCol = headers.indexOf('uid');
  const roleCol = headers.indexOf('role');
  const found = values.slice(1).filter(row => String(row[uidCol] || '').trim() === uid);
  if (uidCol < 0 || roleCol < 0 || found.length !== 1 || !['President', 'Dev'].includes(String(found[0][roleCol] || '').trim())) {
    throw new Error('The requestor is no longer an active President or Dev. Sign in again before using Discord controls.');
  }
}

async function performDiscordRequest(request, token, fetchImpl = fetch) {
  if(request.method==='quarter_preview'){
    const guildId=request.guildId || request.requestedGuild;
    if(!guildId)throw new Error('Quarter preview server is missing.');
    const snapshot=await fetchQuarterDiscordSnapshot({guildId,discord:createQuarterDiscordClient(token,fetchImpl)});
    return encodeControlResult(200,JSON.stringify(snapshot));
  }
  const headers = { Authorization: `Bot ${token}`, 'User-Agent': 'DiscordBot (https://github.com/ACE-Free-Clinic/ace-discord-committee-sync, 1.0)' };
  if (request.reason) headers['X-Audit-Log-Reason'] = encodeURIComponent(request.reason);
  for (let attempt = 0; ; attempt++) {
    const response = await fetchImpl(`https://discord.com/api/v10${request.path}`, { method: request.method.toUpperCase(), headers });
    const bodyText = await response.text();
    let retryAfter;
    try { retryAfter = Number(JSON.parse(bodyText).retry_after); } catch (_) {}
    if (response.status === 429 && attempt < 2 && retryAfter > 0 && retryAfter <= 5) {
      await new Promise(resolve => setTimeout(resolve, Math.ceil(retryAfter * 1000) + 100));
      continue;
    }
    return encodeControlResult(response.status, bodyText);
  }
}

async function processControlRequest(row, { guildId, token, readMembers, request = performDiscordRequest, now = Date.now }) {
  const checked = validateControlRequest(row, guildId, now());
  assertRequestorIsAdmin(await readMembers(), checked.uid);
  return request(checked, token);
}

async function runControlTransport(env = process.env) {
  const required = ['DISCORD_BOT_TOKEN', 'DISCORD_GUILD_ID', 'GOOGLE_SPREADSHEET_ID', 'GOOGLE_SERVICE_ACCOUNT_EMAIL', 'GOOGLE_PRIVATE_KEY'];
  const missing = required.filter(name => !env[name]);
  if (missing.length) throw new Error(`Missing worker configuration: ${missing.join(', ')}`);
  const auth = new google.auth.JWT({ email: env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    key: String(env.GOOGLE_PRIVATE_KEY).replace(/\\n/g, '\n'), scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
  const sheets = google.sheets({ version: 'v4', auth });
  const spreadsheetId = env.GOOGLE_SPREADSHEET_ID;
  const read = async range => (await sheets.spreadsheets.values.get({ spreadsheetId, range })).data.values || [];
  const write = (range, values) => sheets.spreadsheets.values.update({ spreadsheetId, range, valueInputOption: 'RAW', requestBody: { values } });
  const metadata = await sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets(properties(title))' });
  const missingSheets = [WORKER_SHEET, SYNC_STATE_SHEET].filter(name => !(metadata.data.sheets || []).some(sheet => sheet.properties.title === name));
  if (missingSheets.length) await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests: missingSheets.map(title => ({ addSheet: { properties: { title } } })) } });
  const syncState = await read(`'${SYNC_STATE_SHEET}'!A1:D2`);
  if (syncState.length < 2) await write(`'${SYNC_STATE_SHEET}'!A1:D2`, [SYNC_STATE_HEADERS, ['coordination-ready', 'Idle', '', '']]);
  await write(`'${WORKER_SHEET}'!A1:C1`, [['State', 'Heartbeat UTC', 'Run ID']]);
  const runId = `${env.GITHUB_RUN_ID || 'local'}-${env.GITHUB_RUN_ATTEMPT || '1'}`;
  const heartbeat = state => write(`'${WORKER_SHEET}'!A2:C2`, [[state, new Date().toISOString(), runId]]);
  const started = Date.now();
  let lastRequest = started;
  let lastHeartbeat = 0;
  let processed = 0;
  try {
    while (Date.now() - started < 225000 && Date.now() - lastRequest < 25000) {
      if (Date.now() - lastHeartbeat > 10000) { await heartbeat('Running'); lastHeartbeat = Date.now(); }
      const values = await read(`'${QUEUE_SHEET}'!A:J`);
      const headers = (values[0] || []).map(String);
      if (!REQUEST_HEADERS.every((header, index) => headers[index] === header)) throw new Error('The portal transport sheet needs to be rebuilt by the current portal version.');
      const pending = values.slice(1).map((row, index) => ({ row, rowNumber: index + 2 })).filter(item => item.row[7] === 'Pending');
      for (const { row, rowNumber } of pending) {
        lastRequest = Date.now();
        try {
          // Validate authorization before claiming or sending any request.
          const checked = validateControlRequest(row, env.DISCORD_GUILD_ID);
          assertRequestorIsAdmin(await read(`'Members'!A:ZZ`), checked.uid);
          // Re-read after authorization so an expired/cancelled request is never claimed.
          const current = (await read(`'${QUEUE_SHEET}'!A${rowNumber}:J${rowNumber}`))[0] || [];
          if (current[0] !== checked.id || current[7] !== 'Pending') continue;
          validateControlRequest(current, env.DISCORD_GUILD_ID);
          await write(`'${QUEUE_SHEET}'!H${rowNumber}`, [['Processing']]);
          const result = await performDiscordRequest({...checked,guildId:env.DISCORD_GUILD_ID}, env.DISCORD_BOT_TOKEN);
          // H:BV includes all result slots. Writing every slot prevents stale trailing data.
          await write(`'${QUEUE_SHEET}'!H${rowNumber}:BV${rowNumber}`, [result]);
          processed++;
          console.log(`Control request ${checked.id} completed (HTTP ${result[1]}).`);
        } catch (error) {
          await write(`'${QUEUE_SHEET}'!H${rowNumber}:K${rowNumber}`, [['Failed', '', '', String(error.message || 'Worker request failed.').slice(0, 500)]]);
          console.log(`Control request ${String(row[0] || '')} failed validation or processing.`);
        }
        await heartbeat('Running'); lastHeartbeat = Date.now();
      }
      const quarter = await runQuarterTransitionsFromEnv(env,{deadline:started+205000,heartbeat});
      if(quarter.processed)lastRequest=Date.now();
      if(Date.now()-started>=205000)break;
      await new Promise(resolve => setTimeout(resolve, 2500));
    }
  } finally { await heartbeat('Idle'); }
  console.log(`Discord control worker finished; ${processed} request(s) processed.`);
}

if (require.main === module) {
  require('dotenv').config();
  runControlTransport().catch(() => { console.error('Discord control worker failed. Check its configured secrets and spreadsheet access.'); process.exitCode = 1; });
}

module.exports = { validateControlRequest, encodeControlResult, assertRequestorIsAdmin, performDiscordRequest, processControlRequest };
