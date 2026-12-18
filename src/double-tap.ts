// Glasses double-tap routing (v0.4.8).
//
// Even Hub QA requires that a double-tap on the ROOT page opens the system
// exit-confirmation dialog via shutDownPageContainer(1) — see
// https://hub.evenrealities.com/docs/guides/page-lifecycle#methods
// ("Pass 1 for the system exit-confirmation dialog (required on the root
// page)"). Card Pack's root page is the launcher. Inside a game, double-tap
// keeps its existing meaning (play / confirm / advance), and leaving a game
// is done with the contextual menu's "Back to menu" or the phone's End game.
//
// Kept as a pure, DOM-free module so the routing is unit-testable.

export type DoubleTapTarget = {
  /** True while a game is running; false on the launcher (root page). */
  isInGame(): boolean
  handleGesture(g: { kind: 'double-tap' }): void
}

export type ExitTarget = {
  /** Must call bridge.shutDownPageContainer(1). */
  exitApp(): Promise<void>
}

export type DoubleTapOutcome = 'exit-dialog' | 'game'

/** Route one glasses/ring double-tap. Returns what it did (for tests/logs). */
export async function routeDoubleTap(runtime: DoubleTapTarget, even: ExitTarget): Promise<DoubleTapOutcome> {
  if (!runtime.isInGame()) {
    // Root page (launcher): ask Even OS to show the exit confirmation.
    // eslint-disable-next-line no-console
    console.log('[cardpack:exit] root double-tap → shutDownPageContainer(1)')
    try {
      await even.exitApp()
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[card-pack] exit dialog request failed:', (err as Error)?.message ?? err)
    }
    return 'exit-dialog'
  }
  runtime.handleGesture({ kind: 'double-tap' })
  return 'game'
}
