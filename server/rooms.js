'use strict';
/**
 * Salas e sessões. Não conhece WebSocket: trabalha com objetos "conn" que
 * possuem send(obj). Todas as decisões (turno, validação, placar) ficam aqui,
 * no servidor — o navegador nunca é confiável.
 */
const crypto = require('crypto');
const { createGame, applyMove } = require('./game');

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sem 0/O/1/I
const REACTIONS = ['👏', '😱', '🤔', '🔥', '😅', 'GG'];
const MAX_NAME_LENGTH = 16;
const MAX_CHAT_LENGTH = 200;
const MAX_CHAT_MESSAGES = 40;
const other = (s) => (s === 'X' ? 'O' : 'X');

/** Valida e higieniza um apelido: mantém apenas letras, números, espaço e _-. (até 16 chars). */
function sanitizeName(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .normalize('NFC')
    .replace(/[^\p{L}\p{N} _.\-]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NAME_LENGTH)
    .trim();
  return cleaned || null;
}

/** Valida e higieniza mensagem de chat: remove caracteres de controle e limita tamanho. */
function sanitizeChat(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/[\x00-\x1F\x7F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_CHAT_LENGTH)
    .trim();
  return cleaned || null;
}

class RoomManager {
  /** graceMs: tempo que a sala espera um jogador desconectado voltar. */
  constructor({ graceMs = 60000, maxRooms = 1000, reactionCooldownMs = 1500, chatCooldownMs = 800, now = Date.now } = {}) {
    this.graceMs = graceMs;
    this.maxRooms = maxRooms;
    this.reactionCooldownMs = reactionCooldownMs;
    this.chatCooldownMs = chatCooldownMs;
    this.now = now;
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

  _recordResult(room, winner) {
    if (winner === 'X' || winner === 'O') {
      room.scores[winner]++;
      if (room.streak.player === winner) room.streak.count++;
      else room.streak = { player: winner, count: 1 };
    } else {
      room.scores.D++;
      room.streak = { player: null, count: 0 };
    }
  }

  _view(room, symbol) {
    const oppSymbol = other(symbol);
    const opp = room.seats[oppSymbol];
    const g = room.game;
    return {
      type: 'state',
      code: room.code,
      you: symbol,
      phase: !room.seats.O ? 'waiting' : g.status, // waiting | playing | won | draw
      game: {
        cells: g.cells, boardWinners: g.boardWinners, turn: g.turn, nextBoard: g.nextBoard,
        winner: g.winner, winLine: g.winLine, lastMove: g.lastMove, endReason: g.endReason || null,
      },
      scores: room.scores,
      streak: room.streak,
      names: {
        X: room.seats.X ? room.seats.X.name : null,
        O: room.seats.O ? room.seats.O.name : null,
      },
      drawOffer: {
        by: room.drawOffer,
        you: room.drawOffer === symbol,
        opponent: room.drawOffer === oppSymbol,
      },
      drawDeclined: room.drawDeclined || null,
      reaction: room.reaction,
      chat: room.chat || [],
      opponentPresent: !!opp,
      opponentConnected: !!(opp && opp.conn),
      rematch: { you: room.rematch[symbol], opponent: room.rematch[oppSymbol] },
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
  create(conn, name) {
    if (conn.session) return this._err(conn, 'already_in_room', 'Você já está em uma sala.');
    if (this.rooms.size >= this.maxRooms) return this._err(conn, 'server_full', 'Servidor lotado. Tente mais tarde.');
    const room = {
      code: this._newCode(),
      seats: {
        X: { token: crypto.randomBytes(16).toString('hex'), name: sanitizeName(name), lastReactionAt: 0, lastChatAt: 0, conn: null, timer: null },
        O: null,
      },
      game: createGame('X'),
      scores: { X: 0, O: 0, D: 0 },
      streak: { player: null, count: 0 },
      starter: 'X',
      rematch: { X: false, O: false },
      drawOffer: null,
      drawDeclined: null,
      drawDeclinedSeq: 0,
      reaction: null,
      reactionSeq: 0,
      chat: [],
      chatSeq: 0,
    };
    this.rooms.set(room.code, room);
    this._attach(conn, room, 'X');
    conn.send({ type: 'joined', code: room.code, token: room.seats.X.token, you: 'X' });
    this._broadcast(room);
  }

  join(conn, code, name) {
    if (conn.session) return this._err(conn, 'already_in_room', 'Você já está em uma sala.');
    const room = this.rooms.get(String(code || '').trim().toUpperCase());
    if (!room) return this._err(conn, 'room_not_found', 'Sala não encontrada. Confira o código.');
    if (room.seats.O) return this._err(conn, 'room_full', 'Essa sala já tem dois jogadores.');
    room.seats.O = {
      token: crypto.randomBytes(16).toString('hex'),
      name: sanitizeName(name),
      lastReactionAt: 0,
      lastChatAt: 0,
      conn: null,
      timer: null,
    };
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
        room.drawOffer = null;
        if (room.game.status === 'won') this._recordResult(room, room.game.winner);
        else if (room.game.status === 'draw') this._recordResult(room, null);
        return this._broadcast(room);
      }
      error = [r.error, r.message];
    }
    this._err(conn, error[0], error[1]);
    conn.send(this._view(room, symbol)); // reenvia o estado real para ressincronizar o cliente
  }

  /** Desistir da partida em andamento: concede vitória ao adversário. */
  resign(conn) {
    const s = conn.session;
    if (!s) return this._err(conn, 'no_room', 'Você não está em uma sala.');
    const { room, symbol } = s;
    if (!room.seats.O) return this._err(conn, 'waiting_opponent', 'Aguarde o segundo jogador entrar.');
    if (room.game.status !== 'playing') return this._err(conn, 'game_over', 'A partida já terminou.');
    const winner = other(symbol);
    room.game.status = 'won';
    room.game.winner = winner;
    room.game.winLine = null;
    room.game.nextBoard = null;
    room.game.endReason = 'resign';
    room.drawOffer = null;
    this._recordResult(room, winner);
    this._broadcast(room);
  }

  /** Propõe empate ao adversário (se o adversário já propôs, aceita automaticamente). */
  offerDraw(conn) {
    const s = conn.session;
    if (!s) return this._err(conn, 'no_room', 'Você não está em uma sala.');
    const { room, symbol } = s;
    if (!room.seats.O) return this._err(conn, 'waiting_opponent', 'Aguarde o segundo jogador entrar.');
    if (room.game.status !== 'playing') return this._err(conn, 'game_over', 'A partida já terminou.');
    if (!room.seats.X.conn || !room.seats.O.conn) {
      return this._err(conn, 'opponent_disconnected', 'O adversário está desconectado.');
    }
    if (room.drawOffer === symbol) return this._err(conn, 'draw_already_offered', 'Você já propôs empate.');
    if (room.drawOffer === other(symbol)) return this.acceptDraw(conn);
    room.drawOffer = symbol;
    this._broadcast(room);
  }

  /** Aceita proposta de empate feita pelo adversário. */
  acceptDraw(conn) {
    const s = conn.session;
    if (!s) return this._err(conn, 'no_room', 'Você não está em uma sala.');
    const { room, symbol } = s;
    if (room.game.status !== 'playing') return this._err(conn, 'game_over', 'A partida já terminou.');
    if (room.drawOffer !== other(symbol)) return this._err(conn, 'no_draw_offer', 'Não há proposta de empate pendente.');
    room.game.status = 'draw';
    room.game.winner = null;
    room.game.winLine = null;
    room.game.nextBoard = null;
    room.game.endReason = 'agreed_draw';
    room.drawOffer = null;
    this._recordResult(room, null);
    this._broadcast(room);
  }

  /** Recusa proposta de empate feita pelo adversário. */
  declineDraw(conn) {
    const s = conn.session;
    if (!s) return this._err(conn, 'no_room', 'Você não está em uma sala.');
    const { room, symbol } = s;
    if (room.drawOffer !== other(symbol)) return this._err(conn, 'no_draw_offer', 'Não há proposta de empate pendente.');
    room.drawOffer = null;
    room.drawDeclinedSeq = (room.drawDeclinedSeq || 0) + 1;
    room.drawDeclined = { id: room.drawDeclinedSeq, by: symbol, at: this.now() };
    this._broadcast(room);
  }

  /** Envia mensagem de texto no chat da sala (com sanitização e limite de frequência). */
  chat(conn, rawText) {
    const s = conn.session;
    if (!s) return this._err(conn, 'no_room', 'Você não está em uma sala.');
    const { room, symbol } = s;
    const text = sanitizeChat(rawText);
    if (!text) return this._err(conn, 'empty_chat', 'Digite uma mensagem antes de enviar.');
    const seat = room.seats[symbol];
    const ts = this.now();
    if (ts - (seat.lastChatAt || 0) < this.chatCooldownMs) {
      return this._err(conn, 'chat_rate_limit', 'Aguarde um instante antes de enviar outra mensagem.');
    }
    seat.lastChatAt = ts;
    room.chatSeq = (room.chatSeq || 0) + 1;
    if (!Array.isArray(room.chat)) room.chat = [];
    room.chat.push({ id: room.chatSeq, from: symbol, text, at: ts });
    if (room.chat.length > MAX_CHAT_MESSAGES) {
      room.chat = room.chat.slice(-MAX_CHAT_MESSAGES);
    }
    this._broadcast(room);
  }

  /** Envia uma reação rápida com limite de frequência por jogador. */
  react(conn, emoji) {
    const s = conn.session;
    if (!s) return this._err(conn, 'no_room', 'Você não está em uma sala.');
    const { room, symbol } = s;
    if (!REACTIONS.includes(emoji)) return this._err(conn, 'invalid_reaction', 'Reação inválida.');
    const seat = room.seats[symbol];
    const ts = this.now();
    if (ts - (seat.lastReactionAt || 0) < this.reactionCooldownMs) {
      return this._err(conn, 'reaction_rate_limit', 'Aguarde um instante antes de reagir novamente.');
    }
    seat.lastReactionAt = ts;
    room.reactionSeq = (room.reactionSeq || 0) + 1;
    room.reaction = { id: room.reactionSeq, from: symbol, emoji, at: ts };
    this._broadcast(room);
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
      room.drawOffer = null;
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

module.exports = { RoomManager, sanitizeName, sanitizeChat, REACTIONS };
