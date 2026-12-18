import { describe, it, expect, vi } from 'vitest'
import { Runtime } from 'even-card-platform'
import type { Game, GameHandle, GlassesGesture, PlatformContext } from 'even-card-platform'
import { routeDoubleTap } from '../src/double-tap'

// A minimal fake game: records every gesture; with endAfter, the Nth
// double-tap calls ctx.endGame() like the real games do at game-end.
function fakeGame(id: string, opts: { endAfter?: number } = {}) {
  const received: GlassesGesture[] = []
  const game = {
    id, name: id.toUpperCase(), glyph: 'S', shortDesc: id, category: 'trick',
    init(ctx: PlatformContext): GameHandle {
      let doubles = 0
      return {
        render: () => ({ score: '', body: [id], controlHint: '' }),
        handleGlassesInput(g: GlassesGesture) {
          received.push(g)
          if (g.kind === 'double-tap' && opts.endAfter !== undefined && ++doubles >= opts.endAfter) ctx.endGame()
        },
        handlePhoneEvent() {},
        destroy() {},
      } as unknown as GameHandle
    },
  } as unknown as Game
  return { game, received }
}

async function setup(games: Game[]) {
  const runtime = new Runtime({ games, bridge: null, packName: 'CARD PACK', onRender: () => {} })
  await runtime.init()
  const exitApp = vi.fn(async () => {})
  return { runtime, even: { exitApp }, exitApp }
}

describe('root-page double-tap -> exit dialog (v0.4.8)', () => {
  it('double-tap on the launcher (root) requests shutDownPageContainer(1) and launches nothing', async () => {
    const a = fakeGame('hearts')
    const { runtime, even, exitApp } = await setup([a.game])
    expect(runtime.isInGame()).toBe(false)
    expect(await routeDoubleTap(runtime, even)).toBe('exit-dialog')
    expect(exitApp).toHaveBeenCalledTimes(1)
    expect(runtime.isInGame()).toBe(false)
    expect(runtime.currentGameId()).toBeNull()
  })

  it('double-tap inside a game is forwarded to the game and never exits the app', async () => {
    const a = fakeGame('hearts')
    const { runtime, even, exitApp } = await setup([a.game])
    await runtime.launchGame('hearts')
    for (let i = 0; i < 3; i++) expect(await routeDoubleTap(runtime, even)).toBe('game')
    expect(a.received.filter(g => g.kind === 'double-tap')).toHaveLength(3)
    expect(exitApp).not.toHaveBeenCalled()
    expect(runtime.currentGameId()).toBe('hearts')
  })

  it('after returning to the launcher from a game (Back to menu), double-tap opens the exit dialog', async () => {
    const a = fakeGame('euchre')
    const { runtime, even, exitApp } = await setup([a.game])
    await runtime.launchGame('euchre')
    await routeDoubleTap(runtime, even)
    expect(exitApp).not.toHaveBeenCalled()
    runtime.exitToMenu()
    expect(runtime.isInGame()).toBe(false)
    expect(await routeDoubleTap(runtime, even)).toBe('exit-dialog')
    expect(exitApp).toHaveBeenCalledTimes(1)
  })

  it('after a game-end double-tap returns to the launcher, the NEXT double-tap opens the exit dialog', async () => {
    const a = fakeGame('crazy8', { endAfter: 1 })
    const { runtime, even, exitApp } = await setup([a.game])
    await runtime.launchGame('crazy8')
    expect(await routeDoubleTap(runtime, even)).toBe('game')
    expect(runtime.isInGame()).toBe(false)
    expect(exitApp).not.toHaveBeenCalled()
    expect(await routeDoubleTap(runtime, even)).toBe('exit-dialog')
    expect(exitApp).toHaveBeenCalledTimes(1)
  })

  it('every game in the pack: in-game double-tap never exits; root double-tap afterwards does', async () => {
    const ids = ['hearts', 'euchre', 'spades', 'crazy8', 'ginrummy', 'cribbage', 'ohhell', 'bridge']
    const { runtime, even, exitApp } = await setup(ids.map(id => fakeGame(id).game))
    for (const id of ids) {
      await runtime.launchGame(id)
      await routeDoubleTap(runtime, even)
      expect(runtime.currentGameId()).toBe(id)
      runtime.exitToMenu()
    }
    expect(exitApp).not.toHaveBeenCalled()
    await routeDoubleTap(runtime, even)
    expect(exitApp).toHaveBeenCalledTimes(1)
  })

  it('a failing exit request does not throw', async () => {
    const a = fakeGame('hearts')
    const { runtime } = await setup([a.game])
    const even = { exitApp: vi.fn(async () => { throw new Error('bridge down') }) }
    await expect(routeDoubleTap(runtime, even)).resolves.toBe('exit-dialog')
  })

  it('exitApp is wired to bridge.shutDownPageContainer(1) and main.ts routes double-taps through routeDoubleTap', async () => {
    const { readFileSync } = await import('node:fs')
    const src = readFileSync(new URL('../src/even.ts', import.meta.url), 'utf8')
    expect(src).toMatch(/exitApp\(\)[^{]*\{\s*await bridge\.shutDownPageContainer\(1\)/)
    const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
    expect(main).toMatch(/onDoubleTap\([^)]*=>\s*\{\s*void routeDoubleTap\(runtime, even\)\s*\}/)
  })
})
