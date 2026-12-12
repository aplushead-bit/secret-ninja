'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { createServer } = require('../server');
const { MemoryStore } = require('../store');
const { fresh, assertInvariants } = require('../game');

const HOST_PIN = 'test-only-host-passphrase';

async function fixture(t, initial, options = {}) {
  const store = new MemoryStore(initial || fresh());
  await store.init();
  const server = createServer({ store, hostPin: HOST_PIN, rateLimit: false, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await store.close();
  });
  const api = async (action, body = {}, options = {}) => {
    const response = await fetch(`${base}/api`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...options.headers },
      body: JSON.stringify({ action, requestId: randomUUID(), ...body }),
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
  const host = (action, body = {}) => api(action, { pin: HOST_PIN, ...body });
  const join = async name => {
    const result = await api('join', { name });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return { name, token: result.body.token, initial: result.body };
  };
  const state = async player => (await api('state', { token: player?.token })).body;
  const players = async (n = 3) => {
    const roster = [];
    for (let i = 0; i < n; i++) roster.push(await join(`Guest ${i + 1}`));
    assert.equal((await host('start')).status, 200);
    return roster;
  };
  return { server, store, base, api, host, join, state, players };
}

test('HTTP serves the branded app and isolated assets with security headers', async t => {
  const { base } = await fixture(t);
  const response = await fetch(`${base}/?source=qr`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/html/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.match(response.headers.get('content-security-policy'), /default-src/);
  const html = await response.text();
  assert.match(html, /Dillon/);
  assert.match(html, /lang=["']en["']/);
  assert.equal((await fetch(`${base}/server.js`)).status, 404);
  assert.equal((await fetch(`${base}/package.json`)).status, 404);
});

test('HTTP rejects malformed JSON, non-object bodies, unsupported actions and huge payloads', async t => {
  const { base, api } = await fixture(t);
  for (const raw of ['{oops', 'null', '[]', '"state"']) {
    const response = await fetch(`${base}/api`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw });
    assert.ok(response.status >= 400 && response.status < 500, `${raw}: ${response.status}`);
    assert.equal(typeof (await response.json()).error, 'string');
  }
  assert.ok((await api('unknown-operation')).status >= 400);
  const huge = await api('join', { name: 'x'.repeat(80000) });
  assert.equal(huge.status, 413);
});

test('HTTP rejects cross-origin mutations and requires JSON content type', async t => {
  const { base, api } = await fixture(t);
  assert.equal((await api('join', { name: 'Cross origin' }, { headers: { Origin: 'https://attacker.example' } })).status, 403);
  const text = await fetch(`${base}/api`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ action: 'join', name: 'Bad type' }) });
  assert.ok(text.status >= 400);
  assert.equal((await api('state', {}, { headers: { Origin: base } })).status, 200);
});

test('HTTP host controls need the host secret and never expose another player token', async t => {
  const { api, host, join } = await fixture(t);
  const a = await join('Avery');
  const b = await join('Blair');
  for (const action of ['start', 'pause', 'resume', 'end', 'closeJoins', 'openJoins']) {
    const result = await api(action, { pin: 'wrong-pin' });
    assert.ok(result.status === 401 || result.status === 403, `${action}: ${result.status}`);
  }
  const publicState = await api('state');
  const hostState = await host('host');
  assert.equal(hostState.status, 200);
  assert.equal(hostState.body.host, true);
  for (const body of [publicState.body, hostState.body]) {
    const encoded = JSON.stringify(body);
    assert.ok(!encoded.includes(a.token));
    assert.ok(!encoded.includes(b.token));
    assert.ok(!encoded.includes(a.initial.me.recoveryCode));
  }
  assert.ok(hostState.body.board.every(p => p.id && p.id !== a.token && p.id !== b.token));
});

test('HTTP duplicate join retries return the same participant and refresh restores identity', async t => {
  const { api, state, store } = await fixture(t);
  const requestId = randomUUID();
  const first = await api('join', { name: 'Avery', requestId });
  const replay = await api('join', { name: 'Avery', requestId });
  assert.equal(first.status, 200);
  assert.equal(replay.status, 200);
  assert.equal(first.body.token, replay.body.token);
  assert.equal(replay.body.joined, 1);
  const restored = await state({ token: first.body.token });
  assert.equal(restored.me.name, 'Avery');
  assert.equal(restored.me.recoveryCode, first.body.me.recoveryCode);
  const duplicate = await api('join', { name: '  aVeRy  ' });
  assert.ok(duplicate.status >= 400);
  assert.equal((await store.read()).players.length, 1);
});

test('HTTP 150 concurrent guests register, receive valid targets and poll; guest 151 is rejected', async t => {
  const { api, host, store } = await fixture(t);
  const joined = await Promise.all(Array.from({ length: 150 }, (_, i) => api('join', { name: `Concurrent ${i}` })));
  assert.ok(joined.every(r => r.status === 200));
  assert.equal(new Set(joined.map(r => r.body.token)).size, 150);
  assert.equal((await host('start')).status, 200);
  const state = await store.read();
  assert.equal(state.players.length, 150);
  assertInvariants(state);
  const snapshots = await Promise.all(joined.map(result => api('state', { token: result.body.token })));
  assert.ok(snapshots.every(result => result.status === 200));
  assert.ok(snapshots.every(result => result.body.me.target && result.body.me.target !== result.body.me.name));
  assert.equal(new Set(snapshots.map(result => result.body.me.target)).size, 150);
  const overflow = await api('join', { name: 'Guest 151' });
  assert.equal(overflow.status, 409);
  assert.equal((await store.read()).players.length, 150);
});

test('HTTP failed host-login global limit cannot be bypassed by spoofed IP headers', async t => {
  const { api, host } = await fixture(t, undefined, { rateLimit: true });
  for (let i = 0; i < 40; i++) {
    const result = await api('host', { pin: 'incorrect-password' }, { headers: { 'cf-connecting-ip': `198.51.100.${i + 1}`, 'x-forwarded-for': `203.0.113.${i + 1}` } });
    assert.equal(result.status, 403);
  }
  const blocked = await api('host', { pin: 'incorrect-password' }, { headers: { 'cf-connecting-ip': '192.0.2.250', 'x-forwarded-for': '192.0.2.251' } });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('retry-after'), '60');
  const legitimate = await host('host');
  assert.equal(legitimate.status, 200);
  assert.equal(legitimate.body.host, true);
});

test('HTTP state polling is read-only and never writes the game state', async t => {
  const { store, api, join } = await fixture(t);
  const player = await join('Read only');
  let writes = 0;
  const original = store.update.bind(store);
  store.update = async fn => { writes++; return original(fn); };
  await Promise.all(Array.from({ length: 12 }, () => api('state', { token: player.token })));
  assert.equal(writes, 0);
});

test('HTTP a stale assignment cannot submit a claim after a mission change', async t => {
  const { players, state, api } = await fixture(t);
  const [hunter] = await players();
  const old = (await state(hunter)).me;
  assert.equal((await api('swapMission', { token: hunter.token, assignmentVersion: old.assignmentVersion })).status, 200);
  const claim = await api('claim', { token: hunter.token, assignmentVersion: old.assignmentVersion });
  assert.equal(claim.status, 409);
  const updated = (await state(hunter)).me;
  assert.notEqual(updated.assignmentVersion, old.assignmentVersion);
  assert.equal(updated.request, false);
});

test('HTTP targets can dispute; only the target can confirm; cancelled claims award no points', async t => {
  const { players, state, api } = await fixture(t);
  const roster = await players();
  const hunter = roster[0];
  const assignment = (await state(hunter)).me;
  const target = roster.find(p => p.name === assignment.target);
  const stranger = roster.find(p => p !== hunter && p !== target);
  assert.equal((await api('claim', { token: hunter.token, assignmentVersion: assignment.assignmentVersion })).status, 200);
  let incoming = (await state(target)).me.incoming[0];
  assert.equal(incoming.mission, assignment.mission);
  assert.ok((await api('confirm', { token: stranger.token, id: incoming.id })).status >= 400);
  assert.equal((await api('deny', { token: target.token, id: incoming.id })).status, 200);
  assert.equal((await state(hunter)).me.kills, 0);
  assert.equal((await state(target)).me.status, 'alive');
  assert.equal((await api('claim', { token: hunter.token, assignmentVersion: assignment.assignmentVersion })).status, 200);
  incoming = (await state(target)).me.incoming[0];
  assert.equal((await api('cancelClaim', { token: hunter.token })).status, 200);
  assert.ok((await api('confirm', { token: target.token, id: incoming.id })).status >= 400);
  assert.equal((await state(hunter)).me.kills, 0);
});

test('HTTP double confirmation awards one elimination and inherits the eliminated mission', async t => {
  const { players, state, api, store } = await fixture(t);
  const roster = await players(4);
  const hunter = roster[0];
  const assignment = (await state(hunter)).me;
  const target = roster.find(p => p.name === assignment.target);
  const inherited = (await state(target)).me;
  await api('claim', { token: hunter.token, assignmentVersion: assignment.assignmentVersion });
  const claim = (await state(target)).me.incoming[0];
  const attempts = await Promise.all(Array.from({ length: 5 }, () => api('confirm', { token: target.token, id: claim.id })));
  assert.ok(attempts.some(r => r.status === 200));
  const next = (await state(hunter)).me;
  assert.equal(next.kills, 1);
  assert.equal(next.target, inherited.target);
  assert.equal(next.mission, inherited.mission);
  assert.equal((await state(target)).me.status, 'eliminated');
  assertInvariants(await store.read());
});

test('HTTP late arrivals and early departures maintain the ring while preserving points', async t => {
  const { players, state, api, join, store } = await fixture(t);
  const roster = await players(4);
  for (let i = 0; i < 10; i++) roster.push(await join(`Late arrival ${i}`));
  assert.equal((await state(roster[0])).alive, 14);
  for (const player of roster.slice(0, 8)) assert.equal((await api('leave', { token: player.token })).status, 200);
  const result = await state(roster[13]);
  assert.equal(result.alive, 6);
  assert.ok(result.board.every(p => p.kills === 0));
  assertInvariants(await store.read());
});

test('HTTP recovery on a different device restores the same player without adding a new player', async t => {
  const { join, api } = await fixture(t);
  const player = await join('Traveler');
  const restored = await api('recover', { name: player.name, recoveryCode: player.initial.me.recoveryCode });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.me.name, player.name);
  assert.equal(restored.body.joined, 1);
  assert.ok(restored.body.token);
  const wrong = await api('recover', { name: player.name, recoveryCode: 'WRONG-CODE-DOES-NOT-WORK' });
  assert.ok(wrong.status === 400 || wrong.status === 401 || wrong.status === 403 || wrong.status === 404);
});

test('HTTP pause freezes claims and closed registration keeps existing players active', async t => {
  const { players, host, api, state } = await fixture(t);
  const [player] = await players();
  await host('pause');
  const paused = await state(player);
  assert.equal(paused.paused, true);
  assert.ok((await api('claim', { token: player.token, assignmentVersion: paused.me.assignmentVersion })).status >= 400);
  await host('resume');
  await host('closeJoins');
  assert.ok((await api('join', { name: 'Too late' })).status >= 400);
  const active = await state(player);
  assert.equal(active.me.status, 'alive');
  assert.equal(active.joinsOpen, false);
  await host('openJoins');
  assert.equal((await api('join', { name: 'Just in time' })).status, 200);
});

test('HTTP ending freezes scores and survivors; reset needs the current round', async t => {
  const { players, host, api, state } = await fixture(t);
  const [player] = await players();
  const ended = await host('end');
  const finalBoard = ended.body.board.map(({ name, kills, status }) => ({ name, kills, status }));
  assert.ok((await api('leave', { token: player.token })).status >= 400);
  assert.ok((await host('remove', { id: ended.body.board[0].id })).status >= 400);
  assert.deepEqual((await host('host')).body.board.map(({ name, kills, status }) => ({ name, kills, status })), finalBoard);
  const wrongRound = await host('reset', { confirm: 'RESET', gameId: 'old-round' });
  assert.ok(wrongRound.status >= 400);
  const reset = await host('reset', { confirm: 'RESET', gameId: ended.body.gameId });
  assert.equal(reset.status, 200);
  assert.equal(reset.body.joined, 0);
  assert.notEqual(reset.body.gameId, ended.body.gameId);
  assert.equal((await state(player)).me, null);
  assert.ok((await host('reset', { confirm: 'RESET', gameId: ended.body.gameId })).status >= 400);
});

test('HTTP a waiting player leaving does not enter the started game', async t => {
  const { join, api, host, state } = await fixture(t);
  const a = await join('Still here A');
  await join('Still here B');
  const gone = await join('Gone before start');
  await api('leave', { token: gone.token });
  await host('start');
  const result = await state(a);
  assert.equal(result.alive, 2);
  assert.notEqual(result.me.target, gone.name);
});

test('HTTP storage failures return safe retriable errors without disclosing secrets', async t => {
  const { store, api } = await fixture(t);
  store.update = async () => { throw new Error('connection failed: postgres://user:super-secret@example/db'); };
  const response = await api('join', { name: 'Transient failure' });
  assert.ok(response.status >= 500);
  assert.ok(!JSON.stringify(response.body).includes('super-secret'));
  assert.equal(typeof response.body.error, 'string');
});
