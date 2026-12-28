import assert from 'node:assert/strict';
import { bs, strikeForDelta, occSymbol, deribitSymbol, planSpread, mppm, sessionInfo } from '../node/bot.mjs';
import { computeBindNonce, toLowerBase32 } from '../node/bind.mjs';

// Black-Scholes sanity: ATM call delta ~0.5, put delta ~-0.5, put-call parity.
const T = 11 / 365;
const call = bs(736, 736, T, 0.14, 'call');
const put = bs(736, 736, T, 0.14, 'put');
assert.ok(Math.abs(call.delta - 0.51) < 0.03, `call delta ${call.delta}`);
assert.ok(Math.abs(put.delta + 0.49) < 0.03, `put delta ${put.delta}`);
assert.ok(Math.abs(call.price - put.price) < 1.5, 'parity approx at r=0');

// Strike selection: 0.16-delta put sits below spot, call above spot.
const putK = strikeForDelta(736, T, 0.16, 'put', 0.16, 1);
const callK = strikeForDelta(736, T, 0.13, 'call', 0.16, 1);
assert.ok(putK < 736 && putK > 680, `putK ${putK}`);
assert.ok(callK > 736 && callK < 790, `callK ${callK}`);

// Symbols.
assert.equal(occSymbol('SPY', '2027-01-08', 'put', 700), 'SPY270108P00700000');
assert.equal(occSymbol('QQQ', '2027-01-08', 'call', 712.5), 'QQQ270108C00712500');
assert.equal(deribitSymbol('8JAN27', 42000, 'put'), 'BTC_USDC-8JAN27-42000-P');

// Spread plan respects budget and defined risk.
const plan = planSpread({
  underlying: 'SPY', type: 'put', S: 736, sigma: 0.14, T,
  expiryISO: '2027-01-08', budgetUsd: 3500, equity: 100000,
});
assert.ok(plan, 'SPY put spread planned');
assert.ok(plan.maxLossUsd <= 3500, `maxLoss ${plan.maxLossUsd}`);
assert.ok(plan.credit / plan.width >= 0.08, `credit frac ${plan.credit / plan.width}`);
assert.ok(plan.wingK < plan.shortK);

const btcPlan = planSpread({
  underlying: 'BTC', type: 'call', S: 48500, sigma: 0.55, T: 11 / 365,
  expiryISO: '2027-01-08', budgetUsd: 2000, equity: 100000,
});
assert.ok(btcPlan, 'BTC call spread planned');
assert.ok(btcPlan.maxLossUsd <= 2000);
assert.ok(btcPlan.qty >= 0.1);

// MPPM: steady gains beat lumpy gains with the same total.
const steady = mppm([0.002, 0.002, 0.002, 0.002, 0.002]);
const lumpy = mppm([0.01, 0, 0, 0, 0]);
assert.ok(steady > lumpy, `steady ${steady} vs lumpy ${lumpy}`);
assert.ok(Math.abs(mppm([0, 0, 0, 0, 0])) < 1e-9, 'cash par is zero');
assert.ok(mppm([-0.01, 0, 0, 0, 0]) < 0, 'loss below par');

// Bind nonce format.
const nonce = computeBindNonce('predicted-options-all-week-01', 'acct-1', 'agt_1');
assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
assert.equal(toLowerBase32(Buffer.from([0xff, 0xff])), '777q');

// Session clock.
assert.equal(sessionInfo(new Date('2026-12-28T15:00:00Z')).marketOpen, true);
assert.equal(sessionInfo(new Date('2026-12-28T15:00:00Z')).entryWindow, true);
assert.equal(sessionInfo(new Date('2027-01-01T15:00:00Z')).isSession, false);
assert.equal(sessionInfo(new Date('2027-01-04T15:00:00Z')).entryWindow, false);
assert.equal(sessionInfo(new Date('2027-01-04T20:45:00Z')).flattenAll, true);

console.log('all tests passed');
console.log('example SPY put spread', plan);
console.log('example BTC call spread', btcPlan);
