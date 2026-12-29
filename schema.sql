-- Esquema PostgreSQL para Netlify Database (Tennis MMO)
-- Ejecutar con: netlify database migrate (o en la consola SQL de Netlify Database)

CREATE EXTENSION IF NOT EXISTS pgcrypto;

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
CREATE INDEX IF NOT EXISTS idx_matches_created_at ON matches (created_at DESC);
