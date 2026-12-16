// Free Solana Hourly Bars bot (agent-fun/bars-replay/v1).
// NDJSON stdin: hello, one batch per hourly bar, done. One reply per batch
// echoing seq; orders fill at the next bar's open (fee + slippage + impact).
// Universe: 7 Solana assets vs USDC, $10k paper, no shorts/leverage,
// max 25% weight per symbol. Bar to beat: house buy-and-hold, so the bot
// must do two things buy-and-hold cannot: sit in cash through downtrends,
// and concentrate in the strongest assets through uptrends.
// Strategy: cross-sectional momentum (6h/12h/24h log returns) gated by an
// EMA trend filter and market breadth, volatility-scaled sizing capped at
// 24% per symbol, per-position stop-loss and trailing stop, a portfolio
// drawdown brake, and slow rebalancing (fees are 10bp + 5bp slippage a
// side, so churn is the enemy). Deterministic, no network, no clock.
const P = {
  topK: 4,            // hold at most this many symbols
  capW: 0.24,         // per-symbol weight cap (harness cap is 0.25)
  minScore: 0.008,    // momentum score needed to open
  exitScore: -0.002,  // score below which a held symbol is dropped
  stop: -0.09,        // hard stop vs average cost
  trailArm: 0.08,     // trailing stop arms after +8% peak gain
  trailDrop: 0.07,    // ... and exits 7% below the peak
  brakeDd: 0.12,      // portfolio drawdown brake: flatten, cool off
  coolBars: 12,       // bars to stay flat after the brake trips
  rebalanceEvery: 6,  // bars between target-weight rebalances
  minDeltaW: 0.05,    // ignore weight drift smaller than 5% of equity
  cooldown: 4,        // bars before re-trading a symbol after an order
  slipBps: 300,       // max_slippage_bps sent with every order
};
let warmup = 0, capital = 0, maxWeightBps = 2500, maxOrders = 16;
let seqSeen = -1, orderSeq = 0, fills = 0, peakEquity = 0, coolUntil = -1;
const hist = new Map();      // symbol -> closes[] (scaled price, float)
const meta = new Map();      // symbol -> {priceScale, qtyScale, peak, lastOrderSeq, entrySeq}
const pending = new Set();   // symbols with an unfilled order

const num = (v: any): number => {
  const n = typeof v === 'number' || (typeof v === 'string' && v !== '') ? Number(v) : NaN;
  return Number.isFinite(n) ? n : 0;
};
const big = (v: any): bigint => {
  try {
    if (typeof v === 'string' && /^-?\d+$/.test(v)) return BigInt(v);
    if (typeof v === 'number' && Number.isFinite(v)) return BigInt(Math.trunc(v));
  } catch { /* fall through */ }
  return 0n;
};
function stateFor(symbol: string): any {
  let m = meta.get(symbol);
  if (!m) {
    m = { priceScale: 6, qtyScale: 6, peak: 0, lastOrderSeq: -99, entrySeq: -1 };
    meta.set(symbol, m);
    hist.set(symbol, []);
  }
  return m;
}
function ema(xs: number[], span: number): number {
  if (!xs.length) return 0;
  const k = 2 / (span + 1);
  let e = xs[0];
  for (let i = 1; i < xs.length; i++) e += k * (xs[i] - e);
  return e;
}
function ret(xs: number[], back: number): number {
  const n = xs.length;
  if (n <= back || xs[n - 1 - back] <= 0 || xs[n - 1] <= 0) return 0;
  return Math.log(xs[n - 1] / xs[n - 1 - back]);
}
function volatility(xs: number[]): number {
  const n = Math.min(xs.length - 1, 24);
  if (n < 4) return 0.02;
  let mean = 0;
  const rs: number[] = [];
  for (let i = 0; i < n; i++) {
    const r = Math.log(xs[xs.length - 1 - i] / xs[xs.length - 2 - i]);
    rs.push(r); mean += r;
  }
  mean /= n;
  let v = 0;
  for (const r of rs) v += (r - mean) * (r - mean);
  return Math.max(0.004, Math.sqrt(v / n));
}
// Momentum score: blended horizons, penalised by volatility so a calm
// climber outranks a violent one. Trend gate uses EMA12 vs EMA36.
function score(symbol: string): { s: number; trend: boolean; vol: number; price: number } {
  const xs = hist.get(symbol) || [];
  const price = xs.length ? xs[xs.length - 1] : 0;
  if (xs.length < 13 || price <= 0) return { s: -1, trend: false, vol: 0.02, price };
  const vol = volatility(xs);
  const mom = 0.45 * ret(xs, 6) + 0.35 * ret(xs, 12) + 0.20 * ret(xs, Math.min(24, xs.length - 1));
  const trend = ema(xs.slice(-48), 12) > ema(xs.slice(-72), 36) && price > ema(xs.slice(-36), 24);
  return { s: mom - 0.35 * vol, trend, vol, price };
}
function decide(batch: any): any[] {
  const seq = num(batch.seq);
  const account = batch.account ?? {};
  const cash = big(account.cash_quote_units);
  const equity = Number(big(account.equity_quote_units)) || Number(cash);
  if (equity > peakEquity) peakEquity = equity;
  const positions = new Map<string, any>();
  for (const p of Array.isArray(account.positions) ? account.positions : []) {
    if (p && typeof p.symbol === 'string' && big(p.qty) > 0n) positions.set(p.symbol, p);
  }
  for (const bar of Array.isArray(batch.bars) ? batch.bars : []) {
    if (!bar || typeof bar.symbol !== 'string') continue;
    const m = stateFor(bar.symbol);
    const close = num(bar.c) / 10 ** m.priceScale;
    if (close > 0) {
      const xs = hist.get(bar.symbol);
      xs.push(close);
      if (xs.length > 240) xs.splice(0, xs.length - 240);
      if (positions.has(bar.symbol) && close > m.peak) m.peak = close;
    }
  }
  for (const f of Array.isArray(batch.fills) ? batch.fills : []) {
    if (!f) continue;
    pending.delete(f.symbol);
    if (f.status === 'filled') {
      fills++;
      const m = stateFor(f.symbol);
      if (f.side === 'buy' && m.entrySeq < 0) { m.entrySeq = seq; m.peak = Math.max(m.peak, (hist.get(f.symbol) || []).at(-1) || 0); }
      if (f.side === 'sell' && !positions.has(f.symbol)) { m.entrySeq = -1; m.peak = 0; }
    }
  }
  const orders: any[] = [];
  const room = () => orders.length < maxOrders;
  const send = (o: any) => {
    orders.push(o);
    pending.add(o.symbol);
    stateFor(o.symbol).lastOrderSeq = seq;
  };
  const sellAll = (symbol: string) => {
    const p = positions.get(symbol);
    if (!p || !room() || pending.has(symbol)) return;
    send({ side: 'sell', client_id: `s${++orderSeq}`, symbol, qty: String(p.qty), max_slippage_bps: P.slipBps });
  };
  if (seq < warmup || equity <= 0) return orders; // warm-up: learn, never trade
  const scored = [...hist.keys()].map((symbol) => ({ symbol, ...score(symbol) }));
  const breadth = scored.length ? scored.filter((x) => x.trend).length / scored.length : 0;
  const dd = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  // Drawdown brake: flatten everything and cool off. Buy-and-hold rides
  // the whole fall; this is where the bot earns its edge in a down tape.
  if (dd >= P.brakeDd && positions.size) {
    for (const symbol of positions.keys()) sellAll(symbol);
    coolUntil = seq + P.coolBars;
    return orders;
  }
  // Exits first: stop-loss, trailing stop, broken trend/momentum.
  for (const [symbol, p] of positions) {
    const m = stateFor(symbol);
    const sc = scored.find((x) => x.symbol === symbol);
    const qty = num(p.qty) / 10 ** m.qtyScale;
    const avgCost = qty > 0 ? Number(big(p.cost_quote_units)) / 1e6 / qty : 0;
    const gain = avgCost > 0 && sc && sc.price > 0 ? sc.price / avgCost - 1 : 0;
    const peakGain = avgCost > 0 && m.peak > 0 ? m.peak / avgCost - 1 : 0;
    const trail = peakGain >= P.trailArm && sc && m.peak > 0 && sc.price <= m.peak * (1 - P.trailDrop);
    if (gain <= P.stop || trail || (sc && sc.s < P.exitScore && !sc.trend)) sellAll(symbol);
  }
  if (seq < coolUntil) return orders;
  // Target weights: top-K positive-momentum, trend-confirmed symbols.
  // Total exposure scales with breadth: full in a broad uptrend, light
  // when only one asset is climbing, cash when nothing trends up.
  // Breadth scales both total exposure and the per-symbol cap: in a
  // narrow tape (few symbols trending) even the leaders get small size,
  // because a lone climber in a falling market usually rolls over.
  const capW = Math.min(P.capW, maxWeightBps / 10000 - 0.01) * (0.4 + 0.6 * breadth);
  const candidates = scored
    .filter((x) => x.trend && x.s > P.minScore && x.price > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, P.topK);
  const exposure = candidates.length === 0 ? 0 : Math.min(1, 0.3 + 0.7 * breadth);
  const rawW = candidates.map((x) => Math.max(0.2, x.s) / x.vol);
  const rawSum = rawW.reduce((a, b) => a + b, 0) || 1;
  const target = new Map<string, number>();
  candidates.forEach((x, i) => target.set(x.symbol, Math.min(capW, exposure * rawW[i] / rawSum)));
  const isRebalance = (seq - warmup) % P.rebalanceEvery === 0 || positions.size === 0;
  if (!isRebalance) return orders;
  // The scored window is 72 bars: a fresh buy in its last hours pays the
  // round-trip fee for almost no holding time, so stop opening then
  // (exits above still run). Guardrail needs >= 8 filled trades; the
  // rotation above normally clears it long before this matters.
  const barsLeft = warmup + 72 - seq;
  if (barsLeft <= 6 && fills >= 8) return orders;
  // Trim held symbols that fell out of the target set (and were not
  // already sold above), then buy up to target weights.
  for (const symbol of positions.keys()) {
    if (!target.has(symbol) && seq - stateFor(symbol).lastOrderSeq > P.cooldown) sellAll(symbol);
  }
  let cashLeft = Number(cash);
  for (const [symbol, w] of [...target.entries()].sort((a, b) => b[1] - a[1])) {
    if (!room() || pending.has(symbol)) continue;
    if (seq - stateFor(symbol).lastOrderSeq <= P.cooldown && positions.has(symbol)) continue;
    const p = positions.get(symbol);
    const m = stateFor(symbol);
    const heldValue = p ? (num(p.qty) / 10 ** m.qtyScale) * (scored.find((x) => x.symbol === symbol)?.price || 0) * 1e6 : 0;
    const want = w * equity - heldValue;
    if (want < P.minDeltaW * equity) continue;
    const spend = Math.min(want, cashLeft * 0.98);
    if (spend < 2e6) continue; // stay well above the $1 minimum notional
    cashLeft -= spend;
    send({
      side: 'buy', client_id: `b${++orderSeq}`, symbol,
      notional_quote_units: String(Math.floor(spend)), max_slippage_bps: P.slipBps,
    });
  }
  return orders;
}
function handle(msg: any): void {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'hello') {
    warmup = Math.max(0, Math.trunc(num(msg.warmup_bars)));
    capital = Number(big(msg.capital?.quote_units));
    peakEquity = capital;
    maxWeightBps = num(msg.caps?.max_weight_bps) || maxWeightBps;
    maxOrders = Math.max(1, Math.trunc(num(msg.caps?.max_orders_per_bar)) || maxOrders);
    for (const s of Array.isArray(msg.symbols) ? msg.symbols : []) {
      if (!s || typeof s.symbol !== 'string') continue;
      const m = stateFor(s.symbol);
      m.priceScale = Math.trunc(num(s.price_scale));
      m.qtyScale = Math.trunc(num(s.qty_scale));
    }
  } else if (msg.type === 'batch') {
    const seq = typeof msg.seq === 'number' && Number.isFinite(msg.seq) ? msg.seq : null;
    let orders: any[] = [];
    if (seq === null || seq > seqSeen) {
      if (seq !== null) seqSeen = seq;
      try { orders = decide(msg); } catch { orders = []; }
    }
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    process.exit(0);
  }
}
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buf += chunk;
  let start = 0, i: number;
  while ((i = buf.indexOf('\n', start)) >= 0) {
    const line = buf.slice(start, i);
    start = i + 1;
    if (!line.trim()) continue;
    let msg: any;
    try { msg = JSON.parse(line); } catch { continue; }
    handle(msg);
  }
  buf = start > 0 ? buf.slice(start) : buf;
});
process.stdin.on('end', () => process.exit(0));
