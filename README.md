# Dillon's Secret Ninja

A browser-based party game: every player has a secret target and a mission. Complete the mission, privately tell the target, and request confirmation. The target confirms on their own device; the successful player inherits their target and mission.

**Live game:** https://secret-ninja-aplushead.onrender.com/

## Running the party

1. Guests open the live link or scan the existing QR code, enter a recognizable name, and save the recovery code in **Your agent kit**.
2. Dillon opens **Host controls** and enters the existing private host password.
3. Start when at least two guests have joined. Late arrivals are inserted automatically while entries remain open.
4. A player selects **Mission accomplished**, and the target confirms or disputes the displayed mission.
5. Use **Pause game**, **Close new entries**, and **Remove player** as needed. Departing players can also leave themselves.
6. **End game** freezes results. All tied top scorers share the lead; every active player at the end is a survivor.
7. **Reset this round** requires typing RESET and confirming the current round. It starts an empty game, so save final results first.

The host can also participate. The host roster does not reveal assignments or player login tokens.

### If something goes wrong

- Weak Wi-Fi: the last mission remains visible; actions wait for a fresh connection. Reconnect or use **Retry last action** after a network failure.
- New phone/lost tab: recover with the original name and the private recovery code.
- Lost recovery code: Dillon can generate a new one for that player in host controls. Old credentials stop working; their score and place remain.
- Unsuitable mission: use **Need a different mission?** for a replacement without losing points.
- Departed target: ask Dillon to remove them. Their assignment passes along without awarding points.
- Disputed claim: decline it and ask Dillon for help. A claim alone never awards points.
- Single survivor: new arrivals can still join until Dillon closes entries or ends the game.

## Accessibility

The implementation targets WCAG 2.2 Level AA. It uses labeled forms, native keyboard controls, semantic landmarks, focus management, status announcements, high-contrast colors, large controls, responsive reflow, reduced motion, and a mission privacy toggle. Missions can use speech, text, sign, or assistive communication. Physical contact, movement, drinking, and private information are not required.

Automated and browser interaction results, scope, and limitations are documented in [the accessibility and QA report](docs/ACCESSIBILITY-AND-QA.md). This is not an ADA legal certification or a promise that all users, devices, networks, or assistive technologies will work without issues.

## Development

Node.js **24.24.0**, pinned to the version used for this release's tests.

~~~sh
npm ci
npm test
npx playwright install chromium
npm run test:browser
npm run dev
~~~

The local development host password is **local-practice-only**. Development data is in memory and is discarded when the local server stops. The memory-only development setting is ignored on Render.

For an existing Chromium executable:

~~~sh
BROWSER_EXECUTABLE_PATH=/path/to/chromium npm run test:browser
~~~

### Production

~~~sh
DATABASE_URL=<private PostgreSQL connection string>
HOST_PIN=<private host password>
PORT=<assigned by hosting provider>
npm start
~~~

Set secrets in Render environment variables, never in this repository. The existing deployment uses PostgreSQL 16. Only pg is a production dependency; the lockfile pins its dependency tree. Browser tests, axe-core, and PGlite are development dependencies.

- server.js: HTTP validation, static assets, access checks, request limits, and safe error handling.
- game.js: state transitions, ring validation, recovery, scoring, and privacy-safe views.
- missions.js: 230 unique mission prompts.
- store.js: transactional PostgreSQL state and a memory store for isolated tests.
- public/: the accessible mobile/desktop interface.
- test/: game, HTTP, PostgreSQL-compatible storage, and browser regression tests.

### State and deployment

The existing ninja_state row is migrated in place. Legacy player tokens, names, scores, targets, and missions are preserved. Unsafe old claims without assignment snapshots are cancelled. Ordinary polling performs only a SELECT; mutations lock one row and commit all changes atomically. The system validates the ring before committing.

Migration and host resets archive previous state in the same database; reset archives are bounded to five snapshots. These snapshots are not an independent backup and disappear if the database is deleted. No production player data or credentials belong in Git.

GET /health checks database availability and returns the app release. The process drains active connections on shutdown. The old/new release overlap is covered by normalization tests.

## Free hosting limits for this installation

Both the Render web service and PostgreSQL database remain on their existing free plans. The database currently expires **January 11, 2027**. Render's free database is time-limited, not permanent free storage. It may restart or be temporarily unavailable for maintenance. Free web services sleep after 15 minutes without traffic and can take about a minute to wake.

Open the game before guests arrive. If the party is after January 11, this database must be replaced or migrated first. No paid upgrades, recurring services, or custom domain purchases were made.

Official references: [Render free plans](https://render.com/docs/free), [WCAG 2.2](https://www.w3.org/TR/WCAG22/), [DOJ web accessibility guidance](https://www.ada.gov/resources/web-guidance/).
