'use strict';

const crypto = require('crypto');
const { RoomManager } = require('./rooms');

const ROOM_TTL_SECONDS = 24 * 60 * 60;
const LOCK_KEY = 'jv2:rooms:lock';
const roomLockKey = (code) => `jv2:room:lock:${code}`;
const RELEASE_LOCK_SCRIPT =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

class MemoryRoomStore {
  constructor() {
    this.values = new Map();
    this.locks = new Map();
  }

  async get(key) {
    const value = this.values.get(key);
    return value ? JSON.parse(JSON.stringify(value)) : null;
  }

  async set(key, value) {
    this.values.set(key, JSON.parse(JSON.stringify(value)));
  }

  async delete(key) {
    this.values.delete(key);
  }

  async withLock(callback, key = LOCK_KEY) {
    const previous = this.locks.get(key) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => { release = resolve; });
    this.locks.set(key, current);
    await previous;
    try {
      return await callback();
    } finally {
      release();
      if (this.locks.get(key) === current) this.locks.delete(key);
    }
  }
}

class RedisRoomStore {
  constructor({ url = process.env.UPSTASH_REDIS_REST_URL, token = process.env.UPSTASH_REDIS_REST_TOKEN } = {}) {
    if (!url || !token) {
      throw new Error('Configure UPSTASH_REDIS_REST_URL e UPSTASH_REDIS_REST_TOKEN.');
    }
    this.url = url.replace(/\/+$/, '');
    this.token = token;
  }

  async command(...args) {
    const response = await fetch(this.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(args),
    });
    if (!response.ok) throw new Error(`Redis respondeu com HTTP ${response.status}.`);
    const result = await response.json();
    if (result.error) throw new Error(`Comando Redis falhou: ${result.error}`);
    return result.result;
  }

  async get(key) {
    const value = await this.command('GET', key);
    return value === null ? null : JSON.parse(value);
  }

  async set(key, value) {
    await this.command('SET', key, JSON.stringify(value), 'EX', String(ROOM_TTL_SECONDS));
  }

  async delete(key) {
    await this.command('DEL', key);
  }

  async withLock(callback, key = LOCK_KEY) {
    const token = crypto.randomUUID();
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const acquired = await this.command('SET', key, token, 'PX', '45000', 'NX');
      if (acquired === 'OK') {
        try {
          return await callback();
        } finally {
          await this.command('EVAL', RELEASE_LOCK_SCRIPT, '1', key, token);
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('Não foi possível obter o bloqueio temporário do Redis.');
  }
}

function roomKey(code) {
  return `jv2:room:${code}`;
}

function serializeRoom(room) {
  const seat = (value) => value && ({
    token: value.token,
    lastSeen: value.lastSeen || 0,
    name: value.name || null,
    lastReactionAt: value.lastReactionAt || 0,
    lastChatAt: value.lastChatAt || 0,
  });
  return {
    code: room.code,
    seats: { X: seat(room.seats.X), O: seat(room.seats.O) },
    game: room.game,
    scores: room.scores,
    streak: room.streak || { player: null, count: 0 },
    starter: room.starter,
    rematch: room.rematch,
    drawOffer: room.drawOffer || null,
    drawDeclined: room.drawDeclined || null,
    drawDeclinedSeq: room.drawDeclinedSeq || 0,
    reaction: room.reaction || null,
    reactionSeq: room.reactionSeq || 0,
    chat: Array.isArray(room.chat) ? room.chat : [],
    chatSeq: room.chatSeq || 0,
  };
}

function restoreRoom(saved, now, presenceMs, nowFn) {
  const manager = new RoomManager({ now: nowFn });
  const conn = { session: null, messages: [], send(message) { this.messages.push(message); } };
  const room = {
    code: saved.code,
    seats: { X: null, O: null },
    game: saved.game,
    scores: saved.scores,
    streak: saved.streak || { player: null, count: 0 },
    starter: saved.starter,
    rematch: saved.rematch,
    drawOffer: saved.drawOffer || null,
    drawDeclined: saved.drawDeclined || null,
    drawDeclinedSeq: saved.drawDeclinedSeq || 0,
    reaction: saved.reaction || null,
    reactionSeq: saved.reactionSeq || 0,
    chat: Array.isArray(saved.chat) ? saved.chat : [],
    chatSeq: saved.chatSeq || 0,
  };

  for (const symbol of ['X', 'O']) {
    const savedSeat = saved.seats[symbol];
    if (!savedSeat) continue;
    const seat = {
      token: savedSeat.token,
      lastSeen: savedSeat.lastSeen,
      name: savedSeat.name || null,
      lastReactionAt: savedSeat.lastReactionAt || 0,
      lastChatAt: savedSeat.lastChatAt || 0,
      conn: null,
      timer: null,
    };
    if (now - seat.lastSeen <= presenceMs) seat.conn = { send() {} };
    room.seats[symbol] = seat;
  }
  manager.rooms.set(room.code, room);
  return { manager, room, conn };
}

function errorMessage(code, message) {
  return { type: 'error', code, message };
}

function createGameApi({ store, presenceMs = 10000, graceMs = 60000, now = Date.now } = {}) {
  if (!store) throw new Error('É necessário configurar um armazenamento de salas.');
  const touchIntervalMs = Math.floor(presenceMs * 0.45);

  async function handle(method, url, body = {}) {
    if (method !== 'GET' && method !== 'POST') {
      return { status: 405, messages: [errorMessage('method_not_allowed', 'Método não permitido.')] };
    }
    if (method === 'POST' && (!body || typeof body !== 'object' || Array.isArray(body))) {
      return { status: 400, messages: [errorMessage('bad_message', 'Mensagem inválida.')] };
    }
    const action = method === 'GET' ? 'state' : body.type;
    const code = String(method === 'GET' ? url.searchParams.get('code') || '' : body.code || '').trim().toUpperCase();
    const token = method === 'GET' ? url.searchParams.get('token') : body.token;
    if (!['create', 'join', 'rejoin', 'move', 'rematch', 'leave', 'state', 'resign', 'offer_draw', 'accept_draw', 'decline_draw', 'react', 'chat'].includes(action)) {
      return { status: 400, messages: [errorMessage('unknown_type', 'Comando desconhecido.')] };
    }

    // Caminho rápido somente leitura para polling: evita lock e escrita no Redis
    // quando o lastSeen do jogador ainda está recente e a sala não expirou.
    if (action === 'state') {
      const timestamp = now();
      const saved = code && await store.get(roomKey(code));
      if (!saved) {
        return { status: 200, messages: [errorMessage('room_not_found', 'Sala não encontrada. Confira o código.')] };
      }
      const symbol = ['X', 'O'].find((s) => saved.seats[s] && saved.seats[s].token === token);
      if (!symbol) {
        return { status: 200, messages: [errorMessage('room_not_found', 'Sala encerrada ou inexistente.')] };
      }
      const staleSeat = ['X', 'O'].some((s) => saved.seats[s] && timestamp - saved.seats[s].lastSeen > graceMs);
      const needsTouch = timestamp - (saved.seats[symbol].lastSeen || 0) >= touchIntervalMs;
      if (!staleSeat && !needsTouch) {
        const { manager, room } = restoreRoom(saved, timestamp, presenceMs, now);
        return { status: 200, messages: [manager._view(room, symbol)] };
      }
    }

    const lockKey = action === 'create' ? LOCK_KEY : roomLockKey(code);
    return store.withLock(async () => {
      const timestamp = now();
      const conn = { session: null, messages: [], send(message) { this.messages.push(message); } };
      let manager;
      let room;

      if (action === 'create') {
        for (let attempt = 0; attempt < 10; attempt++) {
          conn.session = null;
          conn.messages.length = 0;
          manager = new RoomManager({ now });
          manager.create(conn, body.name);
          room = [...manager.rooms.values()][0];
          if (!await store.get(roomKey(room.code))) break;
          room = null;
        }
        if (!room) throw new Error('Não foi possível gerar um código de sala disponível.');
        room.seats.X.lastSeen = timestamp;
        await store.set(roomKey(room.code), serializeRoom(room));
        return { status: 200, messages: conn.messages };
      }

      const saved = code && await store.get(roomKey(code));
      if (!saved) {
        return { status: 200, messages: [errorMessage('room_not_found', 'Sala não encontrada. Confira o código.')] };
      }

      const symbol = ['X', 'O'].find((s) => saved.seats[s] && saved.seats[s].token === token);
      if (action === 'join' && symbol) {
        return { status: 200, messages: [errorMessage('already_in_room', 'Você já está nesta sala.')] };
      }
      if (action !== 'join' && !symbol) {
        return { status: 200, messages: [errorMessage('room_not_found', 'Sala encerrada ou inexistente.')] };
      }

      const staleSeat = ['X', 'O'].some((s) => saved.seats[s] && timestamp - saved.seats[s].lastSeen > graceMs);
      if (staleSeat) {
        await store.delete(roomKey(code));
        return {
          status: 200,
          messages: [errorMessage('room_not_found', 'A sala expirou porque um jogador não voltou a tempo.')],
        };
      }

      ({ manager, room } = restoreRoom(saved, timestamp, presenceMs, now));
      if (action === 'join') {
        manager.join(conn, code, body.name);
        if (conn.session) conn.session.room.seats[conn.session.symbol].lastSeen = timestamp;
      } else {
        const seat = room.seats[symbol];
        if (action === 'rejoin') {
          manager.rejoin(conn, code, token);
          if (conn.session) conn.session.room.seats[symbol].lastSeen = timestamp;
        } else {
          seat.lastSeen = timestamp;
          seat.conn = conn;
          conn.session = { room, symbol };
          if (action === 'state') {
            conn.send(manager._view(room, symbol));
          } else if (action === 'move') {
            manager.move(conn, body.b, body.c);
          } else if (action === 'rematch') {
            manager.rematch(conn);
          } else if (action === 'resign') {
            manager.resign(conn);
          } else if (action === 'offer_draw') {
            manager.offerDraw(conn);
          } else if (action === 'accept_draw') {
            manager.acceptDraw(conn);
          } else if (action === 'decline_draw') {
            manager.declineDraw(conn);
          } else if (action === 'react') {
            manager.react(conn, body.emoji);
          } else if (action === 'chat') {
            manager.chat(conn, body.text);
          } else if (action === 'leave') {
            manager.leave(conn);
          }
        }
      }

      const updatedRoom = manager.rooms.get(code);
      if (updatedRoom) await store.set(roomKey(code), serializeRoom(updatedRoom));
      else await store.delete(roomKey(code));
      return { status: 200, messages: conn.messages };
    }, lockKey);
  }

  return { handle };
}

async function readJsonBody(req, maxBytes = 4096) {
  if (req.body !== undefined) {
    if (typeof req.body !== 'string') return req.body;
    try {
      return JSON.parse(req.body);
    } catch {
      throw Object.assign(new Error('JSON inválido.'), { status: 400 });
    }
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > maxBytes) throw Object.assign(new Error('Corpo da requisição muito grande.'), { status: 413 });
    chunks.push(chunk);
  }
  if (length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('JSON inválido.'), { status: 400 });
  }
}

async function handleApiRequest(req, res, api) {
  try {
    const url = new URL(req.url, 'http://localhost');
    const body = req.method === 'POST' ? await readJsonBody(req) : {};
    const result = await api.handle(req.method, url, body);
    res.writeHead(result.status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(JSON.stringify({ messages: result.messages }));
  } catch (error) {
    const status = error.status || 500;
    if (status >= 500) console.error('Erro na API do jogo:', error);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(JSON.stringify({ messages: [errorMessage('server_error', status >= 500 ? 'Erro no servidor. Tente novamente.' : error.message)] }));
  }
}

module.exports = { createGameApi, MemoryRoomStore, RedisRoomStore, handleApiRequest };
