# Changelog

## 0.4.8

- Fix Even Hub review rejection: double-tap on the root launcher now calls `shutDownPageContainer(1)` to open the system exit-confirmation dialog. Double-tap inside a game is unchanged (play/confirm/advance); after returning to the launcher from any game, double-tap opens the exit dialog.
- Add unit tests for root/in-game/return-to-root double-tap routing, and simulator e2e checks for the cold-boot root double-tap plus, for each of the eight games, an in-game double-tap (no exit) followed by Back to menu and a root double-tap (exit dialog).

## 0.4.7

- Fix phone AI difficulty selector so changes apply to newly launched games as well as the active game (runtime.setDifficulty).
- Update store listing copy to match the required Even app floor (2.2.10).
- Expand simulator e2e regression to play full hands through hand-end/next-hand across all eight games (plus full multi-hand Crazy Eights to game-end), and add Playwright/WebKit phone-control tests.

## 0.4.6

- Correct the eight-game roster, keep Solitaire out of the pack, and record the pending G2/R1 swipe-bounce check.
- Run the SDK-floor and simulator checks in CI. Bound simulator HTTP calls and job time, retain errors on failure, and verify a fresh launcher event after Back to menu. No gameplay changes.

## Previous releases

See the [v0.4.5 README history](https://github.com/tntpsu/CardPack/blob/5380ca5/README.md)
for earlier release notes.
