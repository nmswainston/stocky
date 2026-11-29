import { describe, expect, it } from 'vitest';
import { chooseTargets, planOrders, type PlanConfig } from './decide.js';

const planConfig: PlanConfig = {
  notionalUsd: 1_000,
  limitSlippageBps: 10,
  maxOrderUsd: 500,
  openOrderSymbols: [],
  allowlist: null,
};

describe('chooseTargets', () => {
  it('keeps verified theses at or above the score floor, best first, capped', () => {
    const targets = chooseTargets(
      [
        { symbol: 'LOW', score: 3, verified: true },
        { symbol: 'NVDA', score: 5, verified: false }, // unverified never trades
        { symbol: 'T', score: 2, verified: true },
        { symbol: 'F', score: 1, verified: true }, // below the floor
        { symbol: 'WMT', score: 4, verified: true },
        { symbol: 'HD', score: 2, verified: true },
      ],
      { minScore: 2, maxPositions: 3 },
    );
    expect(targets).toEqual(['WMT', 'LOW', 'HD']); // HD beats T alphabetically at equal score
  });

  it('returns nothing when nothing qualifies', () => {
    expect(chooseTargets([{ symbol: 'XOM', score: 0, verified: true }], { minScore: 2, maxPositions: 5 })).toEqual([]);
  });
});

describe('planOrders', () => {
  const prices = new Map([
    ['AAA', 100],
    ['BBB', 40],
    ['CCC', 2_000],
  ]);

  it('opens entries at equal weight in whole shares with a limit band', () => {
    const plan = planOrders(['AAA', 'BBB'], [], prices, planConfig);
    expect(plan.orders).toEqual([
      // $500 each; buy limit is close + 10 bps.
      { symbol: 'AAA', side: 'buy', qty: 4, limitPrice: 100.1, reason: 'entered the target set' },
      { symbol: 'BBB', side: 'buy', qty: 12, limitPrice: 40.04, reason: 'entered the target set' },
    ]);
  });

  it('closes positions that left the target set and leaves keepers alone', () => {
    const plan = planOrders(
      ['AAA'],
      [{ symbol: 'AAA', qty: 4, marketValue: 400 }, { symbol: 'BBB', qty: 12, marketValue: 480 }],
      prices,
      planConfig,
    );
    expect(plan.orders).toEqual([
      { symbol: 'BBB', side: 'sell', qty: 12, limitPrice: 39.96, reason: 'left the target set' },
    ]);
  });

  it('charges retained positions against the total budget before new buys', () => {
    const plan = planOrders(['AAA', 'BBB'], [{ symbol: 'AAA', qty: 6, marketValue: 600 }], prices, planConfig);
    // BBB's slot is $500, but only $400 of the $1000 budget is free.
    expect(plan.orders).toEqual([
      { symbol: 'BBB', side: 'buy', qty: 9, limitPrice: 40.04, reason: 'entered the target set' },
    ]);
  });

  it('stops buying when retained exposure exhausts the total cap', () => {
    const plan = planOrders(
      ['CCC', 'AAA'],
      [{ symbol: 'CCC', qty: 1, marketValue: 990 }],
      prices,
      planConfig,
    );
    expect(plan.orders).toEqual([]);
    expect(plan.skipped).toEqual([{ symbol: 'AAA', reason: 'total notional cap reached' }]);
  });

  it('splits an oversized exit across runs via the per-order cap', () => {
    const plan = planOrders([], [{ symbol: 'AAA', qty: 49, marketValue: 980 }], new Map([['AAA', 20]]), planConfig);
    // Limit 19.98, $500 cap: 25 shares now, the remainder next run.
    expect(plan.orders).toEqual([
      {
        symbol: 'AAA',
        side: 'sell',
        qty: 25,
        limitPrice: 19.98,
        reason: 'left the target set (partial: per-order cap, remainder next run)',
      },
    ]);
  });

  it('skips symbols that cannot buy a whole share, have open orders, miss prices or the allowlist', () => {
    const plan = planOrders(
      ['CCC', 'AAA', 'BBB', 'DDD'],
      [{ symbol: 'EEE', qty: 1, marketValue: 100 }],
      prices,
      { ...planConfig, openOrderSymbols: ['BBB', 'EEE'], allowlist: ['AAA', 'BBB', 'CCC', 'EEE'] },
    );
    expect(plan.orders).toEqual([
      { symbol: 'AAA', side: 'buy', qty: 2, limitPrice: 100.1, reason: 'entered the target set' },
    ]);
    expect(plan.skipped).toEqual([
      { symbol: 'EEE', reason: 'open order pending' },
      // $250 a slot cannot afford a $2000 share.
      { symbol: 'CCC', reason: 'allocation $250.00 buys no whole share at $2002.00' },
      { symbol: 'BBB', reason: 'open order pending' },
      { symbol: 'DDD', reason: 'not on TRADE_SYMBOL_ALLOWLIST' },
    ]);
  });

  it('caps a single order at maxOrderUsd', () => {
    const plan = planOrders(['AAA'], [], prices, { ...planConfig, notionalUsd: 10_000 });
    // One target would get $10k, but the per-order cap holds it to $500.
    expect(plan.orders[0]?.qty).toBe(4);
  });
});
