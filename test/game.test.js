'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createGame, applyMove, findLine, LINES } = require('../server/game');

const play = (g, p, b, c) => applyMove(g, p, b, c);

test('primeiro lance é livre em qualquer das 81 casas', () => {
  for (let b = 0; b < 9; b++) for (let c = 0; c < 9; c++) {
    assert.ok(applyMove(createGame('X'), 'X', b, c).ok);
  }
});

test('a casa jogada define o tabuleiro do adversário', () => {
  const g = createGame();
  assert.ok(play(g, 'X', 4, 7).ok);
  assert.strictEqual(g.nextBoard, 7);
  assert.strictEqual(play(g, 'O', 3, 0).error, 'wrong_board');
  assert.ok(play(g, 'O', 7, 2).ok);
  assert.strictEqual(g.nextBoard, 2);
});

test('rejeita fora de turno, casa ocupada, índices inválidos', () => {
  const g = createGame();
  assert.strictEqual(play(g, 'O', 0, 0).error, 'not_your_turn');
  play(g, 'X', 0, 0);                       // O deve jogar no tabuleiro 0
  assert.strictEqual(play(g, 'X', 0, 1).error, 'not_your_turn');
  assert.strictEqual(play(g, 'O', 0, 0).error, 'cell_taken');
  for (const bad of [[-1, 0], [0, 9], [1.5, 0], ['0', 0], [null, 0], [undefined, 1], [NaN, 0]]) {
    assert.strictEqual(play(g, 'O', ...bad).error, 'invalid_move');
  }
  assert.strictEqual(play(g, 'Z', 0, 1).error, 'not_your_turn');
});

test('jogada rejeitada não altera o estado', () => {
  const g = createGame();
  play(g, 'X', 0, 0);
  const snap = JSON.stringify(g);
  play(g, 'O', 5, 5); play(g, 'O', 0, 0); play(g, 'X', 0, 1);
  assert.strictEqual(JSON.stringify(g), snap);
});

test('vencer tabuleiro local marca-o como ganho e impede novas jogadas nele', () => {
  const g = createGame();
  g.cells[0] = ['X', 'X', null, null, null, null, null, null, null];
  g.nextBoard = 0;
  assert.ok(play(g, 'X', 0, 2).ok);
  assert.strictEqual(g.boardWinners[0], 'X');
  g.turn = 'O'; g.nextBoard = null;
  assert.strictEqual(play(g, 'O', 0, 3).error, 'board_closed');
});

test('enviado a tabuleiro ganho/cheio: jogada livre em qualquer tabuleiro aberto', () => {
  const g = createGame();
  g.boardWinners[3] = 'O';
  g.nextBoard = 0; g.cells[0][3] = null;
  assert.ok(play(g, 'X', 0, 3).ok);      // aponta para o tabuleiro 3, que está ganho
  assert.strictEqual(g.nextBoard, null);
  assert.ok(play(g, 'O', 8, 0).ok);      // livre
});

test('tabuleiro local cheio sem vencedor vira empate e não conta para ninguém', () => {
  const g = createGame();
  g.cells[0] = ['X', 'O', 'X', 'X', 'O', 'O', 'O', 'X', null];
  g.nextBoard = 0;
  assert.ok(play(g, 'X', 0, 8).ok);
  assert.strictEqual(g.boardWinners[0], 'D');
  assert.strictEqual(g.status, 'playing');
});

test('vitória global em todas as 8 linhas (linhas, colunas, diagonais)', () => {
  for (const line of LINES) {
    const g = createGame();
    const [a, b, c] = line;
    g.boardWinners[a] = 'X'; g.boardWinners[b] = 'X';
    g.cells[c] = ['X', 'X', null, null, null, null, null, null, null];
    g.nextBoard = c;
    assert.ok(play(g, 'X', c, 2).ok);
    assert.strictEqual(g.status, 'won');
    assert.strictEqual(g.winner, 'X');
    assert.deepStrictEqual(g.winLine, line);
    assert.strictEqual(play(g, 'O', 0, 0).error, 'game_over');
  }
});

test('boards empatados ("D") não formam linha global', () => {
  assert.strictEqual(findLine(['D', 'D', 'D', null, null, null, null, null, null]), null);
});

test('empate global quando não resta tabuleiro aberto e ninguém venceu', () => {
  const g = createGame();
  // padrão sem linhas: X O X / X O O / O X _
  g.boardWinners = ['X', 'O', 'X', 'X', 'O', 'O', 'O', 'X', null];
  g.cells[8] = ['X', 'O', 'X', 'X', 'O', 'O', 'O', 'X', null];
  g.nextBoard = 8;
  assert.ok(play(g, 'X', 8, 8).ok);       // fecha o 9º tabuleiro como empate local
  assert.strictEqual(g.boardWinners[8], 'D');
  assert.strictEqual(g.status, 'draw');
  assert.strictEqual(g.winner, null);
});

test('simulação: 3000 partidas aleatórias mantêm todos os invariantes', () => {
  let seed = 12345;
  const rnd = (n) => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed % n; };
  const outcomes = { won: 0, draw: 0 };
  for (let i = 0; i < 3000; i++) {
    const g = createGame(i % 2 ? 'O' : 'X');
    let moves = 0;
    while (g.status === 'playing') {
      const legal = [];
      for (let b = 0; b < 9; b++) {
        if (g.boardWinners[b] !== null || (g.nextBoard !== null && g.nextBoard !== b)) continue;
        for (let c = 0; c < 9; c++) if (!g.cells[b][c]) legal.push([b, c]);
      }
      assert.ok(legal.length > 0, 'partida em andamento sempre tem jogada legal');
      const [b, c] = legal[rnd(legal.length)];
      const player = g.turn;
      assert.ok(play(g, player, b, c).ok);
      moves++;
      assert.ok(moves <= 81);
      // recalcula tabuleiros locais de forma independente
      for (let k = 0; k < 9; k++) {
        const w = findLine(g.cells[k]);
        const expect = w ? w.winner : g.cells[k].every(Boolean) ? 'D' : null;
        assert.strictEqual(g.boardWinners[k], expect);
      }
    }
    const gl = findLine(g.boardWinners);
    if (g.status === 'won') { assert.ok(gl && gl.winner === g.winner); outcomes.won++; }
    else { assert.strictEqual(gl, null); assert.ok(g.boardWinners.every((w) => w !== null)); outcomes.draw++; }
  }
  assert.ok(outcomes.won > 0 && outcomes.draw >= 0);
});
