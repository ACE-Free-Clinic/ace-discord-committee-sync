const test = require('node:test');
const assert = require('node:assert/strict');
const { gunzipSync } = require('node:zlib');
const { validateControlRequest, encodeControlResult, assertRequestorIsAdmin, performDiscordRequest, processControlRequest } = require('../src/control-transport');
const guild = '100000000000000001';
const member = '100000000000000002';
const role = '100000000000000003';
const row = (overrides = {}) => Object.assign(['request-id', new Date().toISOString(), '001234567', guild, 'get', `/guilds/${guild}`, '', 'Pending'], overrides);
const members = [['UID', 'Role'], ['001234567', 'President']];

test('the worker permits only its own guild, bounded roster reads and individual role changes', () => {
  for (const [method, path] of [['get', '/users/@me'], ['get', `/guilds/${guild}`], ['get', `/guilds/${guild}/roles`], ['get', `/guilds/${guild}/members/${member}`], ['get', `/guilds/${guild}/members?limit=1000&after=0`], ['put', `/guilds/${guild}/members/${member}/roles/${role}`], ['delete', `/guilds/${guild}/members/${member}/roles/${role}`]]) {
    assert.equal(validateControlRequest(row({ 4: method, 5: path }), guild).method, method);
  }
  for (const override of [
    { 3: member }, { 4: 'post' }, { 5: '/users/@me/guilds' }, { 5: `https://evil.test/${guild}` },
    { 5: `/guilds/${guild}/members/${member}`, 4: 'delete' }, { 5: `/guilds/${guild}/roles/${role}`, 4: 'delete' },
    { 5: `/guilds/${guild}/members?limit=1000&after=0&token=anything` },
    { 1: new Date(Date.now() - 190000).toISOString() }, { 1: 'invalid' }, { 7: 'Expired' }
  ]) assert.throws(() => validateControlRequest(row(override), guild));
});

test('the worker revalidates a unique active President/Dev UID before making any Discord request', async () => {
  for (const role of ['President', 'Dev']) assert.doesNotThrow(() => assertRequestorIsAdmin([['UID','Role'], ['001234567',role]], '001234567'));
  for (const data of [[['UID','Role'], ['001234567','Member']], [['UID','Role']], [...members, members[1]], [['UID','Role'], ['1234567','President']]]) {
    let calls = 0;
    await assert.rejects(processControlRequest(row(), { guildId: guild, token: 'secret', readMembers: async () => data, request: () => calls++ }), /President or Dev/);
    assert.equal(calls, 0);
  }
});

test('responses preserve Unicode and large rosters using bounded compressed cell chunks', () => {
  const text = JSON.stringify(Array.from({length: 6000}, (_, id) => ({id, name: `Member ${id} 🩺`, roles:[guild,role]})));
  const encoded = encodeControlResult(200, text);
  assert.equal(encoded.length, 67);
  assert.equal(encoded[2], 'gzip-base64');
  assert.ok(encoded.slice(3).every(chunk => chunk.length <= 32000));
  assert.equal(gunzipSync(Buffer.from(encoded.slice(3).join(''), 'base64')).toString('utf8'), text);
});

test('Discord requests use the supported bot user agent and keep credentials out of results', async () => {
  let observed;
  const result = await performDiscordRequest({ method:'put', path:`/guilds/${guild}/members/${member}/roles/${role}`, reason:'ACE Portal review' }, 'bot-secret', async (url, options) => {
    observed = { url, options };
    return { status: 204, text: async () => '' };
  });
  assert.equal(observed.options.headers.Authorization, 'Bot bot-secret');
  assert.match(observed.options.headers['User-Agent'], /^DiscordBot \(/);
  assert.equal(observed.options.headers['X-Audit-Log-Reason'], 'ACE%20Portal%20review');
  assert.equal(observed.options.method, 'PUT');
  assert.equal(result[1], 204);
  assert.doesNotMatch(JSON.stringify(result), /bot-secret/);
});

test('a valid authorized request is executed exactly once and HTTP errors reach the portal as data', async () => {
  let calls = 0;
  const encoded = encodeControlResult(403, '{"code":50013}');
  const result = await processControlRequest(row(), { guildId:guild, token:'secret', readMembers:async()=>members,
    request:async checked=>{ calls++; assert.equal(checked.uid, '001234567'); return encoded; } });
  assert.equal(calls, 1);
  assert.deepEqual(result, encoded);
});
