# Quarto Analyzer

A local, single-page web app for analysing Quarto positions. Play out a game
(both the *give a piece* and *place a piece* steps) and the built-in engine
continuously shows the best move, alternative moves, and an evaluation bar.

Two modes (header switch):

- **Analyze** — you play both sides, with live engine analysis.
- **vs Computer** — you are Player 1; the computer always answers with the
  engine's best move. All hints (best move, evaluation, warning dots) are
  hidden so you play unaided — switch back to Analyze mode any time to
  review the position.

## Run it

Just open `index.html` in any modern browser — no server or build step needed.

## How to use

1. **Give phase** — the active player clicks a piece in the tray to hand it to
   the opponent. Pieces marked with a red dot would let the opponent win
   immediately.
2. **Place phase** — the opponent clicks an empty square to place the piece.
   Squares marked with a gold dot are immediate wins; the pulsing square is
   the engine's recommended placement.
3. The **Analysis** panel shows the verdict (including forced wins, e.g. `#2`
   = forced win in 2 turns), the best move, and up to three alternatives —
   click one to play it, or hit **▶ Play best move**.
4. **Undo** (or ⌘Z) steps back one action; **Reset** starts a new game.
   Think time is configurable in the header (Fast / Normal / Deep).

## Engine

Negamax with alpha–beta pruning and iterative deepening, running in a Web
Worker so the UI stays responsive. Immediate wins/losses are detected exactly;
non-terminal leaves use a threat-based heuristic (lines of three sharing an
attribute, and how many remaining pieces are unsafe to give). Late-midgame
positions are typically solved exactly.
