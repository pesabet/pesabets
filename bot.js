// Pesabets test bot: registers, bets 10 credits each round with auto cash-out at 2x.
// Usage: npm run bot   (server must be running)
const WebSocket = require('ws');
const base = process.env.BASE || 'http://localhost:3000';

(async () => {
  const username = 'bot' + Math.floor(Math.random() * 1e6);
  const res = await fetch(base + '/api/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: 'botpassword1' }),
  });
  const { token, error } = await res.json();
  if (!token) throw new Error(error || 'register failed');
  const ws = new WebSocket(base.replace(/^http/, 'ws') + '/ws');
  let authed = false;
  ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token })));
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.type === 'authed') { authed = true; console.log('logged in as', username, 'balance', m.balance / 100); }
    if (m.type === 'round' && authed) ws.send(JSON.stringify({ type: 'bet', amount: 10, auto: 2 }));
    if (m.type === 'bet_ok') console.log('bet placed, balance', m.balance / 100);
    if (m.type === 'cashed') console.log('cashed out at', m.multiplier + 'x, payout', m.payout / 100, 'balance', m.balance / 100);
    if (m.type === 'crash') console.log('round', m.roundId, 'crashed at', m.crash + 'x');
    if (m.type === 'error') console.log('error:', m.message);
  });
})().catch((e) => { console.error(e.message); process.exit(1); });
