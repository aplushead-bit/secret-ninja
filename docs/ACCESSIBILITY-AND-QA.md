# Dillon's Secret Ninja — accessibility and quality review

**Review date:** December 12, 2026

**Release:** 2.0.0

**Target:** WCAG 2.2 Level AA

**Result:** 106 automated checks passed; zero failed and zero skipped.

This report records engineering work and the limits of the checks. It is not a legal ADA determination, an independent accessibility certification, or a guarantee against lawsuits or outages. Whether a private party website is covered by a particular law depends on facts outside this code review. DOJ guidance addresses state/local governments and businesses open to the public; WCAG is the technical target used here.

## 1. Scope and evidence

The review covered the current Node.js game server, PostgreSQL persistence layer, all game state transitions, the mobile/desktop frontend, host controls, recovery, and the mission library. Node.js 24.24.0 was used for testing and is pinned for deployment.

| Suite | Passing checks | What it tests |
|---|---:|---|
| Game engine | 61 | State transitions, ring integrity, scores, privacy, recovery, migration, randomized sequences |
| HTTP integration | 17 | Real HTTP requests, concurrent actions, input validation, authentication, capacity, error handling |
| PostgreSQL-compatible storage | 12 | Actual PostgreSQL SQL through PGlite, migration, transaction rollback, disk persistence, reset snapshots |
| Browser interactions | 16 | Chromium interface, keyboard, accessibility scans, mobile layout, recovery, network faults, multiple players |
| **Total** | **106** | **Zero failures, zero skipped checks** |

The game-engine suite additionally executes **16,000 randomized gameplay events**, checking the assignment graph and score accounting after each event. It tests all six ordering permutations of three concurrent pending claims and all 24 ordering permutations of four claims.

The HTTP capacity test registers **150 players concurrently**, starts the game, verifies 150 distinct non-self targets, and performs 150 concurrent status requests. The 151st registration returns a controlled rejection while existing state remains intact. This validates the application's declared capacity in the test environment; it is not a performance guarantee for Render's free infrastructure or a party's Wi-Fi.

The complete browser scenario uses three independent browser contexts. They join, the host starts the round, players make and confirm claims, exact assignments pass to the successful player, one survivor remains, and the host ends the game with the correct result.

### Test commands

~~~sh
npm ci
npm test
npx playwright install chromium
npm run test:browser
~~~

An installed Chromium can be supplied with BROWSER_EXECUTABLE_PATH. The recorded browser run used Chromium on Linux through Playwright. The recorded SQL test used PGlite's PostgreSQL engine; the hosted database is PostgreSQL 16. PGlite validates real SQL and persistence but does not reproduce independent networked PostgreSQL clients or all hosting conditions.

## 2. Defects found in the original release and fixed

| Original problem | Resulting behavior |
|---|---|
| A background refresh could silently discard a button action because both shared a busy flag. | Mutations queue and interrupt ordinary reads; a delayed-poll browser test confirms the click executes. |
| A claim did not identify the assignment the player actually saw. | Every mission has an assignment version; a stale claim is rejected rather than applied to a new target. |
| Refreshing rebuilt the entire interface and could lose focus or typed text. | Stable DOM updates preserve field contents, cursor selection, and focus. |
| Repeated or racing confirmations could be hard to reason about. | Row-locked transactions and snapshot validation allow one score per confirmed elimination; subsequent claims fail safely. |
| Lost join responses left a player unable to recover their new identity. | A random request identifier makes joining safely repeatable. Private recovery codes support another device. |
| The host roster exposed the identifiers used as player login credentials. | Public roster identifiers are separate from private bearer tokens. Other players' credentials and missions are never returned. |
| Leaving/removing a player after ending could change the final results. | Ended results are frozen. A new round requires explicit reset. |
| Every status poll locked and rewrote the database row. | Ordinary status reads only SELECT. Mutations alone lock and write. |
| The page lacked language, landmarks, form labels, and useful live announcements. | Semantic structure, labels, keyboard flow, and concise status announcements were added. |
| Some missions depended on speech, movement, physical contact, or private photos. | New missions permit varied communication and no-penalty replacement, with no compulsory contact, movement, drinking, or private information. |

Additional review caught and fixed a mismatched wordmark accessible name, a stale host-dialog action that could affect a newly reset round, focus loss when a completed action removed its controls, and a cancelled invalid RESET prompt leaving a later confirmation invalid.

## 3. Game rules and edge cases verified

- Registration before start; two-player minimum; leaving the lobby; repeated start without reshuffling.
- Duplicate names with normalization, Unicode names, name length, control characters, and inert HTML-like names.
- 150-player limit with concurrent arrivals.
- One connected target ring with exactly one target per active player whenever at least two remain.
- No self-targeting; zero and one active-player cases; new arrivals after either case.
- Late arrivals change only the necessary assignments and transfer the prior target/mission.
- Exact mission/target inheritance on elimination; departures award no elimination.
- Valid incoming ancestor claims survive a target's own unrelated assignment change.
- Stale claims, forged confirmations, duplicate claims, duplicate confirmation, cancellation, disputes, and both adjacent and non-adjacent races.
- Single survivor, ties, final results, closed entries, pause/resume, and arrivals during pause.
- Recovery of waiting, active, departed, and eliminated players without adding another player.
- Host-assisted recovery rotates old credentials and preserves score/position.
- Reset requires the current round ID and exact RESET confirmation.
- Old browser requests, tokens, and dialogs cannot act on a replacement round.
- Legacy data migration preserves existing identities, names, scores, targets, and missions.
- Repeated normalization is idempotent; old/new release overlap cannot keep unsafe claim snapshots.
- Failed transactions roll back; connections release after failures; persisted state survives closing and reopening the SQL engine.

There are **230 unique new mission prompts**. The game continues accepting late arrivals until the host closes entries or ends the round. It does not declare a permanent winner immediately upon reaching one survivor.

## 4. Accessibility checks

The implementation was developed against [WCAG 2.2](https://www.w3.org/TR/WCAG22/) and the [W3C quick reference](https://www.w3.org/WAI/WCAG22/quickref/).

axe-core reported **zero WCAG A/AA violations** in the joining, waiting, visible mission, concealed mission, confirmation dialog, host, incoming claim, eliminated, final-results, and recovery interfaces. Scans used the WCAG 2 A/AA, 2.1 A/AA, and available 2.2 AA rule tags.

| Area | Implemented and checked |
|---|---|
| Structure and names | English language, descriptive title, main/header/nav/aside/footer, sensible heading hierarchy, explicit form labels, decorative SVG hidden from assistive technology |
| Keyboard | Skip link, keyboard-only registration, native buttons/inputs/disclosures, visible focus, confirmation dialog keyboard containment and Escape |
| Focus after actions | Join, recovery, self-confirmation, leave, end, and reset move to the appropriate visible heading; background refresh preserves focus |
| Status and errors | Significant changes use concise polite announcements; errors are identified in a visible alert; no constant score announcements |
| Mission privacy | Concealed target and mission are absent from the accessibility tree; no private assignment text is automatically spoken |
| Color | High-contrast text and controls; states use words rather than color alone; automated contrast checks on tested screens |
| Reflow and resizing | 320 CSS-pixel viewport and 200% text resizing without horizontal overflow in tested gameplay screens |
| Controls | Tested visible action buttons are at least 44 CSS pixels tall; text can wrap |
| Motion | System reduced-motion preference and an optional motion preference; no flashing, forced sound, or timed-response challenges |
| Alternative participation | Speech, text, sign, or assistive communication; mission replacement without penalty; host assistance and no compulsory contact or movement |
| Storage/connectivity barriers | Browser storage failures produce recovery guidance instead of crashing; disconnected actions wait for a fresh state |

### What has not been established

- A full WCAG conformance evaluation of every success criterion, browser, state, and future content.
- A human screen-reader session with NVDA, JAWS, VoiceOver, or TalkBack.
- Testing on physical iPhones, Android devices, Safari, or assistive switches.
- A full usability study with disabled participants.
- Legal ADA applicability or certification.

The W3C explicitly explains that [automated tools cannot determine accessibility on their own](https://www.w3.org/WAI/test-evaluate/tools/selecting/). The combination of scans, browser accessibility-tree checks, keyboard tests, and manual visual inspection is stronger evidence than a scan alone, but it does not eliminate those limits.

## 5. Network, privacy, and security checks

- JSON-only bounded requests; malformed input receives a controlled error.
- Cross-origin mutations are rejected.
- All user text is rendered as text rather than injected HTML.
- Content Security Policy restricts resources to this site; no third-party fonts, trackers, or scripts.
- Player tokens and recovery codes remain private to the player, except an explicitly authorized host recovery result.
- The host password stays in its existing environment variable; this repository never receives it.
- Timing-safe host secret comparison, failed-authentication rate limits, and a global failed-login budget that cannot be bypassed merely by changing a proxy-address header.
- Safe database errors without connection strings or stack traces.
- Mutation retry behavior, offline detection, response timeouts, read retries with backoff, and recovery after a lost response.
- Gzip responses reduce data transfer; static application resources require no external service.
- The production dependency audit reported **zero known vulnerabilities** at the review time. That result is time-limited and does not rule out undiscovered vulnerabilities.

## 6. Hosting and operational limits

The existing web service and database remain on Render's free plans. No paid resource was added.

**The current database expires January 11, 2027.** The free database is not permanent storage. The [Render free-plan documentation](https://render.com/docs/free) states that free PostgreSQL expires after 30 days, free services sleep after 15 minutes without traffic, waking may take about a minute, and free databases may restart or be temporarily unavailable for maintenance.

The application stores durable game state in PostgreSQL, not the web server's ephemeral filesystem. It also saves a bounded internal snapshot before migration/reset. These snapshots are in the same database and are not an independent backup.

Recommended party preparation:

1. Open the game before guests arrive and verify the Connected label.
2. Use the same browser after joining and save the private recovery code.
3. Keep the existing host password available privately.
4. Give guests the plain URL as well as the QR code.
5. For a lost phone, use recovery; for someone leaving, remove them so the target loop continues.
6. If the network or provider is unavailable, pause real-world eliminations until phones reconnect.
7. If the party is after January 11, replace or migrate the database before using this deployment.

The QA process used isolated test data and did not reset the live party. The public URL and original QR code remain the same.

### Hosted verification completed

The final application commit e967b4ee8b8c258ff7aeafa0c5f892dc0e4c70e2 became live on December 12, 2026. Render's build log confirms Node.js 24.24.0 and the running process reports release 2.0.0. The public health endpoint and state API returned HTTP 200; the database-backed lobby was unstarted with zero guests, and the API reported 230 missions. Downloaded HTML, JavaScript, and CSS matched the tested local files byte-for-byte. The public page was also inspected in a separate browser: the branded title, labeled join form, Connected status, rules, and accessibility controls were present. The hosting service and database were both verified on the free plan.

The full multiplayer scenarios were run in isolated local browser sessions and HTTP tests; production verification did not add or eliminate live players.

## References

- [U.S. DOJ: Guidance on Web Accessibility and the ADA](https://www.ada.gov/resources/web-guidance/)
- [W3C: Web Content Accessibility Guidelines 2.2](https://www.w3.org/TR/WCAG22/)
- [W3C: How to Meet WCAG](https://www.w3.org/WAI/WCAG22/quickref/)
- [W3C: Selecting Web Accessibility Evaluation Tools](https://www.w3.org/WAI/test-evaluate/tools/selecting/)
- [Render: Free hosting limits](https://render.com/docs/free)
- [Render: Deployment lifecycle](https://render.com/docs/deploys)
- [Render: Health checks](https://render.com/docs/health-checks)
