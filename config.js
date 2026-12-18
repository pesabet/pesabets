require('dotenv').config();
const int = (k, d) => (process.env[k] ? parseInt(process.env[k], 10) : d);

const cfg = {
  port: int('PORT', 3000),
  databaseUrl: process.env.DATABASE_URL || 'postgres://crash:crash@localhost:5432/crash',
  jwtSecret: process.env.JWT_SECRET || '',
  clientSeed: process.env.CLIENT_SEED || 'crash-demo-public-seed',
  playMoney: process.env.PLAY_MONEY !== 'false',
  startingCredit: int('STARTING_CREDIT', 100000), // cents
  betWindowMs: int('BET_WINDOW_MS', 6000),
  pauseMs: int('PAUSE_MS', 3500),
  tickMs: int('TICK_MS', 50),
  minBet: int('MIN_BET', 100),
  maxBet: int('MAX_BET', 1000000),
};

if (cfg.jwtSecret.length < 16) {
  console.error('Set JWT_SECRET (at least 16 characters) in your .env file.');
  process.exit(1);
}
module.exports = cfg;
