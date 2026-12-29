import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import {
  signSessionToken,
  getSessionFromRequest,
  makeSessionCookie,
  clearSessionCookie
} from './auth.mjs';
import {
  isDbConfigured,
  isDbReady,
  initDatabase,
  registerUser,
  loginUser,
  getUserPublic,
  getLeaderboard,
  buyOrEquipRacket,
  recordMatchResult,
  adminActionDb
} from './db.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_INDEX = path.resolve(__dirname, '../../public/index.html');

// Inicializa PostgreSQL (Netlify Database) si NETLIFY_DATABASE_URL / DATABASE_URL está definida
await initDatabase();

const IS_PROD = process.env.NODE_ENV === 'production' || Boolean(process.env.NETLIFY);

function readJsonBody(req, maxBytes = 16384) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) { reject(Object.assign(new Error('Body demasiado grande'), { status: 413 })); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (_) {
        reject(Object.assign(new Error('JSON inválido'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendHttpJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...extraHeaders });
  res.end(JSON.stringify(data));
}

async function requireAuth(req) {
  const sess = getSessionFromRequest(req);
  if (!sess) throw Object.assign(new Error('No autenticado'), { status: 401 });
  const user = await getUserPublic(sess.sub);
  if (!user) throw Object.assign(new Error('Sesión inválida'), { status: 401 });
  return user;
}

async function requireAdmin(req) {
  const user = await requireAuth(req);
  // Verificación real contra PostgreSQL — nunca confía en el cliente
  if (user.role !== 'admin') throw Object.assign(new Error('Acceso denegado: solo admin'), { status: 403 });
  return user;
}

// Hooks opcionales de @netlify/server (Early Access)
let onShutdown = null;
let onHealthCheck = null;
try {
  const ns = await import('@netlify/server');
  onShutdown = ns.onShutdown;
  onHealthCheck = ns.onHealthCheck;
} catch (_) {
  // Permite ejecutar en local aunque @netlify/server no esté instalado.
}

/* =========================================================
   CONSTANTES DEL MUNDO Y TENIS (1:1 con el cliente vertical)
   ========================================================= */
const MAP_W = 1480;
const MAP_H = 980;
const PLAYER_R = 16;
const WORLD_WALLS = [
  { x: 0, y: 0, w: MAP_W, h: 48 },
  { x: 0, y: MAP_H - 40, w: MAP_W, h: 40 },
  { x: 0, y: 0, w: 40, h: MAP_H },
  { x: MAP_W - 40, y: 0, w: 40, h: MAP_H },
  { x: 110, y: 120, w: 220, h: 130 }, // Tienda
  { x: 610, y: 95, w: 260, h: 135 },  // Club House
  { x: 675, y: 425, w: 130, h: 100 }  // Fuente
];

const RACKET_STATS = {
  wood:     { pwr: 1.00, spd: 1.00 },
  graphite: { pwr: 1.12, spd: 1.05 },
  carbon:   { pwr: 1.24, spd: 1.10 },
  titan:    { pwr: 1.38, spd: 1.16 }
};

// Cancha vertical: x ∈ [-112, 112] (ancho singles), y ∈ [-240, 240] (largo), red en y = 0
const COURT_HALF_X = 112;
const COURT_HALF_Y = 240;
const NET_H = 26;
const GRAVITY = 280;
const AIR_DRAG = 0.08;

const SURFACES = {
  clay:  { speed: 0.94, bounce: 0.78, friction: 0.80 },
  grass: { speed: 1.04, bounce: 0.65, friction: 0.90 },
  hard:  { speed: 1.02, bounce: 0.74, friction: 0.85 }
};

const TICK_HZ = 30;
const TICK_DT = 1 / TICK_HZ;
const TARGET_GAMES = 2;
const MAX_PLAZA_SPEED = 255;
const MAX_MATCH_SPEED = 186;
const HIT_RADIUS = 62;
const HIT_MAX_Z = 92;

const ALLOWED_SHOTS = new Set(['liftado', 'cortado', 'plano', 'globo', 'dejada', 'falso', 'remate', 'super']);

/* =========================================================
   ESTADO EN MEMORIA (Solo jugadores reales — 0 bots)
   ========================================================= */
const clients = new Map();
const queues = { clay: [], grass: [], hard: [] };
const matches = new Map();
const rateLimiter = new Map();

function sanitizeName(raw) {
  const cleaned = String(raw || 'Tenista')
    .replace(/[^\p{L}\p{N}_.\- ]/gu, '')
    .trim()
    .slice(0, 10);
  return cleaned.length >= 2 ? cleaned : 'Tenista';
}
function sanitizeRacket(raw) { return RACKET_STATS[raw] ? raw : 'wood'; }
function sanitizeSurface(raw) { return SURFACES[raw] ? raw : null; }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function round1(n) { return Math.round(n * 10) / 10; }
function round2(n) { return Math.round(n * 100) / 100; }

function shapeAim(v) {
  const m = Math.abs(v);
  if (m < 0.12) return 0;
  return clamp(Math.sign(v) * Math.pow(m, 0.55), -1, 1);
}

function collidesWorld(nx, ny) {
  for (const w of WORLD_WALLS) {
    if (
      nx + PLAYER_R > w.x && nx - PLAYER_R < w.x + w.w &&
      ny + PLAYER_R > w.y && ny - PLAYER_R < w.y + w.h
    ) return true;
  }
  return false;
}

function sendJson(ws, payload) {
  if (ws && ws.readyState === 1) {
    try { ws.send(JSON.stringify(payload)); } catch (_) {}
  }
}

function removeFromQueues(id) {
  for (const s of ['clay', 'grass', 'hard']) {
    const idx = queues[s].indexOf(id);
    if (idx !== -1) queues[s].splice(idx, 1);
  }
}

function broadcastPlaza() {
  const list = [];
  for (const c of clients.values()) {
    if (!c.matchId) {
      list.push({
        id: c.id, name: c.name,
        x: round1(c.x), y: round1(c.y),
        elo: c.elo, racket: c.racket
      });
    }
  }
  const msg = JSON.stringify({ t: 'plaza_state', online: clients.size, players: list });
  for (const c of clients.values()) {
    if (!c.matchId && c.ws.readyState === 1) {
      try { c.ws.send(msg); } catch (_) {}
    }
  }
}

/* =========================================================
   FÍSICA VERTICAL LIGERA (idéntica al cliente)
   ========================================================= */
function solveShotVelocity(fromX, fromY, fromZ, targetX, targetY, flightTime, spin, surfSpeed) {
  const gEff = GRAVITY + spin * 48;
  const k = AIR_DRAG;
  let T = Math.max(0.42, flightTime / surfSpeed);
  const make = (dur) => {
    const E = (1 - Math.exp(-k * dur)) / k;
    return {
      vx: (targetX - fromX) / E,
      vy: (targetY - fromY) / E,
      vz: (gEff * dur / k - fromZ) / E - gEff / k
    };
  };
  let v = make(T);
  if (fromY * targetY < 0) {
    for (let i = 0; i < 12; i++) {
      const ratio = 1 + (fromY * k) / v.vy;
      if (ratio <= 0.02) break;
      const tNet = -Math.log(ratio) / k;
      const ENet = (1 - Math.exp(-k * tNet)) / k;
      const zNet = fromZ + (v.vz + gEff / k) * ENet - (gEff * tNet) / k;
      if (zNet > NET_H + 6) break;
      T *= 1.07;
      v = make(T);
    }
  }
  return v;
}

function stepBallPhysics(ball, surf, dt) {
  const prevY = ball.y;
  const gEff = GRAVITY + (ball.spin || 0) * 48;
  const drag = Math.max(0, 1 - AIR_DRAG * dt);
  ball.vz -= (gEff + AIR_DRAG * ball.vz) * dt;
  ball.vx *= drag; ball.vy *= drag;
  ball.x += ball.vx * dt; ball.y += ball.vy * dt; ball.z += ball.vz * dt;

  let hitNet = false, clippedCord = false, bounced = false;
  if (prevY * ball.y <= 0 && Math.abs(prevY - ball.y) > 0.01 && Math.abs(ball.x) < COURT_HALF_X + 34) {
    const t = Math.abs(prevY) / (Math.abs(prevY) + Math.abs(ball.y));
    const zAtNet = ball.z - ball.vz * dt * (1 - t);
    if (zAtNet < NET_H - 6) {
      ball.y = prevY > 0 ? 4 : -4;
      ball.vy *= -0.15; ball.vx *= 0.4; ball.vz = Math.min(ball.vz, 48);
      ball.netted = true; hitNet = true;
    } else if (zAtNet < NET_H + 5) {
      ball.vy *= 0.45; ball.vx *= 0.62; ball.vz = Math.max(ball.vz, 68);
      clippedCord = true;
    }
  }
  if (ball.z <= 0) {
    ball.z = 0;
    if (ball.vz < -16) {
      const sp = ball.spin || 0;
      const eBase = sp > 0.2 ? 0.78 : sp < -0.2 ? 0.56 : 0.68;
      const fBase = sp > 0.2 ? 0.92 : sp < -1.0 ? 0.40 : sp < -0.2 ? 0.64 : 0.78;
      const surfB = (surf.bounce - 0.72) * 0.45;
      const surfF = (surf.friction - 0.85) * 0.45;
      ball.vz = -ball.vz * clamp(eBase + surfB, 0.45, 0.88);
      ball.vx *= clamp(fBase + surfF, 0.35, 0.96);
      ball.vy *= clamp(fBase + surfF, 0.35, 0.96);
      ball.spin *= 0.40;
      ball.bounces++;
      bounced = true;
    } else { ball.vz = 0; }
  }
  return { bounced, hitNet, clippedCord };
}

function shotTargetCoords(side, type, ax, ay) {
  const dirY = side === 'p1' ? -1 : 1;
  let d = 182;
  if (type === 'liftado') d = 190;
  else if (type === 'cortado') d = 165;
  else if (type === 'globo') d = 212;
  else if (type === 'dejada') d = 56;
  else if (type === 'plano') d = 202;
  else if (type === 'super') d = 214;
  else if (type === 'falso') d = 52;
  else if (type === 'remate') d = 166;
  const ady = shapeAim(ay) * (-dirY);
  const ty = dirY * clamp(d + (ady < 0 ? -ady * 32 : -ady * 38), 42, 224);
  const tx = clamp(shapeAim(ax) * 98, -102, 102);
  return { tx, ty };
}

/* =========================================================
   MOTOR AUTORITATIVO 1v1 DE TENIS
   ========================================================= */
function createMatch(p1, p2, surfaceKey) {
  const id = crypto.randomUUID();
  const surf = SURFACES[surfaceKey];
  const m = {
    id, surfaceKey, surf,
    p1Id: p1.id, p2Id: p2.id,
    p1UserId: p1.userId || null, p2UserId: p2.userId || null,
    p1Name: p1.name, p2Name: p2.name,
    p1Racket: p1.racket, p2Racket: p2.racket,
    p1Elo: p1.elo, p2Elo: p2.elo,
    state: 'serve',
    server: 'p1',
    pts1: 0, pts2: 0, g1: 0, g2: 0,
    banner: `Saca ${p1.name}`,
    bannerTimer: 0,
    lastHitter: null,
    fx: [],
    p1: { x: 0, y: 236,  swing: 0, dive: 0, down: 0, stun: 0, dir: 1, vx: 0, power: 0, input: { mx: 0, my: 0 } },
    p2: { x: 0, y: -236, swing: 0, dive: 0, down: 0, stun: 0, dir: 1, vx: 0, power: 0, input: { mx: 0, my: 0 } },
    ball: { x: 0, y: 222, z: 22, vx: 0, vy: 0, vz: 0, spin: 0, bounces: 0, toss: 0, netted: false }
  };

  p1.matchId = id;
  p2.matchId = id;
  matches.set(id, m);

  sendJson(p1.ws, {
    t: 'match_start', matchId: id, surface: surfaceKey, side: 'p1',
    rivalName: p2.name, rivalElo: p2.elo, targetGames: TARGET_GAMES
  });
  sendJson(p2.ws, {
    t: 'match_start', matchId: id, surface: surfaceKey, side: 'p2',
    rivalName: p1.name, rivalElo: p1.elo, targetGames: TARGET_GAMES
  });
  broadcastMatchState(m);
}

function resetServe(m) {
  m.state = 'serve';
  const isP1 = m.server === 'p1';
  m.p1.x = 0; m.p1.y = 236;  m.p1.dive = 0; m.p1.down = 0; m.p1.stun = 0; m.p1.vx = 0;
  m.p2.x = 0; m.p2.y = -236; m.p2.dive = 0; m.p2.down = 0; m.p2.stun = 0; m.p2.vx = 0;
  m.ball.x = 0;
  m.ball.y = isP1 ? 222 : -222;
  m.ball.z = 22;
  m.ball.vx = 0; m.ball.vy = 0; m.ball.vz = 0; m.ball.spin = 0;
  m.ball.bounces = 0; m.ball.toss = 0; m.ball.netted = false;
  m.lastHitter = null;
  m.banner = isP1 ? `Saca ${m.p1Name}` : `Saca ${m.p2Name}`;
  m.bannerTimer = 0;
}

function awardPoint(m, winnerSide, reason) {
  if (m.state === 'point' || m.state === 'end') return;
  m.state = 'point';
  m.bannerTimer = 1.4;
  m.fx.push({ type: 'point', x: round1(m.ball.x), y: round1(m.ball.y) });

  if (winnerSide === 'p1') {
    m.pts1++;
    m.banner = reason ? `Punto ${m.p1Name} (${reason})` : `Punto ${m.p1Name}`;
  } else {
    m.pts2++;
    m.banner = reason ? `Punto ${m.p2Name} (${reason})` : `Punto ${m.p2Name}`;
  }

  let gameWonBy = null;
  if (m.pts1 >= 4 && m.pts1 - m.pts2 >= 2) gameWonBy = 'p1';
  if (m.pts2 >= 4 && m.pts2 - m.pts1 >= 2) gameWonBy = 'p2';
  if (gameWonBy) {
    m.pts1 = 0; m.pts2 = 0;
    if (gameWonBy === 'p1') m.g1++; else m.g2++;
    m.server = m.server === 'p1' ? 'p2' : 'p1';
    m.banner = `Juego para ${gameWonBy === 'p1' ? m.p1Name : m.p2Name}`;
  }

  if (m.g1 >= TARGET_GAMES || m.g2 >= TARGET_GAMES) {
    finishMatch(m, m.g1 > m.g2 ? 'p1' : 'p2', 'final');
  }
}

async function finishMatch(m, winnerSide, reason) {
  if (m._finished) return;
  m._finished = true;
  m.state = 'end';
  m.bannerTimer = 2.4;
  const p1 = clients.get(m.p1Id);
  const p2 = clients.get(m.p2Id);
  let eloDelta = 0;
  if (isDbReady() && m.p1UserId && m.p2UserId && m.p1UserId !== m.p2UserId) {
    const winnerUserId = winnerSide === 'p1' ? m.p1UserId : m.p2UserId;
    const saved = await recordMatchResult({
      surface: m.surfaceKey,
      p1UserId: m.p1UserId,
      p2UserId: m.p2UserId,
      winnerUserId,
      scoreSummary: `${m.g1}-${m.g2} (${reason})`
    });
    eloDelta = saved.eloDelta || 0;
  }
  const payload = {
    t: 'match_end', matchId: m.id, winnerSide, reason,
    g1: m.g1, g2: m.g2, eloDelta
  };
  if (p1) {
    p1.matchId = null;
    if (p1.userId && isDbReady()) {
      const u1 = await getUserPublic(p1.userId);
      if (u1) { p1.elo = u1.elo; p1.name = u1.name; p1.racket = u1.racket; }
    }
    sendJson(p1.ws, payload);
  }
  if (p2) {
    p2.matchId = null;
    if (p2.userId && isDbReady()) {
      const u2 = await getUserPublic(p2.userId);
      if (u2) { p2.elo = u2.elo; p2.name = u2.name; p2.racket = u2.racket; }
    }
    sendJson(p2.ws, payload);
  }
  matches.delete(m.id);
}

function handleShot(m, side, shotType, aimX, aimY, chargeRaw) {
  const player = side === 'p1' ? m.p1 : m.p2;
  const rival = side === 'p1' ? m.p2 : m.p1;
  const rk = RACKET_STATS[side === 'p1' ? m.p1Racket : m.p2Racket] || RACKET_STATS.wood;
  const charge = clamp(Number(chargeRaw) || 0, 0, 1);
  const dirY = side === 'p1' ? -1 : 1;
  const ax = clamp(Number(aimX) || 0, -1, 1);
  const ay = clamp(Number(aimY) || 0, -1, 1);

  if (player.down > 0) return;

  // Saque en 2 tiempos fijo al centro (x = 0)
  if (m.state === 'serve') {
    if (m.server !== side) return;
    if (!m.ball.toss) {
      m.ball.toss = 0.001;
      m.fx.push({ type: 'toss', x: 0, y: round1(m.ball.y), side });
      return;
    }
    const pwr = clamp((m.ball.z - 22) / 52, 0, 1);
    const tx = clamp(shapeAim(ax) * 90, -96, 96);
    const ty = dirY * (94 + pwr * 26);
    const v = solveShotVelocity(0, m.ball.y, m.ball.z, tx, ty, (1.18 - pwr * 0.22) / rk.pwr, 0.5, m.surf.speed);
    m.ball.vx = v.vx; m.ball.vy = v.vy; m.ball.vz = v.vz; m.ball.spin = 0.5;
    m.ball.bounces = 0; m.ball.toss = 0; m.ball.netted = false;
    m.lastHitter = side; m.state = 'rally';
    player.swing = 0.28;
    m.fx.push({ type: pwr > 0.8 ? 'smash' : 'hit', x: 0, y: round1(m.ball.y), side, shot: pwr > 0.8 ? 'saque_potente' : 'saque' });
    return;
  }

  if (m.state !== 'rally' || m.lastHitter === side) return;

  const dx = m.ball.x - player.x;
  const dy = m.ball.y - player.y;
  const dist = Math.hypot(dx, dy);
  if (dist > HIT_RADIUS || m.ball.z > HIT_MAX_Z) {
    // Zambullida defensiva si pulsa cortado lejos de la pelota entrante
    const ballComing = (side === 'p1' && m.ball.vy > 0 && m.ball.y > 10) || (side === 'p2' && m.ball.vy < 0 && m.ball.y < -10);
    if (shotType === 'cortado' && ballComing && Math.abs(dx) >= 34 && dist <= 155 && player.dive <= 0) {
      player.dive = 0.42;
      player.dir = Math.sign(dx);
      player.vx = clamp(dx * 3.1, -290, 290);
      m.fx.push({ type: 'dive', x: round1(player.x), y: round1(player.y), side });
    }
    player.swing = 0.14;
    return;
  }

  let type = ALLOWED_SHOTS.has(shotType) ? shotType : 'liftado';
  if (m.ball.z > 44 && type === 'liftado') type = 'remate';
  if (type === 'super' && player.power < 100) type = 'plano';

  let flight = 1.34 - charge * 0.20;
  let spin = 0.88;
  if (type === 'cortado') { flight = 1.54 - charge * 0.18; spin = -0.78; }
  else if (type === 'globo') { flight = 1.98; spin = 0.36; }
  else if (type === 'dejada') { flight = 1.26; spin = -1.25; }
  else if (type === 'plano') { flight = 1.12 - charge * 0.14; spin = 0.08; }
  else if (type === 'super') { flight = 0.78; spin = 1.32; player.power = 0; rival.stun = 0.22; }
  else if (type === 'falso') { flight = 1.24; spin = -1.15; rival.stun = 0.52; }
  else if (type === 'remate') { flight = 0.72; spin = 0.65; }

  const { tx, ty } = shotTargetCoords(side, type, ax, ay);
  const v = solveShotVelocity(m.ball.x, m.ball.y, Math.max(8, m.ball.z), tx, ty, flight / rk.pwr, spin, m.surf.speed);
  m.ball.vx = v.vx; m.ball.vy = v.vy; m.ball.vz = v.vz; m.ball.spin = spin;
  m.ball.bounces = 0; m.ball.netted = false;
  m.lastHitter = side;
  player.swing = 0.28;
  if (type !== 'super') player.power = Math.min(100, player.power + 20);
  m.fx.push({
    type: (type === 'remate' || type === 'super') ? 'smash' : 'hit',
    x: round1(m.ball.x), y: round1(m.ball.y),
    side, shot: type
  });
}

function broadcastMatchState(m) {
  const p1 = clients.get(m.p1Id);
  const p2 = clients.get(m.p2Id);
  const fxOut = m.fx.length ? m.fx.splice(0, 6) : null;
  const msg = JSON.stringify({
    t: 'match_state',
    state: m.state,
    server: m.server,
    pts1: m.pts1, pts2: m.pts2,
    g1: m.g1, g2: m.g2,
    banner: m.banner,
    p1: { x: round1(m.p1.x), y: round1(m.p1.y), swing: round2(m.p1.swing), dive: round2(m.p1.dive), dir: m.p1.dir, power: m.p1.power },
    p2: { x: round1(m.p2.x), y: round1(m.p2.y), swing: round2(m.p2.swing), dive: round2(m.p2.dive), dir: m.p2.dir, power: m.p2.power },
    ball: { x: round1(m.ball.x), y: round1(m.ball.y), z: round1(m.ball.z), spin: round2(m.ball.spin), vy: round1(m.ball.vy) },
    fx: fxOut
  });
  if (p1 && p1.ws.readyState === 1) try { p1.ws.send(msg); } catch (_) {}
  if (p2 && p2.ws.readyState === 1) try { p2.ws.send(msg); } catch (_) {}
}

function tickServer() {
  for (const c of clients.values()) {
    if (c.matchId) continue;
    let { mx, my, sprint } = c.plazaInput;
    const mag = Math.hypot(mx, my);
    if (mag > 0.01) {
      if (mag > 1) { mx /= mag; my /= mag; }
      const rk = RACKET_STATS[c.racket] || RACKET_STATS.wood;
      const spd = (sprint ? MAX_PLAZA_SPEED : 172) * rk.spd;
      const nx = c.x + mx * spd * TICK_DT;
      const ny = c.y + my * spd * TICK_DT;
      if (!collidesWorld(nx, c.y)) c.x = nx;
      if (!collidesWorld(c.x, ny)) c.y = ny;
    }
  }

  for (const m of matches.values()) {
    const rk1 = RACKET_STATS[m.p1Racket] || RACKET_STATS.wood;
    const rk2 = RACKET_STATS[m.p2Racket] || RACKET_STATS.wood;

    [
      [m.p1, rk1, 24, 266, 'p1'],
      [m.p2, rk2, -266, -24, 'p2']
    ].forEach(([pl, rk, minY, maxY, side]) => {
      pl.swing = Math.max(0, pl.swing - TICK_DT);
      if (pl.stun > 0) pl.stun = Math.max(0, pl.stun - TICK_DT);
      if (pl.down > 0) { pl.down = Math.max(0, pl.down - TICK_DT); return; }
      if (pl.dive > 0) {
        pl.dive -= TICK_DT;
        pl.x = clamp(pl.x + pl.vx * TICK_DT, -148, 148);
        if (pl.dive <= 0) { pl.down = 0.36; pl.vx = 0; }
        return;
      }
      if (m.state === 'serve' && m.server === side) { pl.x = 0; return; }
      const spd = (pl.stun > 0 ? 55 : MAX_MATCH_SPEED) * rk.spd;
      pl.x = clamp(pl.x + pl.input.mx * spd * TICK_DT, -148, 148);
      pl.y = clamp(pl.y + pl.input.my * spd * TICK_DT, minY, maxY);
    });

    if (m.state === 'serve') {
      const isP1 = m.server === 'p1';
      m.ball.x = 0;
      m.ball.y = isP1 ? m.p1.y - 14 : m.p2.y + 14;
      if (m.ball.toss > 0) {
        m.ball.toss += TICK_DT;
        const t = m.ball.toss;
        m.ball.z = 22 + 195 * t - 145 * t * t;
        if (m.ball.z < 20) { m.ball.toss = 0; m.ball.z = 22; }
      } else { m.ball.z = 22; }
    } else if (m.state === 'rally') {
      const steps = 2;
      for (let i = 0; i < steps; i++) {
        const res = stepBallPhysics(m.ball, m.surf, TICK_DT / steps);
        if (res.clippedCord) m.fx.push({ type: 'cord', x: round1(m.ball.x), y: 0 });
        if (res.hitNet) {
          m.fx.push({ type: 'net', x: round1(m.ball.x), y: 0 });
          awardPoint(m, m.lastHitter === 'p1' ? 'p2' : 'p1', 'Red');
          break;
        }
        if (res.bounced) {
          m.fx.push({ type: 'bounce', x: round1(m.ball.x), y: round1(m.ball.y) });
          if (m.ball.bounces === 1) {
            const ownSide = (m.lastHitter === 'p1' && m.ball.y > 0) || (m.lastHitter === 'p2' && m.ball.y < 0);
            const outX = Math.abs(m.ball.x) > COURT_HALF_X + 6;
            const outY = Math.abs(m.ball.y) > COURT_HALF_Y + 6;
            if (ownSide) { awardPoint(m, m.lastHitter === 'p1' ? 'p2' : 'p1', 'Red'); break; }
            if (outX || outY) { awardPoint(m, m.lastHitter === 'p1' ? 'p2' : 'p1', '¡Fuera!'); break; }
          } else if (m.ball.bounces >= 2) {
            awardPoint(m, m.ball.y > 0 ? 'p2' : 'p1', '2 botes');
            break;
          }
        }
      }
      if (m.state === 'rally' && (Math.abs(m.ball.x) > 220 || Math.abs(m.ball.y) > 340)) {
        awardPoint(m, m.lastHitter === 'p1' ? 'p2' : 'p1', '¡Fuera!');
      }
    } else if (m.state === 'point') {
      m.bannerTimer -= TICK_DT;
      if (m.bannerTimer <= 0) resetServe(m);
    }
    broadcastMatchState(m);
  }
}

let tickCounter = 0;
const gameLoop = setInterval(() => {
  tickServer();
  tickCounter++;
  if (tickCounter % 3 === 0) broadcastPlaza();
}, Math.round(1000 / TICK_HZ));

// Heartbeat para limpiar sockets móviles caídos sin cierre TCP
const heartbeat = setInterval(() => {
  for (const c of clients.values()) {
    if (c.isAlive === false) {
      try { c.ws.terminate(); } catch (_) {}
      continue;
    }
    c.isAlive = false;
    try { c.ws.ping(); } catch (_) {}
  }
}, 25000);

/* =========================================================
   SERVIDOR HTTP + WEBSOCKET (/ws)
   ========================================================= */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname === '/api/health') {
      sendHttpJson(res, 200, {
        ok: true,
        dbConfigured: isDbConfigured(),
        dbReady: isDbReady(),
        online: clients.size,
        matches: matches.size,
        queues: { clay: queues.clay.length, grass: queues.grass.length, hard: queues.hard.length }
      });
      return;
    }

    if (url.pathname === '/api/auth/register' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const user = await registerUser(body);
      const token = signSessionToken(user);
      sendHttpJson(res, 201, { ok: true, user }, { 'Set-Cookie': makeSessionCookie(token, IS_PROD) });
      return;
    }

    if (url.pathname === '/api/auth/login' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const user = await loginUser(body);
      const token = signSessionToken(user);
      sendHttpJson(res, 200, { ok: true, user }, { 'Set-Cookie': makeSessionCookie(token, IS_PROD) });
      return;
    }

    if (url.pathname === '/api/auth/logout' && req.method === 'POST') {
      sendHttpJson(res, 200, { ok: true }, { 'Set-Cookie': clearSessionCookie(IS_PROD) });
      return;
    }

    if (url.pathname === '/api/auth/me' && req.method === 'GET') {
      const user = await requireAuth(req);
      sendHttpJson(res, 200, { ok: true, user });
      return;
    }

    if (url.pathname === '/api/ranking' && req.method === 'GET') {
      const ranking = await getLeaderboard(20);
      sendHttpJson(res, 200, { ok: true, ranking });
      return;
    }

    if (url.pathname === '/api/shop/action' && req.method === 'POST') {
      const user = await requireAuth(req);
      const body = await readJsonBody(req);
      const updated = await buyOrEquipRacket(user.id, String(body.racketId || ''));
      // Sincroniza en memoria si el jugador está conectado por WS
      for (const c of clients.values()) {
        if (c.userId === updated.id) c.racket = updated.racket;
      }
      sendHttpJson(res, 200, { ok: true, user: updated });
      return;
    }

    if (url.pathname === '/api/admin/action' && req.method === 'POST') {
      const admin = await requireAdmin(req);
      const body = await readJsonBody(req);
      const updated = await adminActionDb(admin.id, String(body.action || ''));
      for (const c of clients.values()) {
        if (c.userId === updated.id) {
          c.elo = updated.elo;
          c.racket = updated.racket;
        }
      }
      broadcastPlaza();
      sendHttpJson(res, 200, { ok: true, user: updated });
      return;
    }
  } catch (err) {
    sendHttpJson(res, err.status || 500, { ok: false, error: err.message || 'Error interno' });
    return;
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    try {
      const html = fs.readFileSync(PUBLIC_INDEX, 'utf8');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    } catch (_) {
      res.writeHead(404);
      res.end('public/index.html no encontrado');
      return;
    }
  }
  res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 4 });
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (url.pathname !== '/ws') { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

function checkRateLimit(id) {
  const now = Date.now();
  let bucket = rateLimiter.get(id);
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + 1000 };
    rateLimiter.set(id, bucket);
  }
  bucket.count++;
  return bucket.count <= 120;
}

wss.on('connection', async (ws, req) => {
  const id = crypto.randomUUID();
  let authUser = null;
  try {
    const sess = getSessionFromRequest(req);
    if (sess && isDbReady()) authUser = await getUserPublic(sess.sub);
  } catch (_) {}

  const session = {
    id, ws, isAlive: true,
    userId: authUser ? authUser.id : null,
    role: authUser ? authUser.role : 'guest',
    name: authUser ? authUser.name : 'Tenista',
    elo: authUser ? authUser.elo : 1000,
    racket: authUser ? authUser.racket : 'wood',
    x: 740, y: 590, matchId: null,
    plazaInput: { mx: 0, my: 0, sprint: false }
  };
  clients.set(id, session);
  ws.on('pong', () => { session.isAlive = true; });
  sendJson(ws, { t: 'welcome', id, online: clients.size, authenticated: Boolean(authUser) });
  broadcastPlaza();

  ws.on('message', (raw) => {
    if (!checkRateLimit(id)) return;
    let msg;
    try { msg = JSON.parse(raw.toString('utf8')); } catch (_) { return; }
    if (!msg || typeof msg.t !== 'string') return;

    if (msg.t === 'hello') {
      // Antitrampa: si la sesión está autenticada en BD, ignoramos nombre/raqueta enviados por el cliente
      if (!session.userId) {
        session.name = sanitizeName(msg.name);
        session.racket = sanitizeRacket(msg.racket);
      }
      broadcastPlaza();
      return;
    }

    if (msg.t === 'move') {
      const mx = clamp(Number(msg.mx) || 0, -1, 1);
      const my = clamp(Number(msg.my) || 0, -1, 1);
      if (session.matchId) {
        const m = matches.get(session.matchId);
        if (!m) return;
        const side = m.p1Id === id ? 'p1' : 'p2';
        m[side].input.mx = mx;
        m[side].input.my = my;
      } else {
        session.plazaInput.mx = mx;
        session.plazaInput.my = my;
        session.plazaInput.sprint = Boolean(msg.sprint);
      }
      return;
    }

    if (msg.t === 'shot' && session.matchId) {
      const m = matches.get(session.matchId);
      if (!m) return;
      const side = m.p1Id === id ? 'p1' : 'p2';
      handleShot(m, side, msg.shotType, msg.aimX, msg.aimY, msg.charge);
      return;
    }

    if (msg.t === 'leave_match' && session.matchId) {
      const m = matches.get(session.matchId);
      if (m) finishMatch(m, m.p1Id === id ? 'p2' : 'p1', 'disconnect');
      return;
    }

    if (msg.t === 'queue' && !session.matchId) {
      const surface = sanitizeSurface(msg.surface);
      if (!surface) return;
      removeFromQueues(id);
      const q = queues[surface];
      if (q.length > 0) {
        const rivalId = q.shift();
        const rival = clients.get(rivalId);
        if (rival && !rival.matchId && rival.id !== id) {
          createMatch(rival, session, surface);
          return;
        }
      }
      q.push(id);
      sendJson(ws, { t: 'queued', surface, waiting: q.length });
      return;
    }

    if (msg.t === 'leave_queue') {
      removeFromQueues(id);
      sendJson(ws, { t: 'queue_left' });
    }
  });

  ws.on('close', () => {
    removeFromQueues(id);
    rateLimiter.delete(id);
    if (session.matchId) {
      const m = matches.get(session.matchId);
      if (m) finishMatch(m, m.p1Id === id ? 'p2' : 'p1', 'disconnect');
    }
    clients.delete(id);
    broadcastPlaza();
  });
});

if (onHealthCheck) {
  onHealthCheck(() => ({
    online: clients.size,
    activeMatches: matches.size,
    queued: queues.clay.length + queues.grass.length + queues.hard.length
  }));
}
if (onShutdown) {
  onShutdown(() => {
    clearInterval(gameLoop);
    clearInterval(heartbeat);
    for (const c of clients.values()) {
      try { c.ws.close(1012, 'server-restart'); } catch (_) {}
    }
  });
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun) {
  const port = Number(process.env.PORT || 3000);
  server.listen(port, () => {
    console.log(`Tennis MMO Server escuchando en http://localhost:${port} (WS: /ws)`);
  });
}

export default server;
