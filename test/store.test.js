'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const { PostgresStore, MemoryStore } = require('../store');
const { fresh, applyAction, view, assertInvariants } = require('../game');

// PGlite executes the PostgreSQL SQL itself. Its one connection is leased here;
// independent-client contention is exercised separately by HTTP concurrency tests.
function poolFor(db, queries = []) {
  let gate = Promise.resolve();
  return {
    async connect() {
      let release;
      const next = new Promise(resolve => { release = resolve; });
      const previous = gate; gate = previous.then(() => next);
      await previous;
      return { query: async (sql, params) => { queries.push(sql); return db.query(sql, params); }, release };
    },
    async query(sql, params) { await gate; queries.push(sql); return db.query(sql, params); },
    async end() { await gate; await db.close(); }
  };
}
const join = (state, name) => applyAction(state, { action: 'join', name, requestId: crypto.randomUUID() }).extra.token;

test('PostgreSQL schema, legacy migration, rollback, reset archive and persistence', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ninja-postgres-'));
  let db = new PGlite(directory), queries = [], store = new PostgresStore({ pool: poolFor(db, queries) });
  try {
    await db.query('CREATE TABLE ninja_state (id integer PRIMARY KEY, data jsonb NOT NULL)');
    const legacy = { players: [
      { id: 'old-token-A', name: 'Alpha', status: 'alive', kills: 2, target: 'old-token-B', mission: 'Get your target to recommend a movie.' },
      { id: 'old-token-B', name: 'Beta', status: 'alive', kills: 0, target: 'old-token-A', mission: 'Get your target to share a fun fact.' }
    ], started: true, ended: false, pending: [] };
    await db.query('INSERT INTO ninja_state VALUES (1,$1)', [JSON.stringify(legacy)]);
    await store.init();
    await t.test('migration preserves old logins, scores, target and mission', async () => {
      const s = await store.read();
      assert.equal(s.version, 2);
      const me = view(s, 'old-token-A').me;
      assert.equal(me.kills, 2); assert.equal(me.target, 'Beta');
      assert.equal(me.mission, legacy.players[0].mission);
      assert.ok(me.recoveryCode); assertInvariants(s);
      const archives = await db.query('SELECT reason, data FROM ninja_state_archive');
      assert.equal(archives.rows[0].reason, 'schema-migration');
      assert.deepEqual(archives.rows[0].data, legacy);
    });
    await t.test('unchanged polling performs no database writes or locking reads', async () => {
      queries.length = 0;
      await Promise.all(Array.from({ length: 20 }, () => store.read()));
      assert.equal(queries.length, 20);
      assert.ok(queries.every(sql => sql === 'SELECT data FROM ninja_state WHERE id=1'));
    });
    await t.test('a thrown transaction rolls back and releases the connection', async () => {
      const before = await store.read();
      await assert.rejects(store.update(s => { s.players[0].kills = 900; throw new Error('simulated failure'); }), /simulated failure/);
      assert.deepEqual(await store.read(), before);
      await store.ping();
    });
    await t.test('SQL commit persists the score and inherited assignment atomically', async () => {
      const before = await store.read(), hunter = before.players[0], target = before.players[1];
      await store.update(s => applyAction(s, { action: 'claim', token: hunter.id, assignmentVersion: hunter.assignmentVersion }));
      const claim = (await store.read()).pending[0];
      await store.update(s => applyAction(s, { action: 'confirm', token: target.id, id: claim.id }));
      const after = await store.read();
      assert.equal(after.players[0].kills, 3);
      assert.equal(after.players[1].status, 'eliminated');
      assert.equal(after.players[0].target, null);
      assert.equal(after.pending.length, 0);
    });
    await t.test('late legacy write during rollout is repaired by the next read', async () => {
      const s = await store.read();
      s.players.push({ id: 'old-release-newcomer', name: 'Gamma', status: 'alive', kills: 0, target: s.players[0].id, mission: 'Tell a story.' });
      s.players[0].target = 'old-release-newcomer'; s.players[0].mission = 'Name a movie.';
      await db.query('UPDATE ninja_state SET data=$1 WHERE id=1', [JSON.stringify(s)]);
      const repaired = await store.read();
      assert.ok(repaired.players[2].key); assert.ok(repaired.players[2].recoveryCode);
      assertInvariants(repaired);
      queries.length = 0; await store.read();
      assert.deepEqual(queries, ['SELECT data FROM ninja_state WHERE id=1']);
    });
    await t.test('fresh process retains identities, missions, and scores', async () => {
      const before = await store.read();
      await store.close();
      db = new PGlite(directory); store = new PostgresStore({ pool: poolFor(db) });
      await store.init();
      assert.deepEqual(await store.read(), before);
    });
    await t.test('authorized reset archives prior data and creates a distinct round', async () => {
      const before = await store.read();
      await store.update(s => applyAction(s, { action: 'reset', confirm: 'RESET', gameId: s.gameId }, { host: true }), { archiveReason: 'host-reset' });
      const after = await store.read();
      assert.notEqual(after.gameId, before.gameId); assert.equal(after.players.length, 0);
      const archive = await db.query("SELECT data FROM ninja_state_archive WHERE reason='host-reset' ORDER BY id DESC LIMIT 1");
      assert.deepEqual(archive.rows[0].data, before);
    });
    await t.test('archival data remains bounded across repeated resets', async () => {
      for (let i = 0; i < 7; i++) await store.update(s => applyAction(s, { action: 'reset', confirm: 'RESET', gameId: s.gameId }, { host: true }), { archiveReason: 'host-reset' });
      const rows = await db.query('SELECT count(*)::integer AS n FROM ninja_state_archive');
      assert.equal(rows.rows[0].n, 5);
    });
  } finally { await store.close(); await fs.rm(directory, { recursive: true, force: true }); }
});

test('serialized memory store commits 150 simultaneous joins without loss', async () => {
  const store = new MemoryStore();
  await Promise.all(Array.from({ length: 150 }, (_, i) => store.update(s => join(s, 'Guest ' + (i + 1)))));
  const state = await store.read();
  assert.equal(state.players.length, 150);
  await store.update(s => applyAction(s, { action: 'start' }, { host: true }));
  assertInvariants(await store.read());
});

test('reads return immutable snapshots while transactions rollback on failure', async () => {
  const store = new MemoryStore(fresh());
  const token = await store.update(s => join(s, 'First guest'));
  const snapshot = await store.read(); snapshot.players[0].name = 'Spoofed';
  assert.equal(view(await store.read(), token).me.name, 'First guest');
  await assert.rejects(store.update(s => { s.players.splice(0); throw new Error('rollback'); }));
  assert.equal((await store.read()).players.length, 1);
});

test('PostgresStore always releases client when BEGIN or COMMIT fails', async () => {
  for (const failAt of ['BEGIN', 'COMMIT']) {
    let releases = 0;
    const state = fresh();
    const client = { async query(sql) {
      if (sql === failAt) throw new Error('database unavailable');
      if (sql.startsWith('SELECT data')) return { rows: [{ data: structuredClone(state) }] };
      return { rows: [] };
    }, release() { releases++; } };
    const store = new PostgresStore({ pool: { connect: async () => client } });
    await assert.rejects(store.update(s => join(s, 'Test guest')), /database unavailable/);
    assert.equal(releases, 1);
  }
});
