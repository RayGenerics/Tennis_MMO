import { hashPassword, verifyPassword, computeEloDelta } from './auth.mjs';

const DB_URL = process.env.NETLIFY_DATABASE_URL || process.env.DATABASE_URL || '';
let pool = null;
let dbReady = false;

export const RACKET_CATALOG = {
  wood:     { price: 0,   pwr: 1.00, spd: 1.00 },
  graphite: { price: 150, pwr: 1.12, spd: 1.05 },
  carbon:   { price: 320, pwr: 1.24, spd: 1.10 },
  titan:    { price: 600, pwr: 1.38, spd: 1.16 }
};

export function isDbConfigured() {
  return Boolean(DB_URL);
}

export function isDbReady() {
  return dbReady && Boolean(pool);
}

export async function initDatabase() {
  if (!DB_URL) return false;
  try {
    const pg = await import('pg');
    const Pool = pg.default?.Pool || pg.Pool;
    pool = new Pool({
      connectionString: DB_URL,
      ssl: DB_URL.includes('localhost') || DB_URL.includes('127.0.0.1') ? false : { rejectUnauthorized: false }
    });
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        username VARCHAR(10) UNIQUE NOT NULL,
        role TEXT NOT NULL DEFAULT 'player' CHECK (role IN ('player', 'admin')),
        elo INT NOT NULL DEFAULT 1000,
        coins INT NOT NULL DEFAULT 120,
        wins INT NOT NULL DEFAULT 0,
        losses INT NOT NULL DEFAULT 0,
        equipped_racket TEXT NOT NULL DEFAULT 'wood',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS user_rackets (
        user_id UUID REFERENCES users(id) ON DELETE CASCADE,
        racket_id TEXT NOT NULL,
        PRIMARY KEY (user_id, racket_id)
      );
      CREATE TABLE IF NOT EXISTS matches (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        surface TEXT NOT NULL CHECK (surface IN ('clay', 'grass', 'hard')),
        player1_id UUID REFERENCES users(id),
        player2_id UUID REFERENCES users(id),
        winner_id UUID REFERENCES users(id),
        score_summary TEXT NOT NULL,
        elo_delta INT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_users_elo ON users (elo DESC);
    `);
    dbReady = true;
    return true;
  } catch (err) {
    console.error('[DB] No se pudo inicializar PostgreSQL:', err?.message || err);
    dbReady = false;
    return false;
  }
}

function sanitizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}
function sanitizeUsername(name) {
  return String(name || '')
    .replace(/[^\p{L}\p{N}_.\-]/gu, '')
    .trim()
    .slice(0, 10);
}

export async function getUserPublic(userId) {
  if (!isDbReady() || !userId) return null;
  const uRes = await pool.query(
    `SELECT id, email, username, role, elo, coins, wins, losses, equipped_racket
     FROM users WHERE id = $1`,
    [userId]
  );
  if (!uRes.rows.length) return null;
  const rRes = await pool.query(`SELECT racket_id FROM user_rackets WHERE user_id = $1`, [userId]);
  const owned = new Set(rRes.rows.map((r) => r.racket_id));
  owned.add('wood');
  const u = uRes.rows[0];
  return {
    id: u.id,
    email: u.email,
    name: u.username,
    role: u.role,
    elo: u.elo,
    coins: u.coins,
    wins: u.wins,
    losses: u.losses,
    racket: u.equipped_racket,
    owned: [...owned]
  };
}

export async function registerUser({ email, password, username }) {
  if (!isDbReady()) throw Object.assign(new Error('Base de datos no configurada aún'), { status: 503 });
  const cleanEmail = sanitizeEmail(email);
  const cleanName = sanitizeUsername(username);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    throw Object.assign(new Error('Email inválido'), { status: 400 });
  }
  if (cleanName.length < 2 || cleanName.length > 10) {
    throw Object.assign(new Error('El nombre debe tener entre 2 y 10 caracteres'), { status: 400 });
  }
  if (!password || String(password).length < 6) {
    throw Object.assign(new Error('La contraseña debe tener al menos 6 caracteres'), { status: 400 });
  }
  const passwordHash = hashPassword(password);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Solo el email definido en ADMIN_EMAIL recibe rol 'admin' desde el servidor
    const adminEmail = sanitizeEmail(process.env.ADMIN_EMAIL || '');
    const role = adminEmail && cleanEmail === adminEmail ? 'admin' : 'player';
    const ins = await client.query(
      `INSERT INTO users (email, password_hash, username, role)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [cleanEmail, passwordHash, cleanName, role]
    );
    const userId = ins.rows[0].id;
    await client.query(
      `INSERT INTO user_rackets (user_id, racket_id) VALUES ($1, 'wood') ON CONFLICT DO NOTHING`,
      [userId]
    );
    await client.query('COMMIT');
    return await getUserPublic(userId);
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') {
      throw Object.assign(new Error('Ese email o nombre ya está registrado'), { status: 409 });
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function loginUser({ email, password }) {
  if (!isDbReady()) throw Object.assign(new Error('Base de datos no configurada aún'), { status: 503 });
  const cleanEmail = sanitizeEmail(email);
  const res = await pool.query(
    `SELECT id, password_hash FROM users WHERE email = $1`,
    [cleanEmail]
  );
  if (!res.rows.length || !verifyPassword(password, res.rows[0].password_hash)) {
    throw Object.assign(new Error('Email o contraseña incorrectos'), { status: 401 });
  }
  return await getUserPublic(res.rows[0].id);
}

export async function getLeaderboard(limit = 20) {
  if (!isDbReady()) return [];
  const res = await pool.query(
    `SELECT username, elo, wins, losses
     FROM users
     ORDER BY elo DESC, wins DESC
     LIMIT $1`,
    [Math.max(1, Math.min(50, limit | 0))]
  );
  return res.rows.map((r, i) => ({
    rank: i + 1,
    name: r.username,
    elo: r.elo,
    wins: r.wins,
    losses: r.losses
  }));
}

export async function buyOrEquipRacket(userId, racketId) {
  if (!isDbReady()) throw Object.assign(new Error('Base de datos no configurada aún'), { status: 503 });
  const rk = RACKET_CATALOG[racketId];
  if (!rk) throw Object.assign(new Error('Raqueta inválida'), { status: 400 });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const uRes = await client.query(`SELECT coins FROM users WHERE id = $1 FOR UPDATE`, [userId]);
    if (!uRes.rows.length) throw Object.assign(new Error('Usuario no encontrado'), { status: 404 });
    const ownedRes = await client.query(
      `SELECT 1 FROM user_rackets WHERE user_id = $1 AND racket_id = $2`,
      [userId, racketId]
    );
    const alreadyOwned = racketId === 'wood' || ownedRes.rows.length > 0;
    if (!alreadyOwned) {
      if (uRes.rows[0].coins < rk.price) {
        throw Object.assign(new Error(`Necesitas ${rk.price} monedas`), { status: 400 });
      }
      await client.query(`UPDATE users SET coins = coins - $2 WHERE id = $1`, [userId, rk.price]);
      await client.query(`INSERT INTO user_rackets (user_id, racket_id) VALUES ($1, $2)`, [userId, racketId]);
    }
    await client.query(`UPDATE users SET equipped_racket = $2 WHERE id = $1`, [userId, racketId]);
    await client.query('COMMIT');
    return await getUserPublic(userId);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function recordMatchResult({ surface, p1UserId, p2UserId, winnerUserId, scoreSummary }) {
  if (!isDbReady() || !p1UserId || !p2UserId || p1UserId === p2UserId) {
    return { eloDelta: 0 };
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const res = await client.query(
      `SELECT id, elo FROM users WHERE id = ANY($1::uuid[]) FOR UPDATE`,
      [[p1UserId, p2UserId]]
    );
    const map = new Map(res.rows.map((r) => [r.id, r.elo]));
    const p1Elo = map.get(p1UserId);
    const p2Elo = map.get(p2UserId);
    if (p1Elo === undefined || p2Elo === undefined) {
      await client.query('ROLLBACK');
      return { eloDelta: 0 };
    }
    const loserUserId = winnerUserId === p1UserId ? p2UserId : p1UserId;
    const eloDelta = computeEloDelta(map.get(winnerUserId), map.get(loserUserId));

    await client.query(
      `UPDATE users SET elo = elo + $2, wins = wins + 1, coins = coins + 65 WHERE id = $1`,
      [winnerUserId, eloDelta]
    );
    await client.query(
      `UPDATE users SET elo = GREATEST(800, elo - $2), losses = losses + 1, coins = coins + 20 WHERE id = $1`,
      [loserUserId, eloDelta]
    );
    await client.query(
      `INSERT INTO matches (surface, player1_id, player2_id, winner_id, score_summary, elo_delta)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [surface, p1UserId, p2UserId, winnerUserId, scoreSummary, eloDelta]
    );
    await client.query('COMMIT');
    return { eloDelta };
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[DB] Error guardando partido:', err?.message || err);
    return { eloDelta: 0 };
  } finally {
    client.release();
  }
}

export async function adminActionDb(userId, action) {
  if (!isDbReady()) throw Object.assign(new Error('Base de datos no configurada aún'), { status: 503 });
  if (action === 'coins100') {
    await pool.query(`UPDATE users SET coins = coins + 100 WHERE id = $1`, [userId]);
  } else if (action === 'coins1000') {
    await pool.query(`UPDATE users SET coins = coins + 1000 WHERE id = $1`, [userId]);
  } else if (action === 'elo50') {
    await pool.query(`UPDATE users SET elo = elo + 50 WHERE id = $1`, [userId]);
  } else if (action === 'eloreset') {
    await pool.query(`UPDATE users SET elo = 1000 WHERE id = $1`, [userId]);
  } else if (action === 'allrackets') {
    for (const rId of Object.keys(RACKET_CATALOG)) {
      await pool.query(
        `INSERT INTO user_rackets (user_id, racket_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [userId, rId]
      );
    }
    await pool.query(`UPDATE users SET equipped_racket = 'titan' WHERE id = $1`, [userId]);
  } else {
    throw Object.assign(new Error('Acción admin desconocida'), { status: 400 });
  }
  return await getUserPublic(userId);
}
