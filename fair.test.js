const assert = require('assert');
const { sha256, newSeed, crashPoint } = require('../src/fair');

const seed = newSeed();
assert.strictEqual(crashPoint(seed, 'pub', 1), crashPoint(seed, 'pub', 1), 'must be deterministic');
assert.notStrictEqual(sha256(seed), seed);

let ge2 = 0, instant = 0, min = Infinity;
const N = 20000;
for (let i = 1; i <= N; i++) {
  const c = crashPoint(newSeed(), 'pub', i);
  min = Math.min(min, c);
  if (c >= 2) ge2++;
  if (c === 1) instant++;
}
assert.ok(min >= 1, 'crash point never below 1.00');
const p2 = ge2 / N;
assert.ok(p2 > 0.44 && p2 < 0.53, 'P(crash >= 2x) should be about 48%, got ' + p2);
assert.ok(instant / N > 0.015 && instant / N < 0.05, 'instant crashes should be about 3%');
console.log('fair.js OK  P(>=2x)=' + p2.toFixed(3) + '  instant=' + (instant / N).toFixed(3));
