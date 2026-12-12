'use strict';
const { fresh, normalizeState, assertInvariants } = require('./game');
const copy = value => structuredClone(value);
class MemoryStore {
  constructor(state = fresh()) { this.state = normalizeState(copy(state)); this.queue = Promise.resolve(); }
  async init() { assertInvariants(this.state); }
  async read() { return copy(this.state); }
  async ping() { return true; }
  async close() { await this.queue; }
  update(fn) {
    const operation = this.queue.then(async () => {
      const draft = copy(this.state);
      const result = await fn(draft);
      assertInvariants(draft);
      this.state = draft;
      return result;
    });
    this.queue = operation.catch(() => {});
    return operation;
  }
}
class PostgresStore {
  constructor({ connectionString, pool } = {}) {
    if (!pool) {
      const { Pool } = require('pg');
      pool = new Pool({ connectionString, max: 10, connectionTimeoutMillis: 5000,
        idleTimeoutMillis: 30000, statement_timeout: 8000, application_name: 'dillons-secret-ninja' });
      pool.on('error', error => console.error('Database connection closed', { code: error.code || 'CONNECTION' }));
    }
    this.pool = pool;
  }
  async init() {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(73461021)');
      await client.query('CREATE TABLE IF NOT EXISTS ninja_state (id integer PRIMARY KEY, data jsonb NOT NULL)');
      await client.query('CREATE TABLE IF NOT EXISTS ninja_state_archive (id bigserial PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now(), reason text NOT NULL, data jsonb NOT NULL)');
      await client.query('INSERT INTO ninja_state (id, data) VALUES (1, $1) ON CONFLICT DO NOTHING', [JSON.stringify(fresh())]);
      const raw = (await client.query('SELECT data FROM ninja_state WHERE id=1 FOR UPDATE')).rows[0].data;
      const normalized = normalizeState(copy(raw));
      assertInvariants(normalized);
      if (JSON.stringify(raw) !== JSON.stringify(normalized)) {
        await client.query('INSERT INTO ninja_state_archive (reason, data) VALUES ($1, $2)', ['schema-migration', JSON.stringify(raw)]);
        await client.query('UPDATE ninja_state SET data=$1 WHERE id=1', [JSON.stringify(normalized)]);
      }
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
    finally { client.release(); }
  }
  async read() {
    const result = await this.pool.query('SELECT data FROM ninja_state WHERE id=1');
    if (!result.rows[0]) throw new Error('Game state is unavailable.');
    const raw = result.rows[0].data;
    const normalized = normalizeState(copy(raw));
    // During a zero-downtime rollout, the old release may finish a write after
    // startup migration. Repair that rare case under the same row lock used by
    // actions. Ordinary polling remains SELECT-only.
    if (JSON.stringify(raw) !== JSON.stringify(normalized)) return this.update(state => copy(state));
    return raw;
  }
  async ping() { await this.pool.query('SELECT 1'); return true; }
  async close() { await this.pool.end(); }
  async update(fn, { archiveReason } = {}) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout = '5s'");
      const result = await client.query('SELECT data FROM ninja_state WHERE id=1 FOR UPDATE');
      if (!result.rows[0]) throw new Error('Game state is unavailable.');
      const draft = normalizeState(result.rows[0].data);
      const before = archiveReason ? JSON.stringify(draft) : null;
      const output = await fn(draft);
      assertInvariants(draft);
      if (archiveReason) {
        await client.query('INSERT INTO ninja_state_archive (reason, data) VALUES ($1, $2)', [archiveReason, before]);
        await client.query('DELETE FROM ninja_state_archive WHERE id NOT IN (SELECT id FROM ninja_state_archive ORDER BY id DESC LIMIT 5)');
      }
      await client.query('UPDATE ninja_state SET data=$1 WHERE id=1', [JSON.stringify(draft)]);
      await client.query('COMMIT');
      return output;
    } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
    finally { client.release(); }
  }
}
module.exports = { MemoryStore, PostgresStore };
