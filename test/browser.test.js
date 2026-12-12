'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { chromium } = require('playwright');
const axe = require('axe-core');
const { createServer } = require('../server');
const { MemoryStore } = require('../store');

const PIN = 'browser-test-only-password';
let browser;
test.before(async () => {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}),
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
});
test.after(async () => { await browser?.close(); });

async function fixture(t, options = {}) {
  const store = new MemoryStore();
  await store.init();
  const server = createServer({ store, hostPin: PIN, rateLimit: false });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, ...options });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(async () => {
    await context.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await store.close();
    assert.deepEqual(errors, [], 'Browser should not throw unhandled script errors');
  });
  const api = async (action, values = {}) => {
    const response = await fetch(`${base}/api`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, requestId: randomUUID(), ...values }),
    });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return body;
  };
  const open = async () => { await page.goto(base); await page.locator('#join-panel').waitFor({ state: 'visible' }); };
  const joinUI = async (name = 'Avery') => {
    await page.getByLabel('What should we call you?').fill(name);
    await page.locator('#join-form button[type=submit]').click();
    await page.locator('#waiting-panel').waitFor({ state: 'visible' });
    return { name, token: await page.evaluate(() => localStorage.getItem('ninja-token')) };
  };
  const playing = async () => {
    await open();
    const self = await joinUI();
    const others = [await api('join', { name: 'Blair' }), await api('join', { name: 'Cameron' })];
    await api('start', { pin: PIN });
    await page.reload();
    await page.locator('#mission-panel').waitFor({ state: 'visible' });
    return { self, others };
  };
  return { store, server, base, context, page, errors, api, open, joinUI, playing };
}

async function auditAxe(page, label) {
  await page.evaluate(axe.source);
  const result = await page.evaluate(async () => window.axe.run(document, {
    runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
  }));
  assert.deepEqual(result.violations.map(v => ({ id: v.id, impact: v.impact, nodes: v.nodes.map(n => n.target) })), [], `${label}: WCAG automated checks`);
  return result;
}

async function noOverflow(page) {
  const dimensions = await page.evaluate(() => ({ screen: document.documentElement.clientWidth, content: document.documentElement.scrollWidth }));
  assert.ok(dimensions.content <= dimensions.screen + 1, `Horizontal overflow: ${JSON.stringify(dimensions)}`);
}

test('Browser joining page has no automated WCAG A/AA violations', async t => {
  const { page, open } = await fixture(t);
  await open();
  assert.equal(await page.title(), "Dillon's Secret Ninja");
  assert.equal(await page.locator('html').getAttribute('lang'), 'en');
  await auditAxe(page, 'Joining');
});

test('Browser keyboard skip link and keyboard-only registration work', async t => {
  const { page, open } = await fixture(t);
  await open();
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement.className), 'skip-link');
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'main');
  await page.getByLabel('What should we call you?').focus();
  await page.keyboard.type('Keyboard Ninja');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement.closest('form')?.id), 'join-form');
  await page.keyboard.press('Enter');
  await page.locator('#waiting-panel').waitFor({ state: 'visible' });
  assert.match(await page.locator('#waiting-heading').innerText(), /Keyboard Ninja/);
  await auditAxe(page, 'Waiting');
});

test('Browser refresh preserves identity and privacy mode hides mission from accessibility tree', async t => {
  const { page, playing, api } = await fixture(t);
  const { self } = await playing();
  const current = await api('state', { token: self.token });
  assert.equal(await page.locator('#target-name').innerText(), current.me.target);
  await auditAxe(page, 'Visible active mission');
  await page.locator('#privacy-button').click();
  assert.equal(await page.locator('#classified-content').isVisible(), false);
  assert.ok(!(await page.locator('body').ariaSnapshot()).includes(current.me.mission));
  await page.reload();
  await page.locator('#mission-panel').waitFor({ state: 'visible' });
  assert.equal((await api('state', { token: self.token })).joined, 3);
  assert.equal(await page.evaluate(() => localStorage.getItem('ninja-token')), self.token);
  await auditAxe(page, 'Active mission');
});

test('Browser reflow at 320px and text at 200% remain within the viewport', async t => {
  const { page, playing } = await fixture(t, { viewport: { width: 320, height: 800 } });
  await playing();
  await noOverflow(page);
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  await noOverflow(page);
  await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
  const targets = await page.locator('button:visible').evaluateAll(elements => elements.map(el => ({ id: el.id, height: el.getBoundingClientRect().height, width: el.getBoundingClientRect().width })));
  assert.ok(targets.every(target => target.height >= 44 && target.width >= 24), JSON.stringify(targets));
});

test('Browser dialog traps focus, Escape cancels, and focus returns to its trigger', async t => {
  const { page, playing } = await fixture(t);
  await playing();
  await page.locator('#leave-button').click();
  await page.locator('#confirm-dialog').waitFor({ state: 'visible' });
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press('Tab');
    // Native dialogs may move focus into browser chrome. Background page controls
    // must remain inert; trapping users inside the browser content is not required.
    assert.equal(await page.evaluate(() => !document.hasFocus() || Boolean(document.activeElement.closest('#confirm-dialog'))), true);
  }
  await auditAxe(page, 'Confirmation dialog');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#confirm-dialog').isVisible(), false);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'leave-button');
  await page.locator('#leave-button').click();
  await page.locator('#confirm-action').click();
  await page.locator('#out-panel').waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(() => document.activeElement.id), 'out-heading');
});

test('Browser host controls have labels, clear focus and safe reset confirmation', async t => {
  const { page, open, api } = await fixture(t);
  await open();
  await page.locator('#host-tools > summary').click();
  await page.getByLabel('Host password', { exact: true }).fill(PIN);
  await page.locator('#host-form button[type=submit]').click();
  await page.locator('#host-dashboard').waitFor({ state: 'visible' });
  await auditAxe(page, 'Host dashboard');
  await page.locator('#reset-button').click();
  await page.locator('#dialog-confirm-text').fill('not RESET');
  await page.locator('#confirm-action').click();
  assert.equal(await page.locator('#confirm-dialog').isVisible(), true);
  await page.locator('#confirm-cancel').click();
  // A cancelled reset's invalid text must not block a later ordinary dialog.
  await page.locator('#end-button').click();
  await page.locator('#confirm-action').click();
  await page.locator('#ended-panel').waitFor({ state: 'visible' });
  const before = await api('state');
  await page.locator('#reset-button').click();
  await page.locator('#confirm-dialog').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#reset-confirm-field').isVisible(), true);
  await page.locator('#dialog-confirm-text').fill('RESET');
  await page.locator('#confirm-action').click();
  await page.locator('#confirm-dialog').waitFor({ state: 'hidden' });
  assert.notEqual((await api('state')).gameId, before.gameId);
  await page.waitForFunction(() => document.activeElement.id === 'join-heading');
});

test('Browser reduced-motion preference stops decorative animation', async t => {
  const { page, open, joinUI } = await fixture(t, { reducedMotion: 'reduce' });
  await open();
  await joinUI();
  const running = await page.evaluate(() => document.getAnimations().filter(animation => animation.playState === 'running' && animation.effect.getTiming().duration > 1).length);
  assert.equal(running, 0);
});

test('Browser storage blocked still permits joining and shows recovery advice', async t => {
  const { page, open, joinUI, api } = await fixture(t);
  await page.addInitScript(() => {
    for (const method of ['getItem', 'setItem', 'removeItem']) Object.defineProperty(Storage.prototype, method, { value() { throw new DOMException('Storage blocked', 'SecurityError'); } });
  });
  await open();
  await page.getByLabel('What should we call you?').fill('Private Browser');
  await page.locator('#join-form button[type=submit]').click();
  await page.locator('#waiting-panel').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#storage-warning').isVisible(), true);
  assert.equal((await api('state')).joined, 1);
});

test('Browser connection loss disables claims, explains status and recovers without duplicate players', async t => {
  const { page, context, playing, api } = await fixture(t);
  await playing();
  await context.setOffline(true);
  await page.locator('#connection-banner').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#claim-button').isDisabled(), true);
  await context.setOffline(false);
  await page.locator('#claim-button').waitFor({ state: 'visible' });
  await page.waitForFunction(() => !document.getElementById('claim-button').disabled);
  assert.equal((await api('state')).joined, 3);
});

test('Browser untrusted player names render as text, never executable markup', async t => {
  const { page, open, api } = await fixture(t);
  await api('join', { name: '<img src=x onerror=alert(1)>' });
  await open();
  assert.equal(await page.locator('#leaderboard img').count(), 0);
  assert.match(await page.locator('#leaderboard').innerText(), /<img src=x onerror=alert\(1\)>/);
});

test('Browser a lost join response retries safely without creating a duplicate player', async t => {
  const { page, open, api } = await fixture(t);
  await open();
  let loseFirstJoin = true;
  await page.route('**/api', async route => {
    const body = route.request().postDataJSON();
    if (body.action === 'join' && loseFirstJoin) {
      loseFirstJoin = false;
      await route.fetch(); // The server commits, but the response never reaches the phone.
      await route.abort('failed');
    } else await route.continue();
  });
  await page.locator('#player-name').fill('Lost response ninja');
  await page.locator('#join-form button[type=submit]').click();
  await page.locator('#retry-button').waitFor({ state: 'visible' });
  assert.equal((await api('state')).joined, 1);
  await page.locator('#retry-button').click();
  await page.locator('#waiting-panel').waitFor({ state: 'visible' });
  assert.equal((await api('state')).joined, 1);
});

test('Browser registration focus and typed name survive another guest joining during polling', async t => {
  const { page, open, api } = await fixture(t);
  await open();
  await page.locator('#player-name').fill('Still typing');
  await page.locator('#player-name').evaluate(el => { el.setSelectionRange(3, 7); });
  await api('join', { name: 'Already registered' });
  const refreshed = page.waitForResponse(response => response.url().endsWith('/api') && response.request().postDataJSON()?.action === 'state');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await refreshed;
  await page.waitForFunction(() => document.getElementById('leaderboard').textContent.includes('Already registered'));
  assert.equal(await page.evaluate(() => document.activeElement.id), 'player-name');
  assert.equal(await page.locator('#player-name').inputValue(), 'Still typing');
  assert.deepEqual(await page.locator('#player-name').evaluate(el => [el.selectionStart, el.selectionEnd]), [3, 7]);
});

test('Browser a player action during a slow background poll is executed, never dropped', async t => {
  const { page, playing, api } = await fixture(t);
  const { self } = await playing();
  let releasePoll;
  const holdPoll = new Promise(resolve => { releasePoll = resolve; });
  let pollObserved;
  const observed = new Promise(resolve => { pollObserved = resolve; });
  let holdNext = true;
  await page.route('**/api', async route => {
    if (route.request().postDataJSON()?.action === 'state' && holdNext) {
      holdNext = false;
      pollObserved();
      await holdPoll;
      await route.continue().catch(() => {});
    } else await route.continue();
  });
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await observed;
  await page.locator('#claim-button').click();
  const claimRequest = page.waitForRequest(request => request.url().endsWith('/api') && request.postDataJSON()?.action === 'claim', { timeout: 5000 });
  await page.locator('#confirm-action').click();
  try { await claimRequest; } finally { releasePoll(); }
  await page.waitForFunction(() => document.getElementById('claim-button').textContent.includes('Waiting'));
  assert.equal((await api('state', { token: self.token })).me.request, true);
});

test('Browser three independent phones complete the game, inherit missions and announce the winner', async t => {
  const { page, base, open, joinUI, api } = await fixture(t);
  await open();
  await joinUI('Avery');
  const people = [{ name: 'Avery', page }];
  for (const name of ['Blair', 'Cameron']) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    t.after(() => context.close());
    const guest = await context.newPage();
    await guest.goto(base);
    await guest.locator('#player-name').fill(name);
    await guest.locator('#join-form button[type=submit]').click();
    await guest.locator('#waiting-panel').waitFor({ state: 'visible' });
    people.push({ name, page: guest });
  }
  await page.locator('#host-tools > summary').click();
  await page.locator('#host-pin').fill(PIN);
  await page.locator('#host-form button[type=submit]').click();
  await page.locator('#host-dashboard').waitFor({ state: 'visible' });
  await page.locator('#start-button').click();
  await page.locator('#confirm-action').click();
  await page.locator('#mission-panel').waitFor({ state: 'visible' });
  const originalTarget = await page.locator('#target-name').innerText();
  const target = people.find(person => person.name === originalTarget);
  await target.page.reload();
  await target.page.locator('#mission-panel').waitFor({ state: 'visible' });
  const inheritedMission = await target.page.locator('#mission-text').innerText();
  const inheritedTarget = await target.page.locator('#target-name').innerText();
  await page.locator('#claim-button').click();
  await page.locator('#confirm-action').click();
  await page.waitForFunction(() => document.getElementById('claim-button').textContent.includes('Waiting'));
  assert.ok((await api('state')).board.every(player => player.kills === 0));
  await target.page.reload();
  await target.page.locator('#incoming-panel').waitFor({ state: 'visible' });
  await auditAxe(target.page, 'Incoming elimination');
  await target.page.locator('[data-claim-response="confirm"]').click();
  await target.page.locator('#confirm-action').click();
  await target.page.locator('#out-panel').waitFor({ state: 'visible' });
  assert.equal(await target.page.evaluate(() => document.activeElement.id), 'out-heading');
  await auditAxe(target.page, 'Eliminated player');
  await page.reload();
  await page.locator('#mission-panel').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#mission-text').innerText(), inheritedMission);
  assert.equal(await page.locator('#target-name').innerText(), inheritedTarget);
  assert.match(await page.locator('#personal-score').innerText(), /1 confirmed elimination/);
  const remaining = people.find(person => person.name === inheritedTarget);
  await page.locator('#claim-button').click();
  await page.locator('#confirm-action').click();
  await page.waitForFunction(() => document.getElementById('claim-button').textContent.includes('Waiting'));
  await remaining.page.reload();
  await remaining.page.locator('[data-claim-response="confirm"]').click();
  await remaining.page.locator('#confirm-action').click();
  await remaining.page.locator('#out-panel').waitFor({ state: 'visible' });
  await page.reload();
  await page.locator('#last-player-panel').waitFor({ state: 'visible' });
  await page.locator('#host-tools > summary').click();
  await page.locator('#end-button').click();
  await page.locator('#confirm-action').click();
  await page.locator('#ended-panel').waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(() => document.activeElement.id), 'ended-heading');
  assert.match(await page.locator('#winner-text').innerText(), /Avery.*2 confirmed eliminations/);
  assert.match(await page.locator('#survivor-text').innerText(), /Avery/);
  await auditAxe(page, 'Final results');
});

test('Browser an old host confirmation cannot end a newly reset round', async t => {
  const { page, playing, api } = await fixture(t);
  await playing();
  await page.locator('#host-tools > summary').click();
  await page.locator('#host-pin').fill(PIN);
  await page.locator('#host-form button[type=submit]').click();
  await page.locator('#host-dashboard').waitFor({ state: 'visible' });
  const old = await api('state');
  await page.locator('#end-button').click();
  await page.locator('#confirm-dialog').waitFor({ state: 'visible' });
  await api('reset', { pin: PIN, confirm: 'RESET', gameId: old.gameId });
  await api('join', { name: 'Next round A' });
  await api('join', { name: 'Next round B' });
  await api('start', { pin: PIN });
  // The old dialog stays open while polling updates the underlying round.
  // Its confirmation must still refer to the round present when it was opened.
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForFunction(() => document.getElementById('leaderboard').textContent.includes('Next round A'));
  await page.locator('#confirm-action').click();
  await page.locator('#error-banner').waitFor({ state: 'visible' });
  const current = await api('state');
  assert.notEqual(current.gameId, old.gameId);
  assert.equal(current.ended, false);
  assert.equal(current.alive, 2);
});

test('Browser the recovery form on another phone restores the participant', async t => {
  const { page, base, open, joinUI, api } = await fixture(t);
  await open();
  const player = await joinUI('Returning Ninja');
  const own = await api('state', { token: player.token });
  const otherContext = await browser.newContext({ viewport: { width: 320, height: 720 } });
  t.after(() => otherContext.close());
  const other = await otherContext.newPage();
  await other.goto(base);
  await other.locator('#recover-panel > summary').click();
  await other.getByLabel('Player name', { exact: true }).fill('Returning Ninja');
  await other.getByLabel('Private recovery code', { exact: true }).fill(own.me.recoveryCode);
  await auditAxe(other, 'Recovery form');
  await other.locator('#recover-form button[type=submit]').click();
  await other.locator('#waiting-panel').waitFor({ state: 'visible' });
  assert.match(await other.locator('#waiting-heading').innerText(), /Returning Ninja/);
  assert.equal((await api('state')).joined, 1);
});
