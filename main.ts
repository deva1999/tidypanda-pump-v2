// Pump.fun 6H paper-trading sprint bot (pumpfun-replay/v2).
//
// Revision notes (what changed versus a small, slow first variant):
// the first take deployed too little capital into too few coins, so two
// winners carried the whole result and fees ate the rest. This variant
// is built around the three caps that actually bind in this harness:
//   * at most 5 open positions, so slots must rotate fast;
//   * one batch of buys on a mint may spend at most 1% of that mint's
//     real SOL reserve, so size is built by pyramiding across batches
//     while momentum persists, not by one large order;
//   * curve fees near 1.25% a side plus a fixed tx fee per order, so a
//     round trip needs a real move and churn for its own sake is a leak.
// Capital target: most of the 10 SOL working most of the time, but only
// behind flows strong enough to clear a high composite bar — local
// replay showed indiscriminate momentum churn loses several SOL to
// fees, while a selective, large, patient version of the same signals
// (pyramid adds even into shallow drawdowns, wide stops, profits left
// to run toward graduation) is where the payoff lives. The final
// window is fresh chain data, so every
// signal here is computed from the stream itself (price velocity, buy
// flow share, reserve growth); nothing is fitted to specific coins.
//
// Protocol: newline-delimited JSON on stdin (hello, batch..., done),
// one reply line per batch on stdout. Implemented directly, no vendor
// shim, so the whole entry is this file.

type U64 = string;

interface TradeEvent {
  event: 'TradeEvent';
  mint: string;
  slot: number;
  is_buy: boolean;
  user: string;
  quote_amount: U64;
  virtual_quote_reserves: U64;
  virtual_token_reserves: U64;
  real_quote_reserves: U64;
  real_token_reserves: U64;
}
interface CreateEvent {
  event: 'CreateEvent';
  mint: string;
  slot: number;
  virtual_quote_reserves: U64;
  virtual_token_reserves: U64;
  real_token_reserves: U64;
}
interface CompleteEvent {
  event: 'CompleteEvent';
  mint: string;
  slot: number;
}
type ChainEvent = TradeEvent | CreateEvent | CompleteEvent;

interface Fill {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  quote_lamports: U64;
  token_amount: U64;
}
interface Mark {
  mint: string;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}
interface PositionMsg {
  mint: string;
  token_amount: U64;
  cost_lamports: U64;
}
interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: { cash_lamports: U64; positions: PositionMsg[] };
}
interface Hello {
  type: 'hello';
  capital: { lamports: U64 };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
  };
  fees: { base_fee_lamports: U64; priority_fee_lamports: U64 };
  latency_slots: number;
}
type Order =
  | { side: 'buy'; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

// ---------------------------------------------------------------- config
// Every knob is a plain number so a local sweep can override the set via
// the PUMP_CFG environment variable (JSON) without editing the file;
// with no override the defaults below are the submitted strategy.
interface Cfg {
  minReserveSol: number; // ignore coins whose real reserve is below this
  maxReserveSol: number; // ignore fresh entries above this (near graduation)
  minTrades: number; // trades seen before a coin is enterable
  minBuyShare: number; // buy volume share over the flow window
  minVelocity: number; // log price gain over the velocity window
  maxVelocity: number; // above this the move is likely exhausted / a spike
  flowWindowSlots: number;
  velWindowSlots: number;
  freshSlots: number; // coin must have traded within this many slots
  entryFrac: number; // first-buy target as a fraction of equity
  maxPosFrac: number; // per-coin cost cap as a fraction of equity
  pyramidEveryBatches: number; // min batches between adds on one coin
  pyramidMinGain: number; // only add when position is up at least this
  stopLoss: number; // cut when mark value is this far below cost
  trailStop: number; // cut when price falls this far from its peak
  trailArmGain: number; // trailing stop arms after this gain
  takeProfit1: number; // first partial take-profit gain
  takeProfit2: number; // second partial take-profit gain
  staleSlots: number; // exit a position with no trades for this long
  maxHoldSlots: number; // hard time stop
  rotateScoreRatio: number; // new flow must beat weakest held by this
  ddDerisk: number; // drawdown from peak equity where sizing halves
  ddHalt: number; // drawdown where we flatten and trade tiny
  minBuySol: number; // smallest worthwhile buy (fee awareness)
  minScore: number; // composite flow score a fresh entry must clear
  entryMode: string; // 'momentum' | 'dip' | 'grad'
  slippageBps: number;
}

const DEFAULT_CFG: Cfg = {
  minReserveSol: 10,
  maxReserveSol: 48,
  minTrades: 30,
  minBuyShare: 0.8,
  minVelocity: 0.12,
  maxVelocity: 0.9,
  flowWindowSlots: 1200,
  velWindowSlots: 1200,
  freshSlots: 240,
  entryFrac: 0.45,
  maxPosFrac: 0.65,
  pyramidEveryBatches: 1,
  pyramidMinGain: -0.22,
  stopLoss: -0.38,
  trailStop: 0.35,
  trailArmGain: 0.8,
  takeProfit1: 1.5,
  takeProfit2: 3.2,
  staleSlots: 4000,
  maxHoldSlots: 30000,
  rotateScoreRatio: 3,
  ddDerisk: 0.2,
  ddHalt: 0.34,
  minBuySol: 0.05,
  minScore: 0.45,
  entryMode: 'momentum',
  slippageBps: 300,
};

function loadCfg(): Cfg {
  const raw = process.env.PUMP_CFG;
  if (!raw) return { ...DEFAULT_CFG };
  try {
    return { ...DEFAULT_CFG, ...(JSON.parse(raw) as Partial<Cfg>) };
  } catch {
    return { ...DEFAULT_CFG };
  }
}
const CFG = loadCfg();
const SOL = 1_000_000_000;

// ---------------------------------------------------------------- state
interface FlowPoint {
  slot: number;
  buySol: number;
  sellSol: number;
  price: number;
}
interface Coin {
  mint: string;
  createdSlot: number | null;
  firstSeenSlot: number;
  lastTradeSlot: number;
  trades: number;
  complete: boolean;
  price: number; // SOL per token (scaled), from virtual reserves
  realReserveSol: number;
  virtualQuoteSol: number;
  virtualToken: number; // raw units
  flow: FlowPoint[]; // recent trade points, pruned to the flow window
  users: Set<string>;
  // position bookkeeping (only meaningful while held)
  entrySlot: number;
  peakPrice: number;
  peakSeenPrice: number;
  peakReserveSol: number;
  tpStage: number;
  lastBuyBatch: number;
  lastOrderBatch: number;
  cooldownUntilBatch: number;
  everBought: boolean;
}

const coins = new Map<string, Coin>();
const positions = new Map<string, { tokens: bigint; costLamports: bigint }>();
const pending = new Map<string, { mint: string; side: 'buy' | 'sell'; lamports: bigint }>();
let hello: Hello | null = null;
let cashLamports = 0n;
let batchSeq = -1;
let firstSlot: number | null = null;
let orderCounter = 0;
let peakEquitySol = 0;
let distinctBought = 0;

function getCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      createdSlot: null,
      firstSeenSlot: slot,
      lastTradeSlot: slot,
      trades: 0,
      complete: false,
      price: 0,
      realReserveSol: 0,
      virtualQuoteSol: 0,
      virtualToken: 0,
      flow: [],
      users: new Set(),
      entrySlot: -1,
      peakPrice: 0,
      peakSeenPrice: 0,
      peakReserveSol: 0,
      tpStage: 0,
      lastBuyBatch: -1000,
      lastOrderBatch: -1000,
      cooldownUntilBatch: -1,
      everBought: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function setReserves(c: Coin, vq: U64, vt: U64, rq: U64): void {
  c.virtualQuoteSol = Number(BigInt(vq)) / SOL;
  c.virtualToken = Number(BigInt(vt));
  c.realReserveSol = Number(BigInt(rq)) / SOL;
  if (c.virtualToken > 0) c.price = c.virtualQuoteSol / (c.virtualToken / 1e6);
}

function pruneFlow(c: Coin, slot: number): void {
  const horizon = Math.max(CFG.flowWindowSlots, CFG.velWindowSlots);
  let drop = 0;
  while (drop < c.flow.length && slot - c.flow[drop].slot > horizon) drop++;
  if (drop > 0) c.flow.splice(0, drop);
  if (c.flow.length > 400) c.flow.splice(0, c.flow.length - 400);
}

interface Signal {
  score: number;
  velocity: number;
  buyShare: number;
  flowSol: number;
}

function signal(c: Coin, slot: number): Signal {
  pruneFlow(c, slot);
  let buy = 0;
  let sell = 0;
  let oldPrice = 0;
  for (const p of c.flow) {
    if (slot - p.slot <= CFG.flowWindowSlots) {
      buy += p.buySol;
      sell += p.sellSol;
    }
    if (oldPrice === 0 && slot - p.slot <= CFG.velWindowSlots) oldPrice = p.price;
  }
  const flowSol = buy + sell;
  const buyShare = flowSol > 0 ? buy / flowSol : 0;
  const velocity = oldPrice > 0 && c.price > 0 ? Math.log(c.price / oldPrice) : 0;
  // Score rewards fast, one-sided, well-attended flow. Reserve size is a
  // mild term: bigger reserves allow bigger orders under the 1% cap.
  const attendance = Math.min(1, c.users.size / 60);
  const sizeTerm = Math.min(1, Math.log1p(c.realReserveSol) / Math.log(70));
  const score =
    Math.max(0, velocity) * (0.4 + buyShare) * (0.5 + 0.5 * attendance) *
    (0.6 + 0.4 * sizeTerm) * Math.min(1, flowSol / 25);
  return { score, velocity, buyShare, flowSol };
}

function positionValueSol(c: Coin): number {
  const pos = positions.get(c.mint);
  if (!pos || pos.tokens === 0n || c.virtualToken <= 0) return 0;
  const tokens = Number(pos.tokens);
  // Constant-product exit estimate against virtual reserves, less a
  // curve-fee haircut. This is the number stops are judged on, so it
  // deliberately values the position at what a sale would realise.
  const gross = c.virtualQuoteSol * (tokens / (c.virtualToken + tokens));
  return gross * 0.987;
}

function equitySol(): number {
  let eq = Number(cashLamports) / SOL;
  for (const mint of positions.keys()) {
    const c = coins.get(mint);
    if (c) eq += positionValueSol(c);
  }
  return eq;
}

function committedCount(): number {
  const mints = new Set<string>(positions.keys());
  for (const p of pending.values()) if (p.side === 'buy') mints.add(p.mint);
  return mints.size;
}

function freeCashSol(): number {
  if (!hello) return 0;
  const tx = Number(BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports)) / SOL;
  let free = Number(cashLamports) / SOL;
  for (const p of pending.values()) {
    free -= tx;
    if (p.side === 'buy') free -= Number(p.lamports) / SOL;
  }
  return free;
}

function maxBuySol(c: Coin): number {
  if (!hello || c.complete) return 0;
  return (c.realReserveSol * hello.caps.max_order_bps_of_real_reserve) / 10_000;
}

function nextId(): string {
  orderCounter += 1;
  return `o${orderCounter}`;
}

// ---------------------------------------------------------------- decide
function decide(batch: Batch): Order[] {
  if (!hello) return [];
  const slot = batch.slot;
  if (firstSlot === null) firstSlot = slot;
  const orders: Order[] = [];
  const maxOrders = hello.caps.max_orders_per_batch;
  const eq = Math.max(equitySol(), 0.01);
  if (eq > peakEquitySol) peakEquitySol = eq;
  const drawdown = peakEquitySol > 0 ? 1 - eq / peakEquitySol : 0;
  const sizeScale = drawdown >= CFG.ddHalt ? 0.15 : drawdown >= CFG.ddDerisk ? 0.5 : 1;
  const elapsed = slot - firstSlot;
  // Guardrail insurance: at least 20 coins need a >=0.01 SOL round trip.
  // If breadth is behind schedule, entry standards loosen (never size).
  const breadthBehind = distinctBought < 26 && elapsed > 6000;
  const minBuyShare = breadthBehind ? Math.min(CFG.minBuyShare, 0.52) : CFG.minBuyShare;
  const minVelocity = breadthBehind ? Math.min(CFG.minVelocity, 0.03) : CFG.minVelocity;

  const touched = new Set<string>();
  for (const e of batch.events) touched.add(e.mint);
  for (const mint of positions.keys()) touched.add(mint);

  const pendingSell = new Set<string>();
  const pendingBuy = new Set<string>();
  for (const p of pending.values()) {
    if (p.side === 'sell') pendingSell.add(p.mint);
    else pendingBuy.add(p.mint);
  }

  // ---- exits first: freeing a slot and cash beats any new entry.
  let slotsFree = hello.caps.max_open_positions - committedCount();
  for (const mint of [...positions.keys()]) {
    if (orders.length >= maxOrders) break;
    const c = coins.get(mint);
    const pos = positions.get(mint);
    if (!c || !pos || pendingSell.has(mint)) continue;
    if (c.price > c.peakPrice) c.peakPrice = c.price;
    const costSol = Number(pos.costLamports) / SOL;
    const valueSol = positionValueSol(c);
    const gain = costSol > 0 ? valueSol / costSol - 1 : 0;
    const heldSlots = c.entrySlot >= 0 ? slot - c.entrySlot : 0;
    const sig = signal(c, slot);
    let sellFrac = 0;
    if (c.complete) sellFrac = 0; // harness closes completed curves itself
    else if (drawdown >= CFG.ddHalt) sellFrac = 1;
    else if (gain <= CFG.stopLoss) sellFrac = 1;
    else if (gain >= CFG.trailArmGain && c.peakPrice > 0 && c.price < c.peakPrice * (1 - CFG.trailStop)) sellFrac = 1;
    else if (slot - c.lastTradeSlot > CFG.staleSlots && gain < 0.15) sellFrac = 1;
    else if (heldSlots > CFG.maxHoldSlots) sellFrac = 1;
    else if (sig.buyShare < 0.25 && sig.flowSol > 15 && gain < 0 && heldSlots > 300) sellFrac = 1;
    else if (c.realReserveSol > 80 && gain > 0.5) sellFrac = 0.7; // bank most before migration
    else if (gain >= CFG.takeProfit2 && c.tpStage < 2) { sellFrac = 0.6; c.tpStage = 2; }
    else if (gain >= CFG.takeProfit1 && c.tpStage < 1) { sellFrac = 0.6; c.tpStage = 1; }
    if (sellFrac <= 0) continue;
    const tokens = sellFrac >= 1 ? pos.tokens : (pos.tokens * BigInt(Math.round(sellFrac * 100))) / 100n;
    if (tokens <= 0n) continue;
    const id = nextId();
    orders.push({ side: 'sell', client_id: id, mint, token_amount: tokens.toString(), max_slippage_bps: CFG.slippageBps });
    pending.set(id, { mint, side: 'sell', lamports: 0n });
    pendingSell.add(mint);
    c.lastOrderBatch = batchSeq;
    if (sellFrac >= 1) {
      c.cooldownUntilBatch = batchSeq + 200;
      slotsFree += 1; // slot frees when the fill lands; rotation below is conservative anyway
    }
  }

  // ---- candidate scoring on touched, unheld coins.
  interface Cand { c: Coin; sig: Signal }
  const cands: Cand[] = [];
  for (const mint of touched) {
    if (positions.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
    const c = coins.get(mint);
    if (!c || c.complete || batchSeq < c.cooldownUntilBatch) continue;
    if (c.trades < CFG.minTrades) continue;
    if (slot - c.lastTradeSlot > CFG.freshSlots) continue;
    if (c.realReserveSol < CFG.minReserveSol || c.realReserveSol > CFG.maxReserveSol) continue;
    const sig = signal(c, slot);
    if (maxBuySol(c) < CFG.minBuySol) continue;
    if (CFG.entryMode === 'dip') {
      // Established coin, price well off its peak, selling exhausting:
      // buy the dislocation, not the chase.
      const offPeak = c.peakSeenPrice > 0 ? c.price / c.peakSeenPrice : 1;
      if (offPeak > 0.62) continue;
      if (sig.velocity < -0.9 || sig.velocity > 0.25) continue;
      if (sig.buyShare < 0.42) continue;
      if (c.users.size < 40) continue;
      const dipScore = (0.62 - offPeak) * (0.5 + sig.buyShare) * Math.min(1, sig.flowSol / 20);
      cands.push({ c, sig: { ...sig, score: dipScore } });
    } else if (CFG.entryMode === 'grad') {
      // Late-curve flow: reserve already most of the way to graduation
      // and still being bought; ride the completion close.
      if (sig.buyShare < 0.6) continue;
      if (sig.velocity < 0.02) continue;
      const gradScore = (c.realReserveSol / 85) * sig.buyShare * Math.min(1, sig.flowSol / 30);
      cands.push({ c, sig: { ...sig, score: gradScore } });
    } else {
      if (sig.buyShare < minBuyShare) continue;
      if (sig.velocity < minVelocity || sig.velocity > CFG.maxVelocity) continue;
      if (sig.score < CFG.minScore && !breadthBehind) continue;
      cands.push({ c, sig });
    }
  }
  cands.sort((a, b) => b.sig.score - a.sig.score);

  // ---- rotation: a much stronger flow may evict the weakest held coin
  // when that coin is stalled or losing. Never evict a winner.
  if (slotsFree <= 0 && cands.length > 0 && orders.length < maxOrders) {
    let weakest: { c: Coin; score: number; gain: number } | null = null;
    for (const mint of positions.keys()) {
      if (pendingSell.has(mint)) continue;
      const c = coins.get(mint);
      const pos = positions.get(mint);
      if (!c || !pos) continue;
      const costSol = Number(pos.costLamports) / SOL;
      const gain = costSol > 0 ? positionValueSol(c) / costSol - 1 : 0;
      const score = signal(c, slot).score;
      if (!weakest || score < weakest.score) weakest = { c, score, gain };
    }
    if (weakest && weakest.gain < 0 && cands[0].sig.score > Math.max(weakest.score, 0.02) * CFG.rotateScoreRatio) {
      const pos = positions.get(weakest.c.mint);
      if (pos && pos.tokens > 0n) {
        const id = nextId();
        orders.push({ side: 'sell', client_id: id, mint: weakest.c.mint, token_amount: pos.tokens.toString(), max_slippage_bps: CFG.slippageBps });
        pending.set(id, { mint: weakest.c.mint, side: 'sell', lamports: 0n });
        pendingSell.add(weakest.c.mint);
        weakest.c.cooldownUntilBatch = batchSeq + 200;
      }
    }
  }

  // ---- pyramiding winners: adds are sized by the per-batch cap and by
  // remaining headroom to the per-coin cost ceiling.
  let free = freeCashSol();
  const heldByGain: { c: Coin; gain: number }[] = [];
  for (const mint of positions.keys()) {
    const c = coins.get(mint);
    const pos = positions.get(mint);
    if (!c || !pos || c.complete || pendingSell.has(mint)) continue;
    const costSol = Number(pos.costLamports) / SOL;
    const gain = costSol > 0 ? positionValueSol(c) / costSol - 1 : 0;
    heldByGain.push({ c, gain });
  }
  heldByGain.sort((a, b) => b.gain - a.gain);
  for (const { c, gain } of heldByGain) {
    if (orders.length >= maxOrders) break;
    if (batchSeq - c.lastBuyBatch < CFG.pyramidEveryBatches) continue;
    if (gain < CFG.pyramidMinGain) continue;
    if (slot - c.lastTradeSlot > CFG.freshSlots) continue;
    const sig = signal(c, slot);
    if (sig.buyShare < 0.55 && gain < 0.4) continue;
    const pos = positions.get(c.mint);
    if (!pos) continue;
    const costSol = Number(pos.costLamports) / SOL;
    const ceiling = eq * CFG.maxPosFrac * (gain > 0.8 ? 1.35 : 1);
    const headroom = ceiling - costSol;
    if (headroom < CFG.minBuySol) continue;
    const amount = Math.min(maxBuySol(c) * 0.98, headroom, free * 0.9);
    if (amount < CFG.minBuySol) continue;
    const lamports = BigInt(Math.floor(amount * SOL));
    const id = nextId();
    orders.push({ side: 'buy', client_id: id, mint: c.mint, quote_lamports: lamports.toString(), max_slippage_bps: CFG.slippageBps });
    pending.set(id, { mint: c.mint, side: 'buy', lamports });
    c.lastBuyBatch = batchSeq;
    c.lastOrderBatch = batchSeq;
    free -= amount;
  }

  // ---- fresh entries into free slots, strongest flow first. The first
  // buy is capped by the harness, so an entry is a down payment that
  // the pyramid step builds on in later batches.
  for (const { c } of cands) {
    if (orders.length >= maxOrders || slotsFree <= 0) break;
    if (pendingBuy.has(c.mint)) continue;
    const target = eq * CFG.entryFrac * sizeScale;
    const amount = Math.min(maxBuySol(c) * 0.98, target, free * 0.92);
    if (amount < CFG.minBuySol) continue;
    const lamports = BigInt(Math.floor(amount * SOL));
    const id = nextId();
    orders.push({ side: 'buy', client_id: id, mint: c.mint, quote_lamports: lamports.toString(), max_slippage_bps: CFG.slippageBps });
    pending.set(id, { mint: c.mint, side: 'buy', lamports });
    pendingBuy.add(c.mint);
    c.lastBuyBatch = batchSeq;
    c.lastOrderBatch = batchSeq;
    if (c.entrySlot < 0 || !positions.has(c.mint)) {
      c.entrySlot = slot;
      c.peakPrice = c.price;
      c.tpStage = 0;
    }
    if (!c.everBought) {
      c.everBought = true;
      distinctBought += 1;
    }
    free -= amount;
    slotsFree -= 1;
  }

  return orders.slice(0, maxOrders);
}

// ---------------------------------------------------------------- intake
function applyBatch(batch: Batch): void {
  batchSeq = batch.seq;
  for (const f of batch.fills) pending.delete(f.client_id);
  cashLamports = BigInt(batch.account.cash_lamports);
  positions.clear();
  for (const p of batch.account.positions) {
    const tokens = BigInt(p.token_amount);
    if (tokens > 0n) positions.set(p.mint, { tokens, costLamports: BigInt(p.cost_lamports) });
  }
  for (const m of batch.marks) {
    const c = getCoin(m.mint, m.slot);
    setReserves(c, m.virtual_quote_reserves, m.virtual_token_reserves, m.real_quote_reserves);
  }
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const c = getCoin(e.mint, e.slot);
      c.createdSlot = e.slot;
      setReserves(c, e.virtual_quote_reserves, e.virtual_token_reserves, '0');
    } else if (e.event === 'TradeEvent') {
      const c = getCoin(e.mint, e.slot);
      c.trades += 1;
      c.lastTradeSlot = e.slot;
      if (c.users.size < 400) c.users.add(e.user);
      setReserves(c, e.virtual_quote_reserves, e.virtual_token_reserves, e.real_quote_reserves);
      if (c.price > c.peakSeenPrice) c.peakSeenPrice = c.price;
      if (c.realReserveSol > c.peakReserveSol) c.peakReserveSol = c.realReserveSol;
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      c.flow.push({
        slot: e.slot,
        buySol: e.is_buy ? sol : 0,
        sellSol: e.is_buy ? 0 : sol,
        price: c.price,
      });
      if (c.flow.length > 600) pruneFlow(c, e.slot);
    } else {
      const c = getCoin(e.mint, e.slot);
      c.complete = true;
    }
  }
  // Drop bookkeeping for coins that are long dead and unheld so the map
  // stays bounded over a six-hour stream.
  if (batchSeq % 2000 === 1999) {
    for (const [mint, c] of coins) {
      if (!positions.has(mint) && batch.slot - c.lastTradeSlot > 20000) coins.delete(mint);
    }
  }
}

async function main(): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = '';
  const out: string[] = [];
  const flush = (): void => {
    if (out.length > 0) {
      process.stdout.write(out.join(''));
      out.length = 0;
    }
  };
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let nl = buffer.indexOf('\n');
    while (nl >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf('\n');
      if (!line.trim()) continue;
      const msg = JSON.parse(line) as { type: string };
      if (msg.type === 'hello') {
        hello = msg as unknown as Hello;
        cashLamports = BigInt(hello.capital.lamports);
        peakEquitySol = Number(cashLamports) / SOL;
      } else if (msg.type === 'batch') {
        const batch = msg as unknown as Batch;
        applyBatch(batch);
        const orders = decide(batch);
        out.push(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
        flush();
      } else if (msg.type === 'done') {
        flush();
        return;
      }
    }
  }
  flush();
}

await main();
