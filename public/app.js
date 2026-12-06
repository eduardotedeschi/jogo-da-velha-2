'use strict';
/* Cliente do Jogo da Velha 2. O servidor decide tudo; aqui só desenhamos o estado recebido. */
const $ = (s) => document.querySelector(s);
const STORE = 'jv2-session'; // sessionStorage: sobrevive a F5, mas é por aba
const THEME_KEY = 'jv2-theme';
const PIECES_KEY = 'jv2-pieces';
const BASE_TITLE = 'Jogo da Velha 2 online';

const THEMES = ['light', 'dark', 'neon', 'paper', 'wood', 'retro', 'contrast'];
const PIECE_SETS = {
  classic: { X: '✕', O: '◯', emoji: false },
  sky: { X: '☀️', O: '🌙', emoji: true },
  pets: { X: '🐱', O: '🐶', emoji: true },
};
const LINES = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8],
  [0, 3, 6], [1, 4, 7], [2, 5, 8],
  [0, 4, 8], [2, 4, 6],
];

let view = null, session = null, autoJoin = null, pollTimer = null, lobbyActionPending = false;
let pieceSet = 'classic';
let peekBoard = false;
let prevCells = null;
let hoveredCell = null;

const piece = (mark) => (PIECE_SETS[pieceSet] && PIECE_SETS[pieceSet][mark]) || mark;

// ---------- preferências (tema e peças no localStorage) ----------
function loadPref(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function savePref(key, value) {
  try { localStorage.setItem(key, value); } catch { /* modo privado / quota */ }
}

function applyTheme(theme, persist = false) {
  if (!THEMES.includes(theme)) return;
  document.documentElement.dataset.theme = theme;
  $('#theme-select').value = theme;
  if (persist) savePref(THEME_KEY, theme);
}

function applyPieces(setKey, persist = false) {
  if (!PIECE_SETS[setKey]) return;
  pieceSet = setKey;
  $('#pieces-select').value = setKey;
  $('#board').classList.toggle('pieces-emoji', PIECE_SETS[setKey].emoji);
  if (persist) savePref(PIECES_KEY, setKey);
  if (view) render();
}

const savedTheme = loadPref(THEME_KEY);
if (savedTheme && THEMES.includes(savedTheme)) {
  applyTheme(savedTheme, false);
} else {
  const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  $('#theme-select').value = prefersDark ? 'dark' : 'light';
}

const savedPieces = loadPref(PIECES_KEY);
applyPieces(savedPieces && PIECE_SETS[savedPieces] ? savedPieces : 'classic', false);

$('#theme-select').addEventListener('change', (e) => applyTheme(e.target.value, true));
$('#pieces-select').addEventListener('change', (e) => applyPieces(e.target.value, true));

// ---------- sessão / URL ----------
const urlCode = (new URLSearchParams(location.search).get('sala') || '').toUpperCase();
try { session = JSON.parse(sessionStorage.getItem(STORE)); } catch { session = null; }
if (session && urlCode && session.code !== urlCode) session = null; // link de outra sala
if (!session && urlCode) { autoJoin = urlCode; $('#code').value = urlCode; }

const saveSession = (s) => { session = s; s ? sessionStorage.setItem(STORE, JSON.stringify(s)) : sessionStorage.removeItem(STORE); };
const inviteLink = () => `${location.origin}${location.pathname}?sala=${view.code}`;

// ---------- título da aba ----------
function updateTitle() {
  if (!view) { document.title = BASE_TITLE; return; }
  if (view.phase === 'playing' && view.game.turn === view.you && view.opponentConnected) {
    document.title = '(Sua vez!) Jogo da Velha 2';
  } else if (view.phase === 'won') {
    document.title = view.game.winner === view.you ? 'Você venceu! – Jogo da Velha 2' : 'Fim de jogo – Jogo da Velha 2';
  } else if (view.phase === 'draw') {
    document.title = 'Empate! – Jogo da Velha 2';
  } else {
    document.title = BASE_TITLE;
  }
}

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
    prevCells = null;
    peekBoard = false;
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
  saveSession(null); view = null; prevCells = null; peekBoard = false; hoveredCell = null;
  clearPreview();
  updateTitle();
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
const localEls = [];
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
  localEls.push(local);
  board.appendChild(local);
}

// ---------- pré-visualização do destino (hover no computador) ----------
function wouldCloseBoard(cells, c, player) {
  let filled = 0;
  for (let i = 0; i < 9; i++) {
    if (i === c || cells[i] !== null) filled++;
  }
  if (filled === 9) return true;
  for (const [x, y, z] of LINES) {
    const vx = x === c ? player : cells[x];
    const vy = y === c ? player : cells[y];
    const vz = z === c ? player : cells[z];
    if (vx && vx === vy && vx === vz) return true;
  }
  return false;
}

function clearPreview() {
  for (const el of localEls) el.classList.remove('dest-preview', 'dest-free-board');
  board.querySelectorAll('.cell.dest-free').forEach((el) => el.classList.remove('dest-free'));
}

function showPreview(cell) {
  clearPreview();
  if (!view || !cell || cell.disabled) return;
  const g = view.game;
  if (view.phase !== 'playing' || g.turn !== view.you || !view.opponentConnected) return;
  const b = +cell.dataset.b;
  const c = +cell.dataset.c;
  const closesB = wouldCloseBoard(g.cells[b], c, view.you);
  const destClosed = g.boardWinners[c] !== null || (c === b && closesB);
  if (!destClosed) {
    localEls[c].classList.add('dest-preview');
  } else {
    cell.classList.add('dest-free');
    for (let i = 0; i < 9; i++) {
      if (g.boardWinners[i] === null && !(i === b && closesB)) {
        localEls[i].classList.add('dest-free-board');
      }
    }
  }
}

board.addEventListener('pointerover', (e) => {
  if (e.pointerType === 'touch') return;
  const cell = e.target.closest('.cell');
  if (cell && !cell.disabled) {
    hoveredCell = cell;
    showPreview(cell);
  } else if (hoveredCell) {
    hoveredCell = null;
    clearPreview();
  }
});

board.addEventListener('pointerleave', () => {
  hoveredCell = null;
  clearPreview();
});

board.addEventListener('animationend', (e) => {
  if (e.target.classList.contains('cell')) e.target.classList.remove('pop');
});

board.addEventListener('click', (e) => {
  const cell = e.target.closest('.cell');
  if (cell && !cell.disabled) {
    hoveredCell = null;
    clearPreview();
    send({ type: 'move', b: +cell.dataset.b, c: +cell.dataset.c });
  }
});

const cloneCells = (cells) => cells.map((row) => row.slice());
const countCells = (cells) => cells.reduce((n, row) => n + row.filter(Boolean).length, 0);

function render() {
  if (!view) return;
  const g = view.game, you = view.you, opp = you === 'X' ? 'O' : 'X';
  const playing = view.phase === 'playing';
  const myTurn = playing && g.turn === you;
  const canPlay = myTurn && view.opponentConnected;
  const done = view.phase === 'won' || view.phase === 'draw';

  if (prevCells !== null && countCells(g.cells) < countCells(prevCells)) {
    prevCells = Array.from({ length: 9 }, () => Array(9).fill(null));
  }

  if (!done) peekBoard = false;

  $('#lobby').hidden = true; $('#game').hidden = false;
  $('#room-code').textContent = view.code;
  $('#invite').hidden = view.phase !== 'waiting';

  // Placar e indicação de quem joga
  $('#score').innerHTML =
    `<div class="X${playing && g.turn === 'X' ? ' turn' : ''}">${you === 'X' ? 'Você' : 'Adversário'} (${piece('X')})<b>${view.scores.X}</b></div>` +
    `<div>Empates<b>${view.scores.D}</b></div>` +
    `<div class="O${playing && g.turn === 'O' ? ' turn' : ''}">${you === 'O' ? 'Você' : 'Adversário'} (${piece('O')})<b>${view.scores.O}</b></div>`;

  const st = $('#status');
  st.className = playing ? g.turn : '';
  st.textContent = view.phase === 'waiting' ? 'Aguardando o segundo jogador…'
    : playing ? (myTurn ? `Sua vez! Você joga com ${piece(you)}.` : `Vez do adversário (${piece(opp)}).`) : 'Fim da partida';

  if (view.phase !== 'waiting' && !view.opponentConnected) banner('O adversário desconectou. A partida está pausada até ele voltar.');
  else banner('');

  // Tabuleiros e casas
  localEls.forEach((el, b) => {
    const w = g.boardWinners[b];
    const forced = playing && (g.nextBoard === null ? w === null : g.nextBoard === b);
    el.classList.toggle('target', forced);
    el.classList.toggle('closed', w !== null);
    el.classList.toggle('winline', !!g.winLine && g.winLine.includes(b));
    if (w !== null) {
      el.dataset.mark = w === 'D' ? '–' : piece(w);
      el.dataset.winner = w;
    } else {
      delete el.dataset.mark;
      delete el.dataset.winner;
    }
    el.querySelectorAll('.cell').forEach((cell, c) => {
      const v = g.cells[b][c];
      const wasEmpty = prevCells !== null && prevCells[b][c] === null;
      cell.textContent = v ? piece(v) : '';
      cell.classList.toggle('X', v === 'X');
      cell.classList.toggle('O', v === 'O');
      const last = !!(g.lastMove && g.lastMove.b === b && g.lastMove.c === c);
      cell.classList.toggle('last', last);
      const ok = canPlay && forced && !v;
      cell.disabled = !ok;
      cell.classList.toggle('can', ok);
      if (wasEmpty && v !== null) {
        cell.classList.remove('pop');
        void cell.offsetWidth;
        cell.classList.add('pop');
      } else if (!v) {
        cell.classList.remove('pop');
      }
    });
  });

  prevCells = cloneCells(g.cells);

  if (hoveredCell && !hoveredCell.disabled) showPreview(hoveredCell);
  else { hoveredCell = null; clearPreview(); }

  // Resultado, "Ver tabuleiro" e nova partida
  const resultText = view.phase === 'draw' ? 'Empate!' : g.winner === you ? 'Você venceu! 🎉' : 'Você perdeu.';
  $('#result').hidden = !done || peekBoard;
  $('#result-bar').hidden = !(done && peekBoard);
  if (done) {
    $('#result-text').textContent = resultText;
    $('#result-bar-text').textContent = resultText;
    const btn = $('#btn-rematch');
    btn.disabled = view.rematch.you;
    btn.textContent = view.rematch.you ? 'Aguardando o adversário…' : view.rematch.opponent ? 'Aceitar nova partida' : 'Nova partida';
  }

  updateTitle();
}

// ---------- botões ----------
$('#btn-create').onclick = () => send({ type: 'create' });
$('#btn-join').onclick = () => send({ type: 'join', code: $('#code').value.trim() });
$('#code').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#btn-join').click(); });
$('#btn-rematch').onclick = () => send({ type: 'rematch' });
$('#btn-peek').onclick = () => { peekBoard = true; render(); };
$('#btn-show-result').onclick = () => { peekBoard = false; render(); };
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
