const cfg = require('./config');
const { pool, tx, credit, debit, InsufficientFunds } = require('./db');
const { newSeed, sha256, crashPoint } = require('./fair');

const RATE = 0.0001; // multiplier = e^(RATE * ms), identical to the browser demo
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class UserError extends Error {}

class Game {
  constructor(broadcast, notify) {
    this.broadcast = broadcast; // (msg) => all sockets
    this.notify = notify;       // (userId, msg) => that user's sockets
    this.r = null;              // current round, in memory
    this.pending = new Set();   // in-flight DB work that must finish before settling
    this.history = [];
  }

  multAt(ms) {
    return Math.max(1, Math.floor(Math.exp(RATE * ms) * 100) / 100);
  }

  track(p) {
    this.pending.add(p);
    const done = () => this.pending.delete(p);
    p.then(done, done);
    return p;
  }

  snapshot() {
    const r = this.r;
    return {
      type: 'state',
      phase: r ? r.phase : 'starting',
      roundId: r ? r.id : null,
      hash: r ? r.hash : null,
      msToStart: r && r.phase === 'betting' ? Math.max(0, r.startsAt - Date.now()) : 0,
      multiplier: r ? r.m : 1,
      history: this.history,
    };
  }

  // After a crash/restart, give back stakes from rounds that never finished.
  async recover() {
    await tx(async (c) => {
      const { rows } = await c.query(
        `SELECT b.id, b.user_id, b.amount, b.round_id FROM bets b
         JOIN rounds r ON r.id = b.round_id
         WHERE b.status = 'active' AND r.status IN ('betting','flying') FOR UPDATE OF b`
      );
      for (const b of rows) {
        await credit(c, b.user_id, Number(b.amount), 'refund', b.round_id);
        await c.query("UPDATE bets SET status = 'refunded' WHERE id = $1", [b.id]);
      }
      await c.query("UPDATE rounds SET status = 'void' WHERE status IN ('betting','flying')");
    });
  }

  async run() {
    await this.recover();
    for (;;) {
      try {
        await this.round();
      } catch (e) {
        console.error('round error', e);
        await sleep(2000);
      }
    }
  }

  async round() {
    const seed = newSeed();
    const hash = sha256(seed);
    const ins = await pool.query(
      'INSERT INTO rounds (server_seed, server_seed_hash, client_seed) VALUES ($1,$2,$3) RETURNING id',
      [seed, hash, cfg.clientSeed]
    );
    const id = Number(ins.rows[0].id);
    const crash = crashPoint(seed, cfg.clientSeed, id);
    await pool.query('UPDATE rounds SET crash_point = $2 WHERE id = $1', [id, crash]);

    const r = (this.r = {
      id, seed, hash, crash, phase: 'betting', m: 1,
      bets: new Map(), startsAt: Date.now() + cfg.betWindowMs,
      crashAtMs: Math.log(crash) / RATE, t0: 0,
    });
    this.broadcast({ type: 'round', roundId: id, hash, msToStart: cfg.betWindowMs });

    await sleep(cfg.betWindowMs);
    await Promise.allSettled([...this.pending]); // bets still being written
    r.phase = 'flying';
    r.t0 = Date.now();
    await pool.query("UPDATE rounds SET status = 'flying', started_at = now() WHERE id = $1", [id]);
    this.broadcast({ type: 'start', roundId: id });

    for (;;) {
      const el = Date.now() - r.t0;
      if (el >= r.crashAtMs) break;
      r.m = this.multAt(el);
      for (const [uid, b] of r.bets) {
        if (!b.cashed && b.auto && b.auto <= r.m) this.cashout(uid, b.auto).catch((e) => console.error('auto cashout', e.message));
      }
      this.broadcast({ type: 'tick', m: r.m });
      await sleep(cfg.tickMs);
    }

    r.phase = 'crashed';
    r.m = crash;
    await Promise.allSettled([...this.pending]); // cash-outs accepted before the crash
    await tx(async (c) => {
      await c.query("UPDATE bets SET status = 'lost' WHERE round_id = $1 AND status = 'active'", [id]);
      await c.query("UPDATE rounds SET status = 'crashed', ended_at = now() WHERE id = $1", [id]);
    });
    this.history.unshift(crash);
    this.history.length = Math.min(this.history.length, 20);
    this.broadcast({ type: 'crash', roundId: id, crash, seed, hash }); // seed revealed only now
    await sleep(cfg.pauseMs);
  }

  async placeBet(userId, amount, auto) {
    const r = this.r;
    if (!r || r.phase !== 'betting') throw new UserError('Betting is closed');
    if (!Number.isInteger(amount) || amount < cfg.minBet || amount > cfg.maxBet) {
      throw new UserError(`Bet must be between ${cfg.minBet / 100} and ${cfg.maxBet / 100}`);
    }
    if (r.bets.has(userId)) throw new UserError('You already have a bet in this round');
    r.bets.set(userId, { amount, auto, cashed: false, betId: null }); // reserve the slot synchronously

    const work = tx(async (c) => {
      const u = await c.query('SELECT kyc_status, self_excluded_until FROM users WHERE id = $1 FOR UPDATE', [userId]);
      if (!u.rows.length) throw new UserError('Unknown user');
      const { kyc_status, self_excluded_until } = u.rows[0];
      if (self_excluded_until && new Date(self_excluded_until) > new Date()) throw new UserError('Your account is self-excluded');
      if (!cfg.playMoney && kyc_status !== 'verified') throw new UserError('Identity verification required before betting');
      const balance = await debit(c, userId, amount, 'bet', r.id);
      const b = await c.query('INSERT INTO bets (round_id, user_id, amount) VALUES ($1,$2,$3) RETURNING id', [r.id, userId, amount]);
      return { balance, betId: Number(b.rows[0].id) };
    });
    this.track(work);
    try {
      const out = await work;
      r.bets.get(userId).betId = out.betId;
      return out.balance;
    } catch (e) {
      r.bets.delete(userId);
      if (e instanceof InsufficientFunds) throw new UserError('Insufficient balance');
      throw e;
    }
  }

  async cashout(userId, fixed) {
    const r = this.r;
    const b = r && r.bets.get(userId);
    if (!b || b.cashed || !b.betId) throw new UserError('No active bet to cash out');
    let m = fixed;
    if (!m) {
      if (r.phase !== 'flying') throw new UserError('The round is not in flight');
      const el = Date.now() - r.t0;
      if (el >= r.crashAtMs) throw new UserError('Too late, the round already crashed');
      m = this.multAt(el);
    }
    b.cashed = true; // set synchronously so a double click cannot pay twice
    const payout = Math.floor((b.amount * Math.round(m * 100)) / 100);
    const work = tx(async (c) => {
      const upd = await c.query(
        "UPDATE bets SET status = 'won', cashout_multiplier = $2, payout = $3 WHERE id = $1 AND status = 'active'",
        [b.betId, m, payout]
      );
      if (upd.rowCount !== 1) throw new UserError('Bet already settled');
      const balance = await credit(c, userId, payout, 'win', r.id);
      return { balance, multiplier: m, payout };
    });
    this.track(work);
    try {
      const res = await work;
      this.notify(userId, { type: 'cashed', ...res });
      return res;
    } catch (e) {
      b.cashed = false;
      throw e;
    }
  }
}

module.exports = { Game, UserError };
