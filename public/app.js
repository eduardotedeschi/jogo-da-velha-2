'use strict';
/* Cliente do Jogo da Velha 2. O servidor decide tudo; aqui só desenhamos o estado recebido. */
const $ = (s) => document.querySelector(s);
const STORE = 'jv2-session'; // sessionStorage: sobrevive a F5, mas é por aba

let view = null, session = null, autoJoin = null, pollTimer = null, lobbyActionPending = false;

// ---------- sessão / URL ----------
const urlCode = (new URLSearchParams(location.search).get('sala') || '').toUpperCase();
try { session = JSON.parse(sessionStorage.getItem(STORE)); } catch { session = null; }
if (session && urlCode && session.code !== urlCode) session = null; // link de outra sala
if (!session && urlCode) { autoJoin = urlCode; $('#code').value = urlCode; }

const saveSession = (s) => { session = s; s ? sessionStorage.setItem(STORE, JSON.stringify(s)) : sessionStorage.removeItem(STORE); };
const inviteLink = () => `${location.origin}${location.pathname}?sala=${view.code}`;

// ---------- API HTTP: funciona em desenvolvimento e em funções serverless ----------
async function send(obj) {
  const lobbyAction = ['create', 'join'].includes(obj.type);
  if (lobbyAction && lobbyActionPending) return;
  if (lobbyAction) lobbyActionPending = true;
  const request = { ...obj };
  if (session && !['create', 'join', 'rejoin'].includes(obj.type)) Object.assign(request, session);
  try {
    const response = await fetch('/api/game', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify(request),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.messages?.[0]?.message || 'Não foi possível falar com o servidor.');
    data.messages.forEach(handle);
  } catch (error) {
    if (view) banner(error.message, 3000);
    else showNotice(error.message);
  } finally {
    if (lobbyAction) lobbyActionPending = false;
  }
}

function startPolling() {
  if (pollTimer === null && session) pollTimer = setTimeout(pollState, 0);
}

async function pollState() {
  pollTimer = null;
  if (!session) return;
  try {
    const query = new URLSearchParams(session);
    const response = await fetch(`/api/game?${query}`, { cache: 'no-store' });
    const data = await response.json();
    if (!response.ok) throw new Error(data.messages?.[0]?.message || 'Não foi possível atualizar a partida.');
    data.messages.forEach(handle);
  } catch (error) {
    if (view) banner('Conexão instável. Tentando atualizar a partida…', 2500);
    else showNotice(error.message);
  } finally {
    if (session) pollTimer = setTimeout(pollState, 1200);
  }
}

function handle(m) {
  if (m.type === 'joined') {
    saveSession({ code: m.code, token: m.token });
    history.replaceState(null, '', `?sala=${m.code}`);
    startPolling();
  } else if (m.type === 'state') {
    view = m; render();
  } else if (m.type === 'closed') {
    toLobby(m.reason);
  } else if (m.type === 'error') {
    if (m.code === 'room_not_found') { saveSession(null); toLobby(m.message); }
    else if (view) banner(m.message, 3000);
    else showNotice(m.message);
  }
}

function toLobby(message) {
  saveSession(null); view = null;
  history.replaceState(null, '', location.pathname);
  $('#game').hidden = true; $('#lobby').hidden = false;
  showNotice(message || '');
}

function showNotice(t) { const n = $('#notice'); n.textContent = t; n.hidden = !t; }
let bannerTimer, holdUntil = 0; // mensagens temporárias (erros) não são apagadas pelo próximo estado
function banner(t, ms) {
  if (!ms && Date.now() < holdUntil) return;
  clearTimeout(bannerTimer);
  const b = $('#banner'); b.textContent = t; b.hidden = !t;
  if (t && ms) { holdUntil = Date.now() + ms; bannerTimer = setTimeout(() => { holdUntil = 0; render(); }, ms); }
}

// ---------- tabuleiro (construído uma vez, atualizado a cada estado) ----------
const board = $('#board');
for (let b = 0; b < 9; b++) {
  const local = document.createElement('div');
  local.className = 'local';
  for (let c = 0; c < 9; c++) {
    const cell = document.createElement('button');
    cell.className = 'cell';
    cell.dataset.b = b; cell.dataset.c = c;
    cell.setAttribute('aria-label', `Tabuleiro ${b + 1}, casa ${c + 1}`);
    local.appendChild(cell);
  }
  board.appendChild(local);
}
board.addEventListener('click', (e) => {
  const cell = e.target.closest('.cell');
  if (cell && !cell.disabled) send({ type: 'move', b: +cell.dataset.b, c: +cell.dataset.c });
});

function render() {
  if (!view) return;
  const g = view.game, you = view.you, opp = you === 'X' ? 'O' : 'X';
  const playing = view.phase === 'playing';
  const myTurn = playing && g.turn === you;
  const canPlay = myTurn && view.opponentConnected;

  $('#lobby').hidden = true; $('#game').hidden = false;
  $('#room-code').textContent = view.code;
  $('#invite').hidden = view.phase !== 'waiting';

  // Placar e indicação de quem joga
  $('#score').innerHTML =
    `<div class="X${playing && g.turn === 'X' ? ' turn' : ''}">${you === 'X' ? 'Você' : 'Adversário'} (X)<b>${view.scores.X}</b></div>` +
    `<div>Empates<b>${view.scores.D}</b></div>` +
    `<div class="O${playing && g.turn === 'O' ? ' turn' : ''}">${you === 'O' ? 'Você' : 'Adversário'} (O)<b>${view.scores.O}</b></div>`;

  const st = $('#status');
  st.className = playing ? g.turn : '';
  st.textContent = view.phase === 'waiting' ? 'Aguardando o segundo jogador…'
    : playing ? (myTurn ? `Sua vez! Você joga com ${you}.` : `Vez do adversário (${opp}).`) : 'Fim da partida';

  if (view.phase !== 'waiting' && !view.opponentConnected) banner('O adversário desconectou. A partida está pausada até ele voltar.');
  else banner('');

  // Tabuleiros e casas
  board.querySelectorAll('.local').forEach((el, b) => {
    const w = g.boardWinners[b];
    const forced = playing && (g.nextBoard === null ? w === null : g.nextBoard === b);
    el.classList.toggle('target', forced);
    el.classList.toggle('closed', w !== null);
    el.classList.toggle('winline', !!g.winLine && g.winLine.includes(b));
    if (w !== null) el.dataset.mark = w === 'D' ? '–' : w; else delete el.dataset.mark;
    el.querySelectorAll('.cell').forEach((cell, c) => {
      const v = g.cells[b][c];
      cell.textContent = v || '';
      cell.className = 'cell' + (v ? ' ' + v : '');
      const last = g.lastMove && g.lastMove.b === b && g.lastMove.c === c;
      if (last) cell.classList.add('last');
      const ok = canPlay && forced && !v;
      cell.disabled = !ok;
      if (ok) cell.classList.add('can');
    });
  });

  // Resultado e nova partida
  const done = view.phase === 'won' || view.phase === 'draw';
  $('#result').hidden = !done;
  if (done) {
    $('#result-text').textContent = view.phase === 'draw' ? 'Empate!' : g.winner === you ? 'Você venceu! 🎉' : 'Você perdeu.';
    const btn = $('#btn-rematch');
    btn.disabled = view.rematch.you;
    btn.textContent = view.rematch.you ? 'Aguardando o adversário…' : view.rematch.opponent ? 'Aceitar nova partida' : 'Nova partida';
  }
}

// ---------- botões ----------
$('#btn-create').onclick = () => send({ type: 'create' });
$('#btn-join').onclick = () => send({ type: 'join', code: $('#code').value.trim() });
$('#code').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#btn-join').click(); });
$('#btn-rematch').onclick = () => send({ type: 'rematch' });
$('#btn-leave').onclick = () => { send({ type: 'leave' }); toLobby(''); };
$('#btn-copy').onclick = async () => {
  const text = inviteLink();
  try { await navigator.clipboard.writeText(text); banner('Link copiado! Código: ' + view.code, 2500); }
  catch { prompt('Copie o link da sala:', text); }
};

if (session) send({ type: 'rejoin', code: session.code, token: session.token });
else if (autoJoin) {
  send({ type: 'join', code: autoJoin });
  autoJoin = null;
}
