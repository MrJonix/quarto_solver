'use strict';

/* ================================================================
   Engine — pure game logic + search. This function is stringified
   and shipped into a Web Worker, so it must not reference anything
   outside its own scope.
   ================================================================ */
function createEngine() {
  // Piece encoding: 4 bits — 1 = tall, 2 = dark, 4 = round, 8 = hollow.
  // Board: array of 16 cells, piece id (0..15) or -1 for empty.
  const LINES = [
    [0, 1, 2, 3], [4, 5, 6, 7], [8, 9, 10, 11], [12, 13, 14, 15],
    [0, 4, 8, 12], [1, 5, 9, 13], [2, 6, 10, 14], [3, 7, 11, 15],
    [0, 5, 10, 15], [3, 6, 9, 12],
  ];
  const CELL_LINES = Array.from({ length: 16 }, () => []);
  LINES.forEach((line, i) => line.forEach(c => CELL_LINES[c].push(i)));
  // Search cells on 3 lines (diagonals/center) first for better pruning.
  const ORDER = [0, 5, 10, 15, 3, 6, 9, 12, 1, 2, 4, 7, 8, 11, 13, 14];

  const WIN = 10000;
  let deadline = Infinity, aborted = false, nodes = 0;

  function setDeadline(t) { deadline = t; aborted = false; nodes = 0; }
  function wasAborted() { return aborted; }

  function winsAt(board, cell) {
    for (const li of CELL_LINES[cell]) {
      const L = LINES[li];
      const a = board[L[0]], b = board[L[1]], c = board[L[2]], d = board[L[3]];
      if (a < 0 || b < 0 || c < 0 || d < 0) continue;
      if (((a & b & c & d) | (~a & ~b & ~c & ~d & 15)) !== 0) return true;
    }
    return false;
  }

  function findWinLine(board) {
    for (const L of LINES) {
      const a = board[L[0]], b = board[L[1]], c = board[L[2]], d = board[L[3]];
      if (a < 0 || b < 0 || c < 0 || d < 0) continue;
      if (((a & b & c & d) | (~a & ~b & ~c & ~d & 15)) !== 0) return L;
    }
    return null;
  }

  // Lines with 3 pieces sharing an attribute and one empty cell.
  function computeThreats(board) {
    const out = [];
    for (const L of LINES) {
      let same = 15, diff = 15, cnt = 0, empty = -1;
      for (const c of L) {
        const p = board[c];
        if (p < 0) { empty = c; continue; }
        cnt++; same &= p; diff &= ~p;
      }
      diff &= 15;
      if (cnt === 3 && (same | diff)) out.push({ cell: empty, same, diff });
    }
    return out;
  }

  function pieceCompletes(p, t) {
    return (p & t.same) !== 0 || ((~p & 15) & t.diff) !== 0;
  }

  function listPieces(mask) {
    const r = [];
    for (let p = 0; p < 16; p++) if (mask & (1 << p)) r.push(p);
    return r;
  }

  // Static eval for the player about to place (no immediate win exists).
  // Multiple open threats constrain which pieces can safely be given.
  function evaluate(board, remaining) {
    const threats = computeThreats(board);
    if (!threats.length) return 0;
    const cells = new Set(threats.map(t => t.cell));
    if (cells.size <= 1) return 0; // a single threat square can be blocked
    const pieces = listPieces(remaining);
    if (!pieces.length) return 0;
    let unsafeCnt = 0;
    for (const p of pieces) if (threats.some(t => pieceCompletes(p, t))) unsafeCnt++;
    return -Math.round(80 * unsafeCnt / pieces.length) - 10 * (cells.size - 1);
  }

  // Negamax with alpha-beta. Current player holds `hand` and must place it,
  // then hand one of `remaining` to the opponent. Score is from the
  // perspective of the player holding `hand`. WIN - ply rewards faster wins.
  function searchPlace(board, hand, remaining, depth, ply, alpha, beta) {
    if ((++nodes & 511) === 0 && Date.now() > deadline) { aborted = true; return 0; }

    let empties = null;
    for (const cell of ORDER) {
      if (board[cell] >= 0) continue;
      board[cell] = hand;
      const w = winsAt(board, cell);
      board[cell] = -1;
      if (w) return WIN - ply;
      (empties || (empties = [])).push(cell);
    }
    if (!empties) return 0;
    if (empties.length === 1) return 0; // last piece placed without winning: draw
    if (depth <= 0) return evaluate(board, remaining);

    let best = -30000;
    for (const cell of empties) {
      board[cell] = hand;
      const threats = computeThreats(board);
      const pieces = listPieces(remaining);
      const safe = [], unsafe = [];
      for (const p of pieces) (threats.some(t => pieceCompletes(p, t)) ? unsafe : safe).push(p);

      for (const g of safe) {
        const s = -searchPlace(board, g, remaining & ~(1 << g), depth - 1, ply + 1, -beta, -alpha);
        if (aborted) { board[cell] = -1; return 0; }
        if (s > best) { best = s; if (s > alpha) alpha = s; }
        if (alpha >= beta) break;
      }
      // An unsafe give lets the opponent win immediately — score is exact.
      if (alpha < beta && unsafe.length) {
        const s = -(WIN - ply - 1);
        if (s > best) { best = s; if (s > alpha) alpha = s; }
      }
      board[cell] = -1;
      if (alpha >= beta) break;
    }
    return best;
  }

  // Root: place `hand`, choosing square + piece to give. Returns scored moves.
  function rootPlace(board, hand, remaining, depth) {
    const empties = [];
    for (const cell of ORDER) if (board[cell] < 0) empties.push(cell);
    const moves = [];
    let alpha = -30000;

    for (const cell of empties) {
      board[cell] = hand;
      if (winsAt(board, cell)) {
        moves.push({ cell, give: -1, score: WIN });
        board[cell] = -1;
        alpha = WIN;
        continue;
      }
      if (empties.length === 1) {
        moves.push({ cell, give: -1, score: 0 });
        board[cell] = -1;
        continue;
      }
      const threats = computeThreats(board);
      const pieces = listPieces(remaining);
      const safe = [], unsafe = [];
      for (const p of pieces) (threats.some(t => pieceCompletes(p, t)) ? unsafe : safe).push(p);

      let bestG = -1, bestS = -30000;
      for (const g of safe) {
        const s = -searchPlace(board, g, remaining & ~(1 << g), depth - 1, 1, -30000, -alpha);
        if (aborted) { board[cell] = -1; return null; }
        if (s > bestS) { bestS = s; bestG = g; }
        if (bestS > alpha) alpha = bestS;
      }
      if (unsafe.length && -(WIN - 1) > bestS) { bestS = -(WIN - 1); bestG = unsafe[0]; }
      board[cell] = -1;
      moves.push({ cell, give: bestG, score: bestS });
    }
    moves.sort((a, b) => b.score - a.score);
    return { best: moves[0], moves };
  }

  // Root: choose which piece to give the opponent.
  function rootGive(board, remaining, depth) {
    const threats = computeThreats(board);
    const pieces = listPieces(remaining);
    const moves = [];
    let alpha = -30000;
    const safe = [], unsafe = [];
    for (const p of pieces) (threats.some(t => pieceCompletes(p, t)) ? unsafe : safe).push(p);

    for (const g of safe) {
      const s = -searchPlace(board, g, remaining & ~(1 << g), depth - 1, 1, -30000, -alpha);
      if (aborted) return null;
      moves.push({ give: g, score: s });
      if (s > alpha) alpha = s;
    }
    for (const g of unsafe) moves.push({ give: g, score: -(WIN - 1) });
    moves.sort((a, b) => b.score - a.score);
    return { best: moves[0], moves };
  }

  // Iterative deepening within a time budget; emits a result per depth.
  function analyze(req, emit) {
    setDeadline(Date.now() + req.timeMs);
    const board = req.board.slice();
    const empties = board.filter(v => v < 0).length;
    const maxD = empties + 1;
    let last = null;

    for (let d = 1; d <= maxD; d++) {
      const res = req.phase === 'place'
        ? rootPlace(board, req.hand, req.remaining, d)
        : rootGive(board, req.remaining, d);
      if (!res || wasAborted()) break;
      last = res;
      emit({
        id: req.id, phase: req.phase, depth: d,
        solved: d >= maxD || Math.abs(res.best.score) > 9000,
        best: res.best, moves: res.moves.slice(0, 5), done: false,
      });
      if (Math.abs(res.best.score) > 9000) break;
      if (Date.now() > deadline) break;
    }
    emit({ id: req.id, done: true });
    return last;
  }

  return {
    analyze, rootPlace, rootGive, searchPlace,
    winsAt, findWinLine, computeThreats, pieceCompletes,
    setDeadline, wasAborted,
  };
}

/* ================================================================
   Piece rendering — small side-view SVG tokens.
   ================================================================ */
function pieceTraits(p) {
  return [p & 1 ? 'tall' : 'short', p & 2 ? 'dark' : 'light',
          p & 4 ? 'round' : 'square', p & 8 ? 'hollow' : 'solid'];
}

function pieceSVG(p, cls = '') {
  const tall = p & 1, dark = p & 2, round = p & 4, hollow = p & 8;
  const H = tall ? 56 : 32;
  const baseY = 74, topY = baseY - H;
  const body = dark ? 'url(#wood-dark)' : 'url(#wood-light)';
  const top = dark ? 'url(#top-dark)' : 'url(#top-light)';
  const stroke = dark ? '#2b1b0f' : '#8a6134';
  const label = pieceTraits(p).join(' ');

  let s = `<svg class="piece ${cls}" viewBox="0 0 60 80" role="img" aria-label="${label}">`;
  s += `<ellipse cx="30" cy="75" rx="20" ry="4" fill="rgba(0,0,0,.35)"/>`;
  if (round) {
    s += `<path d="M13 ${topY} V${baseY - 6} A17 6 0 0 0 47 ${baseY - 6} V${topY}" fill="${body}" stroke="${stroke}" stroke-width="1.2"/>`;
    s += `<rect x="16" y="${topY + 4}" width="4" height="${H - 10}" rx="2" fill="rgba(255,255,255,.14)"/>`;
    s += `<ellipse cx="30" cy="${topY}" rx="17" ry="6" fill="${top}" stroke="${stroke}" stroke-width="1.2"/>`;
    if (hollow) s += `<ellipse cx="30" cy="${topY}" rx="8.5" ry="3.1" fill="url(#hole)"/>`;
  } else {
    s += `<rect x="13" y="${topY}" width="34" height="${H}" rx="3.5" fill="${body}" stroke="${stroke}" stroke-width="1.2"/>`;
    s += `<rect x="16.5" y="${topY + 11}" width="4" height="${H - 15}" rx="2" fill="rgba(255,255,255,.12)"/>`;
    s += `<rect x="13" y="${topY}" width="34" height="9" rx="3.5" fill="${top}"/>`;
    s += `<line x1="14" y1="${topY + 9}" x2="46" y2="${topY + 9}" stroke="${stroke}" stroke-width=".8" opacity=".6"/>`;
    if (hollow) s += `<rect x="21.5" y="${topY + 2.4}" width="17" height="4.4" rx="2.2" fill="url(#hole)"/>`;
  }
  s += '</svg>';
  return s;
}

/* ================================================================
   UI
   ================================================================ */
function initUI() {
  const engine = createEngine();
  const workerURL = URL.createObjectURL(new Blob(
    [`const E=(${createEngine})();self.onmessage=e=>E.analyze(e.data,r=>self.postMessage(r));`],
    { type: 'text/javascript' }
  ));

  const $ = id => document.getElementById(id);
  const boardEl = $('board'), trayEl = $('tray'), statusEl = $('status-card');
  const verdictEl = $('an-verdict'), bestEl = $('an-best'), altsEl = $('an-alts');
  const depthEl = $('an-depth'), spinEl = $('an-spin'), evalFill = $('eval-fill');
  const overlayEl = $('overlay'), overlayText = $('overlay-text');
  const liveToggle = $('live-toggle'), timeSelect = $('time-select');

  const cellName = i => 'abcd'[i % 4] + ((i >> 2) + 1);
  const trayKey = p => ((p & 2) ? 8 : 0) + ((p & 4) ? 4 : 0) + ((p & 8) ? 2 : 0) + ((p & 1) ? 1 : 0);
  const TRAY_ORDER = [...Array(16).keys()].sort((a, b) => trayKey(a) - trayKey(b));

  // ---- Game state ----
  let board, hand, phase, turn, history, gameOver, winLine;
  let worker = null, analysisId = 0, analysis = null, thinking = false;

  function newGame() {
    board = Array(16).fill(-1);
    hand = -1;
    phase = 'give'; // Player 1 starts by giving a piece to Player 2
    turn = 1;
    history = [];
    gameOver = null;
    winLine = null;
    afterMove();
  }

  function snapshot() {
    history.push({ board: board.slice(), hand, phase, turn });
  }

  function remainingMask() {
    let m = 0;
    for (let p = 0; p < 16; p++) if (p !== hand && !board.includes(p)) m |= 1 << p;
    return m;
  }

  function cellWinsWithHand(i) {
    if (hand < 0 || board[i] >= 0) return false;
    board[i] = hand;
    const w = engine.winsAt(board, i);
    board[i] = -1;
    return w;
  }

  // ---- Actions ----
  function giveHand(p) {
    if (gameOver || phase !== 'give') return;
    if (board.includes(p)) return;
    snapshot();
    hand = p;
    phase = 'place';
    turn = 3 - turn;
    afterMove();
  }

  function placeHand(i) {
    if (gameOver || phase !== 'place' || board[i] >= 0) return;
    snapshot();
    board[i] = hand;
    hand = -1;
    if (engine.winsAt(board, i)) {
      gameOver = { winner: turn };
      winLine = engine.findWinLine(board);
    } else if (!board.includes(-1)) {
      gameOver = { winner: 0 };
    } else {
      phase = 'give';
    }
    afterMove();
  }

  function undo() {
    if (!history.length) return;
    const s = history.pop();
    board = s.board; hand = s.hand; phase = s.phase; turn = s.turn;
    gameOver = null;
    winLine = null;
    afterMove();
  }

  function applyMove(m) {
    if (gameOver) return;
    if (phase === 'give') {
      giveHand(m.give);
    } else {
      placeHand(m.cell);
      if (!gameOver && m.give >= 0 && phase === 'give') giveHand(m.give);
    }
  }

  function afterMove() {
    analysis = null;
    render();
    requestAnalysis();
  }

  // ---- Engine hookup ----
  function requestAnalysis() {
    if (worker) { worker.terminate(); worker = null; }
    analysis = null;
    thinking = false;
    analysisId++;
    if (gameOver || !liveToggle.checked) { renderAnalysis(); return; }

    const req = {
      id: analysisId,
      board: board.slice(),
      hand,
      remaining: remainingMask(),
      phase,
      timeMs: +timeSelect.value,
    };
    thinking = true;
    renderAnalysis();

    const onResult = m => {
      if (m.id !== analysisId) return;
      if (m.done) thinking = false;
      else analysis = m;
      renderAnalysis();
      renderBoard();
      renderTray();
    };

    try {
      worker = new Worker(workerURL);
      worker.onmessage = e => onResult(e.data);
      worker.postMessage(req);
    } catch (err) {
      // No Worker support: run a shorter synchronous search on the main thread.
      setTimeout(() => {
        const msgs = [];
        engine.analyze({ ...req, timeMs: Math.min(600, req.timeMs) }, m => msgs.push(m));
        msgs.forEach(onResult);
      }, 30);
    }
  }

  // ---- Rendering ----
  function render() {
    renderBoard();
    renderTray();
    renderStatus();
    renderAnalysis();
    renderOverlay();
  }

  function hintsOn() {
    return liveToggle.checked && !gameOver && analysis && analysis.best;
  }

  function renderBoard() {
    let html = '<div class="coord"></div>';
    for (let c = 0; c < 4; c++) html += `<div class="coord">${'abcd'[c]}</div>`;
    for (let r = 0; r < 4; r++) {
      html += `<div class="coord">${r + 1}</div>`;
      for (let c = 0; c < 4; c++) {
        const i = r * 4 + c;
        const cls = ['cell'];
        if (board[i] < 0 && phase === 'place' && !gameOver) cls.push('open');
        if (winLine && winLine.includes(i)) cls.push('win');
        if (hintsOn() && phase === 'place' && analysis.best.cell === i && board[i] < 0) cls.push('best');
        if (board[i] < 0 && phase === 'place' && !gameOver && cellWinsWithHand(i)) cls.push('can-win');
        html += `<div class="${cls.join(' ')}" data-cell="${i}" title="${cellName(i)}">`;
        if (board[i] >= 0) html += pieceSVG(board[i], 'on-board');
        else if (phase === 'place' && !gameOver) html += `<div class="ghost">${pieceSVG(hand)}</div>`;
        html += '</div>';
      }
    }
    boardEl.innerHTML = html;
  }

  function renderTray() {
    const threats = phase === 'give' && !gameOver ? engine.computeThreats(board) : [];
    let html = '';
    for (const p of TRAY_ORDER) {
      const used = board.includes(p);
      const inHand = p === hand;
      const cls = ['slot'];
      if (used) cls.push('used');
      if (inHand) cls.push('hand');
      if (!used && !inHand && phase === 'give' && !gameOver) {
        cls.push('selectable');
        if (threats.some(t => engine.pieceCompletes(p, t))) cls.push('unsafe');
        if (hintsOn() && phase === 'give' && analysis.best.give === p) cls.push('best');
      }
      const warn = cls.includes('unsafe') ? ' — giving this lets the opponent win immediately!' : '';
      html += `<div class="${cls.join(' ')}" data-piece="${p}" title="${pieceTraits(p).join(' · ')}${warn}">${pieceSVG(p)}</div>`;
    }
    trayEl.innerHTML = html;
  }

  function renderStatus() {
    let html;
    if (gameOver) {
      html = gameOver.winner
        ? `<span class="chip p${gameOver.winner}">Player ${gameOver.winner}</span><span class="status-text">wins the game! 🏆</span>`
        : `<span class="chip draw">Draw</span><span class="status-text">all pieces placed, no line completed.</span>`;
    } else if (phase === 'give') {
      html = `<span class="chip p${turn}">Player ${turn}</span><span class="status-text">pick a piece from the tray to give <b>Player ${3 - turn}</b></span>`;
    } else {
      html = `<span class="chip p${turn}">Player ${turn}</span><span class="status-text">place this piece on the board</span>
              <span class="hand-box">${pieceSVG(hand)}</span>`;
    }
    statusEl.innerHTML = html;
  }

  function scoreChip(score) {
    if (score > 9000) return { t: '#' + Math.max(1, Math.ceil((10000 - score) / 2)), c: 'good', tip: 'forced win' };
    if (score < -9000) return { t: '−#' + Math.max(1, Math.ceil((10000 + score) / 2)), c: 'bad', tip: 'forced loss' };
    const v = score / 100;
    return { t: (v > 0 ? '+' : '') + v.toFixed(1), c: Math.abs(v) < 0.15 ? 'even' : v > 0 ? 'good' : 'bad', tip: 'heuristic eval' };
  }

  function verdictText(score) {
    const me = `Player ${turn}`, opp = `Player ${3 - turn}`;
    if (score > 9000) {
      const t = Math.max(1, Math.ceil((10000 - score) / 2));
      return `<b class="good">${me} has a forced win</b> in ${t} turn${t > 1 ? 's' : ''}.`;
    }
    if (score < -9000) {
      const t = Math.max(1, Math.ceil((10000 + score) / 2));
      return `<b class="bad">${opp} has a forced win</b> in ${t} turn${t > 1 ? 's' : ''} with best play.`;
    }
    if (Math.abs(score) < 12) return 'Balanced position.';
    return `${score > 0 ? me : opp} is slightly better.`;
  }

  function miniIcon(p) {
    return `<span class="mini-piece" title="${pieceTraits(p).join(' · ')}">${pieceSVG(p, 'mini')}</span>`;
  }

  function moveLabel(m) {
    if (phase === 'place') {
      let s = `place at <b>${cellName(m.cell)}</b>`;
      if (m.give >= 0) s += `, then give ${miniIcon(m.give)}`;
      else if (m.score === 10000) s += ' — <b class="good">winning move!</b>';
      return s;
    }
    return `give ${miniIcon(m.give)}`;
  }

  function renderAnalysis() {
    spinEl.classList.toggle('hidden', !thinking);

    if (!liveToggle.checked) {
      depthEl.textContent = 'off';
      verdictEl.innerHTML = 'Live analysis is switched off.';
      bestEl.innerHTML = '';
      altsEl.innerHTML = '';
      evalFill.style.width = '50%';
      return;
    }
    if (gameOver) {
      depthEl.textContent = '—';
      verdictEl.innerHTML = gameOver.winner
        ? `<b class="good">Player ${gameOver.winner} wins.</b>`
        : 'The game is a draw.';
      bestEl.innerHTML = '';
      altsEl.innerHTML = '';
      evalFill.style.width = '50%';
      return;
    }
    if (!analysis) {
      depthEl.textContent = '…';
      verdictEl.innerHTML = thinking ? 'Thinking…' : '—';
      bestEl.innerHTML = '';
      altsEl.innerHTML = '';
      evalFill.style.width = '50%';
      return;
    }

    depthEl.textContent = analysis.solved ? 'solved' : `depth ${analysis.depth}`;
    const score = analysis.best.score;
    const scoreP1 = turn === 1 ? score : -score;
    evalFill.style.width = (50 + 50 * Math.tanh(scoreP1 / 250)).toFixed(1) + '%';
    verdictEl.innerHTML = verdictText(score);

    bestEl.innerHTML = `
      <div class="best-line">
        <span class="best-label">Best:</span>
        <span class="best-move">${moveLabel(analysis.best)}</span>
      </div>
      <button class="play-btn" id="play-best">▶ Play best move</button>`;
    $('play-best').onclick = () => applyMove(analysis.best);

    const alts = analysis.moves.slice(0, 3);
    altsEl.innerHTML = alts.map((m, i) => {
      const ch = scoreChip(m.score);
      return `<div class="alt-row" data-alt="${i}">
        <span class="alt-move">${i + 1}. ${moveLabel(m)}</span>
        <span class="chip-score ${ch.c}" title="${ch.tip}">${ch.t}</span>
      </div>`;
    }).join('');
    altsEl.querySelectorAll('.alt-row').forEach(row => {
      row.onclick = () => applyMove(alts[+row.dataset.alt]);
    });
  }

  function renderOverlay() {
    if (!gameOver) { overlayEl.classList.add('hidden'); return; }
    overlayEl.classList.remove('hidden');
    overlayText.innerHTML = gameOver.winner
      ? `🏆 Player ${gameOver.winner} wins!`
      : '🤝 It’s a draw';
  }

  // ---- Events ----
  boardEl.addEventListener('click', e => {
    const cell = e.target.closest('[data-cell]');
    if (cell) placeHand(+cell.dataset.cell);
  });
  trayEl.addEventListener('click', e => {
    const slot = e.target.closest('[data-piece]');
    if (slot && slot.classList.contains('selectable')) giveHand(+slot.dataset.piece);
  });
  $('undo').onclick = undo;
  $('reset').onclick = newGame;
  $('overlay-reset').onclick = newGame;
  liveToggle.onchange = requestAnalysis;
  timeSelect.onchange = requestAnalysis;
  document.addEventListener('keydown', e => {
    if (e.key === 'z' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); undo(); }
  });

  newGame();
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initUI);
  else initUI();
}
if (typeof module !== 'undefined') module.exports = { createEngine, pieceSVG, pieceTraits };
