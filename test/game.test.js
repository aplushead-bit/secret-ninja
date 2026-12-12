'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { fresh, normalizeState, applyAction, view, assertInvariants, MAX_PLAYERS } = require('../game');
const { missions } = require('../missions');

const requestId = () => crypto.randomUUID();
const asHost = { host: true };
const alive = s => s.players.filter(p => p.status === 'alive');
const doAction = (s, action, extra = {}, opts = {}) => applyAction(s, { action, ...extra }, opts);
const host = (s, action, extra = {}) => doAction(s, action, extra, asHost);
const join = (s, name, extra = {}) => doAction(s, 'join', { name, requestId: requestId(), ...extra }).extra.token;
function setup(n = 4) {
  const s = fresh();
  const tokens = Array.from({ length: n }, (_, i) => join(s, `Player ${i + 1}`));
  if (n >= 2) host(s, 'start');
  return { s, tokens };
}
function player(s, token) { return s.players.find(p => p.id === token); }
function claim(s, p) { return doAction(s, 'claim', { token: p.id, assignmentVersion: p.assignmentVersion }).extra.claimId; }
function eliminate(s, p) {
  const target = player(s, p.target);
  const claimId = claim(s, p);
  doAction(s, 'confirm', { token: target.id, id: claimId });
  return target;
}
function throwsCode(fn, code) { assert.throws(fn, e => e.code === code && Number.isInteger(e.statusCode)); }

test('fresh state is valid, round IDs differ, and mission library is unique and large', () => {
  const a = fresh(), b = fresh();
  assert.equal(assertInvariants(a), true);
  assert.notEqual(a.gameId, b.gameId);
  assert.equal(a.joinsOpen, true);
  assert.equal(missions.length, new Set(missions).size);
  assert.ok(missions.length >= 200);
  assert.ok(missions.every(m => !/high.?five|dance|stand up|drink|touch|photo|hug/i.test(m)));
});

test('one waiting player cannot start; two players form a reciprocal ring', () => {
  const { s, tokens } = setup(1);
  throwsCode(() => host(s, 'start'), 'NEED_PLAYERS');
  const second = join(s, 'Second');
  host(s, 'start');
  assert.equal(player(s, tokens[0]).target, second);
  assert.equal(player(s, second).target, tokens[0]);
});

test('start is idempotent and does not reroll existing assignments', () => {
  const { s } = setup(8);
  const snapshot = JSON.stringify(s);
  const result = host(s, 'start');
  assert.equal(result.changed, false);
  assert.equal(JSON.stringify(s), snapshot);
});

test('waiting players who left do not enter the starting ring', () => {
  const s = fresh();
  const departed = join(s, 'Departed');
  doAction(s, 'leave', { token: departed });
  join(s, 'First'); join(s, 'Second');
  host(s, 'start');
  assert.equal(alive(s).length, 2);
  assert.equal(player(s, departed).target, null);
});

test('a confirmed elimination inherits exact target and mission and adds one point', () => {
  const { s } = setup();
  const hunter = alive(s)[0];
  const victim = player(s, hunter.target);
  const nextTarget = victim.target, nextMission = victim.mission;
  const oldVersion = hunter.assignmentVersion;
  eliminate(s, hunter);
  assert.equal(victim.status, 'eliminated');
  assert.equal(hunter.kills, 1);
  assert.equal(hunter.target, nextTarget);
  assert.equal(hunter.mission, nextMission);
  assert.notEqual(hunter.assignmentVersion, oldVersion);
  assert.equal(victim.target, null);
  assert.equal(victim.mission, null);
});

test('duplicate confirmations cannot award twice', () => {
  const { s } = setup();
  const hunter = alive(s)[0], victim = player(s, hunter.target);
  const claimId = claim(s, hunter);
  doAction(s, 'confirm', { token: victim.id, id: claimId });
  const snapshot = JSON.stringify(s);
  throwsCode(() => doAction(s, 'confirm', { token: victim.id, id: claimId }), 'CLAIM_CHANGED');
  assert.equal(hunter.kills, 1);
  assert.equal(JSON.stringify(s), snapshot);
});

test('duplicate claim submission creates one claim; denial leaves scores unchanged', () => {
  const { s } = setup();
  const hunter = alive(s)[0], target = player(s, hunter.target);
  const first = claim(s, hunter), second = claim(s, hunter);
  assert.equal(first, second);
  assert.equal(s.pending.length, 1);
  doAction(s, 'deny', { token: target.id, id: first });
  assert.equal(s.pending.length, 0);
  assert.equal(target.status, 'alive');
  assert.equal(hunter.kills, 0);
});

test('only the target may confirm or deny a claim', () => {
  const { s } = setup();
  const hunter = alive(s)[0];
  const claimId = claim(s, hunter);
  const unrelated = alive(s).find(p => p.id !== hunter.id && p.id !== hunter.target);
  for (const action of ['confirm', 'deny']) throwsCode(() => doAction(s, action, { token: unrelated.id, id: claimId }), 'CLAIM_CHANGED');
  assert.equal(s.pending.length, 1);
});

test('cancelling an outgoing claim is idempotent', () => {
  const { s } = setup();
  const hunter = alive(s)[0];
  claim(s, hunter);
  assert.equal(doAction(s, 'cancelClaim', { token: hunter.id }).changed, true);
  assert.equal(doAction(s, 'cancelClaim', { token: hunter.id }).changed, false);
  assert.equal(s.pending.length, 0);
});

test('final elimination gives a single survivor no self-target or phantom mission', () => {
  const { s } = setup(2);
  const winner = alive(s)[0];
  eliminate(s, winner);
  assert.equal(alive(s).length, 1);
  assert.equal(winner.target, null);
  assert.equal(winner.mission, null);
  assert.equal(view(s, winner.id).me.target, null);
  throwsCode(() => claim(s, winner), 'NO_TARGET');
});

test('late arrival creates a new two-player ring with a lone survivor', () => {
  const { s } = setup(2);
  const winner = alive(s)[0];
  eliminate(s, winner);
  const newcomer = join(s, 'Late guest');
  assert.equal(winner.target, newcomer);
  assert.equal(player(s, newcomer).target, winner.id);
  assert.equal(winner.kills, 1);
});

test('zero survivors and then one/two arrivals remain playable', () => {
  const { s } = setup(2);
  for (const p of [...alive(s)]) doAction(s, 'leave', { token: p.id });
  assert.equal(alive(s).length, 0);
  const a = join(s, 'New A');
  assert.equal(player(s, a).target, null);
  const b = join(s, 'New B');
  assert.equal(player(s, a).target, b);
  assert.equal(player(s, b).target, a);
});

test('late arrivals splice exactly one assignment and inherit its mission', () => {
  const { s } = setup(7);
  const before = new Map(alive(s).map(p => [p.id, { target: p.target, mission: p.mission, version: p.assignmentVersion }]));
  const newcomer = player(s, join(s, 'Late arrival'));
  const changed = alive(s).filter(p => before.has(p.id) && p.target !== before.get(p.id).target);
  assert.equal(changed.length, 1);
  const predecessor = changed[0], old = before.get(predecessor.id);
  assert.equal(predecessor.target, newcomer.id);
  assert.equal(newcomer.target, old.target);
  assert.equal(newcomer.mission, old.mission);
  assert.notEqual(predecessor.assignmentVersion, old.version);
});

test('late entry invalidates the changed hunter claim but preserves valid predecessor claims', () => {
  const { s } = setup(8);
  for (const p of alive(s)) claim(s, p);
  const before = new Map(alive(s).map(p => [p.id, p.assignmentVersion]));
  const claims = [...s.pending];
  join(s, 'Late guest');
  const changed = alive(s).find(p => before.has(p.id) && p.assignmentVersion !== before.get(p.id));
  assert.ok(changed);
  assert.ok(s.pending.every(q => q.from !== changed.id));
  const predecessorClaim = claims.find(q => q.to === changed.id);
  assert.ok(s.pending.some(q => q.id === predecessorClaim.id));
  throwsCode(() => doAction(s, 'claim', { token: changed.id, assignmentVersion: before.get(changed.id) }), 'ASSIGNMENT_CHANGED');
});

test('a mission swap keeps the target and valid incoming claims, while cancelling its own claim', () => {
  const { s } = setup();
  const p = alive(s)[0], oldTarget = p.target, oldMission = p.mission, oldVersion = p.assignmentVersion;
  for (const other of alive(s)) claim(s, other);
  const incoming = s.pending.find(q => q.to === p.id);
  doAction(s, 'swapMission', { token: p.id, assignmentVersion: oldVersion });
  assert.equal(p.target, oldTarget);
  assert.notEqual(p.mission, oldMission);
  assert.notEqual(p.assignmentVersion, oldVersion);
  assert.ok(s.pending.every(q => q.from !== p.id));
  assert.ok(s.pending.some(q => q.id === incoming.id));
  throwsCode(() => doAction(s, 'swapMission', { token: p.id, assignmentVersion: oldVersion }), 'ASSIGNMENT_CHANGED');
});

test('missing assignment versions never claim the wrong person after a stale page', () => {
  const { s } = setup();
  const p = alive(s)[0];
  for (const action of ['claim', 'swapMission']) throwsCode(() => doAction(s, action, { token: p.id }), 'ASSIGNMENT_CHANGED');
});

test('two reciprocal pending eliminations can only produce one winner', () => {
  const { s } = setup(2);
  const [a, b] = alive(s);
  const ab = claim(s, a), ba = claim(s, b);
  doAction(s, 'confirm', { token: b.id, id: ab });
  throwsCode(() => doAction(s, 'confirm', { token: a.id, id: ba }), 'CLAIM_CHANGED');
  assert.equal(a.kills, 1); assert.equal(b.kills, 0);
  assert.equal(s.pending.length, 0);
});

test('a valid predecessor claim survives its target eliminating someone else', () => {
  const { s } = setup(5);
  const first = alive(s)[0];
  const second = player(s, first.target);
  const third = player(s, second.target);
  const firstClaim = claim(s, first);
  const secondClaim = claim(s, second);
  doAction(s, 'confirm', { token: third.id, id: secondClaim });
  assert.ok(s.pending.some(q => q.id === firstClaim));
  const inheritedTarget = second.target, inheritedMission = second.mission;
  doAction(s, 'confirm', { token: second.id, id: firstClaim });
  assert.equal(first.kills, 1);
  assert.equal(second.kills, 1);
  assert.equal(first.target, inheritedTarget);
  assert.equal(first.mission, inheritedMission);
});

test('non-adjacent simultaneous claims both confirm in either order', () => {
  for (const reverse of [false, true]) {
    const { s } = setup(6);
    const a = alive(s)[0];
    const b = player(s, a.target), c = player(s, b.target), d = player(s, c.target);
    const e = player(s, d.target);
    const claims = [{ token: b.id, id: claim(s, a) }, { token: e.id, id: claim(s, d) }];
    if (reverse) claims.reverse();
    for (const q of claims) doAction(s, 'confirm', q);
    assert.equal(a.kills, 1); assert.equal(d.kills, 1);
    assert.equal(alive(s).length, 4);
  }
});

function permutations(items) {
  if (items.length < 2) return [items];
  return items.flatMap((item, index) => permutations(items.filter((_, i) => i !== index)).map(rest => [item, ...rest]));
}

for (const count of [3, 4]) test(`all ${count}-player pending-claim confirmation orders remain consistent`, () => {
  for (const order of permutations(Array.from({ length: count }, (_, i) => i))) {
    const { s } = setup(count);
    const claims = alive(s).map(p => ({ token: p.target, id: claim(s, p) }));
    let success = 0;
    for (const index of order) {
      try { doAction(s, 'confirm', claims[index]); success++; }
      catch (error) { assert.equal(error.code, 'CLAIM_CHANGED'); }
      assertInvariants(s);
      assert.equal(s.players.reduce((n, p) => n + p.kills, 0), success);
      assert.equal(alive(s).length, count - success);
    }
    assert.ok(alive(s).length >= 1);
    if (count === 3) assert.equal(alive(s).length, 1);
  }
});

test('departures inherit missions without awarding eliminations and clear obsolete claims', () => {
  const { s } = setup();
  const departing = alive(s)[0];
  const predecessor = alive(s).find(p => p.target === departing.id);
  const next = departing.target, mission = departing.mission;
  claim(s, predecessor); claim(s, departing);
  doAction(s, 'leave', { token: departing.id });
  assert.equal(predecessor.target, next);
  assert.equal(predecessor.mission, mission);
  assert.equal(predecessor.kills, 0);
  assert.equal(departing.status, 'left');
  assert.equal(s.pending.length, 0);
});

test('host removes using safe IDs rather than player login tokens', () => {
  const { s } = setup();
  const p = alive(s)[0];
  throwsCode(() => host(s, 'remove', { id: p.id }), 'PLAYER_NOT_FOUND');
  host(s, 'remove', { id: p.key });
  assert.equal(p.status, 'left');
});

test('eliminated and departed players cannot create new claims or swap missions', () => {
  const { s } = setup(6);
  const victim = eliminate(s, alive(s)[0]);
  const departed = alive(s)[0];
  doAction(s, 'leave', { token: departed.id });
  for (const p of [victim, departed]) {
    for (const action of ['claim', 'swapMission']) throwsCode(() => doAction(s, action, { token: p.id, assignmentVersion: p.assignmentVersion }), 'NO_TARGET');
  }
});

test('joining twice with an existing token cannot add another player, even after elimination', () => {
  const { s } = setup();
  const victim = eliminate(s, alive(s)[0]);
  const count = s.players.length;
  const token = join(s, 'A new fake identity', { token: victim.id });
  assert.equal(token, victim.id);
  assert.equal(s.players.length, count);
});

test('lost join responses can be retried with the same request ID without duplicates', () => {
  const s = fresh(), retry = requestId();
  const first = join(s, 'Guest', { requestId: retry });
  const revision = s.revision;
  const second = join(s, 'Guest', { requestId: retry });
  assert.equal(first, second);
  assert.equal(s.players.length, 1);
  assert.equal(s.revision, revision);
});

test('join requests reject weak or absent idempotency IDs', () => {
  const s = fresh();
  for (const weak of [undefined, '', '1', 'short', 'spaces are not valid', 'x'.repeat(129), []]) throwsCode(() => doAction(s, 'join', { name: 'Guest', requestId: weak }), 'INVALID_REQUEST_ID');
});

test('names are normalized, Unicode is supported, and equivalent names conflict', () => {
  const s = fresh();
  const token = join(s, '  Zoë   Müller  ');
  assert.equal(player(s, token).name, 'Zoë Müller');
  throwsCode(() => join(s, 'zoË müller'), 'NAME_TAKEN');
  join(s, 'José');
  throwsCode(() => join(s, 'Jose\u0301'), 'NAME_TAKEN');
  join(s, '李明');
});

test('empty, overlong, non-string and hidden-control names are rejected', () => {
  const s = fresh();
  for (const name of ['', ' ', 'x'.repeat(41), null, {}, 42, 'bad\u202Ename']) throwsCode(() => join(s, name), 'INVALID_NAME');
  assert.equal(s.players.length, 0);
});

test('HTML in names is inert data and no player secret is included in any roster', () => {
  const s = fresh();
  const token = join(s, '<img src=x onerror=alert(1)>');
  const p = player(s, token);
  const visitor = view(s, ''), hostView = view(s, '', asHost);
  assert.equal(visitor.board[0].name, p.name);
  for (const response of [visitor, hostView]) {
    const serialized = JSON.stringify(response);
    assert.ok(!serialized.includes(p.id));
    assert.ok(!serialized.includes(p.recoveryCode));
    assert.ok(!serialized.includes(p.assignmentVersion));
  }
  assert.equal(visitor.board[0].id, undefined);
  assert.equal(hostView.board[0].id, p.key);
});

test('public status remains secret until the game ends; own and host views work', () => {
  const { s, tokens } = setup();
  assert.equal(view(s, '').board[0].status, undefined);
  assert.equal(view(s, tokens[0]).me.status, 'alive');
  assert.equal(view(s, '', asHost).board[0].status, 'alive');
  host(s, 'end');
  assert.ok(view(s, '').board.every(p => p.status === 'alive'));
});

test('own recovery code restores the existing player on another device', () => {
  const { s, tokens } = setup();
  const p = player(s, tokens[0]);
  const response = doAction(s, 'recover', { name: p.name.toUpperCase(), recoveryCode: p.recoveryCode.toLowerCase().match(/.{1,4}/g).join('-') });
  assert.equal(response.extra.token, p.id);
  assert.equal(response.changed, false);
  assert.equal(view(s, p.id).me.recoveryCode, p.recoveryCode);
});

test('incorrect recovery names and codes do not reveal credentials', () => {
  const { s } = setup();
  const p = s.players[0];
  for (const fields of [{ name: p.name, recoveryCode: 'WRONG' }, { name: 'Absent', recoveryCode: p.recoveryCode }, {}, { name: p.name }]) throwsCode(() => doAction(s, 'recover', fields), 'RECOVERY_FAILED');
});

test('host recovery rotates tokens/codes, preserves scores and invalidates old capabilities', () => {
  const { s } = setup(6);
  const p = alive(s)[0];
  eliminate(s, p);
  const oldToken = p.id, oldCode = p.recoveryCode, oldRetry = p.joinRequestId, target = p.target, score = p.kills;
  for (const other of alive(s)) claim(s, other);
  const result = host(s, 'recoverPlayer', { id: p.key });
  assert.notEqual(p.id, oldToken);
  assert.notEqual(p.recoveryCode, oldCode);
  assert.equal(result.extra.recovery.recoveryCode, p.recoveryCode);
  assert.equal(result.extra.recovery.token, undefined);
  assert.equal(view(s, oldToken).me, null);
  assert.equal(p.target, target); assert.equal(p.kills, score);
  assert.equal(p.joinRequestId, null);
  assert.ok(!s.pending.some(q => q.from === oldToken || q.to === oldToken));
  throwsCode(() => doAction(s, 'recover', { name: p.name, recoveryCode: oldCode }), 'RECOVERY_FAILED');
  throwsCode(() => join(s, p.name, { requestId: oldRetry }), 'NAME_TAKEN');
  assert.equal(doAction(s, 'recover', { name: p.name, recoveryCode: p.recoveryCode }).extra.token, p.id);
});

test('host recovery works for a waiting player and the single survivor', () => {
  const waiting = setup(1).s;
  host(waiting, 'recoverPlayer', { id: waiting.players[0].key });
  assertInvariants(waiting);
  const { s } = setup(2);
  const p = alive(s)[0]; eliminate(s, p);
  host(s, 'recoverPlayer', { id: p.key });
  assert.equal(p.target, null); assertInvariants(s);
});

test('pause blocks claims, confirmations and mission changes but permits safe exits', () => {
  const { s } = setup();
  const p = alive(s)[0], target = player(s, p.target), pending = claim(s, p);
  host(s, 'pause');
  for (const [action, fields] of [['claim', { token: p.id, assignmentVersion: p.assignmentVersion }], ['swapMission', { token: p.id, assignmentVersion: p.assignmentVersion }], ['confirm', { token: target.id, id: pending }], ['deny', { token: target.id, id: pending }]]) throwsCode(() => doAction(s, action, fields), 'GAME_PAUSED');
  doAction(s, 'leave', { token: target.id });
  assert.equal(target.status, 'left');
  host(s, 'resume');
  assert.equal(s.paused, false);
});

test('arrival during pause is assigned but cannot claim until resume', () => {
  const { s } = setup();
  host(s, 'pause');
  const newcomer = player(s, join(s, 'Paused guest'));
  assert.equal(newcomer.status, 'alive');
  throwsCode(() => claim(s, newcomer), 'GAME_PAUSED');
  host(s, 'resume');
  assert.ok(claim(s, newcomer));
});

test('closing entries blocks new joins but preserves old join retries and recovery', () => {
  const { s } = setup();
  const p = s.players[0];
  host(s, 'closeJoins');
  throwsCode(() => join(s, 'New guest'), 'JOINS_CLOSED');
  assert.equal(join(s, p.name, { requestId: p.joinRequestId }), p.id);
  assert.equal(doAction(s, 'recover', { name: p.name, recoveryCode: p.recoveryCode }).extra.token, p.id);
  host(s, 'openJoins');
  assert.ok(join(s, 'New guest'));
});

test('ended games freeze results and reject late joins, exits, claims and host removals', () => {
  const { s } = setup();
  const p = alive(s)[0];
  const pending = claim(s, p);
  host(s, 'end');
  assert.equal(s.pending.length, 0);
  const snapshot = JSON.stringify(s);
  for (const [action, fields, opts] of [
    ['join', { name: 'Late', requestId: requestId() }, {}],
    ['leave', { token: p.id }, {}],
    ['claim', { token: p.id, assignmentVersion: p.assignmentVersion }, {}],
    ['confirm', { token: p.target, id: pending }, {}],
    ['remove', { id: p.key }, asHost],
    ['start', {}, asHost], ['resume', {}, asHost], ['pause', {}, asHost], ['openJoins', {}, asHost]
  ]) throwsCode(() => doAction(s, action, fields, opts), 'GAME_ENDED');
  assert.equal(JSON.stringify(s), snapshot);
  assert.equal(host(s, 'end').changed, false);
});

test('host-only actions reject unauthenticated callers', async t => {
  for (const action of ['host', 'start', 'remove', 'recoverPlayer', 'pause', 'resume', 'closeJoins', 'openJoins', 'end', 'reset']) {
    await t.test(action, () => {
      const { s } = setup();
      const snapshot = JSON.stringify(s);
      throwsCode(() => doAction(s, action, { id: s.players[0].key, confirm: 'RESET', gameId: s.gameId }), 'HOST_REQUIRED');
      assert.equal(JSON.stringify(s), snapshot);
    });
  }
});

test('reset requires exact confirmation and current round; old tokens and claims are unusable', () => {
  const { s, tokens } = setup();
  const previousRound = s.gameId, pending = claim(s, s.players[0]);
  throwsCode(() => host(s, 'reset', { confirm: 'RESET' }), 'RESET_CONFIRMATION_REQUIRED');
  throwsCode(() => host(s, 'reset', { confirm: 'reset', gameId: previousRound }), 'RESET_CONFIRMATION_REQUIRED');
  const result = host(s, 'reset', { confirm: 'RESET', gameId: previousRound });
  assert.equal(result.extra.reset, true);
  assert.notEqual(s.gameId, previousRound);
  assert.equal(s.players.length, 0);
  assert.equal(s.pending.length, 0);
  assert.equal(view(s, tokens[0]).me, null);
  throwsCode(() => host(s, 'reset', { confirm: 'RESET', gameId: previousRound }), 'GAME_CHANGED');
  throwsCode(() => doAction(s, 'confirm', { token: tokens[0], id: pending, gameId: previousRound }), 'GAME_CHANGED');
});

test('unknown and malformed actions fail clearly', () => {
  const s = fresh();
  for (const body of [null, [], 'join']) throwsCode(() => applyAction(s, body), 'INVALID_REQUEST');
  for (const body of [{}, { action: 'destroy' }, { action: '__proto__' }]) throwsCode(() => applyAction(s, body), 'INVALID_ACTION');
});

test('150 players are accepted; player 151 is rejected without altering the ring', () => {
  const s = fresh();
  for (let i = 0; i < MAX_PLAYERS; i++) join(s, `Guest ${i}`);
  host(s, 'start');
  const snapshot = JSON.stringify(s);
  throwsCode(() => join(s, 'One too many'), 'GAME_FULL');
  assert.equal(JSON.stringify(s), snapshot);
  assert.equal(alive(s).length, MAX_PLAYERS);
  assertInvariants(s);
});

test('migration preserves legacy player tokens, names, scores, targets and missions', () => {
  const s = { started: true, ended: false, players: [
    { id: 'old-a', name: 'Alex', status: 'alive', kills: 3, target: 'old-b', mission: 'A mission' },
    { id: 'old-b', name: 'Blair', status: 'alive', kills: 1, target: 'old-a', mission: 'B mission' },
    { id: 'old-c', name: 'Casey', status: 'eliminated', kills: 2, target: null, mission: null }
  ], pending: [{ id: 'old-claim', from: 'old-a', to: 'old-b' }] };
  normalizeState(s);
  assert.equal(s.version, 2);
  assert.equal(view(s, 'old-a').me.name, 'Alex');
  assert.equal(view(s, 'old-a').me.kills, 3);
  assert.equal(view(s, 'old-a').me.target, 'Blair');
  assert.equal(view(s, 'old-a').me.mission, 'A mission');
  assert.equal(s.pending.length, 0);
  assert.ok(s.players.every(p => p.key !== p.id));
  const snapshot = JSON.stringify(s);
  normalizeState(s);
  assert.equal(JSON.stringify(s), snapshot);
});

test('legacy single-survivor cleanup removes an unused mission without changing score', () => {
  const s = { started: true, ended: false, players: [{ id: 'winner', name: 'Winner', status: 'alive', kills: 9, target: null, mission: 'Unused' }], pending: [] };
  normalizeState(s);
  assert.equal(s.players[0].mission, null);
  assert.equal(s.players[0].kills, 9);
});

test('overlapping old-release writes are upgraded without invalidating unchanged claims', () => {
  const { s } = setup(6);
  const hunter = alive(s)[0], unaffected = player(s, player(s, hunter.target).target);
  const staleVersion = hunter.assignmentVersion;
  claim(s, hunter);
  const validClaim = claim(s, unaffected);
  // Emulate an old-release mutation that did not update snapshot metadata.
  hunter.mission = 'Get your target to name a comet.';
  s.pending.push({ id: 'legacy-claim', from: hunter.id, to: hunter.target });
  const revision = s.revision;
  normalizeState(s);
  assert.notEqual(hunter.assignmentVersion, staleVersion);
  assert.ok(s.pending.every(q => q.from !== hunter.id));
  assert.ok(s.pending.some(q => q.id === validClaim));
  assert.ok(s.revision > revision);
  const stable = JSON.stringify(s);
  normalizeState(s);
  assert.equal(JSON.stringify(s), stable);
});

test('normalizing a valid modern state never changes its revision or assignments', () => {
  const { s } = setup();
  for (const p of alive(s)) claim(s, p);
  const snapshot = JSON.stringify(s);
  for (let i = 0; i < 10; i++) normalizeState(s);
  assert.equal(JSON.stringify(s), snapshot);
});

test('structural corruption is detected rather than silently losing game data', () => {
  const { s } = setup();
  s.players[0].target = s.players[0].id;
  throwsCode(() => assertInvariants(s), 'INVALID_STATE');
  throwsCode(() => normalizeState(null), 'INVALID_STATE');
});

test('leaderboard sorts by score and name while retaining ties', () => {
  const s = fresh();
  join(s, 'Zulu'); join(s, 'Alpha'); join(s, 'Bravo');
  s.players[2].kills = 2;
  assert.deepEqual(view(s, '').board.map(p => p.name), ['Bravo', 'Alpha', 'Zulu']);
});

test('state reads and login checks do not increment revision', () => {
  const { s } = setup();
  const revision = s.revision;
  assert.equal(doAction(s, 'state').changed, false);
  host(s, 'host');
  view(s, s.players[0].id);
  assert.equal(s.revision, revision);
});

test('randomized party simulations preserve the one-ring invariant and accounting after every event', () => {
  let transitions = 0, confirmed = 0;
  for (let seed = 1; seed <= 40; seed++) {
    let rngState = seed;
    const rnd = max => { rngState = (Math.imul(rngState, 1664525) + 1013904223) >>> 0; return rngState % max; };
    const { s } = setup(10);
    let expectedScore = 0;
    for (let step = 0; step < 400; step++) {
      let current = alive(s);
      const kind = rnd(10);
      if ((kind === 0 || current.length === 0) && s.players.length < MAX_PLAYERS) {
        join(s, `Seed ${seed} Guest ${step}`);
      } else if (kind === 1 && current.length) {
        doAction(s, 'leave', { token: current[rnd(current.length)].id });
      } else if (kind === 2 && current.length) {
        host(s, 'remove', { id: current[rnd(current.length)].key });
      } else if (kind === 3 && current.length > 1) {
        const p = current[rnd(current.length)];
        doAction(s, 'swapMission', { token: p.id, assignmentVersion: p.assignmentVersion });
      } else if (kind === 4 && current.length > 1) {
        const p = current[rnd(current.length)];
        claim(s, p);
      } else if (kind === 5 && s.pending.length) {
        const q = s.pending[rnd(s.pending.length)];
        doAction(s, 'confirm', { token: q.to, id: q.id });
        expectedScore++; confirmed++;
      } else if (kind === 6 && s.pending.length) {
        const q = s.pending[rnd(s.pending.length)];
        doAction(s, 'deny', { token: q.to, id: q.id });
      } else if (kind === 7 && current.length) {
        const p = current[rnd(current.length)];
        host(s, 'recoverPlayer', { id: p.key });
      } else if (kind === 8) {
        host(s, 'pause'); host(s, 'resume');
      } else if (kind === 9 && current.length) {
        doAction(s, 'cancelClaim', { token: current[rnd(current.length)].id });
      }
      transitions++;
      assertInvariants(s);
      assert.equal(s.players.reduce((sum, p) => sum + p.kills, 0), expectedScore);
      assert.equal(s.players.filter(p => p.status === 'eliminated').length, expectedScore);
    }
    host(s, 'end');
    assertInvariants(s);
  }
  assert.equal(transitions, 16000);
  assert.ok(confirmed > 0);
});
