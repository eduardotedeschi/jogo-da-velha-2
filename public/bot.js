'use strict';
/**
 * Bots offline para o Jogo da Velha 2 (Ultimate Tic-Tac-Toe):
 * - chooseRandomMove: escolhe uma jogada legal ao acaso.
 * - chooseSmartMove: Minimax com poda alfa-beta, ordenação de lances e
 *   aprofundamento iterativo com limite de tempo (sem travar a interface).
 */
(function (root) {
  const Game = (typeof module !== 'undefined' && module.exports)
    ? require('./game.js')
    : root.JV2Game;

  const { LINES, applyMove, getLegalMoves, cloneGame } = Game;

  const BOARD_WEIGHT = [95, 65, 95, 65, 140, 65, 95, 65, 95];
  const LOCAL_MULT = [1.15, 1.0, 1.15, 1.0, 1.4, 1.0, 1.15, 1.0, 1.15];
  const CELL_WEIGHT = [6, 2, 6, 2, 12, 2, 6, 2, 6];
  const WIN_SCORE = 100000;

  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  function chooseRandomMove(game) {
    const moves = getLegalMoves(game);
    if (moves.length === 0) return null;
    return moves[Math.floor(Math.random() * moves.length)];
  }

  /** Avalia uma linha de 3 casas para `me` vs `opp`. */
  function scoreLine(a, b, c, me, opp, twoMe, oneMe, twoOpp, oneOpp) {
    let mine = 0, theirs = 0;
    if (a === me) mine++; else if (a === opp) theirs++; else if (a === 'D') return 0;
    if (b === me) mine++; else if (b === opp) theirs++; else if (b === 'D') return 0;
    if (c === me) mine++; else if (c === opp) theirs++; else if (c === 'D') return 0;
    if (mine > 0 && theirs > 0) return 0;
    if (mine === 2) return twoMe;
    if (mine === 1) return oneMe;
    if (theirs === 2) return -twoOpp;
    if (theirs === 1) return -oneOpp;
    return 0;
  }

  /** Heurística posicional + tática para Ultimate Tic-Tac-Toe. */
  function evaluate(game, me) {
    const opp = me === 'X' ? 'O' : 'X';
    if (game.status === 'won') return game.winner === me ? WIN_SCORE : -WIN_SCORE;
    if (game.status === 'draw') return 0;

    let score = 0;
    const bw = game.boardWinners;

    // 1. Controle dos mini-tabuleiros no global
    for (let b = 0; b < 9; b++) {
      if (bw[b] === me) score += BOARD_WEIGHT[b];
      else if (bw[b] === opp) score -= BOARD_WEIGHT[b];
    }

    // 2. Ameaças globais (2 em linha no tabuleiro grande)
    for (const [x, y, z] of LINES) {
      score += scoreLine(bw[x], bw[y], bw[z], me, opp, 420, 55, 450, 55);
    }

    // 3. Ameaças e controle dentro dos mini-tabuleiros ainda abertos
    for (let b = 0; b < 9; b++) {
      if (bw[b] !== null) continue;
      const cells = game.cells[b];
      const mult = LOCAL_MULT[b];
      if (cells[4] === me) score += 8 * mult;
      else if (cells[4] === opp) score -= 8 * mult;
      for (const [x, y, z] of LINES) {
        score += scoreLine(cells[x], cells[y], cells[z], me, opp, 28, 4, 30, 4) * mult;
      }
    }

    // 4. Vantagem de ter jogada livre
    if (game.nextBoard === null) {
      score += game.turn === me ? 35 : -35;
    }

    return score;
  }

  /** Verifica rápido se jogar `player` na casa `c` do mini-tabuleiro `cells` fecha 3 em linha. */
  function completesLine(cells, c, player) {
    for (const [x, y, z] of LINES) {
      if (x !== c && y !== c && z !== c) continue;
      const vx = x === c ? player : cells[x];
      const vy = y === c ? player : cells[y];
      const vz = z === c ? player : cells[z];
      if (vx === player && vy === player && vz === player) return true;
    }
    return false;
  }

  /** Prioridade rápida para ordenação de lances (acelera muito a poda alfa-beta). */
  function movePriority(game, move) {
    const { b, c } = move;
    const player = game.turn;
    const opp = player === 'X' ? 'O' : 'X';
    const cells = game.cells[b];
    let p = CELL_WEIGHT[c] + (b === 4 ? 10 : 0);

    const winsLocal = completesLine(cells, c, player);
    if (winsLocal) p += 110;
    if (completesLine(cells, c, opp)) p += 65;

    // Penaliza mandar o adversário para um tabuleiro fechado (dando jogada livre)
    const givesFree = game.boardWinners[c] !== null || (c === b && winsLocal);
    p += givesFree ? -45 : 18;
    return p;
  }

  function orderMoves(game, moves) {
    return moves
      .map((m) => ({ m, p: movePriority(game, m) + Math.random() * 0.5 }))
      .sort((a, b) => b.p - a.p)
      .map((x) => x.m);
  }

  function chooseSmartMove(game, { maxTimeMs = 150, maxDepth = 6 } = {}) {
    const rawMoves = getLegalMoves(game);
    if (rawMoves.length === 0) return null;
    if (rawMoves.length === 1) return rawMoves[0];

    const me = game.turn;
    const moves = orderMoves(game, rawMoves);

    // Atalho: se algum lance vence a partida global na hora, joga imediatamente
    for (const m of moves) {
      const next = cloneGame(game);
      applyMove(next, me, m.b, m.c);
      if (next.status === 'won' && next.winner === me) return m;
    }

    const deadline = now() + maxTimeMs;
    let nodes = 0;
    let aborted = false;

    function alphabeta(state, depth, alpha, beta, maximizing) {
      if ((++nodes & 127) === 0 && now() >= deadline) {
        aborted = true;
        return 0;
      }
      if (state.status === 'won') {
        return state.winner === me ? (WIN_SCORE + depth) : (-WIN_SCORE - depth);
      }
      if (state.status === 'draw' || depth === 0) {
        return evaluate(state, me);
      }

      const legal = orderMoves(state, getLegalMoves(state));
      if (maximizing) {
        let best = -Infinity;
        for (const m of legal) {
          const next = cloneGame(state);
          applyMove(next, state.turn, m.b, m.c);
          const val = alphabeta(next, depth - 1, alpha, beta, false);
          if (aborted) return 0;
          if (val > best) best = val;
          if (best > alpha) alpha = best;
          if (alpha >= beta) break;
        }
        return best;
      } else {
        let best = Infinity;
        for (const m of legal) {
          const next = cloneGame(state);
          applyMove(next, state.turn, m.b, m.c);
          const val = alphabeta(next, depth - 1, alpha, beta, true);
          if (aborted) return 0;
          if (val < best) best = val;
          if (best < beta) beta = best;
          if (alpha >= beta) break;
        }
        return best;
      }
    }

    let bestMove = moves[0];
    // Aprofundamento iterativo: sempre guarda o resultado da última profundidade concluída
    for (let depth = 1; depth <= maxDepth; depth++) {
      aborted = false;
      let iterBest = moves[0];
      let iterScore = -Infinity;
      let alpha = -Infinity;
      const beta = Infinity;

      for (const m of moves) {
        const next = cloneGame(game);
        applyMove(next, me, m.b, m.c);
        const val = alphabeta(next, depth - 1, alpha, beta, false);
        if (aborted) break;
        if (val > iterScore) {
          iterScore = val;
          iterBest = m;
        }
        if (val > alpha) alpha = val;
      }

      if (!aborted) {
        bestMove = iterBest;
        // Coloca o melhor lance na frente para acelerar a próxima profundidade
        const idx = moves.indexOf(bestMove);
        if (idx > 0) { moves.splice(idx, 1); moves.unshift(bestMove); }
        if (iterScore >= WIN_SCORE - 20) break; // vitória forçada encontrada
      } else {
        break;
      }
    }

    return bestMove;
  }

  const api = { chooseRandomMove, chooseSmartMove, evaluate };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.JV2Bot = api;
  }
})(typeof window !== 'undefined' ? window : null);
