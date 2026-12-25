// Pump.fun 6H Paper Sprint bot — agent-fun/replay/v2, self-contained, deterministic.
//
// Protocol recap (from the kit): the harness sends a hello line, then one batch
// per slot carrying that slot's events, marks, fills and the account; the bot
// answers each batch with one reply line echoing the batch seq and holding its
// orders (buy with quote_lamports, sell with token_amount, each with a
// max_slippage_bps). Orders decided on a slot fill a few slots later, so every
// decision here is made on slightly stale reserves and slippage guards matter.
//
// Strategy: short-horizon inflow momentum on young bonding curves.
//  - Watch every coin's recent trade flow (buy vs sell SOL, trade count,
//    distinct buyers, price path) over a rolling slot window.
//  - Enter only when a coin with a real reserve in a tradable band is being
//    bought hard right now: price rising over the window, buy share of volume
//    high, several distinct buyers, and no single whale sell in the flow.
//  - Size at a fixed fraction of the harness size cap (a share of the coin's
//    real reserve), so bigger, more liquid curves get bigger tickets while
//    price impact stays bounded; never below the guardrail round-trip floor.
//  - Exit mechanically: take-profit, stop-loss, a trailing stop once the
//    trade is well in profit, and a time stop so a dead coin frees its slot
//    for the next candidate (only a handful of positions may be open).
//  - Portfolio guards: shrink tickets after drawdown from the equity peak,
//    stop opening new trades if drawdown deepens, cool down after an exit
//    before re-entering the same mint, and loosen entry filters late in the
//    window if too few round trips are banked for the minimum-coins bar.
// No clock, no randomness, no network, no environment: decisions are a pure
// function of the hello and the batches received.

const LAMPORTS = 1_000_000_000;

// ---- tunable parameters (variant-tested with the kit's grade-local) ----
const P = {
  // entry filters
  // entry filters: two sleeves share the flow window below
  minRealSol: 1.5, // early sleeve: young coin, real reserve in [1.5, 9]
  maxRealSol: 9,
  gradMinRealSol: 35, // graduation sleeve: real reserve in [35, 84], strong inflow
  gradMaxRealSol: 84,
  gradMinNetInflowSol: 3.0,
  maxAgeSlots: 3000, // early sleeve only while the coin is young
  flowWindowSlots: 300, // rolling window for flow / momentum measurement
  minTradesInWindow: 6,
  minBuyersInWindow: 6,
  minBuyShare: 0.82, // buy SOL / total SOL in window
  minPriceRise: -0.05, // not already collapsing in the window
  maxPriceRise: 0.8, // skip coins that already verticalled in the window
  maxSingleSellShare: 0.5, // one sell bigger than this share of window volume = dump risk
  minNetInflowSol: 1.2, // buy SOL - sell SOL in window
  // sizing
  capFraction: 0.9, // share of the harness per-batch size cap to spend
  maxTicketSol: 0.9,
  minTicketSol: 0.012, // above the 0.01 SOL round-trip guardrail floor
  // exits (fractions of entry price, marked on virtual reserves)
  takeProfit: 9, // effectively none: the right tail pays for the losers
  stopLoss: -0.12,
  trailArm: 0.25, // trailing stop arms once up this much
  trailGiveBack: 0.15, // ...and exits this far below the peak mark
  timeStopSlots: 1500,
  // portfolio guards
  cooldownSlots: 4000,
  ddShrinkAt: 0.08, // equity drawdown from peak: halve tickets
  ddStopAt: 0.25, // ...deeper: no new entries (exits still run)
  buySlippageBps: 200, // tight: refuse to chase a fill that already ran away
  sellSlippageBps: 2500, // wide: an exit must go through even in a dump
  maxEntries: 45, // hard cap on entries: fee drag grows with churn, edge does not
};

interface TradeTick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  mint: string;
  createdSlot: number | null;
  vQuote: number; // virtual SOL reserves (SOL)
  vToken: number; // virtual token reserves (raw units, float ok for ratios)
  realSol: number;
  price: number; // vQuote / vToken
  complete: boolean;
  ticks: TradeTick[];
  priceHist: { slot: number; price: number }[];
  lastTradeSlot: number;
}

interface Holding {
  tokens: bigint;
  costLamports: bigint;
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  sold: boolean; // a sell order is in flight
}

const coins = new Map<string, Coin>();
const holdings = new Map<string, Holding>();
const pendingBuys = new Set<string>();
const lastExitSlot = new Map<string, number>();
const roundTripped = new Set<string>();
let cashLamports = 0n;
let capitalLamports = 10_000_000_000n;
let maxOpen = 5;
let maxOrderBps = 100;
let maxOrdersPerBatch = 16;
let firstSlot = -1;
let peakEquitySol = 10;
let orderSeq = 0;
let entriesSent = 0;

function priceOf(vQuote: number, vToken: number): number {
  return vToken > 0 ? vQuote / vToken : 0;
}

function getCoin(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      createdSlot: null,
      vQuote: 0,
      vToken: 0,
      realSol: 0,
      price: 0,
      complete: false,
      ticks: [],
      priceHist: [],
      lastTradeSlot: -1,
    };
    coins.set(mint, c);
  }
  return c;
}

function prune(c: Coin, slot: number): void {
  const cutoff = slot - P.flowWindowSlots;
  while (c.ticks.length > 0 && c.ticks[0].slot < cutoff) c.ticks.shift();
  while (c.priceHist.length > 1 && c.priceHist[1].slot < cutoff) c.priceHist.shift();
}

interface Flow {
  trades: number;
  buyers: number;
  buySol: number;
  sellSol: number;
  biggestSell: number;
  priceRise: number;
}

function flowOf(c: Coin, slot: number): Flow {
  prune(c, slot);
  let buySol = 0;
  let sellSol = 0;
  let biggestSell = 0;
  const buyers = new Set<string>();
  for (const t of c.ticks) {
    if (t.buy) {
      buySol += t.sol;
      buyers.add(t.user);
    } else {
      sellSol += t.sol;
      if (t.sol > biggestSell) biggestSell = t.sol;
    }
  }
  const startPrice = c.priceHist.length > 0 ? c.priceHist[0].price : c.price;
  const priceRise = startPrice > 0 ? c.price / startPrice - 1 : 0;
  return { trades: c.ticks.length, buyers: buyers.size, buySol, sellSol, biggestSell, priceRise };
}

function equitySol(): number {
  let eq = Number(cashLamports) / LAMPORTS;
  for (const [mint, h] of holdings) {
    const c = coins.get(mint);
    if (c && c.price > 0) eq += Number(h.tokens) * c.price;
    else eq += Number(h.costLamports) / LAMPORTS;
  }
  return eq;
}

// How much to relax entry filters so the minimum-coins guardrail (round trips
// on enough distinct mints) is met even in a quiet final window. The window
// is about a day of slots; pace is judged against elapsed slots.
function loosenFactor(slot: number): number {
  if (firstSlot < 0) return 1;
  const elapsed = slot - firstSlot;
  const banked = roundTripped.size + holdings.size;
  if (elapsed > 90_000 && banked < 14) return 0.55;
  if (elapsed > 50_000 && banked < 9) return 0.75;
  return 1;
}

function entrySignal(c: Coin, slot: number): number {
  // Returns a score > 0 when the coin passes every filter, else 0.
  if (c.complete || c.price <= 0) return 0;
  const early = c.realSol >= P.minRealSol && c.realSol <= P.maxRealSol &&
    c.createdSlot !== null && slot - c.createdSlot < P.maxAgeSlots;
  const grad = c.realSol >= P.gradMinRealSol && c.realSol <= P.gradMaxRealSol;
  if (!early && !grad) return 0;
  if (holdings.has(c.mint) || pendingBuys.has(c.mint)) return 0;
  const exited = lastExitSlot.get(c.mint);
  if (exited !== undefined && slot - exited < P.cooldownSlots) return 0;
  const f = flowOf(c, slot);
  const loose = loosenFactor(slot);
  if (f.trades < Math.max(4, Math.round(P.minTradesInWindow * loose))) return 0;
  if (f.buyers < Math.max(3, Math.round(P.minBuyersInWindow * loose))) return 0;
  const total = f.buySol + f.sellSol;
  if (total <= 0) return 0;
  if (f.buySol / total < P.minBuyShare * (loose < 1 ? 0.92 : 1)) return 0;
  if (f.buySol - f.sellSol < (grad ? P.gradMinNetInflowSol : P.minNetInflowSol) * loose) return 0;
  if (f.biggestSell > P.maxSingleSellShare * total) return 0;
  if (f.priceRise < P.minPriceRise * loose || f.priceRise > P.maxPriceRise) return 0;
  // Score: net inflow pace, tempered so a vertical candle is not chased.
  return (f.buySol - f.sellSol) * (1 + Math.min(f.priceRise, 0.5));
}

function decide(batch: any): any[] {
  const slot: number = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const orders: any[] = [];

  // --- exits first: they free position slots and bank round trips ---
  for (const [mint, h] of holdings) {
    if (h.sold) continue;
    const c = coins.get(mint);
    if (!c || c.complete || c.price <= 0 || h.entryPrice <= 0) continue;
    if (c.price > h.peakPrice) h.peakPrice = c.price;
    const ret = c.price / h.entryPrice - 1;
    const fromPeak = h.peakPrice > 0 ? c.price / h.peakPrice - 1 : 0;
    const held = slot - h.entrySlot;
    const exit =
      ret >= P.takeProfit ||
      ret <= P.stopLoss ||
      (h.peakPrice / h.entryPrice - 1 >= P.trailArm && fromPeak <= -P.trailGiveBack) ||
      held >= P.timeStopSlots;
    if (exit && orders.length < maxOrdersPerBatch) {
      orders.push({
        side: 'sell',
        client_id: `s${++orderSeq}`,
        mint,
        token_amount: h.tokens.toString(),
        max_slippage_bps: P.sellSlippageBps,
      });
      h.sold = true;
    }
  }

  // --- portfolio drawdown guard ---
  const eq = equitySol();
  if (eq > peakEquitySol) peakEquitySol = eq;
  const drawdown = peakEquitySol > 0 ? 1 - eq / peakEquitySol : 0;
  if (drawdown >= P.ddStopAt) return orders;
  const sizeScale = drawdown >= P.ddShrinkAt ? 0.5 : 1;

  // --- entries: only coins that traded in this batch can newly signal ---
  const openCount = holdings.size + pendingBuys.size;
  let slotsLeft = maxOpen - openCount;
  if (slotsLeft <= 0 || entriesSent >= P.maxEntries) return orders;
  const touched = new Set<string>();
  for (const e of batch.events ?? []) {
    if (e.event === 'TradeEvent') touched.add(e.mint);
  }
  const candidates: { c: Coin; score: number }[] = [];
  for (const mint of touched) {
    const c = coins.get(mint);
    if (!c) continue;
    const score = entrySignal(c, slot);
    if (score > 0) candidates.push({ c, score });
  }
  candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));

  let freeCash = Number(cashLamports) / LAMPORTS;
  for (const { c } of candidates) {
    if (slotsLeft <= 0 || orders.length >= maxOrdersPerBatch || entriesSent >= P.maxEntries) break;
    const capSol = (c.realSol * maxOrderBps) / 10_000;
    let ticket = Math.min(capSol * P.capFraction, P.maxTicketSol) * sizeScale;
    if (ticket < P.minTicketSol) continue;
    if (ticket > freeCash - 0.01) ticket = freeCash - 0.01;
    if (ticket < P.minTicketSol) continue;
    orders.push({
      side: 'buy',
      client_id: `b${++orderSeq}`,
      mint: c.mint,
      quote_lamports: String(Math.floor(ticket * LAMPORTS)),
      max_slippage_bps: P.buySlippageBps,
    });
    pendingBuys.add(c.mint);
    entriesSent++;
    freeCash -= ticket;
    slotsLeft--;
  }
  return orders;
}

function applyBatch(batch: any): void {
  cashLamports = BigInt(batch.account?.cash_lamports ?? '0');
  // positions from the account snapshot; keep our entry metadata alongside
  const seen = new Set<string>();
  for (const p of batch.account?.positions ?? []) {
    const tokens = BigInt(p.token_amount);
    if (tokens <= 0n) continue;
    seen.add(p.mint);
    const h = holdings.get(p.mint);
    if (h) {
      h.tokens = tokens;
      h.costLamports = BigInt(p.cost_lamports);
    } else {
      const c = coins.get(p.mint);
      holdings.set(p.mint, {
        tokens,
        costLamports: BigInt(p.cost_lamports),
        entrySlot: batch.slot,
        entryPrice: c ? c.price : 0,
        peakPrice: c ? c.price : 0,
        sold: false,
      });
    }
  }
  for (const mint of [...holdings.keys()]) {
    if (!seen.has(mint)) {
      holdings.delete(mint);
      lastExitSlot.set(mint, batch.slot);
      roundTripped.add(mint);
    }
  }
  for (const f of batch.fills ?? []) {
    if (f.side === 'buy') {
      pendingBuys.delete(f.mint);
      if (f.status === 'filled') {
        const c = coins.get(f.mint);
        const h = holdings.get(f.mint);
        if (h && c && c.price > 0 && h.entryPrice <= 0) {
          h.entryPrice = c.price;
          h.peakPrice = c.price;
          h.entrySlot = batch.slot;
        }
      }
    } else if (f.side === 'sell') {
      const h = holdings.get(f.mint);
      if (h && f.status !== 'filled') h.sold = false; // rejected/failed: retry next batch
      if (f.status === 'filled') roundTripped.add(f.mint);
    }
  }
  for (const m of batch.marks ?? []) {
    const c = getCoin(m.mint);
    c.vQuote = Number(BigInt(m.virtual_quote_reserves)) / LAMPORTS;
    c.vToken = Number(BigInt(m.virtual_token_reserves));
    c.realSol = Number(BigInt(m.real_quote_reserves)) / LAMPORTS;
    c.price = priceOf(c.vQuote, c.vToken);
  }
  for (const e of batch.events ?? []) {
    if (e.event === 'CreateEvent') {
      const c = getCoin(e.mint);
      c.createdSlot = e.slot;
      c.vQuote = Number(BigInt(e.virtual_quote_reserves)) / LAMPORTS;
      c.vToken = Number(BigInt(e.virtual_token_reserves));
      c.realSol = 0;
      c.price = priceOf(c.vQuote, c.vToken);
    } else if (e.event === 'TradeEvent') {
      const c = getCoin(e.mint);
      c.vQuote = Number(BigInt(e.virtual_quote_reserves)) / LAMPORTS;
      c.vToken = Number(BigInt(e.virtual_token_reserves));
      c.realSol = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
      c.price = priceOf(c.vQuote, c.vToken);
      c.lastTradeSlot = e.slot;
      c.ticks.push({
        slot: e.slot,
        buy: !!e.is_buy,
        sol: Number(BigInt(e.quote_amount ?? e.sol_amount ?? '0')) / LAMPORTS,
        user: String(e.user ?? ''),
      });
      if (c.priceHist.length === 0 || c.priceHist[c.priceHist.length - 1].slot < e.slot) {
        c.priceHist.push({ slot: e.slot, price: c.price });
      } else {
        c.priceHist[c.priceHist.length - 1].price = c.price;
      }
      prune(c, e.slot);
    } else if (e.event === 'CompleteEvent') {
      getCoin(e.mint).complete = true;
    }
  }
}

// ---- wire loop: hello, then batch -> reply per batch, until done ----
const decoder = new TextDecoder();
let buffer = '';
for await (const chunk of process.stdin) {
  buffer += decoder.decode(chunk as Uint8Array, { stream: true });
  let nl = buffer.indexOf('\n');
  while (nl >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    nl = buffer.indexOf('\n');
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      capitalLamports = BigInt(msg.capital.lamports);
      cashLamports = capitalLamports;
      peakEquitySol = Number(capitalLamports) / LAMPORTS;
      maxOpen = msg.caps.max_open_positions;
      maxOrderBps = msg.caps.max_order_bps_of_real_reserve;
      maxOrdersPerBatch = msg.caps.max_orders_per_batch;
    } else if (msg.type === 'batch') {
      applyBatch(msg);
      const orders = decide(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
}
