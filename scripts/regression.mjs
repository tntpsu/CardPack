#!/usr/bin/env node
// End-to-end regression for Card Pack via the Even Hub simulator HTTP API.
// Catches what unit tests can't: bootstrap hangs, gesture-handler binding,
// render-loop death, per-game launch + full-hand play + scoring/hand-end +
// next-hand + game-end transitions not crashing or hanging on real render.
//
// FULL coverage: every registered game gets its own fresh simulator session —
// navigate the launcher to it (deterministically, via the 'focus=<id>' state
// marker), launch it, drive realistic play through a full hand/round to
// hand-end (and verify double-tap advances to the next hand), verify gesture-
// spam resilience, and exercise the contextual menu (New game + Back to menu).
// Crazy Eights additionally plays through to game-end and verifies double-tap
// returns cleanly to the launcher.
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

async function safeInput(action) {
  try { await input(action) } catch { /* tolerate rate-limit */ }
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
    await sleep(250)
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

function parseProgressFromEntries(entries, afterId = -1) {
  const out = []
  for (const m of stateMessages(entries.filter(e => e.id > afterId))) {
    const hit = /progress=(\S+)/.exec(m)
    if (hit) out.push(hit[1])
  }
  return out
}

function parseProgress(token) {
  if (!token) return null
  const m = /^([^:]+):([^:]+):c(\d+):s(-?\d+)$/.exec(token)
  if (!m) return null
  return { phase: m[1], turn: m[2], cards: Number(m[3]), score: Number(m[4]), raw: token }
}

async function latestProgress(afterId = -1) {
  const hist = parseProgressFromEntries(await consoleEntries(), afterId)
  return hist.length ? parseProgress(hist[hist.length - 1]) : null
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

// ── per-game config & full-hand driver ─────────────────────────────────

const GAMES = [
  { id: 'hearts', handTimeoutMs: 95_000, spam: true },
  { id: 'euchre', handTimeoutMs: 55_000, spam: true },
  { id: 'spades', handTimeoutMs: 100_000, spam: true },
  { id: 'crazy8', handTimeoutMs: 95_000, fullGameTimeoutMs: 180_000, spam: true },
  { id: 'ginrummy', handTimeoutMs: 75_000, spam: true },
  { id: 'cribbage', handTimeoutMs: 55_000, spam: true },
  { id: 'ohhell', handTimeoutMs: 45_000, spam: true },
  { id: 'bridge', handTimeoutMs: 110_000, spam: true },
]

async function driveToHandEnd(gameId, session, { timeoutMs, afterId = -1 }) {
  const deadline = Date.now() + timeoutMs
  const phases = new Set()
  let lastRaw = null
  let lastChangeAt = Date.now()
  let steps = 0
  let cribDiscarded = false
  let sameRawClicks = 0

  while (Date.now() < deadline) {
    if (session.exit !== null) {
      return { ok: false, terminal: parseProgress(lastRaw), phases: [...phases], steps, exit: session.exit }
    }
    const entries = await consoleEntries()
    const hist = parseProgressFromEntries(entries, afterId)
    for (const t of hist) {
      const p = parseProgress(t)
      if (p) phases.add(p.phase)
    }
    const cur = hist.length ? parseProgress(hist[hist.length - 1]) : null
    if (!cur) { await sleep(300); continue }

    if (cur.raw !== lastRaw) {
      lastRaw = cur.raw
      lastChangeAt = Date.now()
      steps++
      sameRawClicks = 0
      if (cur.phase !== 'discard') cribDiscarded = false
    }

    if (cur.phase === 'hand-end' || cur.phase === 'game-end') {
      return { ok: true, terminal: cur, phases: [...phases], steps }
    }

    // Cribbage discard: pick 2 cards (index 0 and index 1), then swipe to
    // the CONFIRM slot (index 6) and commit.
    if (gameId === 'cribbage' && cur.phase === 'discard' && !cribDiscarded) {
      cribDiscarded = true
      await safeInput('double_click'); await sleep(280)
      await safeInput('down'); await sleep(220)
      await safeInput('double_click'); await sleep(280)
      for (let i = 0; i < 5; i++) { await safeInput('down'); await sleep(180) }
      await safeInput('double_click'); await sleep(600)
      continue
    }

    // Cribbage show: walk non-dealer -> dealer -> crib -> hand-end.
    if (gameId === 'cribbage' && cur.phase === 'show') {
      await safeInput('double_click'); await sleep(450)
      continue
    }

    // Cribbage pegging: turn field in progressLabel stays static per hand,
    // so pace inputs at ~450ms to let AI pegging timers fire cleanly.
    if (gameId === 'cribbage' && cur.phase === 'play') {
      if (sameRawClicks > 0) { await safeInput('down'); await sleep(220) }
      await safeInput('double_click')
      sameRawClicks++
      await sleep(500)
      continue
    }

    // Gin Rummy discard: 'up' from cursor 0 wraps to the KNOCK slot whenever
    // deadwood <= 10 (or the last card otherwise), exercising knocking naturally.
    if (gameId === 'ginrummy' && cur.phase === 'discard' && cur.turn === 'S') {
      await safeInput('up'); await sleep(200)
      await safeInput('double_click'); await sleep(450)
      continue
    }

    const idleMs = Date.now() - lastChangeAt
    const needsHuman =
      cur.turn === 'S' ||
      (gameId === 'bridge' && cur.phase === 'play' && idleMs > 1800) ||
      idleMs > 3000

    if (!needsHuman) {
      await sleep(350)
      continue
    }

    // On the first attempt at a state, try double-tap directly (games auto-park
    // the cursor on a legal card / seeded bid). On subsequent attempts at the
    // same state, step cursor down before double-tapping.
    if (sameRawClicks > 0) {
      await safeInput('down')
      await sleep(180)
    }
    await safeInput('double_click')
    sameRawClicks++
    await sleep(380)
  }

  const finalState = await latestProgress(afterId)
  return { ok: false, terminal: finalState, phases: [...phases], steps }
}

async function navigateToFocus(targetId) {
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
    const beforeLaunchId = (await consoleEntries()).at(-1)?.id ?? -1
    await input('click')
    let entered = true
    try { await waitForState(m => m.includes(`view=${game.id}`), { timeoutMs: 4000, label: `${game.id}: enter`, afterId: beforeLaunchId }) }
    catch { entered = false }
    check(`${game.id}: tap launches it (view=${game.id})`, entered)
    if (!entered) return

    await sleep(400)
    const midPlayShot = await glassesShot()
    check(`${game.id}: in-game render differs from launcher`, midPlayShot.bytes > 1000 && midPlayShot.hash !== launcherShot.hash, `${midPlayShot.bytes} bytes`)

    // 3. Play a full hand/round to hand-end (or game-end) with real gestures.
    const handRes = await driveToHandEnd(game.id, session, { timeoutMs: game.handTimeoutMs, afterId: beforeLaunchId })
    check(
      `${game.id}: full hand completes to hand-end/game-end`,
      handRes.ok,
      handRes.ok
        ? `${handRes.phases.join(' → ')} (${handRes.steps} transitions, final ${handRes.terminal.raw})`
        : `stuck at ${handRes.terminal?.raw ?? 'none'} after [${handRes.phases.join(', ')}]${handRes.exit ? ` (sim exit: ${handRes.exit})` : ''}`,
    )

    const endShot = await glassesShot()
    check(`${game.id}: end-of-hand screen renders cleanly`, endShot.bytes > 1000 && endShot.hash !== launcherShot.hash, `${endShot.bytes} bytes`)

    const handErrs = await realErrors()
    check(`${game.id}: full hand raised no console errors`, handErrs.length === 0,
      handErrs.length ? handErrs[0].message.slice(0, 80) : 'clean')

    // 4. Advance from hand-end -> next hand (or from game-end -> launcher).
    if (handRes.ok && handRes.terminal.phase === 'hand-end') {
      const beforeAdvanceId = (await consoleEntries()).at(-1)?.id ?? -1
      await safeInput('double_click')
      let advancedHand = true
      try {
        await waitForState(
          m => m.includes(`view=${game.id}`) && m.includes('progress=') && !m.includes('progress=hand-end:') && !m.includes('progress=game-end:'),
          { timeoutMs: 5000, label: `${game.id}: next hand`, afterId: beforeAdvanceId },
        )
      } catch {
        advancedHand = false
      }
      const nextTok = await latestProgress(beforeAdvanceId)
      check(`${game.id}: double-tap at hand-end deals next hand`, advancedHand, nextTok?.raw ?? 'no transition')
    } else if (handRes.ok && handRes.terminal.phase === 'game-end') {
      const beforeExitId = (await consoleEntries()).at(-1)?.id ?? -1
      await safeInput('double_click')
      let returned = true
      try { await waitForState(m => m.includes('view=launcher'), { timeoutMs: 5000, label: `${game.id}: game-end exit`, afterId: beforeExitId }) }
      catch { returned = false }
      check(`${game.id}: double-tap at game-end returns to launcher`, returned)
      await navigateToFocus(game.id)
      const reId = (await consoleEntries()).at(-1)?.id ?? -1
      await input('click')
      await waitForState(m => m.includes(`view=${game.id}`), { timeoutMs: 4000, label: `${game.id}: re-enter`, afterId: reId })
    }

    // 5. Gesture-spam stress.
    if (game.spam) {
      const spam = ['up', 'down', 'up', 'down', 'click', 'up', 'down', 'click', 'up', 'down']
      for (const a of spam) { await safeInput(a) }
      await sleep(800)
      const spamErrs = await realErrors()
      check(`${game.id}: gesture spam (10 rapid) does not crash`, spamErrs.length === 0,
        spamErrs.length ? spamErrs[0].message.slice(0, 80) : 'clean')
      const afterSpam = await glassesShot()
      check(`${game.id}: still rendering after spam`, afterSpam.bytes > 1000, `${afterSpam.bytes} bytes`)
    }

    // 6. Contextual menu: New game + Back to menu.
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

    // 6b. For Crazy Eights (fast multi-hand game), play all the way to game-end
    // and verify end-of-game screen + double-tap return to launcher.
    if (game.fullGameTimeoutMs) {
      const fullDeadline = Date.now() + game.fullGameTimeoutMs
      let handsPlayed = 0
      let reachedGameEnd = false
      let finalTok = null
      while (Date.now() < fullDeadline) {
        const afterId = Math.max(-1, ((await consoleEntries()).at(-1)?.id ?? 0) - 5)
        const r = await driveToHandEnd(game.id, session, { timeoutMs: Math.min(70_000, fullDeadline - Date.now()), afterId })
        if (!r.ok) { finalTok = r.terminal; break }
        handsPlayed++
        finalTok = r.terminal
        if (r.terminal.phase === 'game-end') { reachedGameEnd = true; break }
        await safeInput('double_click')
        await sleep(500)
      }
      check(
        `${game.id}: full multi-hand game reaches game-end`,
        reachedGameEnd && (finalTok?.score ?? 0) > 0,
        `${handsPlayed} hand(s), final ${finalTok?.raw ?? 'none'}`,
      )
      const gameEndShot = await glassesShot()
      check(`${game.id}: game-end screen renders cleanly`, gameEndShot.bytes > 1000 && gameEndShot.hash !== launcherShot.hash, `${gameEndShot.bytes} bytes`)
      const fullErrs = await realErrors()
      check(`${game.id}: full game raised no console errors`, fullErrs.length === 0,
        fullErrs.length ? fullErrs[0].message.slice(0, 80) : 'clean')
      const beforeEndExit = (await consoleEntries()).at(-1)?.id ?? -1
      await safeInput('double_click')
      let exitedGameEnd = true
      try { await waitForState(m => m.includes('view=launcher'), { timeoutMs: 5000, label: `${game.id}: game-end to launcher`, afterId: beforeEndExit }) }
      catch { exitedGameEnd = false }
      check(`${game.id}: double-tap at game-end returns to launcher (view=launcher)`, exitedGameEnd)
    } else {
      const beforeBack = (await consoleEntries()).at(-1)?.id ?? -1
      await input('context_menu'); await sleep(600)
      await input('click'); await sleep(800)
      let backToMenu = true
      try { await waitForState(m => m.includes('view=launcher'), { timeoutMs: 4000, label: `${game.id}: back to menu`, afterId: beforeBack }) }
      catch { backToMenu = false }
      check(`${game.id}: menu "Back to menu" returns to the launcher (view=launcher)`, backToMenu)
    }
  } catch (err) {
    if (session.log) console.error(session.log)
    throw err
  } finally {
    if (fail > startingFailures && session.log) console.error(session.log)
    await killSim(session)
  }
}


// ── root-page double-tap → exit dialog (v0.4.8) ─────────────────────────
// Even Hub QA: double-tap on the ROOT page must call shutDownPageContainer(1).
// The app logs "[cardpack:exit] root double-tap → shutDownPageContainer(1)"
// when it does. Simulator 0.9.5 honours the shutdown: afterwards injected
// input is dropped, so every exit check is the LAST step of its session.

const EXIT_MARK = '[cardpack:exit] root double-tap'

async function exitMarks() {
  return (await consoleEntries()).filter(e => typeof e.message === 'string' && e.message.includes(EXIT_MARK)).length
}

async function latestView() {
  const msgs = stateMessages(await consoleEntries())
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = /view=(\S+)/.exec(msgs[i])
    if (m) return m[1]
  }
  return null
}

async function waitForExitMark(before, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if ((await exitMarks()) > before) return true
    await sleep(200)
  }
  return false
}

/** Double-tap while a game is on screen: must stay in the game, no exit request. */
async function checkInGameDoubleTapNoExit(gameId) {
  const before = await exitMarks()
  await safeInput('double_click')
  await sleep(1200)
  const view = await latestView()
  const marks = await exitMarks()
  check(`${gameId}: double-tap inside the game does not request the exit dialog`,
    marks === before && view === gameId, `view=${view}, exit requests=${marks - before}`)
}

/** Double-tap on the launcher: must request shutDownPageContainer(1). */
async function checkRootDoubleTapExits(label) {
  const view = await latestView()
  const before = await exitMarks()
  await safeInput('double_click')
  const exited = await waitForExitMark(before)
  const errs = await realErrors()
  check(`${label}: double-tap on the root launcher requests the exit dialog (shutDownPageContainer(1))`,
    view === 'launcher' && exited && errs.length === 0,
    `view=${view}, exit requested=${exited}${errs.length ? `, errors=${errs[0].message.slice(0, 60)}` : ''}`)
}

async function backToMenuViaGlassesMenu(gameId) {
  const beforeBack = (await consoleEntries()).at(-1)?.id ?? -1
  await input('context_menu'); await sleep(600)
  await input('click'); await sleep(800)
  try { await waitForState(m => m.includes('view=launcher'), { timeoutMs: 4000, label: `${gameId}: back to menu`, afterId: beforeBack }); return true }
  catch { return false }
}

/** Fresh session: cold boot to the root launcher, double-tap → exit dialog. */
async function runColdRootExit() {
  console.log('\n=== root exit: cold boot ===')
  const session = await spawnSim()
  try {
    let ok = true
    try { await waitForState(m => m.includes('view=launcher'), { timeoutMs: 20_000, label: 'cold root: launcher' }) }
    catch { ok = false }
    check('cold root: bootstrap → launcher', ok)
    if (ok) await checkRootDoubleTapExits('cold root')
  } finally {
    await killSim(session)
  }
}

/** Fresh session per game: launch → in-game double-tap (no exit) → glasses
 *  menu Back to menu → root double-tap (exit dialog). */
async function runReturnRootExit(game) {
  console.log(`\n=== root exit after ${game.id} ===`)
  const session = await spawnSim()
  try {
    let ok = true
    try { await waitForState(m => m.includes('view=launcher'), { timeoutMs: 20_000, label: `${game.id}: launcher` }) }
    catch { ok = false }
    const navOk = ok && await navigateToFocus(game.id)
    if (!navOk) { check(`${game.id}: root-exit session reached the launcher and focused the game`, false); return }
    const beforeLaunchId = (await consoleEntries()).at(-1)?.id ?? -1
    await input('click')
    let entered = true
    try { await waitForState(m => m.includes(`view=${game.id}`), { timeoutMs: 4000, label: `${game.id}: enter`, afterId: beforeLaunchId }) }
    catch { entered = false }
    check(`${game.id}: tap launches it for the root-exit check`, entered)
    if (!entered) return
    await sleep(600)
    await checkInGameDoubleTapNoExit(game.id)
    if ((await latestView()) !== game.id) return
    const back = await backToMenuViaGlassesMenu(game.id)
    check(`${game.id}: menu "Back to menu" returns to the root launcher`, back)
    if (!back) return
    await sleep(1000) // menu dismiss swallows a quick double_click (KNOWN_QUIRKS)
    await checkRootDoubleTapExits(`${game.id}: after returning to root`)
  } finally {
    await killSim(session)
  }
}

async function main() {
  if (await portIsOpen()) {
    console.error(`✗ a simulator is already listening on ${PORT}; stop it (pkill -f evenhub-simulator) - this script spawns its own per game`)
    process.exit(2)
  }
  console.log('Card Pack regression — full per-game e2e (all 8 games through hand-end + game-end)')
  console.log('==================================================================================')

  const devUp = await fetch(DEV_URL, { signal: AbortSignal.timeout(4000) }).then(r => r.ok).catch(() => false)
  if (!devUp) {
    console.error(`Dev server not reachable at ${DEV_URL}. Run: npm run dev`)
    process.exit(1)
  }
  await mkdir(OUT_DIR, { recursive: true })

  const filter = process.env.ONLY_GAMES ? new Set(process.env.ONLY_GAMES.split(',')) : null
  try { await runColdRootExit() }
  catch (err) { check('cold root: exit harness ran without throwing', false, err.message) }

  for (const game of GAMES) {
    if (filter && !filter.has(game.id)) continue
    try { await runGame(game) }
    catch (err) { check(`${game.id}: harness ran without throwing`, false, err.message) }
    try { await runReturnRootExit(game) }
    catch (err) { check(`${game.id}: root-exit harness ran without throwing`, false, err.message) }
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
