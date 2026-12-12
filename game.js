'use strict';

const crypto = require('node:crypto');
const { missions } = require('./missions');
const MAX_PLAYERS = 150;
const VERSION = 2;
const ACTIVE_STATUSES = new Set(['waiting', 'alive']);
const STATUSES = new Set(['waiting', 'alive', 'eliminated', 'left']);

function fail(message, code = 'INVALID_ACTION', statusCode = 400) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  throw error;
}
const id = () => crypto.randomUUID();
const secret = () => crypto.randomBytes(32).toString('hex');
const recoveryCode = () => crypto.randomBytes(10).toString('hex').toUpperCase();
const pick = values => values[crypto.randomInt(values.length)];
const active = state => state.players.filter(player => player.status === 'alive');
const normalizedName = value => String(value ?? '').normalize('NFKC').trim().replace(/\s+/gu, ' ');
const nameKey = value => normalizedName(value).toLocaleLowerCase('en-US');
const normalizeCode = value => String(value ?? '').replace(/[\s-]/g, '').toUpperCase();
const assignmentFingerprint = player => crypto.createHash('sha256').update(JSON.stringify([player.target, player.mission])).digest('hex');

function fresh() {
  return {
    version: VERSION,
    gameId: id(),
    revision: 0,
    started: false,
    ended: false,
    paused: false,
    joinsOpen: true,
    players: [],
    pending: [],
    createdAt: Date.now(),
    endedAt: null
  };
}

/** Upgrade legacy data in place. Existing player IDs remain private login tokens. */
function normalizeState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) fail('Game data is unavailable.', 'INVALID_STATE', 503);
  if (state.version !== undefined && state.version > VERSION) fail('Game data needs a newer server version.', 'INVALID_STATE', 503);
  const before = JSON.stringify(state);
  const legacy = state.version !== VERSION;
  state.version = VERSION;
  state.gameId ||= id();
  state.revision = Number.isSafeInteger(state.revision) && state.revision >= 0 ? state.revision : 0;
  state.started = state.started === true;
  state.ended = state.ended === true;
  state.paused = state.paused === true && state.started && !state.ended;
  state.joinsOpen = state.ended ? false : state.joinsOpen !== false;
  state.createdAt ||= Date.now();
  state.endedAt ??= null;
  if (!Array.isArray(state.players) || !Array.isArray(state.pending)) fail('Game data needs host attention.', 'INVALID_STATE', 503);
  for (const player of state.players) {
    if (!player || typeof player.id !== 'string' || !player.id || !STATUSES.has(player.status)) fail('Player data needs host attention.', 'INVALID_STATE', 503);
    player.key ||= id();
    player.recoveryCode ||= recoveryCode();
    player.assignmentVersion ||= id();
    player.joinRequestId ??= null;
    player.joinedAt ??= state.createdAt;
    player.kills = Number.isSafeInteger(player.kills) && player.kills >= 0 ? player.kills : 0;
    player.target ??= null;
    player.mission ??= null;
    if (player.status !== 'alive') {
      player.target = null;
      player.mission = null;
    }
    const fingerprint = assignmentFingerprint(player);
    // During a rolling deploy, the old release may briefly write to this row
    // without updating snapshot versions. Detect that write before accepting a claim.
    if (player.assignmentFingerprint && player.assignmentFingerprint !== fingerprint) player.assignmentVersion = id();
    player.assignmentFingerprint = fingerprint;
  }
  // Legacy claims contain no assignment snapshot and cannot safely be confirmed.
  if (legacy) state.pending = [];
  // The old engine left an unused mission behind for the final survivor.
  const alive = active(state);
  if (alive.length === 1 && alive[0].target === null) {
    alive[0].mission = null;
    alive[0].assignmentFingerprint = assignmentFingerprint(alive[0]);
  }
  state.pending = state.pending.filter(claim => {
    const hunter = alive.find(player => player.id === claim.from);
    return !state.ended && hunter && alive.some(player => player.id === claim.to) &&
      hunter.target === claim.to && hunter.assignmentVersion === claim.assignmentVersion && hunter.mission === claim.mission;
  });
  if (JSON.stringify(state) !== before) state.revision++;
  assertInvariants(state);
  return state;
}

function clearClaimsFor(state, playerId) {
  state.pending = state.pending.filter(claim => claim.from !== playerId && claim.to !== playerId);
}

function setAssignment(state, player, target, mission) {
  // Only this hunter's claim became stale. A predecessor's claim against this
  // player remains valid and inherits whichever assignment is current later.
  state.pending = state.pending.filter(claim => claim.from !== player.id);
  player.target = target || null;
  player.mission = target ? mission : null;
  player.assignmentVersion = id();
  player.assignmentFingerprint = assignmentFingerprint(player);
}

function insertPlayer(state, player) {
  const existing = active(state).filter(other => other.id !== player.id);
  player.status = 'alive';
  if (existing.length === 0) {
    setAssignment(state, player, null, null);
  } else if (existing.length === 1) {
    setAssignment(state, player, existing[0].id, pick(missions));
    setAssignment(state, existing[0], player.id, pick(missions));
  } else {
    const predecessor = pick(existing);
    const target = predecessor.target;
    const mission = predecessor.mission;
    setAssignment(state, player, target, mission);
    setAssignment(state, predecessor, player.id, pick(missions));
  }
}

function removePlayer(state, player, status) {
  const predecessor = active(state).find(other => other.id !== player.id && other.target === player.id);
  const target = player.target;
  const mission = player.mission;
  clearClaimsFor(state, player.id);
  player.status = status;
  setAssignment(state, player, null, null);
  if (predecessor) setAssignment(state, predecessor, target === predecessor.id ? null : target, mission);
}

function requireHost(host) {
  if (!host) fail('Host access is required.', 'HOST_REQUIRED', 403);
}
function requirePlayer(player) {
  if (!player) fail('Rejoin using your recovery code, or ask Dillon for help.', 'PLAYER_REQUIRED', 401);
}
function requireRunning(state) {
  if (state.ended) fail('This game has ended. Results are final.', 'GAME_ENDED', 409);
  if (!state.started) fail('The host has not started the game yet.', 'NOT_STARTED', 409);
  if (state.paused) fail('The game is paused. Wait for the host to resume.', 'GAME_PAUSED', 409);
}
function requireAssignment(player, version) {
  if (typeof version !== 'string' || version !== player.assignmentVersion) {
    fail('Your assignment changed. Read your updated mission before continuing.', 'ASSIGNMENT_CHANGED', 409);
  }
}
function requireNotEnded(state) {
  if (state.ended) fail('This game has ended. Results are final.', 'GAME_ENDED', 409);
}
function validName(value) {
  if (typeof value !== 'string') fail('Enter the name other guests know you by.', 'INVALID_NAME');
  const name = normalizedName(value);
  if (!name || [...name].length > 40 || /[\p{Cc}\p{Cf}]/u.test(name)) {
    fail('Use a name between 1 and 40 characters, without hidden control characters.', 'INVALID_NAME');
  }
  return name;
}
function safeCodeMatch(left, right) {
  const a = Buffer.from(normalizeCode(left));
  const b = Buffer.from(normalizeCode(right));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Caller commits state and reply in a single serialized database transaction. */
function applyAction(state, body, options = {}) {
  const host = options.host === true;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('Invalid request.', 'INVALID_REQUEST');
  if (body.gameId !== undefined && body.gameId !== state.gameId) fail('A new game has started. Refresh to join it.', 'GAME_CHANGED', 409);
  const player = state.players.find(candidate => typeof body.token === 'string' && candidate.id === body.token);
  const extra = {};
  let changed = false;
  let message = '';
  switch (body.action) {
    case 'state':
      break;
    case 'host':
      requireHost(host);
      message = 'Host controls unlocked.';
      break;
    case 'join': {
      if (player) {
        extra.token = player.id;
        message = 'Your existing place in the game is restored.';
        break;
      }
      if (typeof body.requestId !== 'string' || !/^[A-Za-z0-9_-]{20,128}$/.test(body.requestId)) fail('Please retry joining the game.', 'INVALID_REQUEST_ID');
      const previous = state.players.find(candidate => candidate.joinRequestId === body.requestId);
      if (previous) {
        extra.token = previous.id;
        message = 'You are already registered.';
        break;
      }
      requireNotEnded(state);
      if (!state.joinsOpen) fail('New entries are closed. Ask Dillon for help.', 'JOINS_CLOSED', 409);
      const name = validName(body.name);
      if (state.players.some(candidate => nameKey(candidate.name) === nameKey(name))) fail('That name is already in use. Add an initial, or recover your existing player.', 'NAME_TAKEN', 409);
      if (state.players.length >= MAX_PLAYERS) fail('This game has reached its 150-player limit.', 'GAME_FULL', 409);
      const newcomer = {
        id: secret(), key: id(), name, recoveryCode: recoveryCode(),
        status: 'waiting', kills: 0, target: null, mission: null,
        assignmentVersion: id(), joinRequestId: body.requestId, joinedAt: now
      };
      newcomer.assignmentFingerprint = assignmentFingerprint(newcomer);
      state.players.push(newcomer);
      if (state.started) insertPlayer(state, newcomer);
      extra.token = newcomer.id;
      changed = true;
      message = state.started ? 'You are in. Your mission is ready.' : 'You are in. Waiting for Dillon to start.';
      break;
    }
    case 'recover': {
      const name = normalizedName(body.name);
      const recovered = state.players.find(candidate => nameKey(candidate.name) === nameKey(name));
      if (!recovered || !safeCodeMatch(recovered.recoveryCode, body.recoveryCode)) fail('The name and recovery code do not match. Ask Dillon if you need help.', 'RECOVERY_FAILED', 401);
      // This is a bearer recovery credential, intentionally re-usable by its owner.
      extra.token = recovered.id;
      message = 'Your game is restored.';
      break;
    }
    case 'start': {
      requireHost(host);
      requireNotEnded(state);
      if (state.started) {
        message = 'The game is already running.';
        break;
      }
      const waiting = state.players.filter(candidate => candidate.status === 'waiting');
      if (waiting.length < 2) fail('At least two players must join before you start.', 'NEED_PLAYERS', 409);
      for (let i = waiting.length - 1; i > 0; i--) {
        const j = crypto.randomInt(i + 1);
        [waiting[i], waiting[j]] = [waiting[j], waiting[i]];
      }
      state.started = true;
      waiting.forEach(candidate => { candidate.status = 'alive'; });
      waiting.forEach((candidate, i) => setAssignment(state, candidate, waiting[(i + 1) % waiting.length].id, pick(missions)));
      changed = true;
      message = 'The game is on. Secret assignments are ready.';
      break;
    }
    case 'claim': {
      requireRunning(state);
      requirePlayer(player);
      if (player.status !== 'alive' || !player.target) fail('You do not have an active target.', 'NO_TARGET', 409);
      requireAssignment(player, body.assignmentVersion);
      const existing = state.pending.find(claim => claim.from === player.id);
      if (existing) {
        extra.claimId = existing.id;
        message = 'Your claim is already waiting for confirmation.';
        break;
      }
      const claim = { id: id(), from: player.id, to: player.target, mission: player.mission, assignmentVersion: player.assignmentVersion, createdAt: now };
      state.pending.push(claim);
      extra.claimId = claim.id;
      changed = true;
      message = 'Claim sent. Your target must confirm it.';
      break;
    }
    case 'confirm':
    case 'deny': {
      requireRunning(state);
      requirePlayer(player);
      const claim = state.pending.find(candidate => candidate.id === body.id && candidate.to === player.id);
      if (!claim) fail('That claim has already been resolved or the assignment changed.', 'CLAIM_CHANGED', 409);
      const hunter = state.players.find(candidate => candidate.id === claim.from);
      if (!hunter || hunter.status !== 'alive' || player.status !== 'alive' || hunter.target !== player.id || hunter.assignmentVersion !== claim.assignmentVersion || hunter.mission !== claim.mission) fail('That assignment changed. Ask the player to refresh their mission.', 'CLAIM_CHANGED', 409);
      if (body.action === 'confirm') {
        hunter.kills++;
        removePlayer(state, player, 'eliminated');
        message = 'Confirmed. You are out; your mission has been passed on.';
      } else {
        state.pending = state.pending.filter(candidate => candidate.id !== claim.id);
        message = 'Claim declined. You are still in the game.';
      }
      changed = true;
      break;
    }
    case 'cancelClaim': {
      requirePlayer(player);
      requireNotEnded(state);
      const before = state.pending.length;
      state.pending = state.pending.filter(claim => claim.from !== player.id);
      changed = before !== state.pending.length;
      message = 'Claim cancelled.';
      break;
    }
    case 'swapMission': {
      requireRunning(state);
      requirePlayer(player);
      if (player.status !== 'alive' || !player.target) fail('You do not have an active target.', 'NO_TARGET', 409);
      requireAssignment(player, body.assignmentVersion);
      setAssignment(state, player, player.target, pick(missions.filter(mission => mission !== player.mission)));
      changed = true;
      message = 'New mission ready. Your target is unchanged. Your previous claim was cancelled.';
      break;
    }
    case 'leave': {
      requirePlayer(player);
      requireNotEnded(state);
      if (ACTIVE_STATUSES.has(player.status)) {
        removePlayer(state, player, 'left');
        changed = true;
      }
      message = 'You have left this round.';
      break;
    }
    case 'remove': {
      requireHost(host);
      requireNotEnded(state);
      const removed = state.players.find(candidate => candidate.key === body.id);
      if (!removed) fail('That player is no longer available.', 'PLAYER_NOT_FOUND', 404);
      if (ACTIVE_STATUSES.has(removed.status)) {
        removePlayer(state, removed, 'left');
        changed = true;
      }
      message = `${removed.name} has left the round.`;
      break;
    }
    case 'recoverPlayer': {
      requireHost(host);
      const recovered = state.players.find(candidate => candidate.key === body.id);
      if (!recovered) fail('That player is no longer available.', 'PLAYER_NOT_FOUND', 404);
      const old = recovered.id;
      const nextToken = secret();
      const predecessor = active(state).find(candidate => candidate.target === old);
      clearClaimsFor(state, old);
      recovered.id = nextToken;
      recovered.recoveryCode = recoveryCode();
      // Clear the original join retry capability too, so it cannot bypass rotation.
      recovered.joinRequestId = null;
      recovered.assignmentVersion = id();
      if (predecessor) setAssignment(state, predecessor, nextToken, predecessor.mission);
      extra.recovery = { id: recovered.key, name: recovered.name, recoveryCode: recovered.recoveryCode };
      changed = true;
      message = 'New recovery code created. Give it privately to this player.';
      break;
    }
    case 'pause':
    case 'resume': {
      requireHost(host);
      requireNotEnded(state);
      if (!state.started) fail('Start the game before pausing it.', 'NOT_STARTED', 409);
      const paused = body.action === 'pause';
      changed = state.paused !== paused;
      state.paused = paused;
      message = paused ? 'Game paused. Eliminations are on hold.' : 'Game resumed.';
      break;
    }
    case 'closeJoins':
    case 'openJoins': {
      requireHost(host);
      requireNotEnded(state);
      const open = body.action === 'openJoins';
      changed = state.joinsOpen !== open;
      state.joinsOpen = open;
      message = open ? 'New guests can join.' : 'New entries are closed.';
      break;
    }
    case 'end': {
      requireHost(host);
      if (!state.ended) {
        state.ended = true;
        state.paused = false;
        state.joinsOpen = false;
        state.endedAt = now;
        state.pending = [];
        changed = true;
      }
      message = 'Game ended. The final results are ready.';
      break;
    }
    case 'reset': {
      requireHost(host);
      if (body.confirm !== 'RESET' || body.gameId !== state.gameId) fail('Confirm the current game before resetting it.', 'RESET_CONFIRMATION_REQUIRED', 409);
      const replacement = fresh();
      for (const key of Object.keys(state)) delete state[key];
      Object.assign(state, replacement);
      changed = true;
      extra.reset = true;
      message = 'New game created. Everyone can join again.';
      break;
    }
    default:
      fail('This action is not supported. Refresh the page.', 'INVALID_ACTION');
  }
  if (changed) state.revision++;
  assertInvariants(state);
  return { extra, changed, message };
}

function view(state, token, options = {}) {
  const host = options.host === true;
  const player = state.players.find(candidate => typeof token === 'string' && candidate.id === token);
  const target = player && state.players.find(candidate => candidate.id === player.target);
  return {
    version: VERSION,
    gameId: state.gameId,
    revision: state.revision,
    started: state.started,
    ended: state.ended,
    paused: state.paused,
    joinsOpen: state.joinsOpen,
    alive: active(state).length,
    joined: state.players.length,
    host,
    missionCount: missions.length,
    me: player ? {
      name: player.name,
      status: player.status,
      kills: player.kills,
      target: target?.name || null,
      mission: target ? player.mission : null,
      assignmentVersion: player.assignmentVersion,
      request: state.pending.some(claim => claim.from === player.id),
      incoming: state.pending.filter(claim => claim.to === player.id).map(claim => ({
        id: claim.id,
        name: state.players.find(candidate => candidate.id === claim.from)?.name,
        mission: claim.mission
      })),
      recoveryCode: player.recoveryCode
    } : null,
    board: state.players.map(candidate => ({
      name: candidate.name,
      kills: candidate.kills,
      ...(state.ended || host ? { status: candidate.status } : {}),
      ...(host ? { id: candidate.key } : {})
    })).sort((a, b) => b.kills - a.kills || a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }))
  };
}

/** Throws if a mutation could leave an unplayable or non-secret assignment graph. */
function assertInvariants(state) {
  const invalid = reason => fail(`Game consistency check failed (${reason}). Please ask Dillon for help.`, 'INVALID_STATE', 503);
  if (!Array.isArray(state.players) || !Array.isArray(state.pending)) invalid('collections');
  if (state.players.length > MAX_PLAYERS) invalid('capacity');
  const ids = new Set(), keys = new Set();
  for (const player of state.players) {
    if (!player.id || ids.has(player.id) || !player.key || keys.has(player.key)) invalid('identity');
    ids.add(player.id); keys.add(player.key);
    if (!STATUSES.has(player.status) || !Number.isSafeInteger(player.kills) || player.kills < 0) invalid('player');
    if (player.status !== 'alive' && (player.target || player.mission)) invalid('inactive assignment');
    if (!player.assignmentVersion || !player.recoveryCode) invalid('credentials');
  }
  const alive = active(state);
  const aliveIds = new Set(alive.map(player => player.id));
  if (!state.started && alive.length) invalid('premature assignment');
  if (alive.length < 2) {
    if (alive.length && (alive[0].target !== null || alive[0].mission !== null)) invalid('single survivor');
  } else {
    const targets = new Set();
    for (const player of alive) {
      if (!aliveIds.has(player.target) || player.target === player.id || !player.mission || targets.has(player.target)) invalid('target');
      targets.add(player.target);
    }
    const visited = new Set();
    let cursor = alive[0];
    while (!visited.has(cursor.id)) {
      visited.add(cursor.id);
      cursor = alive.find(player => player.id === cursor.target);
    }
    if (visited.size !== alive.length || cursor.id !== alive[0].id) invalid('disconnected ring');
  }
  const claimIds = new Set(), claimHunters = new Set();
  for (const claim of state.pending) {
    const hunter = alive.find(player => player.id === claim.from);
    if (!claim.id || claimIds.has(claim.id) || claimHunters.has(claim.from) || !hunter || !aliveIds.has(claim.to) || hunter.target !== claim.to || hunter.assignmentVersion !== claim.assignmentVersion || hunter.mission !== claim.mission) invalid('claim');
    claimIds.add(claim.id); claimHunters.add(claim.from);
  }
  if (state.ended && state.pending.length) invalid('ended claims');
  return true;
}

module.exports = { fresh, normalizeState, applyAction, view, assertInvariants, MAX_PLAYERS, VERSION };
