'use strict';
/**
 * Regras do Jogo da Velha 2 (Ultimate Tic-Tac-Toe), conforme a Wikipedia:
 * https://en.wikipedia.org/wiki/Ultimate_tic-tac-toe
 *
 * - 9 tabuleiros locais (3x3) dentro de um tabuleiro global 3x3 (81 casas).
 * - O primeiro lance pode ser em qualquer casa livre.
 * - A casa jogada dentro de um tabuleiro local define em qual tabuleiro local
 *   o adversário deve jogar. Se esse tabuleiro já estiver ganho ou cheio,
 *   o adversário escolhe qualquer tabuleiro ainda aberto.
 * - Ganhar um tabuleiro local o marca no global. Vence quem fizer 3 em linha
 *   no global. Se não restar tabuleiro aberto e ninguém venceu: empate.
 *
 * Este módulo é puro (sem rede): é a única fonte de verdade das regras,
 * usado tanto no servidor (Node.js) quanto no navegador (modos offline).
 */
(function (root) {
  const LINES = [
    [0, 1, 2], [3, 4, 5], [6, 7, 8], // linhas
    [0, 3, 6], [1, 4, 7], [2, 5, 8], // colunas
    [0, 4, 8], [2, 4, 6],            // diagonais
  ];

  /** Retorna {winner, line} se houver 3 iguais (ignora vazio e 'D'), senão null. */
  function findLine(cells) {
    for (const line of LINES) {
      const [a, b, c] = line;
      if (cells[a] && cells[a] !== 'D' && cells[a] === cells[b] && cells[a] === cells[c]) {
        return { winner: cells[a], line };
      }
    }
    return null;
  }

  /**
   * boardWinners[b]: null = aberto, 'X' / 'O' = ganho, 'D' = cheio sem vencedor.
   * nextBoard: índice do tabuleiro obrigatório, ou null = livre.
   */
  function createGame(first = 'X') {
    return {
      cells: Array.from({ length: 9 }, () => Array(9).fill(null)),
      boardWinners: Array(9).fill(null),
      turn: first,
      nextBoard: null,
      status: 'playing', // 'playing' | 'won' | 'draw'
      winner: null,
      winLine: null,
      lastMove: null,
    };
  }

  const isIndex = (n) => Number.isInteger(n) && n >= 0 && n <= 8;
  const fail = (error, message) => ({ ok: false, error, message });

  /** Valida e aplica uma jogada. Muta `game` apenas se for válida. */
  function applyMove(game, player, b, c) {
    if (game.status !== 'playing') return fail('game_over', 'A partida já terminou.');
    if (player !== game.turn) return fail('not_your_turn', 'Não é a sua vez.');
    if (!isIndex(b) || !isIndex(c)) return fail('invalid_move', 'Jogada inválida.');
    if (game.boardWinners[b] !== null) return fail('board_closed', 'Esse tabuleiro já foi decidido.');
    if (game.nextBoard !== null && game.nextBoard !== b) {
      return fail('wrong_board', 'Você deve jogar no tabuleiro indicado.');
    }
    if (game.cells[b][c] !== null) return fail('cell_taken', 'Essa casa já está ocupada.');

    game.cells[b][c] = player;
    game.lastMove = { b, c, player };

    // Resultado do tabuleiro local
    const local = findLine(game.cells[b]);
    if (local) game.boardWinners[b] = local.winner;
    else if (game.cells[b].every(Boolean)) game.boardWinners[b] = 'D';

    // Resultado global
    const global = findLine(game.boardWinners);
    if (global) {
      game.status = 'won';
      game.winner = global.winner;
      game.winLine = global.line;
      game.nextBoard = null;
    } else if (game.boardWinners.every((w) => w !== null)) {
      game.status = 'draw';
      game.nextBoard = null;
    } else {
      // Casa jogada (c) aponta o próximo tabuleiro; se fechado, jogada livre.
      game.nextBoard = game.boardWinners[c] === null ? c : null;
      game.turn = player === 'X' ? 'O' : 'X';
    }
    return { ok: true };
  }

  /** Lista todas as jogadas legais { b, c } para o estado atual. */
  function getLegalMoves(game) {
    if (game.status !== 'playing') return [];
    const moves = [];
    const startB = game.nextBoard !== null ? game.nextBoard : 0;
    const endB = game.nextBoard !== null ? game.nextBoard : 8;
    for (let b = startB; b <= endB; b++) {
      if (game.boardWinners[b] !== null) continue;
      const board = game.cells[b];
      for (let c = 0; c < 9; c++) {
        if (board[c] === null) moves.push({ b, c });
      }
    }
    return moves;
  }

  /** Clona o estado do jogo para simulações (ex.: minimax). */
  function cloneGame(game) {
    return {
      cells: game.cells.map((row) => row.slice()),
      boardWinners: game.boardWinners.slice(),
      turn: game.turn,
      nextBoard: game.nextBoard,
      status: game.status,
      winner: game.winner,
      winLine: game.winLine ? game.winLine.slice() : null,
      lastMove: game.lastMove ? { ...game.lastMove } : null,
    };
  }

  const api = { createGame, applyMove, findLine, LINES, getLegalMoves, cloneGame };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.JV2Game = api;
  }
})(typeof window !== 'undefined' ? window : null);
