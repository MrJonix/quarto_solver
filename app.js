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
  const H = tall ? 62 : 36;
  const baseY = 80, topY = baseY - H;
  const bodyG = round
    ? (dark ? 'url(#cyl-dark)' : 'url(#cyl-light)')
    : (dark ? 'url(#sq-dark)' : 'url(#sq-light)');
  const topG = dark ? 'url(#top-dark)' : 'url(#top-light)';
  const stroke = dark ? '#170c04' : '#7a5127';
  const label = pieceTraits(p).join(' ');

  let s = `<svg class="piece ${cls}" viewBox="0 0 64 88" role="img" aria-label="${label}">`;
  s += `<ellipse cx="32" cy="81" rx="22" ry="4.5" fill="rgba(0,0,0,.38)"/>`;
  if (round) {
    s += `<path d="M12 ${topY} V${baseY - 7} A20 7 0 0 0 52 ${baseY - 7} V${topY}" fill="${bodyG}" stroke="${stroke}" stroke-width="1.4"/>`;
    s += `<ellipse cx="32" cy="${topY}" rx="20" ry="7.5" fill="${topG}" stroke="${stroke}" stroke-width="1.4"/>`;
    if (hollow) {
      s += `<ellipse cx="32" cy="${topY}" rx="12" ry="4.6" fill="url(#hole-g)"/>`;
      s += `<path d="M20 ${topY} A12 4.6 0 0 0 44 ${topY}" fill="none" stroke="rgba(255,235,200,.35)" stroke-width="1.1"/>`;
    }
  } else {
    s += `<rect x="12" y="${topY}" width="40" height="${H}" rx="4" fill="${bodyG}" stroke="${stroke}" stroke-width="1.4"/>`;
    s += `<rect x="12" y="${topY}" width="40" height="11" rx="4" fill="${topG}"/>`;
    s += `<line x1="13.5" y1="${topY + 11}" x2="50.5" y2="${topY + 11}" stroke="${stroke}" stroke-width="1" opacity=".65"/>`;
    if (hollow) {
      s += `<rect x="20" y="${topY + 2.6}" width="24" height="6.2" rx="3.1" fill="url(#hole-g)"/>`;
      s += `<path d="M22 ${topY + 8.2} h20" fill="none" stroke="rgba(255,235,200,.3)" stroke-width="1"/>`;
    }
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
  let mode = 'analyze'; // 'analyze' (two players) | 'cpu' (human is Player 1)
  let cpuTimer = null;

  const playerName = n => mode === 'cpu' ? (n === 1 ? 'You' : 'Computer') : `Player ${n}`;
  const isCpuTurn = () => mode === 'cpu' && !gameOver && turn === 2;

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

  function restore(s) {
    board = s.board; hand = s.hand; phase = s.phase; turn = s.turn;
  }

  function undo() {
    if (!history.length) return;
    restore(history.pop());
    // In vs-computer mode, also rewind the computer's actions so the
    // human lands back on their own decision point.
    while (mode === 'cpu' && turn === 2 && history.length) restore(history.pop());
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
    clearTimeout(cpuTimer);
    analysis = null;
    thinking = false;
    analysisId++;
    // vs computer: the engine only runs for the computer's own moves;
    // in analyze mode it runs whenever live analysis is on.
    const needed = mode === 'cpu' ? isCpuTurn() : liveToggle.checked;
    if (gameOver || !needed) { renderAnalysis(); return; }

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
      if (m.done) {
        thinking = false;
        if (isCpuTurn()) scheduleCpuMove();
      } else {
        analysis = m;
      }
      renderAnalysis();
      renderBoard();
      renderTray();
      renderStatus();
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

  // Play the engine's best move after a short beat (vs-computer mode).
  function scheduleCpuMove() {
    clearTimeout(cpuTimer);
    const id = analysisId;
    cpuTimer = setTimeout(() => {
      if (id !== analysisId || !isCpuTurn()) return;
      let move = analysis && analysis.best;
      if (!move) {
        // Engine produced nothing (shouldn't happen) — play any legal move.
        move = phase === 'give'
          ? { give: [...Array(16).keys()].find(p => !board.includes(p)) }
          : { cell: board.indexOf(-1) };
      }
      if (phase === 'give') giveHand(move.give);
      else placeHand(move.cell);
    }, 400);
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
    // Hints are an analyze-mode feature; vs the computer you play unaided.
    return mode === 'analyze' && liveToggle.checked && !gameOver && analysis && analysis.best;
  }

  function renderBoard() {
    let html = '<div class="coord"></div>';
    for (let c = 0; c < 4; c++) html += `<div class="coord">${'abcd'[c]}</div>`;
    for (let r = 0; r < 4; r++) {
      html += `<div class="coord">${r + 1}</div>`;
      for (let c = 0; c < 4; c++) {
        const i = r * 4 + c;
        const human = phase === 'place' && !gameOver && !isCpuTurn();
        const cls = ['cell'];
        if (board[i] < 0 && human) cls.push('open');
        if (winLine && winLine.includes(i)) cls.push('win');
        if (hintsOn() && phase === 'place' && analysis.best.cell === i && board[i] < 0) cls.push('best');
        if (mode === 'analyze' && board[i] < 0 && phase === 'place' && !gameOver && cellWinsWithHand(i)) cls.push('can-win');
        html += `<div class="${cls.join(' ')}" data-cell="${i}" title="${cellName(i)}">`;
        if (board[i] >= 0) html += pieceSVG(board[i], 'on-board');
        else if (human) html += `<div class="ghost">${pieceSVG(hand)}</div>`;
        html += '</div>';
      }
    }
    boardEl.innerHTML = html;
  }

  function renderTray() {
    const threats = mode === 'analyze' && phase === 'give' && !gameOver
      ? engine.computeThreats(board) : [];
    let html = '';
    for (const p of TRAY_ORDER) {
      const used = board.includes(p);
      const inHand = p === hand;
      const cls = ['slot'];
      if (used) cls.push('used');
      if (inHand) cls.push('hand');
      if (!used && !inHand && phase === 'give' && !gameOver) {
        if (!isCpuTurn()) cls.push('selectable');
        if (threats.some(t => engine.pieceCompletes(p, t))) cls.push('unsafe');
        if (hintsOn() && phase === 'give' && analysis.best.give === p) cls.push('best');
      }
      const warn = cls.includes('unsafe') ? ' — giving this lets the opponent win immediately!' : '';
      html += `<div class="${cls.join(' ')}" data-piece="${p}" title="${pieceTraits(p).join(' · ')}${warn}">${pieceSVG(p)}</div>`;
    }
    trayEl.innerHTML = html;
  }

  function renderStatus() {
    const chip = n => `<span class="chip p${n}">${playerName(n)}</span>`;
    let html;
    if (gameOver) {
      if (gameOver.winner) {
        const verb = playerName(gameOver.winner) === 'You' ? 'win' : 'wins';
        html = `${chip(gameOver.winner)}<span class="status-text">${verb} the game! 🏆</span>`;
      } else {
        html = `<span class="chip draw">Draw</span><span class="status-text">all pieces placed, no line completed.</span>`;
      }
    } else if (isCpuTurn()) {
      html = `${chip(turn)}<span class="status-text">is thinking…</span>`;
      if (phase === 'place') html += `<span class="hand-box">${pieceSVG(hand)}</span>`;
    } else if (phase === 'give') {
      html = `${chip(turn)}<span class="status-text">pick a piece from the tray to give <b>${playerName(3 - turn)}</b></span>`;
    } else {
      html = `${chip(turn)}<span class="status-text">place this piece on the board</span>
              <span class="hand-box">${pieceSVG(hand)}</span>
              <span class="hand-traits">in hand: ${pieceTraits(hand).join(' · ')}</span>`;
    }
    statusEl.innerHTML = html;
    $('eval-name-1').textContent = playerName(1);
    $('eval-name-2').textContent = playerName(2);
  }

  function scoreChip(score) {
    if (score > 9000) return { t: '#' + Math.max(1, Math.ceil((10000 - score) / 2)), c: 'good', tip: 'forced win' };
    if (score < -9000) return { t: '−#' + Math.max(1, Math.ceil((10000 + score) / 2)), c: 'bad', tip: 'forced loss' };
    const v = score / 100;
    return { t: (v > 0 ? '+' : '') + v.toFixed(1), c: Math.abs(v) < 0.15 ? 'even' : v > 0 ? 'good' : 'bad', tip: 'heuristic eval' };
  }

  function verdictText(score) {
    const me = playerName(turn), opp = playerName(3 - turn);
    const has = n => n === 'You' ? 'have' : 'has';
    const is = n => n === 'You' ? 'are' : 'is';
    if (score > 9000) {
      const t = Math.max(1, Math.ceil((10000 - score) / 2));
      return `<b class="good">${me} ${has(me)} a forced win</b> in ${t} turn${t > 1 ? 's' : ''}.`;
    }
    if (score < -9000) {
      const t = Math.max(1, Math.ceil((10000 + score) / 2));
      return `<b class="bad">${opp} ${has(opp)} a forced win</b> in ${t} turn${t > 1 ? 's' : ''} with best play.`;
    }
    if (Math.abs(score) < 12) return 'Balanced position.';
    const better = score > 0 ? me : opp;
    return `${better} ${is(better)} slightly better.`;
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

    // vs computer: never reveal moves or evaluation to the human player.
    if (mode === 'cpu') {
      evalFill.style.width = '50%';
      bestEl.innerHTML = '';
      altsEl.innerHTML = '';
      if (gameOver) {
        depthEl.textContent = '—';
        verdictEl.innerHTML = gameOver.winner
          ? (gameOver.winner === 1 ? '<b class="good">You win.</b>' : '<b class="bad">The computer wins.</b>')
          : 'The game is a draw.';
      } else if (isCpuTurn()) {
        depthEl.textContent = analysis ? `depth ${analysis.depth}` : '…';
        verdictEl.innerHTML = 'Computer is thinking…';
      } else {
        depthEl.textContent = 'hidden';
        verdictEl.innerHTML = 'No hints while playing against the computer — switch to <b>Analyze</b> mode to review the position.';
      }
      return;
    }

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
      ? `🏆 ${playerName(gameOver.winner)} ${playerName(gameOver.winner) === 'You' ? 'win!' : 'wins!'}`
      : '🤝 It’s a draw';
  }

  // ---- Events ----
  boardEl.addEventListener('click', e => {
    if (isCpuTurn()) return;
    const cell = e.target.closest('[data-cell]');
    if (cell) placeHand(+cell.dataset.cell);
  });
  trayEl.addEventListener('click', e => {
    if (isCpuTurn()) return;
    const slot = e.target.closest('[data-piece]');
    if (slot && slot.classList.contains('selectable')) giveHand(+slot.dataset.piece);
  });
  document.querySelectorAll('.mode-switch button').forEach(btn => {
    btn.onclick = () => {
      if (mode === btn.dataset.mode) return;
      mode = btn.dataset.mode;
      document.querySelectorAll('.mode-switch button')
        .forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
      liveToggle.disabled = mode === 'cpu';
      afterMove();
    };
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
