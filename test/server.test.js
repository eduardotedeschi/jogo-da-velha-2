'use strict';
/* Testes de integração: servidor real + clientes WebSocket reais. */
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const WebSocket = require('ws');
const { createAppServer } = require('../server');
const { createGame, applyMove } = require('../server/game');

let app, port;
test.before(async () => {
  app = createAppServer({ graceMs: 400, heartbeatMs: 60000, maxMsgPerSec: 1000 });
  await new Promise((r) => app.server.listen(0, r));
  port = app.server.address().port;
});
test.after(() => { for (const c of app.wss.clients) c.terminate(); app.server.close(); });

/** Cliente de teste com fila de mensagens e espera por condição. */
async function client() {
  const ws = new WebSocket(`ws://localhost:${port}/ws`);
  const c = { ws, msgs: [], last: null, state: null };
  ws.on('message', (d) => { const m = JSON.parse(d); c.msgs.push(m); c.last = m; if (m.type === 'state') c.state = m; });
  await new Promise((r) => ws.on('open', r));
  c.send = (o) => ws.send(typeof o === 'string' ? o : JSON.stringify(o));
  c.wait = async (fn, ms = 1500) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { const m = c.msgs.find(fn); if (m) return m; await new Promise((r) => setTimeout(r, 10)); }
    throw new Error('timeout esperando mensagem; recebidas: ' + JSON.stringify(c.msgs.map((m) => m.type + (m.code ? ':' + m.code : ''))));
  };
  c.clear = () => { c.msgs = []; };
  return c;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Cria sala com dois jogadores. */
async function pair() {
  const a = await client(), b = await client();
  a.send({ type: 'create' });
  const joined = await a.wait((m) => m.type === 'joined');
  b.send({ type: 'join', code: joined.code.toLowerCase() }); // código é case-insensitive
  const jb = await b.wait((m) => m.type === 'joined');
  await a.wait((m) => m.type === 'state' && m.phase === 'playing');
  return { a, b, code: joined.code, ja: joined, jb };
}

test('criar e entrar: papéis X/O, código com 5 caracteres, estados consistentes', async () => {
  const { a, b, code, ja, jb } = await pair();
  assert.match(code, /^[A-HJ-NP-Z2-9]{5}$/);
  assert.strictEqual(ja.you, 'X'); assert.strictEqual(jb.you, 'O');
  assert.notStrictEqual(ja.token, jb.token);
  assert.strictEqual(a.state.phase, 'playing');
  assert.strictEqual(a.state.opponentConnected, true);
  a.ws.close(); b.ws.close();
});

test('sala inexistente, sala cheia e comandos inválidos não derrubam o servidor', async () => {
  const x = await client();
  x.send({ type: 'join', code: 'ZZZZZ' });
  assert.strictEqual((await x.wait((m) => m.type === 'error')).code, 'room_not_found');
  const { a, b, code } = await pair();
  const c = await client();
  c.send({ type: 'join', code });
  assert.strictEqual((await c.wait((m) => m.type === 'error')).code, 'room_full');
  x.send('isto não é json');
  await x.wait((m) => m.code === 'bad_json');
  x.send('null'); x.send('[]'); x.send({ type: 'xyz' }); x.send({ type: 'move', b: 0, c: 0 });
  await x.wait((m) => m.code === 'unknown_type');
  await x.wait((m) => m.code === 'no_room');
  x.send({ type: 'rejoin', code, token: 'errado' });
  await x.wait((m) => m.code === 'room_not_found');
  x.send('x'.repeat(5000)); // acima do limite de payload: conexão é encerrada
  await new Promise((r) => x.ws.on('close', r));
  const y = await client(); y.send({ type: 'create' }); await y.wait((m) => m.type === 'joined'); // servidor segue vivo
  for (const w of [a, b, c, y]) w.ws.close();
});

test('servidor rejeita: fora de turno, casa ocupada, tabuleiro errado, valores inválidos', async () => {
  const { a, b } = await pair();
  b.send({ type: 'move', b: 4, c: 4 });                 // O joga antes da vez
  assert.strictEqual((await b.wait((m) => m.type === 'error')).code, 'not_your_turn');
  a.send({ type: 'move', b: 4, c: 4 });                 // X ok -> O deve ir ao tabuleiro 4
  await b.wait((m) => m.type === 'state' && m.game.cells[4][4] === 'X');
  b.clear(); a.clear();
  b.send({ type: 'move', b: 0, c: 0 });
  assert.strictEqual((await b.wait((m) => m.type === 'error')).code, 'wrong_board');
  b.send({ type: 'move', b: 4, c: 4 });
  await b.wait((m) => m.code === 'cell_taken');
  b.send({ type: 'move', b: 'a', c: {} });
  await b.wait((m) => m.code === 'invalid_move');
  // estado real continua intacto e o turno ainda é de O; nada chegou ao X além do original
  assert.strictEqual(b.state.game.turn, 'O');
  assert.strictEqual(a.msgs.filter((m) => m.type === 'state').length, 0);
  b.send({ type: 'move', b: 4, c: 0 });                 // jogada válida de O
  await a.wait((m) => m.type === 'state' && m.game.cells[4][0] === 'O');
  a.ws.close(); b.ws.close();
});

/** Gera (com o motor de regras) uma partida em que X vence, como lista de lances. */
function findWinningGame() {
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed % n; };
  for (;;) {
    const g = createGame('X'); const log = [];
    while (g.status === 'playing') {
      const legal = [];
      for (let b = 0; b < 9; b++) if (g.boardWinners[b] === null && (g.nextBoard === null || g.nextBoard === b))
        for (let c = 0; c < 9; c++) if (!g.cells[b][c]) legal.push([b, c]);
      const [b, c] = legal[rnd(legal.length)];
      log.push([g.turn, b, c]); applyMove(g, g.turn, b, c);
    }
    if (g.status === 'won' && g.winner === 'X') return { log, winLine: g.winLine };
  }
}

test('partida completa pelo servidor: vitória, placar, nova partida alterna quem começa', async () => {
  const { a, b } = await pair();
  const { log, winLine } = findWinningGame();
  for (const [p, bd, c] of log) {
    (p === 'X' ? a : b).send({ type: 'move', b: bd, c });
    await a.wait((m) => m.type === 'state' && m.game.cells[bd][c] === p);
  }
  const [fa, fb] = [await a.wait((m) => m.phase === 'won'), await b.wait((m) => m.phase === 'won')];
  assert.strictEqual(fa.game.winner, 'X'); assert.strictEqual(fb.game.winner, 'X');
  assert.deepStrictEqual(fa.game.winLine, winLine);
  assert.deepStrictEqual(fa.scores, { X: 1, O: 0, D: 0 });
  // após o fim, jogadas são rejeitadas
  b.clear(); b.send({ type: 'move', b: 0, c: 0 });
  assert.strictEqual((await b.wait((m) => m.type === 'error')).code, 'game_over');
  // nova partida exige os dois
  a.clear(); b.clear();
  a.send({ type: 'rematch' });
  const wait1 = await b.wait((m) => m.type === 'state' && m.rematch.opponent === true);
  assert.strictEqual(wait1.phase, 'won');                // ainda não começou
  b.send({ type: 'rematch' });
  const ns = await a.wait((m) => m.type === 'state' && m.phase === 'playing');
  assert.strictEqual(ns.game.turn, 'O');                 // começa o outro jogador
  assert.deepStrictEqual(ns.scores, { X: 1, O: 0, D: 0 }); // placar preservado
  assert.ok(ns.game.cells.every((r) => r.every((v) => v === null)));
  a.send({ type: 'rematch' });                           // durante a partida: rejeitado
  assert.strictEqual((await a.wait((m) => m.code === 'game_in_progress')).type, 'error');
  a.ws.close(); b.ws.close();
});

test('desconexão: adversário é avisado, partida pausa e jogador volta com o token', async () => {
  const { a, b, code, jb } = await pair();
  a.clear();
  b.ws.close();
  const st = await a.wait((m) => m.type === 'state' && m.opponentConnected === false);
  assert.strictEqual(st.phase, 'playing');
  a.send({ type: 'move', b: 0, c: 0 });                  // jogada com adversário fora é recusada
  assert.strictEqual((await a.wait((m) => m.type === 'error')).code, 'opponent_disconnected');
  const b2 = await client();                             // "recarregou a página"
  b2.send({ type: 'rejoin', code, token: jb.token });
  const back = await b2.wait((m) => m.type === 'state');
  assert.strictEqual(back.you, 'O');
  await a.wait((m) => m.type === 'state' && m.opponentConnected === true);
  a.clear(); a.send({ type: 'move', b: 0, c: 0 });
  await b2.wait((m) => m.type === 'state' && m.game.cells[0][0] === 'X');
  a.ws.close(); b2.ws.close();
});

test('desconexão sem retorno: sala é encerrada e o outro é avisado após a tolerância', async () => {
  const { a, b, code } = await pair();
  b.ws.close();
  const closed = await a.wait((m) => m.type === 'closed', 2000);
  assert.match(closed.reason, /não voltou/);
  assert.strictEqual(app.rooms.rooms.has(code), false);
  const late = await client(); late.send({ type: 'join', code });
  assert.strictEqual((await late.wait((m) => m.type === 'error')).code, 'room_not_found');
  // A pode criar outra sala na mesma conexão (não travou)
  a.send({ type: 'create' }); await a.wait((m) => m.type === 'joined' && m.code !== code);
  a.ws.close(); late.ws.close();
});

test('sair da sala avisa o outro jogador imediatamente', async () => {
  const { a, b, code } = await pair();
  b.send({ type: 'leave' });
  assert.match((await a.wait((m) => m.type === 'closed')).reason, /saiu/);
  assert.strictEqual(app.rooms.rooms.has(code), false);
  a.ws.close(); b.ws.close();
});

test('criador desconecta antes de alguém entrar: sala expira sem vazar', async () => {
  const a = await client(); a.send({ type: 'create' });
  const { code } = await a.wait((m) => m.type === 'joined');
  a.ws.close(); await sleep(700);
  assert.strictEqual(app.rooms.rooms.has(code), false);
});

test('reconexão com conexão antiga ainda aberta substitui a antiga sem avisar desconexão', async () => {
  const { a, b, code, ja } = await pair();
  const a2 = await client();
  a2.send({ type: 'rejoin', code, token: ja.token });
  await a2.wait((m) => m.type === 'state' && m.you === 'X');
  a.ws.close();                                          // fechar a conexão obsoleta não deve afetar a nova
  await sleep(100);
  assert.strictEqual(b.state.opponentConnected, true);
  a2.send({ type: 'move', b: 1, c: 1 });
  await b.wait((m) => m.type === 'state' && m.game.cells[1][1] === 'X');
  a2.ws.close(); b.ws.close();
});

test('arquivos estáticos, healthz e proteção contra path traversal', async () => {
  const get = (p) => new Promise((res) => http.get({ port, path: p }, (r) => { let d = ''; r.on('data', (x) => (d += x)); r.on('end', () => res({ s: r.statusCode, d })); }));
  assert.strictEqual((await get('/')).s, 200);
  assert.match((await get('/')).d, /Jogo da Velha 2/);
  assert.strictEqual((await get('/app.js')).s, 200);
  assert.strictEqual((await get('/style.css')).s, 200);
  assert.strictEqual((await get('/healthz')).d, 'ok');
  assert.strictEqual((await get('/nao-existe')).s, 404);
  for (const p of ['/../package.json', '/%2e%2e/package.json', '/..%2fserver/index.js']) {
    const r = await get(p); assert.ok(r.s === 403 || r.s === 404, p + ' -> ' + r.s); assert.ok(!/"name"|createAppServer/.test(r.d));
  }
});

test('API HTTP local cria sala e devolve estado ao consultar com token', async () => {
  const request = (method, path, body) => new Promise((resolve, reject) => {
    const req = http.request({ port, path, method, headers: { 'Content-Type': 'application/json' } }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
  const created = await request('POST', '/api/game', { type: 'create' });
  assert.strictEqual(created.status, 200);
  const joined = created.body.messages.find((m) => m.type === 'joined');
  assert.ok(joined && joined.token);
  const state = await request('GET', `/api/game?code=${joined.code}&token=${joined.token}`);
  assert.strictEqual(state.body.messages.find((m) => m.type === 'state').phase, 'waiting');
});

test('limite de mensagens por segundo derruba conexão abusiva (configuração padrão)', async () => {
  const strict = createAppServer({ heartbeatMs: 60000 });
  await new Promise((r) => strict.server.listen(0, r));
  const ws = new WebSocket(`ws://localhost:${strict.server.address().port}/ws`);
  await new Promise((r) => ws.on('open', r));
  const closed = new Promise((r) => ws.on('close', (code) => r(code)));
  for (let i = 0; i < 40; i++) ws.send('{"type":"leave"}');
  assert.strictEqual(await closed, 1008);
  strict.server.close();
});
