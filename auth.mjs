import crypto from 'node:crypto';

const EPHEMERAL_SECRET = crypto.randomBytes(32).toString('hex');
function getSecret() {
  return process.env.AUTH_SECRET || EPHEMERAL_SECRET;
}

export const SESSION_COOKIE = 'tennis_mmo_session';
const TOKEN_TTL_SEC = 60 * 60 * 24 * 14; // 14 días

/* =========================================================
   CONTRASEÑAS (scrypt + salt aleatorio + timingSafeEqual)
   ========================================================= */
export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  if (!stored || typeof stored !== 'string' || !stored.includes(':')) return false;
  const [salt, keyHex] = stored.split(':');
  if (!salt || !keyHex) return false;
  const expected = Buffer.from(keyHex, 'hex');
  const actual = crypto.scryptSync(String(password), salt, expected.length);
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

/* =========================================================
   SESIONES FIRMADAS (HMAC-SHA256, estilo JWT compacto)
   ========================================================= */
function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

export function signSessionToken(user) {
  const payload = {
    sub: user.id,
    role: user.role === 'admin' ? 'admin' : 'player',
    exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SEC
  };
  const body = b64url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', getSecret()).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', getSecret()).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload.sub || typeof payload.exp !== 'number') return null;
    if (payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch (_) {
    return null;
  }
}

export function parseCookies(header) {
  const out = {};
  if (!header || typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export function getSessionFromRequest(req) {
  const cookies = parseCookies(req.headers.cookie || '');
  const token = cookies[SESSION_COOKIE];
  return verifySessionToken(token);
}

export function makeSessionCookie(token, isProd = false) {
  const attrs = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${TOKEN_TTL_SEC}`
  ];
  if (isProd) attrs.push('Secure');
  return attrs.join('; ');
}

export function clearSessionCookie(isProd = false) {
  const attrs = [
    `${SESSION_COOKIE}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0'
  ];
  if (isProd) attrs.push('Secure');
  return attrs.join('; ');
}

/* =========================================================
   CÁLCULO AUTORITATIVO DE ELO
   ========================================================= */
export function computeEloDelta(winnerElo, loserElo, k = 32) {
  const expectedWinner = 1 / (1 + Math.pow(10, (loserElo - winnerElo) / 400));
  const delta = Math.max(8, Math.round(k * (1 - expectedWinner)));
  return delta;
}
