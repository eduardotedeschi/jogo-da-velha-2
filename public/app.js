'use strict';
/* Cliente do Jogo da Velha 2. O servidor decide tudo; aqui só desenhamos o estado recebido. */
const $ = (s) => document.querySelector(s);
const STORE = 'jv2-session'; // sessionStorage: sobrevive a F5, mas é por aba
const THEME_KEY = 'jv2-theme';
const PIECES_KEY = 'jv2-pieces';
const MUTE_KEY = 'jv2-muted';
const BASE_TITLE = 'Jogo da Velha 2 online';

const THEMES = ['light', 'dark', 'neon', 'paper', 'wood', 'retro', 'contrast'];
const PIECE_SETS = {
  classic: { X: '✕', O: '◯', emoji: false, share: { X: '🟦', O: '🟪', D: '🟨', empty: '⬜' } },
  sky: { X: '☀️', O: '🌙', emoji: true, share: { X: '☀️', O: '🌙', D: '☁️', empty: '⬜' } },
  pets: { X: '🐱', O: '🐶', emoji: true, share: { X: '🐱', O: '🐶', D: '🐾', empty: '⬜' } },
};
const LINES = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8],
  [0, 3, 6], [1, 4, 7], [2, 5, 8],
  [0, 4, 8], [2, 4, 6],
];

let view = null, session = null, autoJoin = null, pollTimer = null, lobbyActionPending = false;
let offline = null;
let botTimer = null;
let pieceSet = 'classic';
let muted = false;
let peekBoard = false;
let prevCells = null;
let prevBoardWinners = null;
let prevPhase = null;
let hoveredCell = null;
let lastQrCode = null;
let lastFxKey = '';
let resultDelayActive = false;
let confettiDelayTimer = null;
let resultRevealTimer = null;
const stampTimers = new Map();

const piece = (mark) => (PIECE_SETS[pieceSet] && PIECE_SETS[pieceSet][mark]) || mark;
const reducedMotion = () => !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

// ---------- preferências (tema, peças e som no localStorage) ----------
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

function applyMute(isMuted, persist = false) {
  muted = !!isMuted;
  const btn = $('#btn-mute');
  btn.textContent = muted ? '🔇' : '🔊';
  btn.setAttribute('aria-pressed', String(muted));
  btn.setAttribute('aria-label', muted ? 'Ativar sons' : 'Silenciar sons');
  btn.title = muted ? 'Som desligado' : 'Som ligado';
  if (persist) savePref(MUTE_KEY, muted ? '1' : '0');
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
applyMute(loadPref(MUTE_KEY) === '1', false);

$('#theme-select').addEventListener('change', (e) => applyTheme(e.target.value, true));
$('#pieces-select').addEventListener('change', (e) => applyPieces(e.target.value, true));
$('#btn-mute').addEventListener('click', () => {
  applyMute(!muted, true);
  if (!muted) { unlockAudio(); sfx.place('X'); }
});

// ---------- Web Audio API (destravado no primeiro toque) + vibração ----------
let audioCtx = null;

function unlockAudio() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  if (!audioCtx) {
    try { audioCtx = new Ctx(); } catch { return null; }
  }
  if (audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

document.addEventListener('pointerdown', unlockAudio, { passive: true });
document.addEventListener('keydown', unlockAudio, { passive: true });

function playTone(freq, duration, { type = 'sine', gain = 0.11, delay = 0, endFreq = null } = {}) {
  if (muted) return;
  const ctx = unlockAudio();
  if (!ctx || ctx.state !== 'running') return;
  try {
    const t0 = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const amp = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    if (endFreq !== null) osc.frequency.exponentialRampToValueAtTime(endFreq, t0 + duration);
    amp.gain.setValueAtTime(0.0001, t0);
    amp.gain.linearRampToValueAtTime(gain, t0 + 0.01);
    amp.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
    osc.connect(amp);
    amp.connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + duration + 0.02);
  } catch { /* ignora erro de áudio */ }
}

const sfx = {
  place(mark) {
    if (mark === 'X') playTone(520, 0.09, { type: 'triangle', gain: 0.11, endFreq: 660 });
    else playTone(380, 0.1, { type: 'sine', gain: 0.12, endFreq: 465 });
  },
  capture() {
    playTone(523.25, 0.11, { type: 'triangle', gain: 0.11, delay: 0 });
    playTone(659.25, 0.11, { type: 'triangle', gain: 0.11, delay: 0.07 });
    playTone(783.99, 0.18, { type: 'triangle', gain: 0.12, delay: 0.14 });
  },
  win() {
    [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => {
      playTone(f, i === 3 ? 0.32 : 0.12, { type: 'triangle', gain: 0.12, delay: i * 0.09 });
    });
  },
  lose() {
    playTone(392, 0.15, { type: 'sine', gain: 0.1, delay: 0 });
    playTone(311.13, 0.26, { type: 'sine', gain: 0.1, delay: 0.13 });
  },
  draw() {
    playTone(440, 0.12, { type: 'sine', gain: 0.09, delay: 0 });
    playTone(440, 0.16, { type: 'sine', gain: 0.08, delay: 0.14 });
  },
  bgNotify() {
    playTone(880, 0.11, { type: 'sine', gain: 0.11, delay: 0 });
    playTone(1174.66, 0.18, { type: 'sine', gain: 0.1, delay: 0.1 });
  },
};

function vibrate(pattern) {
  if (muted || document.hidden) return;
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    try { navigator.vibrate(pattern); } catch { /* sem suporte */ }
  }
}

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
  if (!offline && view.phase === 'playing' && view.game.turn === view.you && view.opponentConnected) {
    document.title = '(Sua vez!) Jogo da Velha 2';
  } else if (view.phase === 'won') {
    if (offline && offline.mode === 'local') {
      document.title = `Jogador ${view.game.winner === 'X' ? '1' : '2'} venceu! – Jogo da Velha 2`;
    } else {
      document.title = view.game.winner === view.you ? 'Você venceu! – Jogo da Velha 2' : 'Fim de jogo – Jogo da Velha 2';
    }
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

function clearStampAnimations() {
  for (const t of stampTimers.values()) clearTimeout(t);
  stampTimers.clear();
  for (const el of localEls) {
    el.classList.remove('stamping', 'stamp-in');
    el.querySelectorAll('.local-win-cell').forEach((c) => c.classList.remove('local-win-cell'));
  }
}

function clearVictorySequence() {
  clearTimeout(confettiDelayTimer);
  clearTimeout(resultRevealTimer);
  confettiDelayTimer = null;
  resultRevealTimer = null;
  resultDelayActive = false;
}

function clearBotTimer() {
  clearTimeout(botTimer);
  botTimer = null;
}

function syncOfflineView() {
  if (!offline) return;
  const g = offline.game;
  view = {
    type: 'state',
    code: '',
    phase: g.status,
    you: offline.mode === 'local' ? g.turn : 'X',
    opponentConnected: true,
    scores: { ...offline.scores },
    rematch: { you: false, opponent: false },
    game: g,
  };
  render();
}

function startOffline(mode) {
  clearTimeout(pollTimer); pollTimer = null;
  saveSession(null);
  clearBotTimer();
  clearStampAnimations();
  clearVictorySequence();
  prevCells = null; prevBoardWinners = null; prevPhase = null;
  peekBoard = false; hoveredCell = null; lastQrCode = null; lastFxKey = '';
  offline = {
    mode,
    game: window.JV2Game.createGame('X'),
    scores: { X: 0, O: 0, D: 0 },
    starter: 'X',
  };
  history.replaceState(null, '', location.pathname);
  syncOfflineView();
}

function scheduleBotMove(delayMs = 380) {
  clearBotTimer();
  if (!offline || offline.mode === 'local') return;
  if (offline.game.status !== 'playing' || offline.game.turn !== 'O') return;
  botTimer = setTimeout(() => {
    botTimer = null;
    if (!offline || offline.game.status !== 'playing' || offline.game.turn !== 'O') return;
    const move = offline.mode === 'bot-smart'
      ? window.JV2Bot.chooseSmartMove(offline.game, { maxTimeMs: 150, maxDepth: 6 })
      : window.JV2Bot.chooseRandomMove(offline.game);
    if (!move) return;
    playOfflineMove(move.b, move.c);
  }, delayMs);
}

function playOfflineMove(b, c) {
  if (!offline) return;
  const g = offline.game;
  const prevClosed = g.boardWinners[b];
  const res = window.JV2Game.applyMove(g, g.turn, b, c);
  if (!res.ok) return;
  if (g.status === 'won') offline.scores[g.winner]++;
  else if (g.status === 'draw') offline.scores.D++;
  syncOfflineView();
  if (offline && offline.mode !== 'local' && g.status === 'playing' && g.turn === 'O') {
    const justCaptured = prevClosed === null && g.boardWinners[b] !== null;
    scheduleBotMove(justCaptured ? 600 : 380);
  }
}

function offlineRematch() {
  if (!offline) return;
  clearBotTimer();
  clearStampAnimations();
  clearVictorySequence();
  offline.starter = offline.starter === 'X' ? 'O' : 'X';
  offline.game = window.JV2Game.createGame(offline.starter);
  syncOfflineView();
  if (offline.mode !== 'local' && offline.starter === 'O') {
    scheduleBotMove(420);
  }
}

function handle(m) {
  if (m.type === 'joined') {
    offline = null;
    clearBotTimer();
    prevCells = null;
    prevBoardWinners = null;
    prevPhase = null;
    peekBoard = false;
    lastQrCode = null;
    lastFxKey = '';
    clearStampAnimations();
    clearVictorySequence();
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
  clearTimeout(pollTimer); pollTimer = null;
  saveSession(null); view = null; offline = null;
  prevCells = null; prevBoardWinners = null; prevPhase = null;
  peekBoard = false; hoveredCell = null; lastQrCode = null; lastFxKey = '';
  clearBotTimer();
  clearPreview();
  clearStampAnimations();
  clearVictorySequence();
  $('#board-fx').innerHTML = '';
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
const boardFx = $('#board-fx');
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
function findLocalLine(cells) {
  for (const line of LINES) {
    const [a, b, c] = line;
    if (cells[a] && cells[a] === cells[b] && cells[a] === cells[c]) return line;
  }
  return null;
}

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
    const b = +cell.dataset.b, c = +cell.dataset.c;
    if (offline) playOfflineMove(b, c);
    else send({ type: 'move', b, c });
  }
});

// ---------- carimbo ao conquistar mini-tabuleiro ----------
function triggerBoardStamp(b, cells, winner) {
  const el = localEls[b];
  if (stampTimers.has(b)) {
    clearTimeout(stampTimers.get(b));
    stampTimers.delete(b);
  }
  el.classList.remove('stamping', 'stamp-in');
  el.querySelectorAll('.local-win-cell').forEach((c) => c.classList.remove('local-win-cell'));

  const line = (winner === 'X' || winner === 'O') ? findLocalLine(cells) : null;
  if (line && !reducedMotion()) {
    el.classList.add('stamping');
    const cellEls = el.querySelectorAll('.cell');
    for (const idx of line) cellEls[idx].classList.add('local-win-cell');
    const t1 = setTimeout(() => {
      for (const idx of line) cellEls[idx].classList.remove('local-win-cell');
      el.classList.remove('stamping');
      el.classList.add('stamp-in');
      const t2 = setTimeout(() => {
        el.classList.remove('stamp-in');
        stampTimers.delete(b);
      }, 360);
      stampTimers.set(b, t2);
    }, 340);
    stampTimers.set(b, t1);
  } else {
    el.classList.add('stamp-in');
    const t = setTimeout(() => {
      el.classList.remove('stamp-in');
      stampTimers.delete(b);
    }, 360);
    stampTimers.set(b, t);
  }
}

// ---------- camada SVG (linha vencedora global) ----------
function centerRelative(el, parentRect) {
  const r = el.getBoundingClientRect();
  return {
    x: r.left - parentRect.left + r.width / 2,
    y: r.top - parentRect.top + r.height / 2,
    w: r.width,
    h: r.height,
  };
}

function drawBoardFx(force = false) {
  if (!view || $('#game').hidden) {
    boardFx.innerHTML = '';
    lastFxKey = '';
    return;
  }
  const g = view.game;
  const fxKey = JSON.stringify([g.winLine, g.winner]);
  if (!force && fxKey === lastFxKey) return;

  const br = board.getBoundingClientRect();
  if (br.width < 10 || br.height < 10) return;

  lastFxKey = fxKey;
  boardFx.setAttribute('viewBox', `0 0 ${br.width} ${br.height}`);

  if (g.winLine && g.winner) {
    const a = centerRelative(localEls[g.winLine[0]], br);
    const c = centerRelative(localEls[g.winLine[2]], br);
    const dx = c.x - a.x, dy = c.y - a.y;
    const dist = Math.hypot(dx, dy) || 1;
    const pad = a.w * 0.16;
    const ux = dx / dist, uy = dy / dist;
    const x1 = a.x - ux * pad, y1 = a.y - uy * pad;
    const x2 = c.x + ux * pad, y2 = c.y + uy * pad;
    const len = Math.hypot(x2 - x1, y2 - y1);
    boardFx.innerHTML =
      `<line class="fx-win-line ${g.winner}" x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" ` +
      `x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke-dasharray="${len.toFixed(1)}" style="--len:${len.toFixed(1)}"/>`;
    return;
  }

  boardFx.innerHTML = '';
}

let fxResizeRaf = 0;
function scheduleFxRedraw() {
  if (fxResizeRaf) return;
  fxResizeRaf = requestAnimationFrame(() => {
    fxResizeRaf = 0;
    drawBoardFx(true);
  });
}
if (typeof ResizeObserver !== 'undefined') {
  new ResizeObserver(scheduleFxRedraw).observe(board);
} else {
  window.addEventListener('resize', scheduleFxRedraw);
}

// ---------- confete na vitória ----------
let confettiRaf = 0;
function launchConfetti() {
  if (reducedMotion()) return;
  const canvas = $('#confetti');
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  if (confettiRaf) cancelAnimationFrame(confettiRaf);
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = window.innerWidth, h = window.innerHeight;
  canvas.width = Math.floor(w * dpr);
  canvas.height = Math.floor(h * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const colors = ['#22c55e', '#3b82f6', '#ec4899', '#f59e0b', '#a855f7', '#06b6d4'];
  const particles = Array.from({ length: 85 }, () => {
    const angle = -Math.PI / 2 + (Math.random() - 0.5) * 1.4;
    const speed = 5 + Math.random() * 9;
    return {
      x: w * (0.2 + Math.random() * 0.6),
      y: h * 0.35 + (Math.random() - 0.5) * 80,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed - 3,
      size: 6 + Math.random() * 6,
      rot: Math.random() * Math.PI * 2,
      vrot: (Math.random() - 0.5) * 0.25,
      color: colors[Math.floor(Math.random() * colors.length)],
    };
  });

  const start = performance.now();
  const duration = 2600;
  function step(now) {
    const elapsed = now - start;
    if (elapsed >= duration) {
      ctx.clearRect(0, 0, w, h);
      confettiRaf = 0;
      return;
    }
    ctx.clearRect(0, 0, w, h);
    const alpha = elapsed > duration - 700 ? Math.max(0, (duration - elapsed) / 700) : 1;
    ctx.globalAlpha = alpha;
    for (const p of particles) {
      p.vy += 0.26;
      p.vx *= 0.99;
      p.x += p.vx;
      p.y += p.vy;
      p.rot += p.vrot;
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.size / 2, -p.size * 0.35, p.size, p.size * 0.7);
      ctx.restore();
    }
    confettiRaf = requestAnimationFrame(step);
  }
  confettiRaf = requestAnimationFrame(step);
}

// ---------- resumo estilo Termo (os 9 mini-tabuleiros completos) ----------
function buildShareSummary() {
  if (!view) return '';
  const g = view.game;
  const map = (PIECE_SETS[pieceSet] && PIECE_SETS[pieceSet].share) || PIECE_SETS.classic.share;
  const moves = countCells(g.cells);
  let outcome;
  if (view.phase === 'draw') {
    outcome = 'Empate!';
  } else if (offline && offline.mode === 'local') {
    outcome = `Jogador ${g.winner === 'X' ? '1' : '2'} venceu! 🎉`;
  } else if (offline) {
    const botLabel = offline.mode === 'bot-smart' ? 'Bot (Inteligente)' : 'Bot (Aleatório)';
    outcome = g.winner === 'X' ? `Vitória contra ${botLabel}! 🎉` : `Derrota para ${botLabel}`;
  } else {
    outcome = g.winner === view.you ? 'Vitória! 🎉' : 'Derrota';
  }
  const blocks = [];
  for (let br = 0; br < 3; br++) {
    const blockLines = [];
    for (let cr = 0; cr < 3; cr++) {
      const miniRows = [];
      for (let bc = 0; bc < 3; bc++) {
        const b = br * 3 + bc;
        let row = '';
        for (let cc = 0; cc < 3; cc++) {
          const v = g.cells[b][cr * 3 + cc];
          row += v ? map[v] : map.empty;
        }
        miniRows.push(row);
      }
      blockLines.push(miniRows.join(' '));
    }
    blocks.push(blockLines.join('\n'));
  }
  return `Jogo da Velha 2\n${outcome} (${moves} lances)\n\n${blocks.join('\n\n')}`;
}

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
    prevBoardWinners = Array(9).fill(null);
    clearStampAnimations();
  }

  if (!done) {
    peekBoard = false;
    if (resultDelayActive) clearVictorySequence();
  }

  $('#lobby').hidden = true; $('#game').hidden = false;
  if (offline) {
    $('#room-label').innerHTML = offline.mode === 'local'
      ? '<strong>Modo Local</strong> (2 jogadores)'
      : offline.mode === 'bot-smart'
        ? '<strong>Vs Bot</strong> (Inteligente)'
        : '<strong>Vs Bot</strong> (Aleatório)';
  } else {
    $('#room-label').innerHTML = `Sala <strong id="room-code">${view.code}</strong>`;
  }
  $('#invite').hidden = !!offline || view.phase !== 'waiting';

  if (!offline && view.phase === 'waiting' && lastQrCode !== view.code) {
    const qrBox = $('#invite-qr');
    if (typeof window.renderQRCodeSvg === 'function') {
      try {
        qrBox.innerHTML = window.renderQRCodeSvg(inviteLink());
        qrBox.hidden = false;
      } catch {
        qrBox.hidden = true;
      }
    }
    lastQrCode = view.code;
  }

  // Placar e indicação de quem joga
  const labelX = offline
    ? (offline.mode === 'local' ? 'Jogador 1' : 'Você')
    : (you === 'X' ? 'Você' : 'Adversário');
  const labelO = offline
    ? (offline.mode === 'local' ? 'Jogador 2' : 'Bot')
    : (you === 'O' ? 'Você' : 'Adversário');

  $('#score').innerHTML =
    `<div class="X${playing && g.turn === 'X' ? ' turn' : ''}">${labelX} (${piece('X')})<b>${view.scores.X}</b></div>` +
    `<div>Empates<b>${view.scores.D}</b></div>` +
    `<div class="O${playing && g.turn === 'O' ? ' turn' : ''}">${labelO} (${piece('O')})<b>${view.scores.O}</b></div>`;

  const st = $('#status');
  st.className = playing ? g.turn : '';
  if (offline && offline.mode === 'local') {
    st.textContent = playing
      ? (g.turn === 'X' ? `Vez de Jogador 1 (${piece('X')}).` : `Vez de Jogador 2 (${piece('O')}).`)
      : 'Fim da partida';
  } else if (offline) {
    st.textContent = playing
      ? (myTurn ? `Sua vez! Você joga com ${piece('X')}.` : 'Bot está pensando…')
      : 'Fim da partida';
  } else {
    st.textContent = view.phase === 'waiting' ? 'Aguardando o segundo jogador…'
      : playing ? (myTurn ? `Sua vez! Você joga com ${piece(you)}.` : `Vez do adversário (${piece(opp)}).`) : 'Fim da partida';
  }

  if (view.phase !== 'waiting' && !view.opponentConnected) banner('O adversário desconectou. A partida está pausada até ele voltar.');
  else banner('');

  let placedMark = null;
  let capturedCount = 0;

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
    if (prevBoardWinners !== null && prevBoardWinners[b] === null && w !== null) {
      capturedCount++;
      triggerBoardStamp(b, g.cells[b], w);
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
        placedMark = v;
        cell.classList.remove('pop');
        void cell.offsetWidth;
        cell.classList.add('pop');
      } else if (!v) {
        cell.classList.remove('pop');
      }
    });
  });

  // Efeitos sonoros, vibração, sequência de vitória (linha -> confete -> overlay)
  const justFinished = prevPhase === 'playing' && done;
  if (justFinished) {
    if (view.phase === 'won') {
      const celebrate = (offline && offline.mode === 'local') || g.winner === you;
      if (reducedMotion()) {
        if (celebrate) { sfx.win(); vibrate([35, 35, 35, 35, 90]); }
        else sfx.lose();
      } else {
        clearVictorySequence();
        resultDelayActive = true;
        if (placedMark) sfx.place(placedMark);
        confettiDelayTimer = setTimeout(() => {
          launchConfetti();
          if (celebrate) { sfx.win(); vibrate([35, 35, 35, 35, 90]); }
          else sfx.lose();
        }, 1150);
        resultRevealTimer = setTimeout(() => {
          resultDelayActive = false;
          render();
        }, 2150);
      }
    } else {
      sfx.draw();
    }
  } else if (placedMark !== null) {
    if (!offline && document.hidden && placedMark === opp) {
      sfx.bgNotify();
    } else if (capturedCount > 0) {
      sfx.capture();
      vibrate([25, 35, 45]);
    } else {
      sfx.place(placedMark);
      vibrate(15);
    }
  }

  prevCells = cloneCells(g.cells);
  prevBoardWinners = g.boardWinners.slice();
  prevPhase = view.phase;

  if (hoveredCell && !hoveredCell.disabled) showPreview(hoveredCell);
  else { hoveredCell = null; clearPreview(); }

  // Resultado, "Ver tabuleiro", "Copiar resumo" e nova partida
  let resultText;
  if (view.phase === 'draw') {
    resultText = 'Empate!';
  } else if (offline && offline.mode === 'local') {
    resultText = g.winner === 'X' ? `Jogador 1 (${piece('X')}) venceu! 🎉` : `Jogador 2 (${piece('O')}) venceu! 🎉`;
  } else if (offline) {
    resultText = g.winner === 'X' ? 'Você venceu! 🎉' : 'O Bot venceu.';
  } else {
    resultText = g.winner === you ? 'Você venceu! 🎉' : 'Você perdeu.';
  }
  const showOverlay = done && !peekBoard && !resultDelayActive;
  $('#result').hidden = !showOverlay;
  $('#result-bar').hidden = !(done && peekBoard && !resultDelayActive);
  if (done) {
    $('#result-text').textContent = resultText;
    $('#result-bar-text').textContent = resultText;
    const btn = $('#btn-rematch');
    if (offline) {
      btn.disabled = false;
      btn.textContent = 'Nova partida';
    } else {
      btn.disabled = view.rematch.you;
      btn.textContent = view.rematch.you ? 'Aguardando o adversário…' : view.rematch.opponent ? 'Aceitar nova partida' : 'Nova partida';
    }
  }

  drawBoardFx();
  updateTitle();
}

// ---------- botões ----------
$('#btn-create').onclick = () => send({ type: 'create' });
$('#btn-join').onclick = () => send({ type: 'join', code: $('#code').value.trim() });
$('#btn-local').onclick = () => startOffline('local');
$('#btn-bot-random').onclick = () => startOffline('bot-random');
$('#btn-bot-smart').onclick = () => startOffline('bot-smart');
$('#code').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#btn-join').click(); });
$('#btn-rematch').onclick = () => { if (offline) offlineRematch(); else send({ type: 'rematch' }); };
$('#btn-peek').onclick = () => { peekBoard = true; render(); };
$('#btn-show-result').onclick = () => { peekBoard = false; render(); };
$('#btn-leave').onclick = () => { if (!offline) send({ type: 'leave' }); toLobby(''); };
$('#btn-result-menu').onclick = () => { if (!offline) send({ type: 'leave' }); toLobby(''); };
$('#btn-copy').onclick = async () => {
  const text = inviteLink();
  try { await navigator.clipboard.writeText(text); banner('Link copiado! Código: ' + view.code, 2500); }
  catch { prompt('Copie o link da sala:', text); }
};
$('#btn-share').onclick = async () => {
  const text = buildShareSummary();
  const btn = $('#btn-share');
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = 'Resumo copiado!';
    setTimeout(() => { btn.textContent = 'Copiar resumo'; }, 2000);
  } catch {
    prompt('Copie o resumo da partida:', text);
  }
};

if (session) send({ type: 'rejoin', code: session.code, token: session.token });
else if (autoJoin) {
  send({ type: 'join', code: autoJoin });
  autoJoin = null;
}
