'use strict';

(() => {
  const $ = id => document.getElementById(id);
  let storageFailed = false;
  const readStorage = (kind, key) => { try { return window[kind].getItem(key); } catch { storageFailed = true; return null; } };
  const writeStorage = (kind, key, value) => { try { value === null ? window[kind].removeItem(key) : window[kind].setItem(key, value); } catch { storageFailed = true; } updateStorageWarning(); };
  let token = readStorage('localStorage', 'ninja-token') || '';
  let pin = readStorage('sessionStorage', 'ninja-host-pin') || '';
  let joinRequestId = readStorage('sessionStorage', 'ninja-join-request') || '';
  let state = null;
  let lastSuccess = 0;
  let connection = 'connecting';
  let failures = 0;
  let queue = Promise.resolve();
  let activeRequest = null;
  let pendingMutations = 0;
  let readQueued = false;
  let pollTimer;
  let failedMutation = null;
  let missionHidden = readStorage('sessionStorage', 'ninja-mission-hidden') === 'true';
  let confirmTask = null;
  let returnFocus = null;
  let errorIsNetwork = false;
  let announcementTimer;
  const makeId = () => crypto.randomUUID();
  const text = (id, value) => { const el = $(id); const next = String(value ?? ''); if (el.textContent !== next) el.textContent = next; };
  const show = (id, visible) => { $(id).hidden = !visible; };
  const activeStatus = m => m && ['alive', 'waiting'].includes(m.status);
  const upToDate = () => !!state && navigator.onLine !== false && connection === 'connected' && Date.now() - lastSuccess < 25000;

  function updateStorageWarning() { show('storage-warning', storageFailed); }
  function announce(message) {
    if (!message) return;
    clearTimeout(announcementTimer);
    text('announcer', '');
    announcementTimer = setTimeout(() => text('announcer', message), 80);
  }
  function setError(message, network = false) {
    errorIsNetwork = network;
    text('error-message', message);
    show('error-banner', true);
    show('retry-button', !!failedMutation);
  }
  function clearError() {
    show('error-banner', false);
    failedMutation = null;
    show('retry-button', false);
  }
  function updateConnection() {
    let label = 'Connected';
    let message = '';
    if (navigator.onLine === false) {
      label = 'Offline';
      message = 'You’re offline. Your last mission is still here. Reconnect before claiming an elimination.';
    } else if (connection === 'connecting') {
      label = 'Connecting';
    } else if (!upToDate()) {
      label = 'Reconnecting';
      message = 'Connection interrupted. Your last mission is still here. We’ll check for updates automatically; actions need a fresh connection.';
    }
    text('connection-label', label);
    text('connection-message', message);
    show('connection-banner', !!message);
    updateButtons();
  }
  function updateButtons() {
    const busy = pendingMutations > 0;
    for (const el of document.querySelectorAll('[data-mutation]')) el.disabled = busy;
    const s = state, m = s?.me;
    const playable = !!s && s.started && !s.ended && !s.paused && m?.status === 'alive' && upToDate();
    $('claim-button').disabled = busy || !playable || !m?.target || !!m.request;
    $('swap-button').disabled = busy || !playable || !m?.target;
    $('cancel-claim-button').disabled = busy || !playable || !m?.request;
    for (const el of document.querySelectorAll('[data-claim-response]')) el.disabled = busy || !playable;
    $('leave-button').disabled = busy || !s || s.ended || !activeStatus(m) || !upToDate();
    $('start-button').disabled = busy || !s?.host || s.started || s.ended || !upToDate() || s.board.filter(x => x.status === 'waiting').length < 2;
    $('pause-button').disabled = busy || !s?.host || !s.started || s.ended || !upToDate();
    $('end-button').disabled = busy || !s?.host || s.ended || !upToDate();
    $('joins-button').disabled = busy || !s?.host || s.ended || !upToDate();
    $('reset-button').disabled = busy || !s?.host || !upToDate();
    for (const el of document.querySelectorAll('[data-host-action]')) el.disabled = busy || !s?.host || !upToDate() || (s.ended && el.dataset.hostAction === 'remove');
    $('retry-button').disabled = busy || navigator.onLine === false;
    $('reconnect-button').disabled = readQueued;
  }
  function scheduleRead(delay = 6000) {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(() => {
      if (!document.hidden && !pendingMutations) requestState();
      else scheduleRead();
    }, delay);
  }
  function requestState() {
    if (readQueued) return;
    readQueued = true;
    updateButtons();
    queue = queue.catch(() => {}).then(async () => {
      if (pendingMutations || document.hidden) return;
      await perform({ action: 'state' }, false);
    }).finally(() => {
      readQueued = false;
      updateButtons();
      scheduleRead(failures ? Math.min(30000, 2000 * (2 ** Math.min(failures, 4))) : 6000);
    });
  }
  function mutate(action, extra = {}, existingRequest = null) {
    const request = existingRequest || { action, token, ...(state?.gameId ? { gameId: state.gameId } : {}), ...extra, requestId: extra.requestId || makeId() };
    if (navigator.onLine === false) {
      failedMutation = request;
      setError('You’re offline. Reconnect, then choose “Retry last action.” Nothing has been confirmed yet.', true);
      return;
    }
    pendingMutations += 1;
    if (activeRequest?.kind === 'read') activeRequest.controller.abort('mutation');
    updateButtons();
    queue = queue.catch(() => {}).then(() => perform(request, true)).finally(() => {
      pendingMutations -= 1;
      updateButtons();
      scheduleRead(100);
    });
  }
  async function perform(request, isMutation) {
    const controller = new AbortController();
    activeRequest = { controller, kind: isMutation ? 'mutation' : 'read' };
    const timeout = setTimeout(() => controller.abort('timeout'), 18000);
    const body = { token, pin, ...request };
    try {
      const response = await fetch('/api', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' }, body: JSON.stringify(body), signal: controller.signal, cache: 'no-store' });
      let result;
      try { result = await response.json(); } catch { throw Object.assign(new Error('The game server is reconnecting. Please try again in a moment.'), { network: true }); }
      if (!response.ok || result.error) throw Object.assign(new Error(result.error || 'That action could not be completed.'), { status: response.status, network: response.status >= 500 });
      if (!Array.isArray(result.board) || typeof result.started !== 'boolean') throw Object.assign(new Error('The game returned an unexpected response. Please reconnect.'), { network: true });
      if (result.token) { token = result.token; writeStorage('localStorage', 'ninja-token', token); }
      if (request.action === 'host' && result.host) { pin = body.pin; writeStorage('sessionStorage', 'ninja-host-pin', pin); $('host-pin').value = ''; }
      if (request.action === 'reset') { token = ''; writeStorage('localStorage', 'ninja-token', null); joinRequestId = ''; writeStorage('sessionStorage', 'ninja-join-request', null); missionHidden = false; writeStorage('sessionStorage', 'ninja-mission-hidden', null); show('host-recovery-result', false); $('host-recovery-code').value = ''; }
      if (request.action === 'join' && result.me) { joinRequestId = ''; writeStorage('sessionStorage', 'ninja-join-request', null); }
      lastSuccess = Date.now();
      connection = 'connected';
      failures = 0;
      if (isMutation || (errorIsNetwork && !failedMutation)) clearError();
      const previous = state;
      const focusBeforeRender = document.activeElement;
      state = result;
      render(previous, request.action);
      // Preserve the keyboard user's position. Move only after their explicit
      // transition, or when a live update actually hides/removes that position.
      const focusedContentDisappeared = focusBeforeRender && focusBeforeRender !== document.body && focusBeforeRender !== document.documentElement &&
        (!focusBeforeRender.isConnected || !!focusBeforeRender.closest('[hidden]'));
      if (!$('confirm-dialog').open && (['confirm', 'leave', 'end', 'reset'].includes(request.action) || focusedContentDisappeared)) focusCurrentHeading();
      if (result.recovery) {
        text('host-recovery-message', `New recovery code for ${result.recovery.name}. Share it with that player privately. Their old sign-in and code are no longer valid.`);
        $('host-recovery-code').value = result.recovery.recoveryCode;
        show('host-recovery-result', true);
        $('host-recovery-code').focus();
      }
      updateConnection();
      if (isMutation && result.message) announce(result.message);
      if (request.action === 'join' || request.action === 'recover') {
        focusCurrentHeading();
        announce(request.action === 'join' ? 'You’re in. Save your recovery code in your agent kit.' : 'Your player has been recovered.');
      }
      if (request.action === 'host') announce('Host controls unlocked.');
    } catch (error) {
      if (!isMutation && controller.signal.reason === 'mutation') return;
      const network = error.network || !error.status || controller.signal.aborted;
      if (network) { connection = 'disconnected'; failures += 1; }
      if (isMutation) {
        if (network) failedMutation = request;
        else failedMutation = null;
        const message = controller.signal.aborted ? 'The request took too long. It may have reached the game. Reconnect, then retry the same action; duplicate confirmations do not add points.' : error.message;
        setError(message, network);
      }
      updateConnection();
    } finally {
      clearTimeout(timeout);
      if (activeRequest?.controller === controller) activeRequest = null;
    }
  }

  function focusCurrentHeading() {
    if (!state) return;
    const m = state.me;
    const id = state.ended ? 'ended-heading' : !m ? (state.joinsOpen !== false ? 'join-heading' : 'closed-heading') : m.status === 'waiting' ? 'waiting-heading' : m.status === 'alive' ? (m.target ? 'mission-heading' : 'last-player-heading') : 'out-heading';
    const heading = $(id);
    if (heading && !heading.closest('[hidden]')) { heading.setAttribute('tabindex', '-1'); heading.focus(); }
  }

  function render(previous, action) {
    const s = state, m = s.me;
    document.body.classList.toggle('has-player', !!m);
    text('phase-label', s.ended ? 'Round complete' : s.paused ? 'Game paused' : s.started ? 'Game on' : 'Party lobby');
    text('player-count', `${s.alive} active · ${s.joined} joined`);
    show('loading-panel', false);
    show('join-panel', !m && !s.ended && s.joinsOpen !== false);
    show('closed-panel', !m && !s.ended && s.joinsOpen === false);
    show('recover-panel', !m);
    show('waiting-panel', !s.ended && m?.status === 'waiting');
    show('mission-panel', !s.ended && m?.status === 'alive' && !!m.target);
    show('last-player-panel', !s.ended && m?.status === 'alive' && !m.target);
    show('out-panel', !s.ended && !!m && !activeStatus(m));
    show('ended-panel', s.ended);
    show('player-tools', !!m);
    show('leave-button', !s.ended && activeStatus(m));
    show('incoming-panel', !s.ended && m?.status === 'alive' && m.incoming?.length > 0);
    text('waiting-name', m?.name);
    text('last-player-description', s.joinsOpen !== false ? 'New arrivals can still shake things up. Dillon will close the game and announce the final results.' : 'New entries are closed. Dillon will end the round and announce the final results.');
    text('target-name', m?.target);
    text('mission-text', m?.mission);
    show('paused-message', s.paused);
    show('classified-content', !missionHidden);
    show('privacy-cover', missionHidden);
    text('privacy-button', missionHidden ? 'Show mission' : 'Hide mission');
    $('privacy-button').setAttribute('aria-expanded', String(!missionHidden));
    text('claim-button', m?.request ? 'Waiting for your target’s confirmation' : 'Mission accomplished ↗');
    show('cancel-claim-button', !!m?.request);
    text('personal-score', m ? `${m.name} · ${m.kills} confirmed ${m.kills === 1 ? 'elimination' : 'eliminations'}` : '');
    text('out-score', m?.kills || 0);
    text('out-eyebrow', m?.status === 'left' ? 'THANKS FOR PLAYING' : 'YOUR COVER IS BLOWN');
    text('out-heading', m?.status === 'left' ? 'Your mission ends here.' : 'Well played, ninja.');
    text('out-description', m?.status === 'left' ? 'You’ve left the round. Your assignment has been passed on so everyone else can keep playing. Enjoy the rest of the night.' : 'You’re out of this round. Keep your assassin’s identity and assignments secret, then enjoy the party.');
    if ($('my-recovery-code').value !== (m?.recoveryCode || '')) $('my-recovery-code').value = m?.recoveryCode || '';
    show('recovery-unavailable', !!m && !m.recoveryCode);
    $('copy-code').disabled = !m?.recoveryCode;
    const changedAssignment = previous?.me?.assignmentVersion && m?.assignmentVersion && previous.me.assignmentVersion !== m.assignmentVersion && m.status === 'alive' && !!m.target;
    if (changedAssignment) show('assignment-changed', true);
    if (!m?.target || action === 'claim') show('assignment-changed', false);
    if (previous && previous.gameId !== s.gameId) {
      failedMutation = null;
      clearError();
      show('host-recovery-result', false);
      $('host-recovery-code').value = '';
      announce('Dillon started a fresh round. Join again to receive a new player.');
      joinRequestId = ''; writeStorage('sessionStorage', 'ninja-join-request', null);
    } else if (previous && !previous.ended && s.ended) announce('The game has ended. Final scores are available.');
    else if (previous?.me?.status === 'alive' && m?.status === 'eliminated') announce('Your elimination was confirmed. You are out of this round.');
    else if (changedAssignment) announce(missionHidden ? 'Your hidden assignment changed. Show your mission when you are ready.' : 'Your assignment changed. Review your target and mission.');
    else if (previous && previous.paused !== s.paused) announce(s.paused ? 'Dillon paused the game.' : 'The game has resumed.');
    const oldClaims = new Set(previous?.me?.incoming?.map(q => q.id) || []);
    if (m?.incoming?.some(q => !oldClaims.has(q.id))) announce('An elimination claim needs your review. Check the confirmation section.');
    renderClaims(m?.incoming || []);
    renderBoard(s.board);
    renderHost(s);
    if (s.ended) renderFinale(s.board);
    updateButtons();
  }
  function renderBoard(board) {
    const signature = JSON.stringify(board.map(x => [x.name, x.kills, state.ended ? x.status : '']));
    if ($('leaderboard').dataset.signature === signature) return;
    $('leaderboard').dataset.signature = signature;
    const fragment = document.createDocumentFragment();
    let previousScore = -1, rank = 0;
    board.forEach((player, index) => {
      if (player.kills !== previousScore) rank = index + 1;
      previousScore = player.kills;
      const li = document.createElement('li');
      const position = document.createElement('span'); position.className = 'rank'; position.textContent = String(rank).padStart(2, '0'); position.setAttribute('aria-label', `Rank ${rank}`);
      const name = document.createElement('span'); name.className = 'leader-name'; name.textContent = player.name;
      if (state.ended) { const status = document.createElement('span'); status.className = 'leader-status'; status.textContent = player.status === 'alive' ? 'Survivor' : player.status === 'left' ? 'Left the game' : player.status === 'eliminated' ? 'Eliminated' : 'Did not start'; name.append(status); }
      const score = document.createElement('span'); score.className = 'leader-score'; score.textContent = String(player.kills); score.setAttribute('aria-label', `${player.kills} confirmed eliminations`);
      li.append(position, name, score); fragment.append(li);
    });
    $('leaderboard').replaceChildren(fragment);
    show('empty-board', board.length === 0);
  }
  function renderFinale(board) {
    const maximum = Math.max(0, ...board.map(x => x.kills));
    const winners = board.filter(x => x.kills === maximum && maximum > 0).map(x => x.name);
    text('winner-text', winners.length ? `${winners.length === 1 ? 'Top ninja' : 'Top ninjas'}: ${winners.join(', ')} — ${maximum} confirmed ${maximum === 1 ? 'elimination' : 'eliminations'}.` : 'The round is complete. No eliminations were confirmed.');
    const survivors = board.filter(x => x.status === 'alive').map(x => x.name);
    text('survivor-text', survivors.length ? `${survivors.length === 1 ? 'Survivor' : 'Survivors'}: ${survivors.join(', ')}.` : 'Thanks to everyone who played.');
  }
  function renderClaims(claims) {
    const container = $('incoming-list');
    const present = new Set(claims.map(q => q.id));
    for (const el of [...container.children]) if (!present.has(el.dataset.claimId)) removeFocused(el, 'mission-heading');
    for (const claim of claims) {
      let item = [...container.children].find(x => x.dataset.claimId === claim.id);
      if (!item) {
        item = document.createElement('article'); item.className = 'incoming-item'; item.dataset.claimId = claim.id;
        const heading = document.createElement('h3'); heading.textContent = `${claim.name} claims they completed this mission:`;
        const mission = document.createElement('p'); mission.textContent = claim.mission;
        const help = document.createElement('p'); help.textContent = 'Confirm only if you completed it. You can decline if it did not happen or ask Dillon for help.';
        const buttons = document.createElement('div'); buttons.className = 'incoming-actions';
        const yes = document.createElement('button'); yes.type = 'button'; yes.className = 'button button-primary'; yes.textContent = 'Yes — I’m out'; yes.dataset.claimResponse = 'confirm'; yes.dataset.id = claim.id; yes.dataset.name = claim.name; yes.dataset.mutation = '';
        const no = document.createElement('button'); no.type = 'button'; no.className = 'button button-quiet'; no.textContent = 'That didn’t happen'; no.dataset.claimResponse = 'deny'; no.dataset.id = claim.id; no.dataset.mutation = '';
        buttons.append(yes, no); item.append(heading, mission, help, buttons); container.append(item);
      }
    }
  }
  function renderHost(s) {
    show('host-login', !s.host);
    show('host-dashboard', s.host);
    if (!s.host) { $('host-players').replaceChildren(); show('host-recovery-result', false); return; }
    text('host-status', `${s.joined} players joined. New entries are ${s.joinsOpen !== false ? 'open' : 'closed'}. ${s.ended ? 'This round is complete.' : s.paused ? 'Play is paused.' : s.started ? 'Play is in progress.' : 'At least two waiting players are needed to start.'}`);
    text('pause-button', s.paused ? 'Resume game' : 'Pause game');
    text('joins-button', s.joinsOpen !== false ? 'Close new entries' : 'Open new entries');
    const container = $('host-players');
    const ids = new Set(s.board.map(x => x.id));
    for (const el of [...container.children]) if (!ids.has(el.dataset.playerId)) removeFocused(el, 'host-tools');
    for (const player of s.board) {
      let item = [...container.children].find(x => x.dataset.playerId === player.id);
      if (!item) {
        item = document.createElement('li'); item.className = 'host-player'; item.dataset.playerId = player.id;
        const info = document.createElement('div'); info.className = 'host-player-info'; const name = document.createElement('strong'); name.textContent = player.name; const status = document.createElement('small'); status.className = 'player-status'; info.append(name, status);
        const actions = document.createElement('div'); actions.className = 'host-player-actions';
        for (const [action, label] of [['recoverPlayer', 'New recovery code'], ['remove', 'Remove player']]) {
          const button = document.createElement('button'); button.type = 'button'; button.className = 'button button-quiet'; button.textContent = label; button.setAttribute('aria-label', `${label} for ${player.name}`); button.dataset.hostAction = action; button.dataset.id = player.id; button.dataset.name = player.name; button.dataset.mutation = ''; actions.append(button);
        }
        item.append(info, actions); container.append(item);
      }
      const status = item.querySelector('.player-status'); const statusText = `${player.status} · ${player.kills} confirmed eliminations`; if (status.textContent !== statusText) status.textContent = statusText;
      item.querySelector('[data-host-action="remove"]').hidden = !['alive', 'waiting'].includes(player.status) || s.ended;
    }
  }
  function removeFocused(el, fallbackId) {
    const hadFocus = el.contains(document.activeElement);
    el.remove();
    if (hadFocus) { const fallback = $(fallbackId); if (fallback && !fallback.closest('[hidden]')) { fallback.setAttribute('tabindex', '-1'); fallback.focus(); } }
  }
  function confirmAction({ title, description, label = 'Confirm', action, extra = {}, reset = false }) {
    returnFocus = document.activeElement;
    confirmTask = { action, extra: { ...(state?.gameId ? { gameId: state.gameId } : {}), ...extra }, reset };
    text('dialog-title', title); text('dialog-description', description); text('confirm-action', label);
    $('dialog-confirm-text').value = ''; $('dialog-confirm-text').setCustomValidity(''); $('dialog-confirm-text').required = reset;
    show('reset-confirm-field', reset);
    $('confirm-dialog').showModal();
    if (reset) $('dialog-confirm-text').focus(); else $('confirm-cancel').focus();
  }
  function closeDialog() { $('confirm-dialog').close(); }
  $('confirm-dialog').addEventListener('close', () => { if (returnFocus?.isConnected && !returnFocus.closest('[hidden]') && !returnFocus.disabled) returnFocus.focus(); confirmTask = null; });
  $('confirm-cancel').addEventListener('click', closeDialog);
  $('dialog-form').addEventListener('submit', event => {
    event.preventDefault();
    if (!confirmTask) return;
    if (confirmTask.reset && $('dialog-confirm-text').value !== 'RESET') { $('dialog-confirm-text').setCustomValidity('Type RESET exactly to confirm.'); $('dialog-confirm-text').reportValidity(); return; }
    const task = confirmTask;
    closeDialog();
    mutate(task.action, task.extra);
  });
  $('dialog-confirm-text').addEventListener('input', () => $('dialog-confirm-text').setCustomValidity(''));

  $('join-form').addEventListener('submit', event => {
    event.preventDefault();
    if (!joinRequestId) { joinRequestId = makeId(); writeStorage('sessionStorage', 'ninja-join-request', joinRequestId); }
    mutate('join', { name: $('player-name').value, requestId: joinRequestId });
  });
  $('recover-form').addEventListener('submit', event => { event.preventDefault(); mutate('recover', { name: $('recover-name').value, recoveryCode: $('recovery-code').value }); });
  $('host-form').addEventListener('submit', event => { event.preventDefault(); mutate('host', { pin: $('host-pin').value }); });
  $('host-logout').addEventListener('click', () => { pin = ''; writeStorage('sessionStorage', 'ninja-host-pin', null); state.host = false; renderHost(state); $('host-pin').focus(); requestState(); announce('Host controls locked.'); });
  $('claim-button').addEventListener('click', () => { if (!state?.me?.assignmentVersion) return; confirmAction({ title: 'Mission accomplished?', description: 'Quietly tell your target what happened, then send the claim. They must confirm it on their own phone before your score changes.', label: 'Send claim', action: 'claim', extra: { assignmentVersion: state.me.assignmentVersion } }); });
  $('cancel-claim-button').addEventListener('click', () => mutate('cancelClaim'));
  $('swap-button').addEventListener('click', () => { confirmAction({ title: 'Try a different mission?', description: 'Your target stays the same. You’ll get a new mission with no score penalty. Any pending claim for the old mission is canceled.', label: 'Swap mission', action: 'swapMission', extra: { assignmentVersion: state.me.assignmentVersion } }); });
  $('privacy-button').addEventListener('click', () => { missionHidden = !missionHidden; writeStorage('sessionStorage', 'ninja-mission-hidden', String(missionHidden)); show('classified-content', !missionHidden); show('privacy-cover', missionHidden); text('privacy-button', missionHidden ? 'Show mission' : 'Hide mission'); $('privacy-button').setAttribute('aria-expanded', String(!missionHidden)); announce(missionHidden ? 'Mission hidden.' : 'Mission visible.'); });
  $('leave-button').addEventListener('click', () => confirmAction({ title: 'Leaving the party?', description: 'You’ll leave this round and your assignment will pass to the next player. Your score remains. This cannot be undone in this round.', label: 'Leave round', action: 'leave' }));
  $('start-button').addEventListener('click', () => confirmAction({ title: 'Let the intrigue begin?', description: 'Every waiting player receives a secret assignment. Guests can still join afterward while entries are open.', label: 'Start game', action: 'start' }));
  $('pause-button').addEventListener('click', () => mutate(state.paused ? 'resume' : 'pause'));
  $('joins-button').addEventListener('click', () => mutate(state.joinsOpen !== false ? 'closeJoins' : 'openJoins'));
  $('end-button').addEventListener('click', () => confirmAction({ title: 'End this round?', description: 'Scores will be frozen, outstanding claims canceled, and final results shown to everyone. This round cannot be resumed.', label: 'End round', action: 'end' }));
  $('reset-button').addEventListener('click', () => confirmAction({ title: 'Start completely fresh?', description: 'This clears every player, assignment, and score. Everyone will need to join again. Save the final results first if you want to keep them.', label: 'Reset round', action: 'reset', extra: { confirm: 'RESET', gameId: state.gameId }, reset: true }));
  $('incoming-list').addEventListener('click', event => {
    const button = event.target.closest('[data-claim-response]'); if (!button || button.disabled) return;
    if (button.dataset.claimResponse === 'confirm') confirmAction({ title: 'Confirm you’re out?', description: `This confirms ${button.dataset.name} completed the displayed mission with you. Your target and mission will transfer to them.`, label: 'Confirm elimination', action: 'confirm', extra: { id: button.dataset.id } });
    else mutate('deny', { id: button.dataset.id });
  });
  $('host-players').addEventListener('click', event => {
    const button = event.target.closest('[data-host-action]'); if (!button || button.disabled) return;
    if (button.dataset.hostAction === 'remove') confirmAction({ title: `Remove ${button.dataset.name}?`, description: 'Use this for a departing player. Their assignment passes on, with no elimination credit. They cannot return to this round.', label: 'Remove player', action: 'remove', extra: { id: button.dataset.id } });
    else confirmAction({ title: `Restore access for ${button.dataset.name}?`, description: 'Their old sign-in and recovery code will stop working. You’ll receive a new code to share with them privately. They keep their score and place in the game.', label: 'Create recovery code', action: 'recoverPlayer', extra: { id: button.dataset.id } });
  });
  $('hide-host-recovery').addEventListener('click', () => { show('host-recovery-result', false); $('host-recovery-code').value = ''; });
  $('copy-code').addEventListener('click', async () => {
    const value = $('my-recovery-code').value;
    try { if (!navigator.clipboard) throw new Error('Clipboard unavailable'); await navigator.clipboard.writeText(value); announce('Recovery code copied. Keep it private.'); }
    catch { $('my-recovery-code').focus(); $('my-recovery-code').select(); announce('Recovery code selected. Use your device’s Copy command.'); }
  });
  $('retry-button').addEventListener('click', () => { if (failedMutation) mutate(failedMutation.action, {}, failedMutation); });
  $('dismiss-error').addEventListener('click', () => { clearError(); });
  $('reconnect-button').addEventListener('click', requestState);
  const savedMotion = readStorage('localStorage', 'ninja-reduced-motion') === 'true';
  $('motion-toggle').checked = savedMotion;
  document.body.dataset.motion = savedMotion ? 'reduce' : 'system';
  $('motion-toggle').addEventListener('change', () => { const reduced = $('motion-toggle').checked; document.body.dataset.motion = reduced ? 'reduce' : 'system'; writeStorage('localStorage', 'ninja-reduced-motion', String(reduced)); });
  window.addEventListener('offline', () => { connection = 'disconnected'; updateConnection(); });
  window.addEventListener('online', () => { connection = 'connecting'; updateConnection(); requestState(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { updateConnection(); requestState(); } });
  window.addEventListener('pageshow', event => { if (event.persisted) requestState(); });
  window.addEventListener('storage', event => { if (event.key === 'ninja-token') { token = event.newValue || ''; requestState(); } });
  setInterval(updateConnection, 5000);
  updateStorageWarning();
  requestState();
})();
