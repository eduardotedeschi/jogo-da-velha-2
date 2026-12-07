'use strict';
/**
 * Servidor único: serve os arquivos estáticos de /public e o WebSocket em /ws.
 * Stack: Node.js + biblioteca "ws" (WebSocket puro, sem banco de dados).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { RoomManager } = require('./rooms');
const { createGameApi, MemoryRoomStore, handleApiRequest } = require('./game-api');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

function createAppServer({ graceMs = 60000, heartbeatMs = 15000, maxMsgPerSec = 20 } = {}) {
  const rooms = new RoomManager({ graceMs });
  const gameApi = createGameApi({ store: new MemoryRoomStore(), graceMs });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/healthz') { res.writeHead(200); return res.end('ok'); }
    if (url.pathname === '/api/game') return handleApiRequest(req, res, gameApi);
    // Resolve o arquivo e impede acesso fora de /public (path traversal)
    const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const file = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' });
      res.end(data);
    });
  });

  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 1024 });

  wss.on('connection', (ws) => {
    const conn = { session: null, send: (obj) => ws.readyState === 1 && ws.send(JSON.stringify(obj)) };
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    let burst = 0; // limite simples de mensagens por segundo
    const reset = setInterval(() => { burst = 0; }, 1000);

    ws.on('message', (raw) => {
      if (++burst > maxMsgPerSec) return ws.close(1008, 'Muitas mensagens');
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return conn.send({ type: 'error', code: 'bad_json', message: 'Mensagem inválida.' }); }
      if (!msg || typeof msg !== 'object') return conn.send({ type: 'error', code: 'bad_message', message: 'Mensagem inválida.' });
      try {
        switch (msg.type) {
          case 'create': return rooms.create(conn, msg.name);
          case 'join': return rooms.join(conn, msg.code, msg.name);
          case 'rejoin': return rooms.rejoin(conn, msg.code, msg.token);
          case 'move': return rooms.move(conn, msg.b, msg.c);
          case 'resign': return rooms.resign(conn);
          case 'offer_draw': return rooms.offerDraw(conn);
          case 'accept_draw': return rooms.acceptDraw(conn);
          case 'decline_draw': return rooms.declineDraw(conn);
          case 'react': return rooms.react(conn, msg.emoji);
          case 'chat': return rooms.chat(conn, msg.text);
          case 'rematch': return rooms.rematch(conn);
          case 'leave': return rooms.leave(conn);
          default: return conn.send({ type: 'error', code: 'unknown_type', message: 'Comando desconhecido.' });
        }
      } catch (e) {
        console.error('Erro ao tratar mensagem:', e);
        conn.send({ type: 'error', code: 'internal', message: 'Erro interno.' });
      }
    });

    ws.on('close', () => { clearInterval(reset); rooms.disconnect(conn); });
    ws.on('error', () => {});
  });

  // Heartbeat: derruba conexões "mortas" (aba fechada sem aviso, rede caiu)
  const beat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }, heartbeatMs);
  wss.on('close', () => clearInterval(beat));
  server.on('close', () => { clearInterval(beat); rooms.shutdown(); });

  return { server, wss, rooms };
}

if (require.main === module) {
  const port = process.env.PORT || 3000;
  createAppServer().server.listen(port, () => console.log(`Jogo da Velha 2 em http://localhost:${port}`));
}

module.exports = { createAppServer };
