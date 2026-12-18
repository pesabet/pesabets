const http = require('http');
const path = require('path');
const express = require('express');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { WebSocketServer } = require('ws');

const cfg = require('./config');
const db = require('./db');
const { Game, UserError } = require('./game');
const { crashPoint, sha256 } = require('./fair');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1); // behind a hosting proxy, so rate limits see real client IPs
app.use(express.json({ limit: '10kb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false });
const sign = (u) => jwt.sign({ sub: String(u.id), u: u.username }, cfg.jwtSecret, { expiresIn: '7d' });

function requireAuth(req, res, next) {
  try {
    const t = (req.headers.authorization || '').replace(/^Bearer /, '');
    req.userId = Number(jwt.verify(t, cfg.jwtSecret).sub);
    next();
  } catch {
    res.status(401).json({ error: 'Please log in' });
  }
}

app.get('/health', (req, res) => res.json({ ok: true }));

app.post('/api/register', authLimiter, async (req, res) => {
  const username = String((req.body && req.body.username) || '').toLowerCase();
  const password = req.body && req.body.password;
  if (!/^[a-z0-9_]{3,20}$/.test(username) || typeof password !== 'string' || password.length < 8) {
    return res.status(400).json({ error: 'Username: 3-20 letters, numbers or underscores. Password: at least 8 characters.' });
  }
  try {
    const hash = await bcrypt.hash(password, 12);
    const user = await db.tx(async (c) => {
      const { rows } = await c.query('INSERT INTO users (username, password_hash) VALUES ($1,$2) RETURNING id, username', [username, hash]);
      if (cfg.playMoney) await db.credit(c, rows[0].id, cfg.startingCredit, 'demo_credit', null);
      return rows[0];
    });
    res.json({ token: sign(user), user: { id: Number(user.id), username: user.username } });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'That username is taken' });
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/login', authLimiter, async (req, res) => {
  const username = String((req.body && req.body.username) || '').toLowerCase();
  const password = String((req.body && req.body.password) || '');
  try {
    const { rows } = await db.pool.query('SELECT id, username, password_hash FROM users WHERE username = $1', [username]);
    const ok = rows.length && (await bcrypt.compare(password, rows[0].password_hash));
    if (!ok) return res.status(401).json({ error: 'Wrong username or password' });
    res.json({ token: sign(rows[0]), user: { id: Number(rows[0].id), username: rows[0].username } });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/me', requireAuth, async (req, res) => {
  const { rows } = await db.pool.query('SELECT id, username, kyc_status FROM users WHERE id = $1', [req.userId]);
  if (!rows.length) return res.status(404).json({ error: 'Not found' });
  res.json({ id: Number(rows[0].id), username: rows[0].username, kycStatus: rows[0].kyc_status, balance: await db.balance(req.userId) });
});

app.get('/api/ledger', requireAuth, async (req, res) => {
  const { rows } = await db.pool.query(
    'SELECT id, type, amount, balance_after, round_id, created_at FROM ledger WHERE user_id = $1 ORDER BY id DESC LIMIT 50',
    [req.userId]
  );
  res.json(rows.map((r) => ({ ...r, id: Number(r.id), amount: Number(r.amount), balance_after: Number(r.balance_after) })));
});

// Seeds are only ever returned for rounds that have already crashed.
app.get('/api/rounds', async (req, res) => {
  const { rows } = await db.pool.query(
    "SELECT id, crash_point, server_seed_hash, server_seed, client_seed, ended_at FROM rounds WHERE status = 'crashed' ORDER BY id DESC LIMIT 20"
  );
  res.json(rows.map((r) => ({ ...r, id: Number(r.id), crash_point: parseFloat(r.crash_point) })));
});

app.get('/api/rounds/:id/verify', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Bad round id' });
  const { rows } = await db.pool.query(
    "SELECT id, server_seed, server_seed_hash, client_seed, crash_point FROM rounds WHERE id = $1 AND status = 'crashed'",
    [id]
  );
  if (!rows.length) return res.status(404).json({ error: 'Round not found or not finished' });
  const r = rows[0];
  const recomputed = crashPoint(r.server_seed, r.client_seed, id);
  res.json({
    roundId: id, serverSeed: r.server_seed, serverSeedHash: r.server_seed_hash, clientSeed: r.client_seed,
    crashPoint: parseFloat(r.crash_point), recomputed,
    valid: sha256(r.server_seed) === r.server_seed_hash && recomputed === parseFloat(r.crash_point),
  });
});

// ---- WebSocket ----
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });
const send = (ws, msg) => ws.readyState === 1 && ws.send(JSON.stringify(msg));
const broadcast = (msg) => { const s = JSON.stringify(msg); wss.clients.forEach((c) => c.readyState === 1 && c.send(s)); };
const notify = (userId, msg) => wss.clients.forEach((c) => c.userId === userId && send(c, msg));
const game = new Game(broadcast, notify);

wss.on('connection', (ws) => {
  send(ws, game.snapshot());
  ws.on('message', async (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    try {
      if (m.type === 'auth') {
        ws.userId = Number(jwt.verify(m.token, cfg.jwtSecret).sub);
        send(ws, { type: 'authed', balance: await db.balance(ws.userId) });
      } else if (!ws.userId) {
        throw new UserError('Please log in first');
      } else if (m.type === 'bet') {
        const amount = Math.round(Number(m.amount) * 100); // client sends credits, server works in cents
        const auto = Number(m.auto) >= 1.01 ? Math.round(Number(m.auto) * 100) / 100 : null;
        send(ws, { type: 'bet_ok', balance: await game.placeBet(ws.userId, amount, auto) });
      } else if (m.type === 'cashout') {
        await game.cashout(ws.userId);
      }
    } catch (e) {
      const known = e instanceof UserError;
      send(ws, { type: 'error', message: known ? e.message : e.name === 'JsonWebTokenError' ? 'Invalid session' : 'Request failed' });
      if (!known && e.name !== 'JsonWebTokenError') console.error(e);
    }
  });
});

db.init().then(() => server.listen(cfg.port, () => {
  console.log(`Pesabets server on :${cfg.port} (${cfg.playMoney ? 'PLAY MONEY' : 'REAL MONEY'} mode)`);
  game.run().catch((e) => { console.error('fatal', e); process.exit(1); });
})).catch((e) => { console.error('Startup failed:', e.message); process.exit(1); });

process.on('SIGTERM', () => server.close(() => process.exit(0)));
