// Theta Harbor Options — defined-risk credit-spread bot for predicted-options-all-week-01.
//
// Strategy (built for MPPM gamma=10 over five NYSE sessions, not for raw return):
//   * Sell far-out-of-the-money put and call credit spreads (iron-condor wings) on
//     SPY and QQQ (US listed, expiry 2027-01-08) and on Deribit BTC_USDC options
//     (expiry 8JAN27). Short strikes target ~0.16 delta, wings cap the tail.
//   * Theta is the edge: implied vol usually overstates realized vol, and the
//     race window holds three calendar days of weekend decay. Position size is
//     set by max-loss budget per spread, never by premium collected, so a bad
//     day is a fraction of a percent of equity rather than a ruin split.
//   * Daily profit latch + day-loss brake smooth the five daily splits that
//     MPPM(gamma=10) scores: steady small gains beat one lumpy gain.
//   * Every race order is a single-leg option order tagged mf1.<commit8>.<n>.
//     No stock, crypto, forex or prediction order is ever sent by this bot.
//
// Prices: predicted.gg serves no quotes. Underlying prices come from Yahoo's
// public chart API (SPY/QQQ/^VIX) and Deribit's public ticker/index API (BTC
// option bid/ask, mark IV, greeks). Strike selection uses Black-Scholes with
// VIX-scaled IV for US underlyings and Deribit's own mark IV for BTC.
// Position marks from predicted.gg (touch price: bid for long, ask for short)
// value open spreads for take-profit / stop decisions.
//
// Environment (never commit keys):
//   CT_API_KEY        predicted.gg agent API key (required unless DRY_RUN=1)
//   RACE_COMMIT8      first 8 hex chars of the submitted commit (required)
//   PREDICTED_API_URL default https://api.predicted.gg
//   BOT_STATE         state file path (default ./bot-state.json, outside repo in prod)
//   DRY_RUN=1         plan and log orders without sending them
//   ONCE=1            run a single tick and exit (default: loop every POLL_SEC)
//   POLL_SEC          loop interval seconds (default 300)

import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SESSIONS = ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-04'];
export const RACE_END = Date.parse('2027-01-04T21:30:00Z');

export const CONFIG = {
  // Max-loss budget per spread side, as a fraction of equity.
  budgets: { SPY: 0.035, QQQ: 0.025, BTC: 0.015 },
  shortDelta: 0.16,
  widths: { SPY: 5, QQQ: 5, BTC: 2000 },
  minCreditFracOfWidth: 0.08,
  takeProfitFrac: 0.45, // close when closing cost <= 45% of entry credit
  stopMultiple: 2.2, // close when closing cost >= 2.2x entry credit
  dayLatchGain: 0.0045, // lock the day at +0.45%
  dayLossBrake: -0.009, // flatten and stop for the day at -0.90%
  peakDrawdownBrake: -0.02, // flatten everything at -2% from peak equity
  usExpiry: '2027-01-08',
  btcExpiryTag: '8JAN27',
  btcExpiry: '2027-01-08',
};

// ---------- small math helpers ----------
export function normCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const poly = t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const p = 1 - Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI) * poly;
  return x >= 0 ? p : 1 - p;
}

/** Black-Scholes price/delta for a European option (r=0, q=0 approximation). */
export function bs(S, K, T, sigma, type) {
  if (T <= 0 || sigma <= 0) {
    const intrinsic = type === 'call' ? Math.max(0, S - K) : Math.max(0, K - S);
    return { price: intrinsic, delta: intrinsic > 0 ? (type === 'call' ? 1 : -1) : 0 };
  }
  const d1 = (Math.log(S / K) + 0.5 * sigma * sigma * T) / (sigma * Math.sqrt(T));
  const d2 = d1 - sigma * Math.sqrt(T);
  if (type === 'call') {
    return { price: S * normCdf(d1) - K * normCdf(d2), delta: normCdf(d1) };
  }
  return { price: K * normCdf(-d2) - S * normCdf(-d1), delta: normCdf(d1) - 1 };
}

/** Strike whose |delta| is closest to target, searched on a strike grid. */
export function strikeForDelta(S, T, sigma, type, targetDelta, step) {
  let best = null;
  const lo = Math.floor((S * 0.7) / step) * step;
  const hi = Math.ceil((S * 1.3) / step) * step;
  for (let K = lo; K <= hi; K += step) {
    const { delta } = bs(S, K, T, sigma, type);
    const err = Math.abs(Math.abs(delta) - targetDelta);
    if (!best || err < best.err) best = { K: Math.round(K * 100) / 100, err, delta };
  }
  return best.K;
}

export function occSymbol(underlying, expiryISO, type, strike) {
  const [y, m, d] = expiryISO.split('-');
  const yy = y.slice(2);
  const cp = type === 'call' ? 'C' : 'P';
  const strike8 = String(Math.round(strike * 1000)).padStart(8, '0');
  return `${underlying}${yy}${m}${d}${cp}${strike8}`;
}

export function deribitSymbol(expiryTag, strike, type) {
  return `BTC_USDC-${expiryTag}-${Math.round(strike)}-${type === 'call' ? 'C' : 'P'}`;
}

/** MPPM(gamma) over daily returns, as the sealed scorer computes it. */
export function mppm(returns, gamma = 10, periodsPerYear = 252) {
  if (!returns.length) return 0;
  const mean = returns.reduce((a, r) => a + Math.pow(1 + r, 1 - gamma), 0) / returns.length;
  return (periodsPerYear / (1 - gamma)) * Math.log(mean);
}

// ---------- market data ----------
async function fetchJson(url, timeoutMs = 12000) {
  const res = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 theta-harbor-options' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url.slice(0, 90)}`);
  return res.json();
}

export async function yahooQuote(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=5m&range=1d`;
  const doc = await fetchJson(url);
  const result = doc?.chart?.result?.[0];
  if (!result?.meta?.regularMarketPrice) throw new Error(`no Yahoo quote for ${symbol}`);
  return {
    price: Number(result.meta.regularMarketPrice),
    prevClose: Number(result.meta.previousClose ?? result.meta.chartPreviousClose ?? result.meta.regularMarketPrice),
    time: Number(result.meta.regularMarketTime ?? 0) * 1000,
  };
}

export async function deribitTicker(instrument) {
  const doc = await fetchJson(
    `https://www.deribit.com/api/v2/public/ticker?instrument_name=${encodeURIComponent(instrument)}`,
  );
  const r = doc?.result;
  if (!r) throw new Error(`no Deribit ticker for ${instrument}`);
  return {
    bid: Number(r.best_bid_price),
    ask: Number(r.best_ask_price),
    mark: Number(r.mark_price),
    markIv: Number(r.mark_iv) / 100,
    index: Number(r.index_price),
    delta: Number(r.greeks?.delta),
    theta: Number(r.greeks?.theta),
  };
}

// ---------- predicted.gg client ----------
export class Predicted {
  constructor(baseUrl, apiKey) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
  }
  async call(path, init = {}) {
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      signal: AbortSignal.timeout(30000),
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
        ...(init.headers ?? {}),
      },
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* keep null */ }
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }
    return json;
  }
  account() { return this.call('/v1/account'); }
  positions() { return this.call('/v1/positions'); }
  instruments(underlying) {
    return this.call(`/v1/instruments?underlying=${encodeURIComponent(underlying)}&asset_class=option`);
  }
  order(body) { return this.call('/v1/orders', { method: 'POST', body: JSON.stringify(body) }); }
}

// ---------- state ----------
export function loadState(path) {
  if (existsSync(path)) {
    try { return JSON.parse(readFileSync(path, 'utf8')); } catch { /* fall through */ }
  }
  return { seq: Math.floor(Date.now() / 1000), spreads: {}, dayStartEquity: {}, peakEquity: 0, halted: false, closedToday: {} };
}
export function saveState(path, state) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

// ---------- session clock (all UTC; NYSE regular session 14:30-21:00 UTC in EST) ----------
export function sessionInfo(now = new Date()) {
  const day = now.toISOString().slice(0, 10);
  const mins = now.getUTCHours() * 60 + now.getUTCMinutes();
  const isSession = SESSIONS.includes(day);
  return {
    day,
    isSession,
    isFinalDay: day === '2027-01-04',
    marketOpen: isSession && mins >= 14 * 60 + 30 && mins < 21 * 60,
    entryWindow: isSession && day !== '2027-01-04' && mins >= 14 * 60 + 45 && mins < 20 * 60 + 30,
    flattenUs: day === '2027-01-04' && mins >= 20 * 60 + 10,
    flattenAll: now.getTime() >= Date.parse('2027-01-04T20:40:00Z'),
    raceOver: now.getTime() >= RACE_END,
  };
}

// ---------- spread planning ----------
/**
 * Plan one credit spread. Returns legs with model prices, or null when the
 * modelled credit is too thin for the width (spread costs would eat theta).
 */
export function planSpread({ underlying, type, S, sigma, T, expiryISO, budgetUsd, equity }) {
  const isBtc = underlying === 'BTC';
  const step = isBtc ? 1000 : underlying === 'SPY' ? 1 : 1;
  // Skew: puts carry richer IV than calls on equity indexes.
  const iv = isBtc ? sigma : sigma * (type === 'put' ? 1.12 : 0.94);
  const shortK = strikeForDelta(S, T, iv, type, CONFIG.shortDelta, step);
  const wingWidth = CONFIG.widths[underlying] ?? 5;
  const wingK = type === 'put' ? shortK - wingWidth : shortK + wingWidth;
  const width = Math.abs(shortK - wingK);
  const shortModel = bs(S, shortK, T, iv, type);
  const wingModel = bs(S, wingK, T, iv, type);
  const credit = shortModel.price - wingModel.price;
  if (!(credit > 0) || credit / width < CONFIG.minCreditFracOfWidth) return null;
  const multiplier = isBtc ? 1 : 100;
  const maxLossPerUnit = (width - credit) * multiplier;
  let qty = budgetUsd / maxLossPerUnit;
  if (isBtc) qty = Math.floor(qty * 100) / 100; // 0.01 steps
  else qty = Math.floor(qty); // whole contracts
  const minQty = isBtc ? 0.1 : 1;
  if (qty < minQty) return null;
  // One order may open at most 25% of equity; our legs stay far below that.
  const shortSymbol = isBtc ? deribitSymbol(CONFIG.btcExpiryTag, shortK, type) : occSymbol(underlying, expiryISO, type, shortK);
  const wingSymbol = isBtc ? deribitSymbol(CONFIG.btcExpiryTag, wingK, type) : occSymbol(underlying, expiryISO, type, wingK);
  return {
    key: `${underlying}-${type}`,
    underlying, type, shortK, wingK, width, credit, qty, multiplier,
    shortSymbol, wingSymbol, shortDelta: shortModel.delta,
    maxLossUsd: maxLossPerUnit * qty,
    equityFrac: (maxLossPerUnit * qty) / equity,
  };
}

// ---------- bot ----------
export class Bot {
  constructor({ api, commit8, state, statePath, dryRun = false, log = console.log }) {
    this.api = api;
    this.commit8 = commit8;
    this.state = state;
    this.statePath = statePath;
    this.dryRun = dryRun;
    this.log = log;
  }

  nextId() {
    this.state.seq += 1;
    return `mf1.${this.commit8}.${this.state.seq}`;
  }

  async sendOrder({ symbol, side, qty, positionEffect }) {
    const body = {
      client_order_id: this.nextId(),
      symbol,
      asset_class: 'option',
      side,
      type: 'market',
      qty: String(qty),
      time_in_force: 'day',
      ...(positionEffect ? { position_effect: positionEffect } : {}),
    };
    if (this.dryRun) {
      this.log(`[dry-run] ${side} ${qty} ${symbol} id=${body.client_order_id}`);
      return { order: { status: 'dry-run', avg_fill_price: null, filled_qty: String(qty) } };
    }
    const accepted = await this.api.order(body);
    const o = accepted.order ?? {};
    this.log(`[order] ${side} ${qty} ${symbol} id=${body.client_order_id} status=${o.status} fill=${o.avg_fill_price ?? '-'} fees=${o.fees ?? '-'}`);
    return accepted;
  }

  /** Open a spread: buy the wing first so margin sees a defined-risk spread. */
  async openSpread(plan) {
    const wing = await this.sendOrder({ symbol: plan.wingSymbol, side: 'buy', qty: plan.qty, positionEffect: 'open' });
    const short = await this.sendOrder({ symbol: plan.shortSymbol, side: 'sell', qty: plan.qty, positionEffect: 'open' });
    const wingFill = wing.order?.avg_fill_price != null ? Number(wing.order.avg_fill_price) : NaN;
    const shortFill = short.order?.avg_fill_price != null ? Number(short.order.avg_fill_price) : NaN;
    const credit = Number.isFinite(shortFill) && Number.isFinite(wingFill) ? shortFill - wingFill : plan.credit;
    this.state.spreads[plan.key] = {
      ...plan,
      entryCredit: credit,
      openedAt: new Date().toISOString(),
      status: 'open',
    };
    this.log(`[open] ${plan.key} short ${plan.shortK} wing ${plan.wingK} qty ${plan.qty} credit ${credit.toFixed(4)} maxLoss $${plan.maxLossUsd.toFixed(0)}`);
  }

  /** Close a spread: buy back the short first, then sell the wing. */
  async closeSpread(spread, reason, positions) {
    const shortPos = positions.get(spread.shortSymbol);
    const wingPos = positions.get(spread.wingSymbol);
    if (shortPos && shortPos.qty < 0) {
      await this.sendOrder({ symbol: spread.shortSymbol, side: 'buy', qty: Math.abs(shortPos.qty), positionEffect: 'close' });
    }
    if (wingPos && wingPos.qty > 0) {
      await this.sendOrder({ symbol: spread.wingSymbol, side: 'sell', qty: wingPos.qty, positionEffect: 'close' });
    }
    spread.status = 'closed';
    spread.closedAt = new Date().toISOString();
    spread.closeReason = reason;
    this.log(`[close] ${spread.key} reason=${reason}`);
  }

  /** Closing cost per unit from touch marks: short ask minus wing bid. */
  closingCost(spread, positions) {
    const shortPos = positions.get(spread.shortSymbol);
    const wingPos = positions.get(spread.wingSymbol);
    if (!shortPos?.markPrice || !wingPos?.markPrice) return null;
    return shortPos.markPrice - wingPos.markPrice;
  }

  async tick(now = new Date()) {
    const info = sessionInfo(now);
    if (info.raceOver) {
      this.log('[tick] race over');
      return { action: 'race-over' };
    }
    const [account, posList] = await Promise.all([this.api.account(), this.api.positions()]);
    const equity = Number(account.equity);
    const positions = new Map((posList.items ?? []).map((p) => [String(p.symbol), {
      qty: Number(p.qty), markPrice: p.mark_price != null ? Number(p.mark_price) : null,
    }]));
    if (!this.state.dayStartEquity[info.day]) this.state.dayStartEquity[info.day] = equity;
    this.state.peakEquity = Math.max(this.state.peakEquity || equity, equity);
    const dayReturn = equity / this.state.dayStartEquity[info.day] - 1;
    const peakDrawdown = equity / this.state.peakEquity - 1;
    this.log(`[tick] ${now.toISOString()} equity=${equity.toFixed(2)} day=${(dayReturn * 100).toFixed(3)}% peakDD=${(peakDrawdown * 100).toFixed(3)}% openSpreads=${Object.values(this.state.spreads).filter((s) => s.status === 'open').length}`);

    // Reconcile: a spread whose legs are gone is closed.
    for (const spread of Object.values(this.state.spreads)) {
      if (spread.status === 'open' && !positions.has(spread.shortSymbol) && !positions.has(spread.wingSymbol)) {
        spread.status = 'closed';
        spread.closeReason = spread.closeReason ?? 'reconciled-flat';
      }
    }
    const open = Object.values(this.state.spreads).filter((s) => s.status === 'open');

    // Hard brakes first.
    if (peakDrawdown <= CONFIG.peakDrawdownBrake && open.length) {
      for (const s of open) await this.closeSpread(s, 'peak-drawdown-brake', positions);
      this.state.halted = true;
      saveState(this.statePath, this.state);
      return { action: 'peak-brake', equity, dayReturn };
    }
    if (info.isSession && dayReturn <= CONFIG.dayLossBrake && open.length) {
      for (const s of open) await this.closeSpread(s, 'day-loss-brake', positions);
      this.state.closedToday[info.day] = 'day-loss-brake';
      saveState(this.statePath, this.state);
      return { action: 'day-loss-brake', equity, dayReturn };
    }
    if (info.flattenAll && open.length) {
      for (const s of open) await this.closeSpread(s, 'final-flatten', positions);
      saveState(this.statePath, this.state);
      return { action: 'final-flatten', equity, dayReturn };
    }
    if (info.flattenUs) {
      for (const s of open.filter((x) => x.underlying !== 'BTC')) {
        await this.closeSpread(s, 'final-day-us-flatten', positions);
      }
    }
    // Daily profit latch: bank a good day instead of giving it back.
    const mins = now.getUTCHours() * 60 + now.getUTCMinutes();
    if (info.isSession && !info.isFinalDay && dayReturn >= CONFIG.dayLatchGain && mins >= 19 * 60 && open.length) {
      for (const s of open) await this.closeSpread(s, 'day-profit-latch', positions);
      this.state.closedToday[info.day] = 'day-profit-latch';
      saveState(this.statePath, this.state);
      return { action: 'day-latch', equity, dayReturn };
    }

    // Per-spread take-profit / stop from touch marks.
    for (const spread of open) {
      if (spread.status !== 'open') continue;
      if (spread.underlying !== 'BTC' && !info.marketOpen) continue;
      const cost = this.closingCost(spread, positions);
      if (cost == null || !(spread.entryCredit > 0)) continue;
      if (cost <= CONFIG.takeProfitFrac * spread.entryCredit) {
        await this.closeSpread(spread, 'take-profit', positions);
        this.state.closedToday[`${info.day}:${spread.key}`] = 'take-profit';
      } else if (cost >= CONFIG.stopMultiple * spread.entryCredit) {
        await this.closeSpread(spread, 'stop', positions);
        this.state.closedToday[`${info.day}:${spread.key}`] = 'stop';
      }
    }

    // Entries.
    if (this.state.halted || this.state.closedToday[info.day]) {
      saveState(this.statePath, this.state);
      return { action: 'no-entry', equity, dayReturn };
    }
    const plans = [];
    if (info.entryWindow) {
      const [spy, qqq, vix] = await Promise.all([yahooQuote('SPY'), yahooQuote('QQQ'), yahooQuote('^VIX')]);
      const T = (Date.parse(`${CONFIG.usExpiry}T21:00:00Z`) - now.getTime()) / (365 * 86400e3);
      const us = [
        { underlying: 'SPY', S: spy.price, dayChg: spy.price / spy.prevClose - 1, sigma: Math.max(0.09, vix.price / 100) },
        { underlying: 'QQQ', S: qqq.price, dayChg: qqq.price / qqq.prevClose - 1, sigma: Math.max(0.11, (vix.price / 100) * 1.18) },
      ];
      for (const u of us) {
        for (const type of ['put', 'call']) {
          // Do not sell into a strong move against the short strike.
          if (type === 'put' && u.dayChg < -0.008) continue;
          if (type === 'call' && u.dayChg > 0.008) continue;
          const plan = planSpread({
            underlying: u.underlying, type, S: u.S, sigma: u.sigma, T,
            expiryISO: CONFIG.usExpiry, budgetUsd: equity * CONFIG.budgets[u.underlying], equity,
          });
          if (plan) plans.push(plan);
        }
      }
      this.log(`[market] SPY=${spy.price} QQQ=${qqq.price} VIX=${vix.price}`);
    }
    // Deribit BTC spreads trade around the clock; no new entries after Jan 2.
    if (now.getTime() < Date.parse('2027-01-02T00:00:00Z')) {
      try {
        const atm = await deribitTicker(deribitSymbol(CONFIG.btcExpiryTag, 50000, 'call'));
        const T = (Date.parse(`${CONFIG.btcExpiry}T08:00:00Z`) - now.getTime()) / (365 * 86400e3);
        for (const type of ['put', 'call']) {
          const plan = planSpread({
            underlying: 'BTC', type, S: atm.index, sigma: Math.max(0.35, atm.markIv), T,
            expiryISO: CONFIG.btcExpiry, budgetUsd: equity * CONFIG.budgets.BTC, equity,
          });
          if (plan) plans.push(plan);
        }
        this.log(`[market] BTC index=${atm.index} markIv=${(atm.markIv * 100).toFixed(1)}%`);
      } catch (err) {
        this.log(`[market] Deribit quote failed: ${err.message}`);
      }
    }

    for (const plan of plans) {
      const existing = this.state.spreads[plan.key];
      if (existing?.status === 'open') continue;
      if (this.state.closedToday[`${info.day}:${plan.key}`]) continue;
      try {
        await this.openSpread(plan);
      } catch (err) {
        this.log(`[open-failed] ${plan.key}: ${err.message}`);
        // If the wing filled but the short was refused, the long wing is a
        // defined-risk long option; record it so reconciliation sees it.
        this.state.spreads[plan.key] = { ...plan, entryCredit: plan.credit, openedAt: new Date().toISOString(), status: 'open', partial: true };
      }
      saveState(this.statePath, this.state);
    }
    saveState(this.statePath, this.state);
    return { action: 'tick', equity, dayReturn, plans: plans.map((p) => p.key) };
  }
}

async function main() {
  const dryRun = process.env.DRY_RUN === '1';
  const apiKey = process.env.CT_API_KEY?.trim();
  if (!apiKey && !dryRun) throw new Error('Missing CT_API_KEY');
  const commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars of the submitted commit');
  const statePath = resolve(process.env.BOT_STATE ?? './bot-state.json');
  const bot = new Bot({
    api: new Predicted(process.env.PREDICTED_API_URL ?? 'https://api.predicted.gg', apiKey ?? 'dry-run'),
    commit8,
    state: loadState(statePath),
    statePath,
    dryRun,
  });
  const pollSec = Math.max(60, Number(process.env.POLL_SEC ?? 300));
  while (true) {
    try {
      const result = await bot.tick(new Date());
      if (result.action === 'race-over') break;
    } catch (err) {
      console.error(`[tick-error] ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
