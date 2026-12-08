# Card Pack

Eight classic card games for [Even Realities G2 smart glasses](https://www.evenrealities.com), wrapped in one cohesive product.

> **Status:** v0.4.6. Eight playable games, with SDK 0.0.16 pinned. See [CHANGELOG.md](CHANGELOG.md).

## Games Included

- **Hearts** — 4-player trick-avoidance
- **Spades** — 4-player trick-taking with bidding
- **Euchre** — 4-player trick-taking with bowers
- **Bridge** — 4-player auction + contract play with a dummy
- **Crazy Eights** — shedding game
- **Cribbage** — 2-player pegging
- **Gin Rummy** — 2-player sets/runs
- **Oh Hell** — exact-bid trick-taking

Solitaire is a separate local project and is not included in the pack.

## On-Glasses Verification

The simulator covers navigation and play, but the swipe-bounce fix in
`src/even.ts` still needs real hardware verification. On G2 and R1, swipe
repeatedly through the launcher and long card hands, including on the first
and last items. The cursor should move once per swipe, without visible
springback or shifted text. See [Card Pack quirks](docs/card-pack-quirks.md).

A streak widget is deferred. The Dashboard has no custom tap actions and
native HTTPS refresh cannot read local engine state; a useful daily-game
card needs a product decision about the data source before adding it.

## Sibling product

[**House Games**](https://github.com/tntpsu/HouseGames) — casino games (Blackjack, Video Poker, Three Card Poker, Roulette) using the same shared platform. Both packs feel like one product family by design — see [`even-card-platform/STYLE.md`](https://github.com/tntpsu/even-card-platform/blob/master/STYLE.md).

## Architecture

This repo holds the Card Pack `.ehpk` build (package_id `com.philtullai.cards`). The actual platform code — launcher chrome, frame composition, suit glyphs, deck primitives — lives in [`even-card-platform`](https://github.com/tntpsu/even-card-platform) and is consumed via `file:../even-card-platform`.

Each game lives in `src/games/<id>/` as a self-contained module implementing the `Game` interface from the platform.

## License

MIT.
