// Steady Signal Weekly — live prediction-market bot for
// predicted-predictions-week-01 (Node 22, standard library only).
//
// Score shape: annualized MPPM(gamma=10) over 8 UTC calendar-day splits.
// Gamma 10 punishes a bad day far more than it rewards a lucky one, so this
// bot is deliberately boring: many small favourite-side positions, a hard
// cap on total exposure, a daily profit lock, and a daily drawdown stop.
//
// Universe (re-picked once a day): the most-traded open Polymarket favourite-side
// contracts that predicted.gg lists, mid price 0.50..0.88, tight book,
// ending at least 9 days out so nothing resolves mid-race. Favourites are
// preferred: the longshot side of prediction markets is systematically
// overpriced, the favourite side underpriced, and a 0.70 contract that
// drifts to 0.73 pays a steady daily mark without binary resolution risk.
//
// Signal: price history is seeded from Polymarket's public data API before
// the first tick, so the bot can act in minute one instead of warming up
// for a dozen polls. A name is held only while its price is not falling
// (last mid vs seeded mean) and stays inside the favourite band; a name
// that runs to 0.93+ is sold to lock the gain, a name that breaks down
// below 0.45 or falls 3 points from its seeded mean is exited.
//
// Sizing: 3% of equity per name, 10 names, 30% total exposure cap, moved
// in staged tranches (half the remaining delta per 2-minute cycle) so
// entries/exits are genuine multi-fill rebalances. One order never opens
// more than the venue's 25%-of-equity cap; ours are far below it.
//
// Daily risk (UTC split): +0.6% on the day locks profit — targets are cut
// to a third and no new name is opened. -1.2% on the day flattens the book
// and halts until the next UTC day; no revenge sizing after a bad split.
// In the last 12 hours targets halve again to protect the final mark.
//
// Attribution/restart safety: every race order carries
// client_order_id = mf1.<commit8>.<n>; the counter, day anchor, halt flag,
// picks and price history persist to BOT_STATE before each order is sent,
// so a restart never reuses an id and never forgets a halted day.
//
// Env: CT_API_KEY, RACE_COMMIT8 (required); PREDICTED_API_URL,
// POLL_INTERVAL_SEC, BOT_STATE, BOT_LOG, ONCE (optional). No key in repo.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const DAY_MS = 86_400_000;
const PICKS = 10;
const PER_NAME_FRAC = 0.03;
const TOTAL_FRAC = 0.30;
const MIN_MID = 0.50;
const MAX_MID = 0.88;
const TAKE_PROFIT_MID = 0.93;
const BREAKDOWN_MID = 0.45;
const MAX_SPREAD = 0.04;
const MIN_DAYS_TO_END = 9;
const DAY_LOCK_RETURN = 0.006;
const DAY_STOP_RETURN = -0.012;
const MIN_TRADE_FRAC = 0.0025;
const DEADLINE_MS = Date.parse('2027-01-02T23:47:00Z');

function need(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`missing env ${name}`);
  return v;
}

function log(state, event, fields = {}) {
  const row = { at: new Date().toISOString(), event, ...fields };
  console.log(JSON.stringify(row));
  if (state.logPath) appendFileSync(state.logPath, `${JSON.stringify(row)}\n`);
}

async function fetchJson(url, init = {}, timeoutMs = 20_000) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json', 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

function api(state, path, init = {}) {
  return fetchJson(`${state.base}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${state.apiKey}`, ...(init.headers ?? {}) },
  });
}

// predicted.gg names a Polymarket side <SLUG>_YES.POLYMARKET (truncated
// with a hash tail past 64 chars); reproduce that naming to join the two
// venues, since predicted.gg sends no prices and no token ids.
function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

const asList = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));

// Map wanted predicted.gg symbols to Polymarket tokens via the public
// Gamma market list, most-traded first.
async function findTokens(wanted) {
  const found = new Map();
  for (let offset = 0; offset < 600 && found.size < wanted.size; offset += 100) {
    const markets = await fetchJson(
      `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`,
    );
    for (const m of markets) {
      const tokens = asList(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      for (const [i, side] of ['YES', 'NO'].entries()) {
        const symbol = contractSymbol(m.slug, side, tokens[i]);
        if (wanted.has(symbol)) {
          found.set(symbol, { token: tokens[i], volume: Number(m.volume24hr) || 0, endsAt: Date.parse(m.endDate) });
        }
      }
    }
    if (markets.length < 100) break;
  }
  return found;
}

async function fetchBooks(tokens) {
  const books = new Map();
  if (tokens.length === 0) return books;
  const docs = await fetchJson('https://clob.polymarket.com/books', {
    method: 'POST',
    body: JSON.stringify(tokens.map((t) => ({ token_id: t }))),
  });
  for (const doc of docs) {
    const bids = (doc.bids ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
    const asks = (doc.asks ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
    if (bids.length && asks.length) {
      const bid = Math.max(...bids);
      const ask = Math.min(...asks);
      books.set(doc.asset_id, { bid, ask, mid: (bid + ask) / 2, spread: ask - bid });
    }
  }
  return books;
}

// Seed 48h of half-hour prices so the trend test is live on the first tick.
async function seedHistory(token) {
  const now = Math.floor(Date.now() / 1000);
  const url = `https://data-api.polymarket.com/v2/prices-history?tokenId=${token}` +
    `&start=${now - 172_800}&end=${now}&bucketSeconds=1800&limit=200`;
  try {
    const doc = await fetchJson(url);
    return (doc.data ?? []).map((p) => Number(p.price)).filter((p) => Number.isFinite(p) && p > 0 && p < 1);
  } catch {
    return [];
  }
}

// Pick the day's universe: most-traded YES contracts inside the favourite
// band with a tight book and a distant end, each verified as listed and
// tradable on predicted.gg. Gamma-first ordering avoids paging the whole
// predicted.gg instrument list (thousands of contracts) every day; only
// the surviving candidates are checked one by one.
async function pickUniverse(state) {
  const candidates = [];
  for (let offset = 0; offset < 1000 && candidates.length < 300; offset += 100) {
    const markets = await fetchJson(
      `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`);
    for (const m of markets) {
      const tokens = asList(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      const prices = asList(m.outcomePrices).map(Number);
      if (!m.slug || tokens.length !== 2 || prices.length !== 2) continue;
      if (!(Date.parse(m.endDate) > Date.now() + MIN_DAYS_TO_END * DAY_MS)) continue;
      // Trade the favourite side, whichever it is: a 0.19 YES is a 0.81 NO,
      // and it is the 0.81 side that carries the favourite tilt.
      const side = prices[0] >= 0.5 ? 0 : 1;
      candidates.push({
        symbol: contractSymbol(m.slug, side === 0 ? 'YES' : 'NO', tokens[side]),
        token: tokens[side],
        volume: Number(m.volume24hr) || 0,
        endsAt: Date.parse(m.endDate),
      });
    }
    if (markets.length < 100) break;
  }
  const books0 = await fetchBooks(candidates.map((c) => c.token));
  const inBand = candidates
    .map((c) => ({ ...c, book: books0.get(c.token) }))
    .filter((c) => c.book && c.book.mid >= MIN_MID && c.book.mid <= MAX_MID && c.book.spread <= MAX_SPREAD);
  const contracts = [];
  for (const c of inBand) {
    if (contracts.length >= PICKS + 6) break;
    try {
      const inst = await api(state, `/v1/instruments/${encodeURIComponent(c.symbol)}`);
      const item = inst.item ?? inst;
      if (item.tradable && !item.close_only && item.asset_class === 'prediction') contracts.push(c);
    } catch { /* not listed on predicted.gg; skip */ }
  }
  const books = await fetchBooks(contracts.map((c) => c.token));
  const picks = contracts
    .map((c) => ({ ...c, book: books.get(c.token) }))
    .filter((c) => c.book && c.book.mid >= MIN_MID && c.book.mid <= MAX_MID && c.book.spread <= MAX_SPREAD)
    .slice(0, PICKS);
  for (const p of picks) {
    state.tokens[p.symbol] = p.token;
    if (!state.history[p.symbol]?.length) state.history[p.symbol] = await seedHistory(p.token);
  }
  state.picks = picks.map((p) => p.symbol);
  state.nextPickAt = Date.now() + DAY_MS;
  log(state, 'picked', { picks: picks.map((p) => `${p.symbol}@${p.book.mid.toFixed(3)}`) });
}

function save(state) {
  if (!state.statePath) return;
  const { seq, dayKey, dayStartEquity, haltedDay, picks, nextPickAt, tokens, history, ordersPlaced } = state;
  writeFileSync(state.statePath, JSON.stringify(
    { seq, dayKey, dayStartEquity, haltedDay, picks, nextPickAt, tokens, history, ordersPlaced }, null, 2));
}

function load(state) {
  if (!state.statePath || !existsSync(state.statePath)) return;
  try {
    Object.assign(state, JSON.parse(readFileSync(state.statePath, 'utf8')));
    log(state, 'state_loaded', { seq: state.seq, picks: state.picks?.length ?? 0 });
  } catch (err) {
    log(state, 'state_load_failed', { message: err.message });
  }
}

async function placeOrder(state, order) {
  state.seq += 1;
  state.ordersPlaced += 1;
  const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
  save(state); // persist the counter before the order leaves the machine
  const accepted = await api(state, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify({ client_order_id: clientOrderId, asset_class: 'prediction', time_in_force: 'gtc', ...order }),
  });
  log(state, 'order', {
    id: clientOrderId, symbol: order.symbol, side: order.side,
    notional: order.notional ?? null, qty: order.qty ?? null,
    status: accepted.order?.status ?? 'accepted',
    filled_qty: accepted.order?.filled_qty ?? null,
  });
  return accepted;
}

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

async function step(state) {
  const [account, posList] = await Promise.all([api(state, '/v1/account'), api(state, '/v1/positions')]);
  const equity = Number(account.equity ?? account.cash ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  const positions = new Map((posList.items ?? [])
    .filter((p) => Number(p.qty) > 0)
    .map((p) => [String(p.symbol), { qty: Number(p.qty), qtyText: String(p.qty) }]));

  // UTC day anchor for the profit lock / drawdown stop.
  const dayKey = new Date().toISOString().slice(0, 10);
  if (state.dayKey !== dayKey) {
    state.dayKey = dayKey;
    state.dayStartEquity = equity;
    if (state.haltedDay && state.haltedDay !== dayKey) state.haltedDay = null;
    save(state);
  }
  const dayReturn = state.dayStartEquity > 0 ? equity / state.dayStartEquity - 1 : 0;

  if (Date.now() >= (state.nextPickAt ?? 0) || state.picks.length === 0) {
    try { await pickUniverse(state); save(state); }
    catch (err) { log(state, 'pick_failed', { message: err.message }); }
  }
  const symbols = [...new Set([...positions.keys(), ...state.picks])];
  const unknown = symbols.filter((s) => !state.tokens[s]);
  if (unknown.length) {
    for (const [symbol, c] of await findTokens(new Set(unknown))) state.tokens[symbol] = c.token;
  }
  const known = symbols.filter((s) => state.tokens[s]);
  const books = await fetchBooks(known.map((s) => state.tokens[s]));

  const halted = state.haltedDay === dayKey;
  const lockDay = dayReturn >= DAY_LOCK_RETURN;
  const stopDay = dayReturn <= DAY_STOP_RETURN && !halted;
  if (stopDay) {
    state.haltedDay = dayKey;
    save(state);
    log(state, 'day_stop', { dayReturn, equity });
  }
  const finalStretch = Date.now() > DEADLINE_MS - 12 * 3_600_000;
  const scale = halted || stopDay ? 0 : lockDay ? 1 / 3 : finalStretch ? 0.5 : 1;

  // Targets first, so the total-exposure cap binds before any order.
  const targets = new Map();
  for (const symbol of symbols) {
    const book = books.get(state.tokens[symbol]);
    if (!book) continue;
    const hist = state.history[symbol] ?? [];
    hist.push(book.mid);
    state.history[symbol] = hist.slice(-96);
    const seededMean = hist.length > 4 ? mean(hist.slice(0, -1)) : book.mid;
    const falling = book.mid < seededMean - 0.05;
    const held = positions.has(symbol);
    let target = 0;
    if (scale > 0 && state.picks.includes(symbol) &&
        book.mid >= MIN_MID && book.mid <= MAX_MID && !falling) {
      target = equity * PER_NAME_FRAC * scale;
    } else if (held && scale > 0 && book.mid > MAX_MID && book.mid < TAKE_PROFIT_MID && !falling) {
      target = equity * PER_NAME_FRAC * scale; // ride a favourite that ran, until take-profit
    }
    if (book.mid >= TAKE_PROFIT_MID || book.mid < BREAKDOWN_MID || falling) target = 0;
    targets.set(symbol, { target, book });
  }
  let totalTarget = [...targets.values()].reduce((a, t) => a + t.target, 0);
  const cap = equity * TOTAL_FRAC * (scale || 1);
  if (totalTarget > cap && totalTarget > 0) {
    for (const t of targets.values()) t.target *= cap / totalTarget;
    totalTarget = cap;
  }

  let traded = 0;
  for (const [symbol, { target, book }] of targets) {
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0' };
    const current = pos.qty * book.mid;
    const delta = target - current;
    if (Math.abs(delta) < equity * MIN_TRADE_FRAC) continue;
    // Staged: half the remaining delta per cycle, full exit when target is 0.
    const move = target === 0 ? delta : delta / 2;
    try {
      if (move > 0) {
        if (lockDay && pos.qty === 0) continue; // profit lock: no new names
        await placeOrder(state, { symbol, side: 'buy', type: 'market', notional: move.toFixed(2) });
      } else {
        const sellQty = target === 0 ? pos.qtyText
          : (Math.floor(Math.min(pos.qty, Math.abs(move) / book.mid) * 100) / 100).toFixed(2);
        if (!(Number(sellQty) > 0)) continue;
        await placeOrder(state, { symbol, side: 'sell', type: 'market', qty: sellQty });
      }
      traded += 1;
    } catch (err) {
      log(state, 'order_refused', { symbol, message: err.message });
    }
  }
  save(state);
  log(state, 'cycle', {
    equity: Math.round(equity), dayReturn: Number(dayReturn.toFixed(5)),
    positions: positions.size, picks: state.picks.length, traded,
    halted: halted || stopDay, lockDay, scale,
  });
}

async function main() {
  const commit8 = need('RACE_COMMIT8').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const state = {
    base: (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, ''),
    apiKey: need('CT_API_KEY'),
    commit8,
    pollSec: Math.max(30, Number(process.env.POLL_INTERVAL_SEC) || 120),
    statePath: process.env.BOT_STATE || '',
    logPath: process.env.BOT_LOG || '',
    seq: Math.floor(Date.now() / 1000),
    ordersPlaced: 0,
    dayKey: null,
    dayStartEquity: 0,
    haltedDay: null,
    picks: [],
    nextPickAt: 0,
    tokens: {},
    history: {},
  };
  load(state);
  log(state, 'start', { commit8, pollSec: state.pollSec, seq: state.seq });
  while (true) {
    try { await step(state); }
    catch (err) { log(state, 'cycle_error', { message: err.message }); }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, state.pollSec * 1000));
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
