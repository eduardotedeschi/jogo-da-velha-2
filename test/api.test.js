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

test('API valida apelidos, desistência, streak, reações com rate limit e proposta de empate', async () => {
  let timestamp = 10000;
  const { post, state } = setup({ now: () => timestamp });

  // 17. Apelidos sanitizados (remove tags HTML, mantém acentos, limita a 16 chars)
  const created = await post({ type: 'create', name: '  <b>Nê</b>   Silva Muito Longo  ' });
  const x = message(created, 'joined');
  const joined = await post({ type: 'join', code: x.code, name: '<script>Duozis</script>' });
  const o = message(joined, 'joined');
  const st0 = message(joined, 'state');
  assert.strictEqual(st0.names.X, 'bNêb Silva Muito');
  assert.strictEqual(st0.names.O, 'scriptDuozisscri');

  // 20. Reações rápidas com rate limit
  const r1 = await post({ type: 'react', code: x.code, token: x.token, emoji: '🔥' });
  const stR1 = message(r1, 'state');
  assert.strictEqual(stR1.reaction.id, 1);
  assert.strictEqual(stR1.reaction.from, 'X');
  assert.strictEqual(stR1.reaction.emoji, '🔥');
  assert.strictEqual(stR1.reaction.at, 10000);

  const rTooFast = await post({ type: 'react', code: x.code, token: x.token, emoji: '👏' });
  assert.strictEqual(message(rTooFast, 'error').code, 'reaction_rate_limit');

  const rInvalid = await post({ type: 'react', code: x.code, token: o.token, emoji: '💀' });
  assert.strictEqual(message(rInvalid, 'error').code, 'invalid_reaction');

  timestamp += 2000;
  const r2 = await post({ type: 'react', code: x.code, token: x.token, emoji: 'GG' });
  assert.strictEqual(message(r2, 'state').reaction.id, 2);
  assert.strictEqual(message(r2, 'state').reaction.emoji, 'GG');

  // 18 & 19. Desistência encerra partida, dá vitória ao adversário e incrementa streak
  const resigned1 = await post({ type: 'resign', code: x.code, token: x.token });
  const stRes1 = message(resigned1, 'state');
  assert.strictEqual(stRes1.phase, 'won');
  assert.strictEqual(stRes1.game.winner, 'O');
  assert.strictEqual(stRes1.game.endReason, 'resign');
  assert.deepStrictEqual(stRes1.scores, { X: 0, O: 1, D: 0 });
  assert.deepStrictEqual(stRes1.streak, { player: 'O', count: 1 });

  // Revanche + segunda desistência de X -> streak de O sobe para 2
  await post({ type: 'rematch', code: x.code, token: x.token });
  await post({ type: 'rematch', code: x.code, token: o.token });
  const resigned2 = await post({ type: 'resign', code: x.code, token: x.token });
  assert.deepStrictEqual(message(resigned2, 'state').streak, { player: 'O', count: 2 });

  // 21. Nova partida -> propor empate, recusar, propor novamente e aceitar (zera streak)
  await post({ type: 'rematch', code: x.code, token: x.token });
  await post({ type: 'rematch', code: x.code, token: o.token });

  const offered = await post({ type: 'offer_draw', code: x.code, token: x.token });
  assert.strictEqual(message(offered, 'state').drawOffer.you, true);
  assert.strictEqual(message(await state(x.code, o.token), 'state').drawOffer.opponent, true);

  // Quem propôs não pode aceitar a própria proposta
  const selfAccept = await post({ type: 'accept_draw', code: x.code, token: x.token });
  assert.strictEqual(message(selfAccept, 'error').code, 'no_draw_offer');

  // Adversário recusa -> registra drawDeclined para avisar quem propôs
  const declined = await post({ type: 'decline_draw', code: x.code, token: o.token });
  const stDeclined = message(declined, 'state');
  assert.strictEqual(stDeclined.drawOffer.by, null);
  assert.strictEqual(stDeclined.drawDeclined.id, 1);
  assert.strictEqual(stDeclined.drawDeclined.by, 'O');

  // Adversário propõe e X aceita -> empate por acordo e streak zerado
  await post({ type: 'offer_draw', code: x.code, token: o.token });
  const accepted = await post({ type: 'accept_draw', code: x.code, token: x.token });
  const stDraw = message(accepted, 'state');
  assert.strictEqual(stDraw.phase, 'draw');
  assert.strictEqual(stDraw.game.endReason, 'agreed_draw');
  assert.deepStrictEqual(stDraw.scores, { X: 0, O: 2, D: 1 });
  assert.deepStrictEqual(stDraw.streak, { player: null, count: 0 });
});

test('polling recente usa caminho somente leitura sem lock nem escrita no armazenamento', async () => {
  let timestamp = 1000;
  let locks = 0, writes = 0, reads = 0;
  const base = new MemoryRoomStore();
  const instrumentedStore = {
    async get(key) { reads++; return base.get(key); },
    async set(key, value) { writes++; return base.set(key, value); },
    async delete(key) { return base.delete(key); },
    async withLock(cb, key) { locks++; return base.withLock(cb, key); },
  };
  const { post, state } = setup({ store: instrumentedStore, now: () => timestamp, presenceMs: 10000 });
  const x = message(await post({ type: 'create' }), 'joined');
  await post({ type: 'join', code: x.code });

  locks = 0; writes = 0; reads = 0;
  timestamp += 1200; // dentro da janela de 4500ms -> somente 1 leitura
  const st1 = message(await state(x.code, x.token), 'state');
  assert.strictEqual(st1.phase, 'playing');
  assert.strictEqual(reads, 1);
  assert.strictEqual(locks, 0);
  assert.strictEqual(writes, 0);

  timestamp += 4000; // 5200ms desde o último toque -> atualiza lastSeen com lock
  const st2 = message(await state(x.code, x.token), 'state');
  assert.strictEqual(st2.phase, 'playing');
  assert.strictEqual(locks, 1);
  assert.strictEqual(writes, 1);
});

test('chat valida mensagem vazia, aplica rate limit e compartilha mensagens na sala', async () => {
  let timestamp = 20000;
  const { post, state } = setup({ now: () => timestamp });
  const x = message(await post({ type: 'create', name: 'Ana' }), 'joined');
  const o = message(await post({ type: 'join', code: x.code, name: 'Bia' }), 'joined');

  const empty = await post({ type: 'chat', code: x.code, token: x.token, text: '   ' });
  assert.strictEqual(message(empty, 'error').code, 'empty_chat');

  const sent1 = await post({ type: 'chat', code: x.code, token: x.token, text: 'Boa sorte!\nVamos lá' });
  const st1 = message(sent1, 'state');
  assert.strictEqual(st1.chat.length, 1);
  assert.strictEqual(st1.chat[0].from, 'X');
  assert.strictEqual(st1.chat[0].text, 'Boa sorte! Vamos lá');

  const tooFast = await post({ type: 'chat', code: x.code, token: x.token, text: 'spam' });
  assert.strictEqual(message(tooFast, 'error').code, 'chat_rate_limit');

  timestamp += 1000;
  await post({ type: 'chat', code: x.code, token: o.token, text: 'Valeu!' });
  const stForX = message(await state(x.code, x.token), 'state');
  assert.strictEqual(stForX.chat.length, 2);
  assert.strictEqual(stForX.chat[1].from, 'O');
  assert.strictEqual(stForX.chat[1].text, 'Valeu!');
});
