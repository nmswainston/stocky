// Pure decision logic for the paper executor: which names to hold and
// which orders close the gap between held and wanted. No network, no
// clock, no randomness, so every decision is testable and replayable.
//
// The signal is the research scorecard's own positive bucket: verified
// theses scoring at least minScore. Holding exactly what the scorecard
// grades makes the paper account a live forward test of the same
// signal, nothing more, nothing less.

export interface ThesisSignal {
  symbol: string;
  score: number;
  verified: boolean;
}

export interface TargetConfig {
  minScore: number; // buys need at least this thesis score
  maxPositions: number;
}

export function chooseTargets(theses: ThesisSignal[], config: TargetConfig): string[] {
  return theses
    .filter((thesis) => thesis.verified && thesis.score >= config.minScore)
    .sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol))
    .slice(0, Math.max(config.maxPositions, 0))
    .map((thesis) => thesis.symbol);
}

export interface HeldPosition {
  symbol: string;
  qty: number;
  // Current market value, used to charge retained positions against
  // the total notional budget before any new buy is sized.
  marketValue: number;
}

export interface PlanConfig {
  // Total fictional dollars the strategy may deploy, split equally
  // across targets. Capped by buying power before planning.
  notionalUsd: number;
  // Limit price band around the last close, in basis points: buys bid
  // slightly above, sells ask slightly below, so plain days fill and
  // big gaps are refused rather than chased.
  limitSlippageBps: number;
  maxOrderUsd: number;
  // Symbols with an open order are skipped this run: the previous
  // order either fills or expires at the close, and the next run
  // replans from whatever resulted.
  openOrderSymbols: string[];
  allowlist: string[] | null;
}

export interface PlannedOrder {
  symbol: string;
  side: 'buy' | 'sell';
  qty: number;
  limitPrice: number;
  reason: string;
}

export interface Plan {
  orders: PlannedOrder[];
  skipped: { symbol: string; reason: string }[];
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

// v1 keeps churn low on purpose: close what left the target set, open
// what entered it, never trim or top up what stays. Every dollar of
// exposure that is not provably leaving this run stays charged against
// the total notional budget: retained positions, positions behind a
// pending order, and the unsold remainder of a partial exit. A sell is
// never assumed filled before it fills.
export function planOrders(
  targets: string[],
  held: HeldPosition[],
  lastClose: Map<string, number>,
  config: PlanConfig,
): Plan {
  const orders: PlannedOrder[] = [];
  const skipped: Plan['skipped'] = [];
  const open = new Set(config.openOrderSymbols);
  const targetSet = new Set(targets);
  const heldBySymbol = new Map(held.map((position) => [position.symbol, position]));

  let budget = config.notionalUsd;
  const retain = (value: number) => {
    budget -= value;
  };

  for (const position of held) {
    if (targetSet.has(position.symbol)) {
      retain(position.marketValue);
      continue;
    }
    if (open.has(position.symbol)) {
      skipped.push({ symbol: position.symbol, reason: 'open order pending' });
      retain(position.marketValue);
      continue;
    }
    const price = lastClose.get(position.symbol);
    if (price === undefined || price <= 0) {
      skipped.push({ symbol: position.symbol, reason: 'no price for the sell limit' });
      retain(position.marketValue);
      continue;
    }
    const limitPrice = round2(price * (1 - config.limitSlippageBps / 10_000));
    // The per-order cap binds exits too, except that one share may
    // exceed it: a position that could never be closed would be a
    // worse failure than one oversized closing order.
    const maxQty = Math.max(1, Math.floor(config.maxOrderUsd / limitPrice));
    const qty = Math.min(position.qty, maxQty);
    orders.push({
      symbol: position.symbol,
      side: 'sell',
      qty,
      limitPrice,
      reason:
        qty < position.qty
          ? 'left the target set (partial: per-order cap, remainder next run)'
          : 'left the target set',
    });
    // The unsold remainder is still exposure until a later run closes
    // it, and the sold part stays charged until the order fills.
    retain(position.marketValue);
  }

  budget = Math.max(budget, 0);
  const openings = targets.filter((symbol) => !heldBySymbol.has(symbol));
  const allocation = targets.length > 0 ? config.notionalUsd / targets.length : 0;
  for (const symbol of openings) {
    if (open.has(symbol)) {
      skipped.push({ symbol, reason: 'open order pending' });
      continue;
    }
    if (config.allowlist && !config.allowlist.includes(symbol)) {
      skipped.push({ symbol, reason: 'not on TRADE_SYMBOL_ALLOWLIST' });
      continue;
    }
    const price = lastClose.get(symbol);
    if (price === undefined || price <= 0) {
      skipped.push({ symbol, reason: 'no price for the buy limit' });
      continue;
    }
    const spend = Math.min(allocation, config.maxOrderUsd, budget);
    const limitPrice = round2(price * (1 + config.limitSlippageBps / 10_000));
    const qty = Math.floor(spend / limitPrice);
    if (qty < 1) {
      skipped.push(
        budget < Math.min(allocation, config.maxOrderUsd)
          ? { symbol, reason: 'total notional cap reached' }
          : { symbol, reason: `allocation $${spend.toFixed(2)} buys no whole share at $${limitPrice.toFixed(2)}` },
      );
      continue;
    }
    orders.push({ symbol, side: 'buy', qty, limitPrice, reason: 'entered the target set' });
    budget -= qty * limitPrice;
  }

  return { orders, skipped };
}
