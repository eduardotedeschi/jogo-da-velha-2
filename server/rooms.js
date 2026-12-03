'use strict';
/**
 * Salas e sessões. Não conhece WebSocket: trabalha com objetos "conn" que
 * possuem send(obj). Todas as decisões (turno, validação, placar) ficam aqui,
 * no servidor — o navegador nunca é confiável.
 */
const crypto = require('crypto');
const { createGame, applyMove } = require('./game');

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sem 0/O/1/I
const other = (s) => (s === 'X' ? 'O' : 'X');

class RoomManager {
  /** graceMs: tempo que a sala espera um jogador desconectado voltar. */
  constructor({ graceMs = 60000, maxRooms = 1000 } = {}) {
    this.graceMs = graceMs;
    this.maxRooms = maxRooms;
    this.rooms = new Map();
  }

  // ---------- helpers ----------
  _newCode() {
    for (;;) {
      let code = '';
      for (let i = 0; i < 5; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
      if (!this.rooms.has(code)) return code;
    }
  }

  _err(conn, code, message) {
    conn.send({ type: 'error', code, message });
  }

  _view(room, symbol) {
    const opp = room.seats[other(symbol)];
    const g = room.game;
    return {
      type: 'state',
      code: room.code,
      you: symbol,
      phase: !room.seats.O ? 'waiting' : g.status, // waiting | playing | won | draw
      game: {
        cells: g.cells, boardWinners: g.boardWinners, turn: g.turn, nextBoard: g.nextBoard,
        winner: g.winner, winLine: g.winLine, lastMove: g.lastMove,
      },
      scores: room.scores,
      opponentPresent: !!opp,
      opponentConnected: !!(opp && opp.conn),
      rematch: { you: room.rematch[symbol], opponent: room.rematch[other(symbol)] },
    };
  }

  _broadcast(room) {
    for (const s of ['X', 'O']) {
      const seat = room.seats[s];
      if (seat && seat.conn) seat.conn.send(this._view(room, s));
    }
  }

  _attach(conn, room, symbol) {
    const seat = room.seats[symbol];
    clearTimeout(seat.timer);
    seat.timer = null;
    seat.conn = conn;
    conn.session = { room, symbol };
  }

  _closeRoom(room, reason, except = null) {
    for (const s of ['X', 'O']) {
      const seat = room.seats[s];
      if (!seat) continue;
      clearTimeout(seat.timer);
      if (seat.conn && seat.conn !== except) seat.conn.send({ type: 'closed', reason });
      if (seat.conn) seat.conn.session = null;
    }
    this.rooms.delete(room.code);
  }

  // ---------- ações ----------
  create(conn) {
    if (conn.session) return this._err(conn, 'already_in_room', 'Você já está em uma sala.');
    if (this.rooms.size >= this.maxRooms) return this._err(conn, 'server_full', 'Servidor lotado. Tente mais tarde.');
    const room = {
      code: this._newCode(),
      seats: { X: { token: crypto.randomBytes(16).toString('hex'), conn: null, timer: null }, O: null },
      game: createGame('X'),
      scores: { X: 0, O: 0, D: 0 },
      starter: 'X',
      rematch: { X: false, O: false },
    };
    this.rooms.set(room.code, room);
    this._attach(conn, room, 'X');
    conn.send({ type: 'joined', code: room.code, token: room.seats.X.token, you: 'X' });
    this._broadcast(room);
  }

  join(conn, code) {
    if (conn.session) return this._err(conn, 'already_in_room', 'Você já está em uma sala.');
    const room = this.rooms.get(String(code || '').trim().toUpperCase());
    if (!room) return this._err(conn, 'room_not_found', 'Sala não encontrada. Confira o código.');
    if (room.seats.O) return this._err(conn, 'room_full', 'Essa sala já tem dois jogadores.');
    room.seats.O = { token: crypto.randomBytes(16).toString('hex'), conn: null, timer: null };
    this._attach(conn, room, 'O');
    conn.send({ type: 'joined', code: room.code, token: room.seats.O.token, you: 'O' });
    this._broadcast(room);
  }

  /** Volta para o mesmo assento usando o token (recarregou a página / caiu a rede). */
  rejoin(conn, code, token) {
    if (conn.session) return this._err(conn, 'already_in_room', 'Você já está em uma sala.');
    const room = this.rooms.get(String(code || '').trim().toUpperCase());
    const symbol = room && ['X', 'O'].find((s) => room.seats[s] && room.seats[s].token === token);
    if (!symbol) return this._err(conn, 'room_not_found', 'Sala encerrada ou inexistente.');
    const old = room.seats[symbol].conn;
    if (old && old !== conn) old.session = null; // conexão antiga (zumbi) é descartada
    this._attach(conn, room, symbol);
    conn.send({ type: 'joined', code: room.code, token, you: symbol });
    this._maybeStartRematch(room);
    this._broadcast(room);
  }

  move(conn, b, c) {
    const s = conn.session;
    if (!s) return this._err(conn, 'no_room', 'Você não está em uma sala.');
    const { room, symbol } = s;
    let error = null;
    if (!room.seats.O) error = ['waiting_opponent', 'Aguarde o segundo jogador entrar.'];
    else if (!room.seats.X.conn || !room.seats.O.conn) {
      error = ['opponent_disconnected', 'O adversário está desconectado. Aguarde ele voltar.'];
    }
    if (!error) {
      const r = applyMove(room.game, symbol, b, c); // validação de turno/casa/tabuleiro
      if (r.ok) {
        if (room.game.status === 'won') room.scores[room.game.winner]++;
        else if (room.game.status === 'draw') room.scores.D++;
        return this._broadcast(room);
      }
      error = [r.error, r.message];
    }
    this._err(conn, error[0], error[1]);
    conn.send(this._view(room, symbol)); // reenvia o estado real para ressincronizar o cliente
  }

  rematch(conn) {
    const s = conn.session;
    if (!s) return this._err(conn, 'no_room', 'Você não está em uma sala.');
    const { room, symbol } = s;
    if (room.game.status === 'playing') return this._err(conn, 'game_in_progress', 'A partida ainda está em andamento.');
    room.rematch[symbol] = true;
    this._maybeStartRematch(room);
    this._broadcast(room);
  }

  /** Nova partida só começa quando os dois pedem e os dois estão conectados. */
  _maybeStartRematch(room) {
    const bothHere = room.seats.X && room.seats.O && room.seats.X.conn && room.seats.O.conn;
    if (room.game.status !== 'playing' && room.rematch.X && room.rematch.O && bothHere) {
      room.starter = other(room.starter); // quem começa alterna a cada partida
      room.game = createGame(room.starter);
      room.rematch = { X: false, O: false };
    }
  }

  /** Saída voluntária: encerra a sala e avisa o outro jogador. */
  leave(conn) {
    const s = conn.session;
    if (!s) return;
    this._closeRoom(s.room, 'O outro jogador saiu da sala.', conn);
  }

  /** Conexão caiu: avisa o outro, pausa a partida e inicia a contagem de tolerância. */
  disconnect(conn) {
    const s = conn.session;
    if (!s) return;
    const { room, symbol } = s;
    const seat = room.seats[symbol];
    if (!seat || seat.conn !== conn) return; // conexão obsoleta
    seat.conn = null;
    conn.session = null;
    clearTimeout(seat.timer);
    seat.timer = setTimeout(
      () => this._closeRoom(room, 'O adversário não voltou a tempo. A sala foi encerrada.'),
      this.graceMs,
    );
    if (seat.timer.unref) seat.timer.unref();
    this._broadcast(room);
  }

  shutdown() {
    for (const room of this.rooms.values()) for (const s of ['X', 'O']) if (room.seats[s]) clearTimeout(room.seats[s].timer);
    this.rooms.clear();
  }
}

module.exports = { RoomManager };
