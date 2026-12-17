# Known quirks

Lived-experience log for Card Pack: platform and SDK behaviour that is not
obvious from the code and that a future session must not rediscover. The
shared card platform's own quirks live in `even-card-platform/`.

## Even Hub SDK

### SDK 0.0.14 and 0.0.15 can re-fire `setTimeout` / `setInterval` callbacks

Both versions replace `window.setTimeout` / `window.setInterval` with a
tracked wrapper (the bundle binds the originals and keeps a `Map` of live
timers). The 0.0.16 changelog's only entry is "Fixed repeated execution of
`setTimeout` / `setInterval` callbacks." Every AI turn in this pack runs on a
timer, so a re-fired callback means an opponent plays twice or a hand-end
handler runs twice.

What was tried (2026-11-03): a jsdom test that imports the SDK and asserts a
timeout fires once and an interval stops on `clearInterval`. It passed on
0.0.14 as well as 0.0.16, so the repeat needs the host bridge (most likely
the background / foreground path) and cannot be pinned in a unit test. The
test was dropped rather than kept as a vacuous guard.

The guard that exists instead: `tests/sdk-floor.test.ts` fails when the
`package.json` pin is below 0.0.16, when the installed SDK differs from the
pin, or when `app.json`'s `min_sdk_version` drifts from the installed SDK.
Any future bump goes to the newest 0.0.x, never back to 0.0.14 / 0.0.15.

v0.4.3 and v0.4.4 shipped on 0.0.14. Nothing in the pack has run on real
glasses yet (Phase A gate), so no field report exists either way.
