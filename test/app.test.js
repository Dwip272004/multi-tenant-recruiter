'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { MockUnipileClient, UnipileClient } = require('../src/unipile');
const { createApp } = require('../src/app');

function startServer() {
  const db = openDb(':memory:');
  const unipile = new MockUnipileClient();
  const app = createApp({ db, unipile, env: {} });
  return new Promise((resolve) => {
    const server = app.listen(0, () => resolve({ server, db, unipile, base: `http://127.0.0.1:${server.address().port}` }));
  });
}

/** A tiny cookie-keeping client, one per simulated user. */
function agent(base) {
  let cookie = '';
  return async (method, path, body, headers = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', 'x-requested-with': 'mtr', ...(cookie ? { cookie } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const data = await res.json().catch(() => null);
    return { status: res.status, data };
  };
}

test('multi-user recruiter flow', async (t) => {
  const { server, base, unipile } = await startServer();
  t.after(() => server.close());
  const owner = agent(base);
  const alice = agent(base);
  const bob = agent(base);
  const outsider = agent(base);

  await t.test('setup creates owner, blocks second setup', async () => {
    assert.equal((await owner('GET', '/api/bootstrap')).data.needsSetup, true);
    const r = await owner('POST', '/api/setup', { workspace: 'Acme Talent', name: 'Olivia Owner', email: 'olivia@acme.test', password: 'correct-horse-1' });
    assert.equal(r.status, 200);
    const b = (await owner('GET', '/api/bootstrap')).data;
    assert.equal(b.user.role, 'owner');
    assert.equal(b.workspace.connected, true);
    assert.equal((await outsider('POST', '/api/setup', { workspace: 'X', name: 'X', email: 'x@x.test', password: 'xxxxxxxxxxxx' })).status, 409);
  });

  await t.test('CSRF header required for writes', async () => {
    const r = await owner('POST', '/api/templates', { name: 'a', subject: 'b', body: 'c' }, { 'x-requested-with': '' });
    assert.equal(r.status, 403);
  });

  await t.test('invite links let recruiters join', async () => {
    for (const [ag, email, name] of [[alice, 'alice@acme.test', 'Alice'], [bob, 'bob@acme.test', 'Bob']]) {
      const inv = await owner('POST', '/api/team/invites', { email, role: 'recruiter' });
      assert.equal(inv.status, 200);
      const token = inv.data.token;
      assert.equal((await ag('GET', `/api/invites/${token}`)).data.email, email);
      assert.equal((await ag('POST', `/api/invites/${token}/accept`, { name, password: 'recruiter-pass-1' })).status, 200);
      assert.equal((await ag('POST', `/api/invites/${token}/accept`, { name, password: 'recruiter-pass-1' })).status, 404);
    }
    const team = (await owner('GET', '/api/team')).data;
    assert.equal(team.members.length, 3);
    assert.equal((await alice('POST', '/api/team/invites', { email: 'z@acme.test', role: 'admin' })).status, 403);
  });

  let candId;
  let result;
  await t.test('search via Unipile and save to shared DB', async () => {
    assert.equal((await alice('POST', '/api/linkedin/search', { filters: {} })).status, 400);
    const s = await alice('POST', '/api/linkedin/search', { filters: { keywords: 'engineer' } });
    assert.equal(s.status, 200);
    assert.ok(s.data.results.length > 0);
    result = s.data.results[0];
    assert.equal(result.team, null);
    const saved = await alice('POST', '/api/candidates', { profile: result.raw });
    candId = saved.data.id;
    // Bob sees Alice's candidate annotated in his own search results.
    const s2 = await bob('POST', '/api/linkedin/search', { filters: { keywords: 'engineer' } });
    assert.equal(s2.data.results[0].team.id, candId);
    // Saving again is idempotent.
    assert.equal((await bob('POST', '/api/candidates', { profile: result.raw })).data.existed, true);
  });

  await t.test('ownership: claim is exclusive', async () => {
    assert.equal((await alice('PATCH', `/api/candidates/${candId}`, { owner: 'me' })).status, 200);
    const r = await bob('PATCH', `/api/candidates/${candId}`, { owner: 'me' });
    assert.equal(r.status, 403);
    assert.equal((await bob('PATCH', `/api/candidates/${candId}`, { status: 'rejected' })).status, 403);
    assert.equal((await bob('POST', `/api/candidates/${candId}/inmail`, { subject: 'Hi', body: 'Hello' })).status, 403);
  });

  await t.test('InMail send records outreach and moves stage', async () => {
    const r = await alice('POST', `/api/candidates/${candId}/inmail`, { subject: 'Role at Acme', body: 'Hi there' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(unipile.sent.length, 1);
    assert.equal(unipile.sent[0].userId, result.linkedin_id);
    const d = (await alice('GET', `/api/candidates/${candId}`)).data;
    assert.equal(d.candidate.status, 'contacted');
    assert.equal(d.outreach.length, 1);
    // Duplicate within 7 days needs force.
    assert.equal((await alice('POST', `/api/candidates/${candId}/inmail`, { subject: 'Again', body: 'x' })).status, 409);
  });

  await t.test('daily InMail cap is enforced per user', async () => {
    assert.equal((await owner('PATCH', '/api/workspace', { daily_inmail_limit: 1 })).status, 200);
    const r = await alice('POST', `/api/candidates/${candId}/inmail`, { subject: 'Again', body: 'x', force: true });
    assert.equal(r.status, 429);
  });

  await t.test('admin can reassign; notes and pipeline', async () => {
    const team = (await owner('GET', '/api/team')).data.members;
    const bobId = team.find((m) => m.email === 'bob@acme.test').id;
    assert.equal((await owner('PATCH', `/api/candidates/${candId}`, { owner: bobId })).status, 200);
    assert.equal((await bob('POST', `/api/candidates/${candId}/notes`, { body: 'Strong Go background' })).status, 200);
    const proj = (await bob('GET', '/api/linkedin/projects')).data[0];
    const stages = (await bob('GET', `/api/linkedin/projects/${proj.id}`)).data.stages;
    assert.equal((await bob('POST', `/api/candidates/${candId}/pipeline`, { project_id: proj.id, stage_id: stages[0].id })).status, 200);
    assert.equal(unipile.saved.length, 1);
  });

  await t.test('tenant isolation between workspaces', async () => {
    const ws = await owner('POST', '/api/platform/workspaces', { name: 'Other Agency', owner_email: 'eve@other.test' });
    assert.equal(ws.status, 200);
    assert.equal((await outsider('POST', `/api/invites/${ws.data.token}/accept`, { name: 'Eve', password: 'other-pass-123' })).status, 200);
    assert.equal((await outsider('GET', `/api/candidates/${candId}`)).status, 404);
    assert.equal((await outsider('GET', '/api/candidates')).data.candidates.length, 0);
    // No LinkedIn account bound yet → clear 409.
    assert.equal((await outsider('POST', '/api/linkedin/search', { filters: { keywords: 'x' } })).status, 409);
    // Same Unipile account cannot be bound to two workspaces.
    const list = (await owner('GET', '/api/platform/workspaces')).data;
    const other = list.find((w) => w.name === 'Other Agency');
    assert.equal((await owner('PATCH', `/api/platform/workspaces/${other.id}`, { unipile_account_id: 'acc_mock1' })).status, 409);
    assert.equal((await alice('GET', '/api/platform/workspaces')).status, 403);
  });

  await t.test('viewer role is read-only', async () => {
    const inv = await owner('POST', '/api/team/invites', { email: 'vic@acme.test', role: 'viewer' });
    const vic = agent(base);
    await vic('POST', `/api/invites/${inv.data.token}/accept`, { name: 'Vic', password: 'viewer-pass-1' });
    assert.equal((await vic('GET', '/api/candidates')).status, 200);
    assert.equal((await vic('POST', `/api/candidates/${candId}/notes`, { body: 'x' })).status, 403);
  });
});

test('UnipileClient builds correct v2 requests and serializes per account', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url: String(url), init, at: Date.now() });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const c = new UnipileClient({ apiKey: 'k', baseUrl: 'https://api.unipile.com/', minIntervalMs: 50, fetchImpl: fakeFetch });
  await Promise.all([
    c.searchPeople('acc_1', { keywords: 'go' }, { limit: 10 }),
    c.sendInmail('acc_1', { userId: 'AEMA1', subject: 'S', text: 'T', signature: 'Sig' }),
  ]);
  assert.equal(calls[0].url, 'https://api.unipile.com/v2/acc_1/linkedin/recruiter/search/people?limit=10');
  assert.equal(calls[0].init.headers['X-API-KEY'], 'k');
  assert.equal(calls[1].url, 'https://api.unipile.com/v2/acc_1/chats/send');
  assert.deepEqual(JSON.parse(calls[1].init.body), {
    users_ids: 'AEMA1', text: 'T', specifics: { linkedin: { recruiter: { subject: 'S', signature: 'Sig', send_as: 'INMAIL' } } },
  });
  assert.ok(calls[1].at - calls[0].at >= 45, 'calls on one account are spaced out');
  await c.getProfile('acc_1', 'AEMA1');
  assert.match(calls[2].url, /\/v2\/acc_1\/users\/AEMA1\?variant=linkedin_recruiter&with_sections=linkedin_\*_preview$/);
  assert.throws(() => c.acct('../evil', 'GET', '/x'), /valid LinkedIn account/);
});
