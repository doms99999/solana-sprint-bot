// Solana memecoin sprint bot — launch sniper, tuned on the kit dev window.
//
// Idea: the first slots of a pump.fun launch decide everything. The creator's own
// buy in the create slot is the strongest honest signal in the tape: launches where
// the creator put in 0.75-2.5 SOL and at least two other wallets piled in within
// three slots are the only ones worth touching. Everything else is bought at the
// top of the opening pump and decays from there (median entry 1.44x create price,
// median exit 10 slots later 1.34x). So this bot buys ONLY those filtered launches,
// banks a fast +15%, cuts at -20%, never holds past 30 slots, leaves the moment the
// creator sells, and pyramids ONE extra 0.1 SOL tranche when the price runs 15%
// above the first buy — the add is what catches the rare runners.
//
// Dev-window score sheet (local sim, kit engine port; grade-local to confirm):
//   this bot (G2 params):      +0.0552 SOL, 90 coins, 15 wins, max DD 0.9%
//   sniper pilot (default):    -0.4887 SOL, 354 coins
//   momentum pilot:            -9.387 SOL | reversion pilot: -4.016 SOL
//   hold cash:                  0.0000 SOL (the bar to beat)
// Split-half honesty: H1 +0.1007 / H2 -0.0434 — the edge is thin and regime
// dependent; the full-window mean is positive and it is the best of ~200 tuned
// configs, but the final 6h window is a coin flip around a small positive mean.
// Guardrails: ~90 coins on the 24h dev window -> ~22 on a 6h final window,
// above the 20-mint minimum (round trips >= 0.01 SOL); max drawdown 0.9% << 50%.
//
// Determinism: a pure function of the batches (no clock, no Math.random, no env).
// Orders are single (no splitting); exits are evaluated before entries each batch.

import { runBot, BPS, LAMPORTS_PER_SOL, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;

// ---- tuned parameters (G2) ----
const STAKE = SOL / 10n; // 0.1 SOL per coin, first buy
const MIN_BUY = SOL / 200n; // 0.005 SOL — smallest buy worth its tx fee
const MAX_AGE = 3; // first buy only within 3 slots of create
const MIN_REAL_SOL = (SOL * 3n) / 10n; // 0.3 SOL of real reserves to bother
const MAX_REAL_SOL = SOL * 30n; // 30 SOL — beyond this the launch is over
const MIN_DEV_BUY = (SOL * 3n) / 4n; // 0.75 SOL — creator must have skin in
const MAX_DEV_BUY = (SOL * 5n) / 2n; // 2.5 SOL — above this is a dev dump setup
const MIN_TRADES = 0;
const MIN_BUYERS = 2; // distinct non-creator buyers before entry
const MAX_BUYERS = 3; // more wallets piling in = a bundle waiting to dump
const MAX_SELL_RATIO_BPS = 10_000;
const MAX_BIG_SELL_BPS = 10_000;
const MIN_RUNUP_BPS = 0;
const MAX_RUNUP_BPS = 1_000_000;
const FLOW_WINDOW = 10; // slots of recent tape for the flow check
const MIN_FLOW = -1_000_000_000_000n; // effectively off
const MIN_RECENT_BUYERS = 0;
const SKIP_DEV_SOLD = true;
const BUY_SLIPPAGE_BPS = 10_000;
const TP_BPS = 1_500; // +15% take profit
const SL_BPS = 2_000; // -20% stop loss
const MAX_HOLD = 30; // slots
const EXIT_ON_DEV_SELL = true;
const MAX_ADDS = 1; // one pyramid tranche
const ADD_STEP_BPS = 1_500; // add only 15% above the last buy's price
const ADD_DELAY = 2; // slots after the last buy
const ADD_AMOUNT = SOL / 10n; // 0.1 SOL
const ADD_MIN_FLOW = 0n;
const FEE_BPS = 125n; // protocol 95 + creator 30

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  recent: Tick[];
  buysSent: number;
  spentSent: bigint;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  devSoldAtOpen: boolean;
}

/** What selling `tokens` against (vq, vt) pays after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

function createBot() {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          trades: 0,
          buyers: new Set(),
          bought: 0n,
          soldByOthers: 0n,
          bigSellBps: 0n,
          devSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          buysSent: 0,
          spentSent: 0n,
          lastBuyVq: 0n,
          lastBuyVt: 1n,
          lastBuySlot: 0,
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
          const rqBefore = BigInt(e.real_quote_reserves) + sol;
          if (rqBefore > 0n) {
            const bps = (sol * BPS) / rqBefore;
            if (bps > c.bigSellBps) c.bigSellBps = bps;
          }
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  /** Net lamports bought minus sold, and distinct non-creator buyers, over the last FLOW_WINDOW slots. */
  function flow(c: Coin, slot: number): { net: bigint; buyers: number } {
    const from = slot - FLOW_WINDOW;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    const buyers = new Set<Pubkey>();
    for (const t of c.recent) {
      if (t.isBuy) {
        net += t.sol;
        if (t.user !== c.creator) buyers.add(t.user);
      } else net -= t.sol;
    }
    return { net, buyers: buyers.size };
  }

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') return true;
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') return true;
    return false;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      readEvents(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, { openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), devSoldAtOpen: coins.get(f.mint)?.devSold ?? false });
        }
      }
      for (const mint of [...selling]) if (!hasPendingSell(state, mint)) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) held.delete(mint);
      }

      // Exits first: take profit, stop loss, max hold, creator sold.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, devSoldAtOpen: c?.devSold ?? false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + BigInt(TP_BPS))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(SL_BPS))) exit = true;
        }
        if (state.slot - h.openedSlot >= MAX_HOLD) exit = true;
        if (c !== undefined && EXIT_ON_DEV_SELL && c.devSold && !h.devSoldAtOpen) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries and the one pyramid add.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const age = state.slot - c.createSlot;
        const isAdd = c.buysSent > 0;
        if (!isAdd && age > MAX_AGE) {
          c.done = true;
          continue;
        }
        if (age < 0) continue;
        if (isAdd) {
          if (c.buysSent > MAX_ADDS) continue;
          if (!state.positions.has(c.mint) || selling.has(c.mint) || hasPendingBuy(state, c.mint)) continue;
        } else if (open >= state.hello.caps.max_open_positions) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (c.devSold && (SKIP_DEV_SOLD || isAdd)) {
          if (!isAdd) c.done = true;
          continue;
        }
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        if (isAdd) {
          // A second tranche only once the launch has shown it is not an instant dump:
          // price at least 15% above the last buy's decision price.
          if (state.slot - c.lastBuySlot < ADD_DELAY) continue;
          if (vq * c.lastBuyVt * BPS < c.lastBuyVq * vt * BigInt(10_000 + ADD_STEP_BPS)) continue;
          if (flow(c, state.slot).net < ADD_MIN_FLOW) continue;
          const maxAdd = state.maxBuyLamports(c.mint);
          const amount = ADD_AMOUNT < maxAdd ? ADD_AMOUNT : maxAdd;
          if (amount < MIN_BUY || free < amount + tx * 6n) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
          free -= amount + tx;
          c.buysSent += 1;
          c.spentSent += amount;
          c.lastBuyVq = vq;
          c.lastBuyVt = vt;
          c.lastBuySlot = state.slot;
          continue;
        }
        // Rug filter: real reserves, creator skin, buyer count, sell pressure, run-up, flow.
        const rq = curve.real_quote_reserves;
        if (rq < MIN_REAL_SOL || rq > MAX_REAL_SOL) continue;
        if (c.devBuy < MIN_DEV_BUY || c.devBuy > MAX_DEV_BUY) continue;
        if (c.trades < MIN_TRADES || c.buyers.size < MIN_BUYERS || c.buyers.size > MAX_BUYERS) continue;
        if (c.bought > 0n && c.soldByOthers * BPS > c.bought * BigInt(MAX_SELL_RATIO_BPS)) continue;
        if (c.bigSellBps > BigInt(MAX_BIG_SELL_BPS)) continue;
        const runup = (vq * c.vt0 * BPS) / (vt * c.vq0);
        if (runup > BigInt(MAX_RUNUP_BPS) || runup < BigInt(MIN_RUNUP_BPS)) continue;
        const fl = flow(c, state.slot);
        if (fl.net < MIN_FLOW || fl.buyers < MIN_RECENT_BUYERS) continue;
        const room = STAKE - c.spentSent;
        if (room < MIN_BUY) continue;
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = room < maxBuy ? room : maxBuy;
        if (amount < MIN_BUY) continue;
        if (free < amount + tx * 6n) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        free -= amount + tx;
        c.buysSent += 1;
        c.spentSent += amount;
        c.lastBuyVq = vq;
        c.lastBuyVt = vt;
        c.lastBuySlot = state.slot;
        open += 1;
      }
      return orders;
    },
  };
}

await runBot(createBot());
