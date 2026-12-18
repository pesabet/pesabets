const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const cfg = require('./config');

const pool = new Pool({ connectionString: cfg.databaseUrl });
pool.on('error', (e) => console.error('pg pool error', e.message));

async function tx(fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

class InsufficientFunds extends Error {}

// Every balance change goes through credit/debit so it always has a ledger row.
async function credit(c, userId, amount, type, roundId) {
  const { rows } = await c.query('UPDATE users SET balance = balance + $2 WHERE id = $1 RETURNING balance', [userId, amount]);
  if (!rows.length) throw new Error('Unknown user');
  const balance = Number(rows[0].balance);
  await c.query(
    'INSERT INTO ledger (user_id, type, amount, balance_after, round_id) VALUES ($1,$2,$3,$4,$5)',
    [userId, type, amount, balance, roundId || null]
  );
  return balance;
}

async function debit(c, userId, amount, type, roundId) {
  const { rows } = await c.query(
    'UPDATE users SET balance = balance - $2 WHERE id = $1 AND balance >= $2 RETURNING balance',
    [userId, amount]
  );
  if (!rows.length) throw new InsufficientFunds('Insufficient balance');
  const balance = Number(rows[0].balance);
  await c.query(
    'INSERT INTO ledger (user_id, type, amount, balance_after, round_id) VALUES ($1,$2,$3,$4,$5)',
    [userId, type, -amount, balance, roundId || null]
  );
  return balance;
}

async function balance(userId) {
  const { rows } = await pool.query('SELECT balance FROM users WHERE id = $1', [userId]);
  return rows.length ? Number(rows[0].balance) : 0;
}

// Creates the tables on first start, so hosted databases need no manual setup.
async function init() {
  const { rows } = await pool.query("SELECT to_regclass('public.users') AS t");
  if (rows[0].t) return;
  await pool.query(fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8'));
  console.log('Database tables created');
}

module.exports = { pool, tx, credit, debit, balance, init, InsufficientFunds };
