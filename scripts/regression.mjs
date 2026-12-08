#!/usr/bin/env node
// End-to-end regression for Card Pack via the Even Hub simulator HTTP API.
// Catches what unit tests can't: bootstrap hangs, gesture-handler binding,
// render-loop death, per-game launch + play not crashing on real render.
//
// FULL coverage: every registered game gets its own flow — navigate the
// launcher to it (deterministically, via the `focus=<id>` state marker),
// launch it, drive its core gestures, and assert it stayed alive and kept
// rendering. There is no glasses-gesture path back to the launcher, so each
// game runs in its own fresh simulator session (this script spawns + kills
// the simulator itself, one session per game).
//
// Prereq (one terminal):
//   cd ~/Documents/CardPack && npm run dev       # Vite on http://localhost:5180
// Then:
//   npm run test:e2e
//
// The simulator binary is resolved from node_modules; no manual sim launch.

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { simulatorFetch } from './simulator-http.mjs'

const PORT = 9899
const SIM_BASE = `http://127.0.0.1:${PORT}`
const DEV_URL = 'http://localhost:5180'
const simFetch = (path, options, timeoutMs) => simulatorFetch(SIM_BASE, path, options, timeoutMs)
const HERE = dirname(fileURLToPath(import.meta.url))
// Spawn the NATIVE simulator binary directly, not the `.bin` Node wrapper.
// The wrapper runs the native binary as a child via execFileSync, so killing
// the wrapper orphans the real sim — it keeps holding the automation port and
// later sessions end up talking to a stale instance.
const SIM_BIN = join(
  HERE, '..', 'node_modules', '@evenrealities',
  `sim-${process.platform}-${process.arch}`, 'bin', 'evenhub-simulator',
)
const OUT_DIR = join(HERE, '..', 'tests', 'screenshots-regression')

let pass = 0
let fail = 0
const failures = []
const sleep = ms => new Promise(r => setTimeout(r, ms))

function check(label, condition, detail = '') {
  if (condition) { pass++; console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`) }
  else { fail++; failures.push(label); console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`) }
}

// ── simulator lifecycle ────────────────────────────────────────────────

async function ping() {
  try {
    const r = await simFetch('/api/ping', undefined, 1000)
    await r.text()
    return r.ok
  } catch {
    return false
  }
}

function portIsOpen() {
  return new Promise(resolve => {
    const socket = connect(PORT, '127.0.0.1')
    const done = open => { socket.destroy(); resolve(open) }
    socket.setTimeout(1000)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(true))
    socket.once('error', () => done(false))
  })
}

async function spawnSim() {
  // Refuse to adopt a simulator someone else started. The readiness loop
  // below pings the port, so a pre-launched sim would be silently reused with
  // the previous game still on screen; every launcher check after the first
  // game then fails while the gameplay checks pass, which reads as a product
  // bug. Each game needs its own fresh process.
  if (await portIsOpen()) {
    throw new Error(`a simulator is already listening on ${PORT}; stop it (pkill -f evenhub-simulator) - this script spawns its own per game`)
  }
  const profile = await mkdtemp(join(tmpdir(), 'cardpack-sim-'))
  const env = process.platform === 'linux'
    ? { ...process.env, XDG_CONFIG_HOME: join(profile, 'config'), XDG_CACHE_HOME: join(profile, 'cache'), XDG_DATA_HOME: join(profile, 'data') }
    : process.env
  const child = spawn(SIM_BIN, ['--automation-port', String(PORT), DEV_URL], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: false,
  })
  const session = { child, profile, log: '', exit: null }
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8')
    stream.on('data', chunk => { session.log = (session.log + chunk).slice(-6000) })
  }
  child.on('error', error => { session.exit = error.message })
  child.on('exit', (code, signal) => { session.exit = String(signal ?? code) })

  try {
    // WebKit/GTK may need to initialize desktop services on a cold Linux runner.
    const timeoutMs = process.platform === 'linux' ? 75_000 : 30_000
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (session.exit !== null) throw new Error(`simulator exited: ${session.exit}`)
      if (await ping()) return session
      await sleep(400)
    }
    throw new Error(`simulator did not come up within ${timeoutMs / 1000}s`)
  } catch (err) {
    if (session.log) console.error(session.log)
    await killSim(session)
    throw err
  }
}

async function killSim(session) {
  const { child, profile } = session
  try {
    if (session.exit === null) child.kill('SIGTERM')
    const deadline = Date.now() + 3000
    while (session.exit === null && Date.now() < deadline) await sleep(100)
    if (session.exit === null) child.kill('SIGKILL')
    const stopDeadline = Date.now() + 5000
    while (Date.now() < stopDeadline) {
      if (session.exit !== null && !(await portIsOpen())) return
      await sleep(200)
    }
    throw new Error('simulator did not exit and release its automation port')
  } finally {
    await rm(profile, { recursive: true, force: true })
  }
}

// ── automation API ───────────────────────────────────────────────────────

async function input(action) {
  const r = await simFetch('/api/input', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action }),
  })
  await r.text()
  if (!r.ok) throw new Error(`/api/input ${action} → ${r.status}`)
}

async function consoleEntries() {
  try {
    const r = await simFetch('/api/console')
    if (!r.ok) return []
    const data = await r.json()
    return data.entries ?? []
  } catch {
    return []
  }
}

function stateMessages(entries) {
  return entries
    .map(e => e.message)
    .filter(m => typeof m === 'string' && m.includes('[cardpack:state]'))
}

async function waitForState(predicate, { timeoutMs = 8000, label, afterId = -1 } = {}) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const msgs = stateMessages((await consoleEntries()).filter(e => e.id > afterId))
    if (msgs.some(predicate)) return true
    await sleep(200)
  }
  throw new Error(`timed out waiting for state: ${label ?? '(unlabeled)'}`)
}

async function latestFocus() {
  const msgs = stateMessages(await consoleEntries())
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = /focus=(\w+)/.exec(msgs[i])
    if (m) return m[1]
  }
  return null
}

/** Every `progress=<token>` emitted so far, oldest first.
 *
 *  Comparing only the first and last token is not enough: a game can cycle
 *  back to an identical token (Gin Rummy's draw → discard → draw returns to
 *  the same phase/turn/card-count) and look stationary despite a full round
 *  of play. The whole history is needed to see the movement in between. */
async function progressHistory() {
  const out = []
  for (const m of stateMessages(await consoleEntries())) {
    const hit = /progress=(\S+)/.exec(m)
    if (hit) out.push(hit[1])
  }
  return out
}

async function realErrors() {
  const entries = await consoleEntries()
  return entries.filter(e =>
    (e.level === 'error' ||
      (typeof e.message === 'string' && (e.message.includes('[uncaught]') || e.message.includes('[unhandledrejection]')))) &&
    !String(e.message).includes('Failed to fetch') &&
    !String(e.message).includes('NetworkError'),
  )
}

async function glassesShot() {
  try {
    const r = await simFetch('/api/screenshot/glasses')
    if (r.ok) {
      const buf = Buffer.from(await r.arrayBuffer())
      return { bytes: buf.byteLength, hash: createHash('sha1').update(buf).digest('hex') }
    }
  } catch (err) {
    console.error(`Simulator screenshot failed: ${err.message}`)
  }
  return { bytes: 0, hash: '' }
}

// ── per-game flow ──────────────────────────────────────────────────────

// Every game runs its core-gesture flow AND the gesture-spam stress pass.
const GAMES = [
  { id: 'hearts', gestures: ['down', 'down', 'up', 'double_click', 'down', 'double_click'], spam: true },
  { id: 'euchre', gestures: ['down', 'double_click', 'up', 'double_click', 'down', 'double_click'], spam: true },
  { id: 'spades', preWaitMs: 2800, gestures: ['up', 'up', 'double_click', 'down', 'double_click', 'down', 'double_click'], spam: true },
  { id: 'crazy8', preWaitMs: 1500, gestures: ['down', 'double_click', 'down', 'double_click', 'double_click'], spam: true },
  { id: 'ginrummy', gestures: ['double_click', 'down', 'down', 'double_click', 'down', 'double_click'], spam: true },
  // Cribbage: pick 2 cards, swipe to the CONFIRM slot (index 6), commit, then peg.
  { id: 'cribbage', gestures: ['double_click', 'down', 'double_click', 'down', 'down', 'down', 'down', 'down', 'double_click', 'double_click', 'down', 'double_click'], spam: true },
  // Oh Hell: confirm your bid, let AI bid, then play.
  { id: 'ohhell', gestures: ['double_click', 'down', 'down', 'double_click', 'down', 'double_click', 'down', 'double_click'], spam: true },
  // Bridge: dial through calls + make the seeded call, let the AI auction
  // settle, then play (declarer may drive own + dummy seats).
  { id: 'bridge', preWaitMs: 1500, gestures: ['down', 'double_click', 'down', 'down', 'double_click', 'down', 'double_click', 'down', 'double_click'], spam: true },
]

async function navigateToFocus(targetId) {
  // Cursor start position depends on persisted last-played; swipe down until
  // the focus marker reports the target (cursor wraps, so ≤ #games steps).
  // A swipe sent before the bridge handlers finish binding is dropped, so we
  // confirm each swipe moved the focus and re-swipe if it didn't.
  let cur = await latestFocus()
  for (let i = 0; i < 10 && cur !== targetId; i++) {
    const prev = cur
    await input('down')
    const t0 = Date.now()
    while (Date.now() - t0 < 1500) {
      const f = await latestFocus()
      if (f && f !== prev) { cur = f; break }
      await sleep(150)
    }
    cur = await latestFocus()
  }
  return cur === targetId
}

async function runGame(game) {
  console.log(`\n=== ${game.id} ===`)
  const session = await spawnSim()
  const startingFailures = fail
  try {
    // NB: don't clear the console — the app emits state only on CHANGE, so
    // clearing would drop the bootstrap `view=launcher focus=…` marker with
    // nothing to re-emit it. Each session is a fresh process, so the console
    // already starts clean.

    // 1. Bootstrap to launcher.
    let ok = true
    try { await waitForState(m => m.includes('view=launcher'), { timeoutMs: 20_000, label: `${game.id}: launcher` }) }
    catch { ok = false }
    check(`${game.id}: bootstrap → launcher`, ok)
    if (!ok) return

    const launcherShot = await glassesShot()
    check(`${game.id}: launcher screenshot non-blank`, launcherShot.bytes > 1000, `${launcherShot.bytes} bytes`)

    // 2. Navigate the launcher cursor to this game and launch it.
    const navOk = await navigateToFocus(game.id)
    check(`${game.id}: launcher cursor reaches focus=${game.id}`, navOk)
    if (!navOk) return
    await input('click')
    let entered = true
    try { await waitForState(m => m.includes(`view=${game.id}`), { timeoutMs: 4000, label: `${game.id}: enter` }) }
    catch { entered = false }
    check(`${game.id}: tap launches it (view=${game.id})`, entered)
    if (!entered) return

    // 3. Drive the game's core gestures.
    if (game.preWaitMs) await sleep(game.preWaitMs) // let AI bids/plays settle
    const historyAtEntry = await progressHistory()
    const entryToken = historyAtEntry[historyAtEntry.length - 1] ?? null
    for (const g of game.gestures) {
      try { await input(g) } catch { /* tolerate rate-limit */ }
      await sleep(350)
    }

    // 3b. Gameplay must have ADVANCED, not merely rendered. progress= moves
    // when a bid is taken, a card changes hands, or a score is credited — and
    // stays put when the cursor merely slides, which a screenshot diff can't
    // tell apart. Without this, a game whose input handler silently no-ops
    // still passes every other check in this file.
    let fresh = (await progressHistory()).slice(historyAtEntry.length)
    // The scripted gestures above assume the cursor lands on a playable card,
    // which is deal-dependent: Hearts must open with 2♣, so if South holds it
    // and the cursor is elsewhere, every double-tap correctly no-ops and the
    // script never advances. Rather than encode a per-deal gesture list, hunt
    // for a legal move by stepping the cursor. This keeps the assertion honest
    // — a game that cannot advance at all still fails — while tolerating the
    // deal variance the fixed script cannot see.
    for (let i = 0; i < 20 && !fresh.some(t => t !== entryToken); i++) {
      try { await input('double_click') } catch { /* tolerate */ }
      await sleep(250)
      fresh = (await progressHistory()).slice(historyAtEntry.length)
      if (fresh.some(t => t !== entryToken)) break
      try { await input('down') } catch { /* tolerate */ }
      await sleep(250)
      fresh = (await progressHistory()).slice(historyAtEntry.length)
    }
    const advanced = entryToken !== null && fresh.some(t => t !== entryToken)
    check(`${game.id}: gameplay advanced during play (progress= moved)`, advanced,
      fresh.length
        ? `${entryToken ?? 'none'} → ${fresh[fresh.length - 1]} (${fresh.length} steps)`
        : `stuck at ${entryToken ?? 'none'}`)

    // 4. Survived: no errors, still rendering, render changed from launcher.
    const errs = await realErrors()
    check(`${game.id}: play flow raised no console errors`, errs.length === 0,
      errs.length ? errs[0].message.slice(0, 80) : 'clean')

    const gameShot = await glassesShot()
    check(`${game.id}: glasses still rendering after play`, gameShot.bytes > 1000, `${gameShot.bytes} bytes`)
    check(`${game.id}: in-game render differs from launcher`, gameShot.hash !== launcherShot.hash)

    // 5. Optional gesture-spam stress (one game is enough to cover the cell).
    if (game.spam) {
      const spam = ['up', 'down', 'up', 'down', 'click', 'up', 'down', 'click', 'up', 'down']
      for (const a of spam) { try { await input(a) } catch { /* tolerate */ } }
      await sleep(800)
      const spamErrs = await realErrors()
      check(`${game.id}: gesture spam (10 rapid) does not crash`, spamErrs.length === 0,
        spamErrs.length ? spamErrs[0].message.slice(0, 80) : 'clean')
      const afterSpam = await glassesShot()
      check(`${game.id}: still rendering after spam`, afterSpam.bytes > 1000, `${afterSpam.bytes} bytes`)
    }

    // 6. Contextual menu (SDK 0.0.14, simulator 0.9.0+). The platform declares
    // the same two items in every game, so every game proves the whole path:
    // open -> move to "New game" -> select fires menuItemClickEvent {itemID:2}
    // and the game handles it; open again -> "Back to menu" returns to the
    // launcher. Until 2026-09-22 this was believed to be hardware-only.
    const menuT0 = (await consoleEntries()).length
    await input('context_menu'); await sleep(600)
    await input('down'); await sleep(400)
    await input('click'); await sleep(1200)
    const fired = (await consoleEntries()).slice(menuT0)
      .some(e => typeof e.message === 'string' && /menuItemClickEvent.*"itemID":\s*2/.test(e.message))
    check(`${game.id}: menu "New game" fires menuItemClickEvent itemID 2`, fired)
    const menuErrs = await realErrors()
    check(`${game.id}: menu selection raised no console errors`, menuErrs.length === 0,
      menuErrs.length ? menuErrs[0].message.slice(0, 80) : 'clean')
    const beforeBack = (await consoleEntries()).at(-1)?.id ?? -1
    await input('context_menu'); await sleep(600)
    await input('click'); await sleep(800)
    let backToMenu = true
    try { await waitForState(m => m.includes('view=launcher'), { timeoutMs: 4000, label: `${game.id}: back to menu`, afterId: beforeBack }) }
    catch { backToMenu = false }
    check(`${game.id}: menu "Back to menu" returns to the launcher (view=launcher)`, backToMenu)
  } catch (err) {
    if (session.log) console.error(session.log)
    throw err
  } finally {
    if (fail > startingFailures && session.log) console.error(session.log)
    await killSim(session)
  }
}

async function main() {
  // Abort before any game runs: the readiness loop would otherwise adopt a
  // pre-launched simulator with stale state (see spawnSim).
  if (await portIsOpen()) {
    console.error(`✗ a simulator is already listening on ${PORT}; stop it (pkill -f evenhub-simulator) - this script spawns its own per game`)
    process.exit(2)
  }
  console.log('Card Pack regression — full per-game e2e')
  console.log('========================================')

  // Dev server must be up; the simulator loads it.
  const devUp = await fetch(DEV_URL, { signal: AbortSignal.timeout(4000) }).then(r => r.ok).catch(() => false)
  if (!devUp) {
    console.error(`Dev server not reachable at ${DEV_URL}. Run: npm run dev`)
    process.exit(1)
  }
  await mkdir(OUT_DIR, { recursive: true })

  for (const game of GAMES) {
    try { await runGame(game) }
    catch (err) { check(`${game.id}: harness ran without throwing`, false, err.message) }
  }

  console.log(`\nResult: ${pass} passed, ${fail} failed`)
  if (fail > 0) {
    console.log('Failures:')
    for (const f of failures) console.log(`  - ${f}`)
    process.exit(1)
  }
}

main().catch(err => {
  console.error('Regression run failed:', err.message)
  process.exit(1)
})
