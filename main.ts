// Pump.fun 6H paper-trading bot — deterministic momentum breakout.
//
// Strategy, in one paragraph: every new bonding curve starts flat, and
// most of them bleed out. The few that catch a bid keep catching it for
// a while, because buyers on a bonding curve push the price up and the
// rising price pulls in more buyers. So this bot watches each mint from
// the moment it first sees it, and when the price has risen 10% over its
// first-seen price inside its first 20 trades it buys in — small, and
// only while the price keeps making new highs, so the position is built
// into strength, never into weakness. It holds at most five coins at a
// time, about 0.10 SOL each, and exits the whole position on the first of:
// +35% over its average cost, -15% under it, a 10% pullback from the
// peak once the peak is +20% over cost, or 900 slots (~6 minutes) held.
// One round trip per mint: once a coin is sold it is never re-entered.
//
// Why those numbers: on the kit's 24h dev window (2-3 Nov 2026, 1222
// sampled mints) this shape earns about +2% per round trip after the
// 1.25%-per-side curve fees, with the trailing stop doing most of the
// work of keeping winners. The thresholds are round numbers, not tuned
// to a decimal — the final window is fresh data, so the bot leans on the
// shape of the rule (early momentum + fast exit) rather than on any
// exact level.
//
// Determinism: the harness runs the entry twice and the two action logs
// must match byte for byte. This file therefore never reads the clock,
// the environment, or Math.random. All decisions are pure functions of
// the messages the harness sent, in the order they arrived. Prices are
// compared as exact integer ratios (virtual SOL reserves over virtual
// token reserves) with BigInt cross-multiplication, so there is no
// floating-point drift to disagree between runs either.
//
// Wire protocol: agent-fun/replay/v2, newline-delimited JSON on
// stdin/stdout. hello, then one batch per slot, then done. The bot
// answers every batch with exactly one reply line, even when it sends
// no orders. It never writes to stdout except replies; diagnostics go
// to stderr.

import * as readline from "node:readline";

// ------------------------------------------------------------------ config

const LAMPORTS_PER_SOL = 1_000_000_000n;
const BPS = 10_000n;

// Entry: price up this far over the first-seen price, inside the first
// ENTRY_MAX_TRADES trades of the mint's life.
const ENTRY_GAIN_BPS = 1000; // +10%
const ENTRY_MAX_TRADES = 20;
const ENTRY_MIN_TRADES = 3;

// Sizing: build up to this much per coin, in a few small buys, each at
// most 0.90% of the coin's real SOL reserves (the harness caps buys at
// 1.00% per reply, so 0.90% leaves headroom for reserves moving
// between the decision and the fill).
const TARGET_QUOTE_LAMPORTS = 100_000_000n; // 0.10 SOL
const MAX_ADDS = 6;
const ADD_WINDOW_TRADES = 25; // stop adding this far past the entry trade
const ADD_MAX_GAIN_BPS = 2500; // stop adding once price is +25% over entry
const MIN_BUY_LAMPORTS = 2_000_000n; // 0.002 SOL: below this the tx fee eats the trade
const BUY_CAP_BPS = 90; // of real SOL reserves, per reply

// Exits, all measured against the position's average cost (SOL spent,
// fees included, divided by tokens held — the harness reports both).
const TAKE_PROFIT_BPS = 3500; // +35%
const STOP_LOSS_BPS = 1500; // -15%
const TRAIL_ARM_BPS = 2000; // trailing stop arms at +20% over cost
const TRAIL_DROP_BPS = 1000; // ...and fires on a 10% pullback from the peak
const HOLD_TIMEOUT_SLOTS = 900; // ~6 minutes at ~0.4 s per slot

const MAX_SLIPPAGE_BPS = 500; // 5%: fills are 2 slots after the decision

// ------------------------------------------------------------------ wire types

type U64 = string;

interface Hello {
  type: "hello";
  protocol: string;
  seed: U64;
  universe: unknown;
  capital: { lamports: U64 };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
    shorts: boolean;
    leverage: boolean;
  };
  latency_slots: number;
  fees: {
    protocol_bps_fallback: number;
    creator_bps_fallback: number;
    base_fee_lamports: U64;
    priority_fee_lamports: U64;
    failed_tx_bps: number;
  };
}

interface Fill {
  client_id: string;
  mint: string;
  side: "buy" | "sell";
  status: "filled" | "rejected" | "failed";
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: U64;
  token_amount: U64;
  fee_lamports: U64;
  tx_fee_lamports: U64;
  fee_fallback: boolean;
}

interface Mark {
  mint: string;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}

interface ChainEvent {
  event: string;
  mint: string;
  slot: number;
  virtual_sol_reserves?: U64;
  virtual_token_reserves?: U64;
  real_sol_reserves?: U64;
  real_token_reserves?: U64;
}

interface Position {
  mint: string;
  token_amount: U64;
  cost_lamports: U64;
}

interface Batch {
  type: "batch";
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: { cash_lamports: U64; positions: Position[] };
}

interface Done {
  type: "done";
  seq: number;
  reason: string;
  account: { cash_lamports: U64; positions: Position[] };
}

interface BuyOrder {
  side: "buy";
  client_id: string;
  mint: string;
  quote_lamports: U64;
  max_slippage_bps: number;
}

interface SellOrder {
  side: "sell";
  client_id: string;
  mint: string;
  token_amount: U64;
  max_slippage_bps: number;
}

type Order = BuyOrder | SellOrder;

// ------------------------------------------------------------------ price math

// A price is a ratio of two BigInts: virtual SOL reserves over virtual
// token reserves. Keeping it as a pair avoids all floating point.
interface Price {
  sol: bigint;
  tok: bigint;
}

// gainBps(price, base) = floor((price / base - 1) * 10000). Positive
// means price is above base. Exact integer arithmetic throughout.
function gainBps(price: Price, base: Price): number {
  if (base.sol <= 0n || base.tok <= 0n || price.tok <= 0n) return 0;
  const num = price.sol * base.tok;
  const den = base.sol * price.tok;
  if (den <= 0n) return 0;
  return Number(((num - den) * BPS) / den);
}

function priceGte(a: Price, b: Price): boolean {
  return a.sol * b.tok >= b.sol * a.tok;
}

// ------------------------------------------------------------------ per-mint state

type Phase = "watch" | "building" | "holding" | "done";

interface MintState {
  mint: string;
  first: Price; // first-seen price
  last: Price; // latest known price
  realSol: bigint; // latest real SOL reserves
  reservesSlot: number;
  trades: number;
  complete: boolean;
  phase: Phase;
  entry: Price; // price when the first buy was decided
  entryTrade: number; // trade count at entry
  entrySlot: number; // slot of the first filled buy (-1 until filled)
  adds: number; // buys sent (filled + still pending)
  spent: bigint; // SOL spent on filled buys, fees included
  lastAdd: Price; // price of the most recent add
  peak: Price; // highest price since entry
}

interface PendingOrder {
  side: "buy" | "sell";
  mint: string;
  amount: bigint; // quote lamports for a buy, tokens for a sell
}

// ------------------------------------------------------------------ the bot

class Bot {
  private hello: Hello | null = null;
  private cash = 0n;
  private txFee = 0n;
  private positions = new Map<string, { tokens: bigint; cost: bigint }>();
  private mints = new Map<string, MintState>();
  private pending = new Map<string, PendingOrder>();
  private nextId = 1;
  private buysSent = 0;
  private sellsSent = 0;

  onHello(hello: Hello): void {
    this.hello = hello;
    this.cash = BigInt(hello.capital.lamports);
    this.txFee =
      BigInt(hello.fees.base_fee_lamports) +
      BigInt(hello.fees.priority_fee_lamports);
  }

  // Fold one batch into state, then decide this batch's orders.
  onBatch(batch: Batch): Order[] {
    const hello = this.hello;
    if (hello === null) return [];

    // Fills first: pending orders resolve, positions update.
    for (const fill of batch.fills ?? []) {
      if (fill.client_id.startsWith("_")) continue; // harness closes
      const sent = this.pending.get(fill.client_id);
      this.pending.delete(fill.client_id);
      if (sent === undefined) continue;
      const mint = this.mints.get(fill.mint);
      if (mint === undefined) continue;
      if (sent.side === "buy") {
        if (fill.status === "filled") {
          mint.spent += BigInt(fill.quote_lamports);
          if (mint.entrySlot < 0) mint.entrySlot = fill.slot;
          if (mint.spent >= TARGET_QUOTE_LAMPORTS || mint.adds >= MAX_ADDS) {
            mint.phase = "holding";
          }
        } else {
          // rejected or failed: the buy never happened, try again
          // while the add window is still open.
          mint.adds -= 1;
          if (mint.adds <= 0 && !this.positions.has(fill.mint)) {
            mint.phase = "watch";
          }
        }
      }
    }

    // The account is authoritative for cash and positions.
    this.cash = BigInt(batch.account.cash_lamports);
    this.positions.clear();
    for (const p of batch.account.positions ?? []) {
      const tokens = BigInt(p.token_amount);
      if (tokens > 0n) {
        this.positions.set(p.mint, {
          tokens,
          cost: BigInt(p.cost_lamports),
        });
      }
    }
    // A position the harness flattened (curve completed, replay ended)
    // is gone from the account: stop tracking that mint.
    for (const mint of this.mints.values()) {
      if (
        (mint.phase === "holding" || mint.phase === "building") &&
        !this.positions.has(mint.mint) &&
        mint.spent > 0n &&
        mint.entrySlot >= 0
      ) {
        // Only give up on it once no buy is still in flight for it.
        let inflight = false;
        for (const o of this.pending.values()) {
          if (o.mint === mint.mint && o.side === "buy") inflight = true;
        }
        if (!inflight) mint.phase = "done";
      }
    }

    // Marks refresh prices for held / pending mints.
    const dirty = new Set<string>();
    for (const mark of batch.marks ?? []) {
      const mint = this.curve(mark.mint, batch.slot);
      const price: Price = {
        sol: BigInt(mark.virtual_quote_reserves),
        tok: BigInt(mark.virtual_token_reserves),
      };
      if (mark.slot >= mint.reservesSlot) {
        mint.last = price;
        mint.realSol = BigInt(mark.real_quote_reserves);
        mint.reservesSlot = mark.slot;
      }
      dirty.add(mark.mint);
    }

    // Events: creates, trades, completions.
    for (const event of batch.events ?? []) {
      const mint = this.curve(event.mint, event.slot);
      if (event.event === "CreateEvent") {
        const price: Price = {
          sol: BigInt(event.virtual_sol_reserves ?? "0"),
          tok: BigInt(event.virtual_token_reserves ?? "0"),
        };
        mint.first = price;
        mint.last = price;
        mint.realSol = BigInt(event.real_sol_reserves ?? "0");
        mint.reservesSlot = event.slot;
      } else if (event.event === "TradeEvent") {
        const price: Price = {
          sol: BigInt(event.virtual_sol_reserves ?? "0"),
          tok: BigInt(event.virtual_token_reserves ?? "0"),
        };
        mint.last = price;
        mint.realSol = BigInt(event.real_sol_reserves ?? "0");
        mint.reservesSlot = event.slot;
        mint.trades += 1;
      } else if (event.event === "CompleteEvent") {
        mint.complete = true;
        if (mint.phase === "watch" || mint.phase === "building") {
          mint.phase = "done";
        }
      }
      dirty.add(event.mint);
    }

    const orders: Order[] = [];
    const maxOrders = hello.caps.max_orders_per_batch;

    // 1. Exits first: every held position, checked against its cost basis.
    for (const [mintAddr, pos] of this.positions) {
      if (orders.length >= maxOrders) break;
      const mint = this.mints.get(mintAddr);
      if (mint === undefined || mint.complete) continue;
      if (this.hasPendingSell(mintAddr)) continue;
      const costBasis: Price = { sol: pos.cost, tok: pos.tokens };
      const gain = gainBps(mint.last, costBasis);
      // Peak tracks the best price seen since entry; update it here.
      mint.peak = priceGte(mint.last, mint.peak) ? mint.last : mint.peak;
      const peakGain = gainBps(mint.peak, costBasis);
      const timedOut =
        mint.entrySlot >= 0 &&
        batch.slot - mint.entrySlot > HOLD_TIMEOUT_SLOTS;
      const takeProfit = gain >= TAKE_PROFIT_BPS;
      const stopLoss = gain <= -STOP_LOSS_BPS;
      const trailing =
        peakGain >= TRAIL_ARM_BPS &&
        gainBps(mint.last, mint.peak) <= -TRAIL_DROP_BPS;
      if (takeProfit || stopLoss || trailing || timedOut) {
        orders.push(this.sellOrder(mintAddr, pos.tokens));
        mint.phase = "done";
      }
    }

    // 2. Top up positions still being built, into strength only.
    for (const mintAddr of dirty) {
      if (orders.length >= maxOrders) break;
      const mint = this.mints.get(mintAddr);
      if (mint === undefined || mint.phase !== "building") continue;
      if (mint.complete) continue;
      if (this.hasPendingBuy(mintAddr)) continue;
      if (mint.adds >= MAX_ADDS || mint.spent >= TARGET_QUOTE_LAMPORTS) {
        mint.phase = "holding";
        continue;
      }
      if (mint.trades - mint.entryTrade > ADD_WINDOW_TRADES) {
        mint.phase = "holding";
        continue;
      }
      if (gainBps(mint.last, mint.entry) > ADD_MAX_GAIN_BPS) {
        mint.phase = "holding";
        continue;
      }
      // Only add while the price is at or above the last add's price.
      if (mint.adds > 0 && !priceGte(mint.last, mint.lastAdd)) continue;
      const buy = this.buyOrder(mint, batch.slot);
      if (buy !== null) orders.push(buy);
    }

    // 3. Fresh entries: first crossing of +10% inside the first 20 trades.
    if (this.openSlots(hello) > 0) {
      for (const mintAddr of dirty) {
        if (orders.length >= maxOrders) break;
        if (this.openSlots(hello) <= 0) break;
        const mint = this.mints.get(mintAddr);
        if (mint === undefined || mint.phase !== "watch") continue;
        if (mint.complete) continue;
        if (mint.trades < ENTRY_MIN_TRADES) continue;
        if (mint.trades > ENTRY_MAX_TRADES) {
          mint.phase = "done";
          continue;
        }
        if (gainBps(mint.last, mint.first) < ENTRY_GAIN_BPS) continue;
        const buy = this.buyOrder(mint, batch.slot);
        if (buy !== null) {
          orders.push(buy);
          mint.phase = "building";
          mint.entry = mint.last;
          mint.entryTrade = mint.trades;
          mint.peak = mint.last;
          mint.lastAdd = mint.last;
        }
      }
    }

    return orders;
  }

  onDone(done: Done): void {
    console.error(
      `done seq=${done.seq} reason=${done.reason} ` +
        `cash=${done.account.cash_lamports} positions=${done.account.positions.length} ` +
        `buys=${this.buysSent} sells=${this.sellsSent}`,
    );
  }

  // --- helpers ---------------------------------------------------------

  private curve(mintAddr: string, slot: number): MintState {
    let mint = this.mints.get(mintAddr);
    if (mint === undefined) {
      const zero: Price = { sol: 0n, tok: 0n };
      mint = {
        mint: mintAddr,
        first: zero,
        last: zero,
        realSol: 0n,
        reservesSlot: slot,
        trades: 0,
        complete: false,
        phase: "watch",
        entry: zero,
        entryTrade: 0,
        entrySlot: -1,
        adds: 0,
        spent: 0n,
        lastAdd: zero,
        peak: zero,
      };
      this.mints.set(mintAddr, mint);
    }
    return mint;
  }

  private openSlots(hello: Hello): number {
    let committed = 0;
    for (const mint of this.mints.values()) {
      if (mint.phase === "building" || mint.phase === "holding") committed++;
    }
    return hello.caps.max_open_positions - committed;
  }

  private freeCash(): bigint {
    let free = this.cash;
    for (const order of this.pending.values()) {
      free -= this.txFee;
      if (order.side === "buy") free -= order.amount;
    }
    return free;
  }

  private hasPendingBuy(mintAddr: string): boolean {
    for (const order of this.pending.values()) {
      if (order.mint === mintAddr && order.side === "buy") return true;
    }
    return false;
  }

  private hasPendingSell(mintAddr: string): boolean {
    for (const order of this.pending.values()) {
      if (order.mint === mintAddr && order.side === "sell") return true;
    }
    return false;
  }

  private nextClientId(prefix: string): string {
    const id = `${prefix}${this.nextId}`;
    this.nextId += 1;
    return id;
  }

  // Size one buy: up to the remaining target, capped at 0.90% of the
  // coin's real SOL reserves, and never below the dust floor. Returns
  // null when there is nothing sensible to buy right now.
  private buyOrder(mint: MintState, _slot: number): BuyOrder | null {
    const remaining = TARGET_QUOTE_LAMPORTS - mint.spent;
    if (remaining < MIN_BUY_LAMPORTS) return null;
    const cap = (mint.realSol * BigInt(BUY_CAP_BPS)) / BPS;
    let amount = remaining < cap ? remaining : cap;
    if (amount < MIN_BUY_LAMPORTS) return null;
    if (this.freeCash() < amount + this.txFee) return null;
    const clientId = this.nextClientId("b");
    this.pending.set(clientId, {
      side: "buy",
      mint: mint.mint,
      amount,
    });
    mint.adds += 1;
    mint.lastAdd = mint.last;
    this.buysSent += 1;
    return {
      side: "buy",
      client_id: clientId,
      mint: mint.mint,
      quote_lamports: amount.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    };
  }

  private sellOrder(mintAddr: string, tokens: bigint): SellOrder {
    const clientId = this.nextClientId("s");
    this.pending.set(clientId, {
      side: "sell",
      mint: mintAddr,
      amount: tokens,
    });
    this.sellsSent += 1;
    return {
      side: "sell",
      client_id: clientId,
      mint: mintAddr,
      token_amount: tokens.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    };
  }
}

// ------------------------------------------------------------------ wire loop

async function main(): Promise<void> {
  const bot = new Bot();
  const lines = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    if (line.trim() === "") continue;
    let message: {
      type?: unknown;
      seq?: number;
      [key: string]: unknown;
    };
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      throw new Error("input line is not JSON");
    }
    if (message.type === "hello") {
      bot.onHello(message as unknown as Hello);
    } else if (message.type === "batch") {
      const batch = message as unknown as Batch;
      const orders = bot.onBatch(batch);
      const reply = JSON.stringify({
        type: "reply",
        seq: batch.seq,
        orders,
      });
      process.stdout.write(`${reply}\n`);
    } else if (message.type === "done") {
      bot.onDone(message as unknown as Done);
      return;
    }
    // Unknown message types are ignored: the harness only ever sends
    // hello, batch and done.
  }
  throw new Error("input ended before done");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
