const crypto = require('crypto');

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const newSeed = () => crypto.randomBytes(32).toString('hex');

// HMAC-SHA256(serverSeed, "clientSeed:nonce") -> crash multiplier (2 decimals, >= 1.00).
// Roughly 4% of rounds end at 1.00x (1 in 33 forced, plus rounding); that is the house edge.
function crashPoint(serverSeed, clientSeed, nonce) {
  const h = crypto.createHmac('sha256', serverSeed).update(`${clientSeed}:${nonce}`).digest('hex');
  const n = parseInt(h.slice(0, 13), 16); // first 52 bits
  const e = 2 ** 52;
  if (n % 33 === 0) return 1;
  return Math.floor((100 * e - n) / (e - n)) / 100;
}

module.exports = { sha256, newSeed, crashPoint };
