#!/usr/bin/env node
// Phone-WebView layout & phone-controls check in Playwright/WebKit — the
// engine family iOS WKWebView is built on.
//
// Exercises both:
//   1. Viewport layout safety at iPhone SE (320), iPhone 14 (390), and
//      iPhone 14 Pro Max (430) — no horizontal overflow, <select> constrained.
//   2. Interactive phone controls: switching AI difficulty (#difficulty),
//      persistence across reload, launcher-to-rules live sync, clicking
//      New game (#new-game), and clicking End game (#end-game), verifying
//      the glasses Runtime state updates as expected.
//
// Prereq (one terminal):
//   npm run dev        # Vite on http://localhost:5180
// Then:
//   npm run test:webkit

import { webkit } from 'playwright'

const URL = process.env.CARDPACK_URL || 'http://localhost:5180'

const VIEWPORTS = [
  { name: 'iPhone SE', width: 320, height: 568 },
  { name: 'iPhone 14', width: 390, height: 844 },
  { name: 'iPhone 14 Pro Max', width: 430, height: 932 },
]

let pass = 0
let fail = 0
const failures = []
const ok = (label, detail = '') => { pass++; console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`) }
const bad = (label, detail = '') => {
  fail++; failures.push(label); console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`)
}
const check = (label, cond, detail = '') => (cond ? ok(label, detail) : bad(label, detail))

const browser = await webkit.launch({ headless: true })

try {
  for (const vp of VIEWPORTS) {
    console.log(`\n=== ${vp.name} (${vp.width}×${vp.height}) ===`)
    const context = await browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    })
    const page = await context.newPage()
    const pageErrors = []
    page.on('pageerror', e => pageErrors.push(e.message))

    try {
      await page.goto(URL, { waitUntil: 'load', timeout: 20_000 })
    } catch (err) {
      bad(`${vp.name}: page loads`, `${err.message.split('\n')[0]} (is \`npm run dev\` running?)`)
      await context.close()
      continue
    }
    await page.waitForSelector('main', { timeout: 10_000 }).catch(() => {})

    const m = await page.evaluate(() => {
      const doc = document.documentElement
      const main = document.querySelector('main')
      const sel = document.querySelector('select')
      const rect = el => {
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { left: r.left, right: r.right, width: r.width }
      }
      let widest = null
      for (const el of Array.from(document.body.querySelectorAll('*'))) {
        const r = el.getBoundingClientRect()
        if (r.width === 0 && r.height === 0) continue
        if (r.right > doc.clientWidth + 1 && (!widest || r.right > widest.right)) {
          widest = { tag: el.tagName.toLowerCase(), right: Math.round(r.right), cls: el.className || '' }
        }
      }
      return {
        title: document.title,
        scrollWidth: doc.scrollWidth,
        clientWidth: doc.clientWidth,
        bodyScrollWidth: document.body.scrollWidth,
        mainOverflowX: main ? getComputedStyle(main).overflowX : null,
        mainRect: rect(main),
        selRect: rect(sel),
        selMaxWidth: sel ? getComputedStyle(sel).maxWidth : null,
        selBoxSizing: sel ? getComputedStyle(sel).boxSizing : null,
        hasMain: !!main,
        widest,
      }
    })

    check(`${vp.name}: phone panel rendered`, m.hasMain)
    check(
      `${vp.name}: no horizontal overflow`,
      m.scrollWidth <= m.clientWidth + 1,
      m.scrollWidth <= m.clientWidth + 1
        ? `${m.scrollWidth}px within ${m.clientWidth}px`
        : `scrollWidth ${m.scrollWidth} > clientWidth ${m.clientWidth}` +
          (m.widest ? ` — widest: <${m.widest.tag}> reaching ${m.widest.right}px` : ''),
    )
    check(
      `${vp.name}: <select> stays inside the viewport`,
      m.selRect !== null && m.selRect.right <= m.clientWidth + 1,
      m.selRect ? `right edge ${Math.round(m.selRect.right)}px vs ${m.clientWidth}px` : 'no <select> found',
    )
    check(`${vp.name}: <main> keeps overflow-x hidden`, m.mainOverflowX === 'hidden', String(m.mainOverflowX))
    check(`${vp.name}: <select> constrained (max-width + border-box)`,
      m.selMaxWidth === '100%' && m.selBoxSizing === 'border-box',
      `max-width:${m.selMaxWidth} box-sizing:${m.selBoxSizing}`)
    check(`${vp.name}: no uncaught page errors`, pageErrors.length === 0,
      pageErrors.length ? pageErrors[0].slice(0, 90) : 'clean')

    if (vp === VIEWPORTS[0]) {
      check('title is Card Pack (not a scaffold leftover)', m.title === 'Card Pack', m.title)
    }

    await context.close()
  }

  // ── Phone controls & glasses runtime sync ─────────────────────────────
  console.log('\n=== Phone controls & glasses state sync ===')
  const ctrlCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
  })
  const page = await ctrlCtx.newPage()
  const ctrlErrors = []
  const stateLogs = []
  page.on('pageerror', e => ctrlErrors.push(e.message))
  page.on('console', msg => {
    const text = msg.text()
    if (msg.type() === 'error') ctrlErrors.push(text)
    if (text.includes('[cardpack:state]')) stateLogs.push(text)
  })

  await page.goto(URL, { waitUntil: 'load', timeout: 20_000 })
  await page.waitForFunction(() => Boolean(window.__cardpack?.runtime), { timeout: 10_000 })

  // 1. Launcher state & How-to-play rules follow focused game.
  const initRules = await page.locator('#rules-body h3').first().textContent()
  check('initial launcher rules match focused game', initRules === 'Hearts', String(initRules))

  await page.click('#rules-disclosure summary')
  const rulesOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)
  check('opening How to play causes no horizontal overflow', rulesOverflow)

  await page.evaluate(() => window.__cardpack.runtime.handleGesture({ kind: 'swipe-down' }))
  const swipedFocus = await page.evaluate(() => window.__cardpack.runtime.focusedGameId())
  const swipedRules = await page.locator('#rules-body h3').first().textContent()
  check('glasses swipe-down updates focused game & phone rules', swipedFocus === 'euchre' && swipedRules === 'Euchre', `${swipedFocus} / ${swipedRules}`)

  // 2. Switching AI difficulty in launcher updates localStorage + runtime for next game.
  await page.selectOption('#difficulty', 'hard')
  const savedHard = await page.evaluate(() => localStorage.getItem('cardpack:difficulty'))
  check('selecting Hard difficulty persists to localStorage', savedHard === 'hard', String(savedHard))

  // Launch Euchre from launcher and verify it receives 'hard' difficulty.
  await page.evaluate(() => window.__cardpack.runtime.handleGesture({ kind: 'tap' }))
  await page.waitForFunction(() => window.__cardpack.runtime.currentGameId() === 'euchre', { timeout: 5000 })
  const launchedDiff = await page.evaluate(() => window.__cardpack.runtime.current?.difficulty ?? null)
  check('game launched after launcher difficulty change uses Hard', launchedDiff === 'hard', String(launchedDiff))

  // 3. Switching AI difficulty mid-game updates active game immediately.
  await page.selectOption('#difficulty', 'easy')
  const midGameDiff = await page.evaluate(() => window.__cardpack.runtime.current?.difficulty ?? null)
  check('changing difficulty mid-game updates active game to Easy', midGameDiff === 'easy', String(midGameDiff))

  // 4. Clicking New game (#new-game) resets active game cleanly.
  const beforeNewGameLogs = stateLogs.length
  await page.click('#new-game')
  await page.waitForTimeout(300)
  const afterNewGame = await page.evaluate(() => ({
    gameId: window.__cardpack.runtime.currentGameId(),
    progress: window.__cardpack.runtime.currentProgressLabel(),
  }))
  check(
    'clicking New game keeps game active with fresh state',
    afterNewGame.gameId === 'euchre' && Boolean(afterNewGame.progress) && afterNewGame.progress.endsWith(':s0'),
    `${afterNewGame.gameId} ${afterNewGame.progress} (+${stateLogs.length - beforeNewGameLogs} state logs)`,
  )

  // 5. Clicking End game (#end-game) exits cleanly back to launcher.
  await page.click('#end-game')
  await page.waitForFunction(() => window.__cardpack.runtime.currentGameId() === null, { timeout: 5000 })
  const afterEndGame = await page.evaluate(() => ({
    inGame: window.__cardpack.runtime.isInGame(),
    gameId: window.__cardpack.runtime.currentGameId(),
  }))
  const sawLauncherReturn = stateLogs.slice(beforeNewGameLogs).some(l => l.includes('view=launcher'))
  check('clicking End game returns glasses state to launcher', !afterEndGame.inGame && afterEndGame.gameId === null && sawLauncherReturn)

  // 6. Reload preserves saved difficulty ('easy') on phone selector.
  await page.reload({ waitUntil: 'load', timeout: 20_000 })
  await page.waitForFunction(() => Boolean(window.__cardpack?.runtime), { timeout: 10_000 })
  const persistedVal = await page.locator('#difficulty').inputValue()
  check('saved difficulty persists across page reload', persistedVal === 'easy', persistedVal)

  check('phone controls flow raised no page/console errors', ctrlErrors.length === 0,
    ctrlErrors.length ? ctrlErrors[0].slice(0, 90) : 'clean')

  await ctrlCtx.close()
} finally {
  await browser.close()
}

console.log(`\nResult: ${pass} passed, ${fail} failed`)
if (fail) {
  for (const f of failures) console.log(`  - ${f}`)
  process.exit(1)
}
