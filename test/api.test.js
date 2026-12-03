'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createGameApi, MemoryRoomStore, RedisRoomStore } = require('../server/game-api');

function setup(options = {}) {
  const store = options.store || new MemoryRoomStore();
  const api = createGameApi({ store, ...options });
  const post = (body) => api.handle('POST', new URL('http://localhost/api/game'), body);
  const state = (code, token) => api.handle(
    'GET',
    new URL(`http://localhost/api/game?code=${encodeURIComponent(code)}&token=${encodeURIComponent(token)}`),
  );
  return { api, store, post, state };
}

function message(result, type) {
  return result.messages.find((item) => item.type === type);
}

test('API cria e une dois jogadores, valida jogadas e compartilha o estado', async () => {
  const { post, state } = setup();
  const created = await post({ type: 'create' });
  const joinedX = message(created, 'joined');
  assert.ok(joinedX);
  assert.strictEqual(message(created, 'state').phase, 'waiting');

  const duplicateSeat = await post({ type: 'join', code: joinedX.code, token: joinedX.token });
  assert.strictEqual(message(duplicateSeat, 'error').code, 'already_in_room');

  const joined = await post({ type: 'join', code: joinedX.code.toLowerCase() });
  const joinedO = message(joined, 'joined');
  assert.ok(joinedO);
  assert.notStrictEqual(joinedX.token, joinedO.token);
  assert.strictEqual(message(joined, 'state').phase, 'playing');

  const invalid = await post({ type: 'move', code: joinedX.code, token: joinedO.token, b: 4, c: 4 });
  assert.strictEqual(message(invalid, 'error').code, 'not_your_turn');
  await post({ type: 'move', code: joinedX.code, token: joinedX.token, b: 4, c: 7 });

  const forced = message(await state(joinedX.code, joinedO.token), 'state');
  assert.strictEqual(forced.game.nextBoard, 7);
  assert.strictEqual(forced.opponentConnected, true);

  await post({ type: 'move', code: joinedX.code, token: joinedO.token, b: 7, c: 2 });
  const updated = message(await state(joinedX.code, joinedX.token), 'state');
  assert.strictEqual(updated.game.cells[4][7], 'X');
  assert.strictEqual(updated.game.cells[7][2], 'O');

  await post({ type: 'leave', code: joinedX.code, token: joinedO.token });
  assert.strictEqual(message(await state(joinedX.code, joinedX.token), 'error').code, 'room_not_found');
});

test('API serializa entradas simultâneas e rejeita o terceiro jogador', async () => {
  const { post } = setup();
  const created = message(await post({ type: 'create' }), 'joined');
  const attempts = await Promise.all([
    post({ type: 'join', code: created.code }),
    post({ type: 'join', code: created.code }),
  ]);
  assert.strictEqual(attempts.filter((result) => message(result, 'joined')).length, 1);
  assert.strictEqual(attempts.filter((result) => message(result, 'error')?.code === 'room_full').length, 1);
});

test('API identifica desconexão, permite reconexão e expira sala após a tolerância', async () => {
  let timestamp = 1000;
  const { post, state } = setup({ now: () => timestamp, presenceMs: 5000, graceMs: 60000 });
  const x = message(await post({ type: 'create' }), 'joined');
  const o = message(await post({ type: 'join', code: x.code }), 'joined');

  timestamp += 6000;
  const paused = message(await state(x.code, x.token), 'state');
  assert.strictEqual(paused.opponentConnected, false);
  const rejected = await post({ type: 'move', code: x.code, token: x.token, b: 0, c: 0 });
  assert.strictEqual(message(rejected, 'error').code, 'opponent_disconnected');

  const returned = await post({ type: 'rejoin', code: o.code, token: o.token });
  assert.strictEqual(message(returned, 'joined').you, 'O');
  assert.strictEqual(message(await state(x.code, x.token), 'state').opponentConnected, true);

  timestamp += 60001;
  assert.strictEqual(message(await state(x.code, x.token), 'error').code, 'room_not_found');
});

test('adaptador Redis usa os comandos REST esperados para sala e bloqueio', async () => {
  const previousFetch = global.fetch;
  const values = new Map();
  global.fetch = async (_url, options) => {
    const [command, ...args] = JSON.parse(options.body);
    let result;
    if (command === 'SET') {
      const key = args[0], value = args[1];
      if (args.includes('NX') && values.has(key)) result = null;
      else { values.set(key, value); result = 'OK'; }
    } else if (command === 'GET') {
      result = values.get(args[0]) || null;
    } else if (command === 'DEL') {
      result = values.delete(args[0]) ? 1 : 0;
    } else if (command === 'EVAL') {
      const key = args[2], token = args[3];
      result = values.get(key) === token && values.delete(key) ? 1 : 0;
    } else {
      throw new Error(`Comando inesperado: ${command}`);
    }
    return new Response(JSON.stringify({ result }), { status: 200 });
  };

  try {
    const { post } = setup({
      store: new RedisRoomStore({ url: 'https://redis.example.test', token: 'test-token' }),
    });
    const created = message(await post({ type: 'create' }), 'joined');
    assert.ok(created.code);
    assert.ok([...values.keys()].some((key) => key.startsWith('jv2:room:')));
    assert.strictEqual(values.has('jv2:rooms:lock'), false);
  } finally {
    global.fetch = previousFetch;
  }
});
