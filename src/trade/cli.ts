import path from 'node:path';
import { parseArgs } from '../cli-args.js';
import { fetchDailyBars } from '../research/alpaca.js';
import { researchConfig } from '../research/config.js';
import { loadDotEnv, readSecrets } from '../research/env.js';
import { listResearchDays, readResearchDay } from '../research/library.js';
import { sendPush } from '../research/notify.js';
import { paperBroker } from './alpaca-paper.js';
import { chooseTargets, planOrders, type ThesisSignal } from './decide.js';
import { appendJournal } from './journal.js';

// Phase 5, step one: a PAPER-ONLY executor. It reads the newest real
// research day, targets the verified positive theses (the exact signal
// the scorecard grades), and closes the gap with limit day orders on
// Alpaca's paper account: fictional money on the broker's own sandbox.
//
//   npm run trade                 plan only: prints what it would do
//   npm run trade -- --submit     place the planned orders (paper)
//
// Safety posture, in order of importance:
// - The live trading host does not exist anywhere in src/trade;
//   paper-only.test.ts fails the build if it ever appears.
// - Dry run is the default. Submitting is an explicit flag every time.
// - Limit day orders, whole shares, longs only, no margin, hard
//   per-order and total notional caps. A gap through the limit band
//   means no fill today, never a chase.
// - Client order ids carry the research date, so a crash or a rerun
//   cannot double-order: the broker rejects the duplicate id.

loadDotEnv();
const args = parseArgs(process.argv.slice(2));
const submit = args.has('submit');

function numberEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number, got ${raw}`);
  return value;
}

const tradeConfig = {
  notionalUsd: numberEnv('TRADE_NOTIONAL_USD', 1_000),
  maxPositions: Math.round(numberEnv('TRADE_MAX_POSITIONS', 5)),
  minScore: numberEnv('TRADE_MIN_SCORE', 2),
  limitSlippageBps: numberEnv('TRADE_LIMIT_SLIPPAGE_BPS', 10),
  maxOrderUsd: numberEnv('TRADE_MAX_ORDER_USD', 500),
  allowlist:
    process.env.TRADE_SYMBOL_ALLOWLIST?.split(',')
      .map((symbol) => symbol.trim().toUpperCase())
      .filter(Boolean) ?? null,
};

const secrets = readSecrets({ needClaude: false, needSec: false });
const paths = researchConfig().paths;
const researchDirectory = path.resolve(paths.researchDirectory);
const journalDirectory = path.resolve('data/trade');
const log = (line: string) => console.error(line);

const days = await listResearchDays(researchDirectory);
const latest = days.find((day) => !day.dryRun);
if (!latest) throw new Error('no real research day on file; run npm run research first');
const day = await readResearchDay(researchDirectory, latest.date);
if (!day) throw new Error(`research day ${latest.date} unreadable`);

// Completeness gate: a research run that skipped picked symbols (a
// Claude outage, exhausted credits, the budget cap) still saves its
// partial results and exits zero. Trading on that would read every
// missing thesis as "left the target set" and sell it, turning a
// provider failure into forced exits. Incomplete research means hold
// everything and do nothing, which is different from a complete run
// that genuinely scored nothing.
if (day.skipped.length > 0) {
  const names = day.skipped.map((item) => item.symbol).join(', ');
  log(`research ${latest.date} incomplete: ${day.skipped.length} picked symbol(s) skipped (${names}); holding everything, no orders`);
  await appendJournal(journalDirectory, {
    at: new Date().toISOString(),
    kind: 'plan',
    researchDate: latest.date,
    incompleteResearch: day.skipped,
    orders: [],
    submit,
  });
  process.exit(0);
}

const signals: ThesisSignal[] = day.theses.map((thesis) => ({
  symbol: thesis.symbol,
  score: thesis.score,
  verified: thesis.verified,
}));
const targets = chooseTargets(signals, tradeConfig);
log(`research ${latest.date}: targets ${targets.join(', ') || 'none'} (score >= ${tradeConfig.minScore}, verified only)`);

const broker = paperBroker({ keyId: secrets.alpacaKeyId, secretKey: secrets.alpacaSecretKey });
const account = await broker.account();
if (account.tradingBlocked) throw new Error('paper account reports trading_blocked');
const positions = await broker.positions();
const openOrders = await broker.openOrders();
log(`paper account: equity $${account.equity.toFixed(2)}, holding ${positions.length} position(s), ${openOrders.length} open order(s)`);

const involved = [...new Set([...targets, ...positions.map((position) => position.symbol)])];
const lastClose = new Map<string, number>();
if (involved.length > 0) {
  const start = new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10);
  const bars = await fetchDailyBars(
    { keyId: secrets.alpacaKeyId, secretKey: secrets.alpacaSecretKey },
    involved,
    start,
    new Date().toISOString(),
  );
  for (const [symbol, list] of bars) {
    const last = list[list.length - 1];
    if (last) lastClose.set(symbol, last.close);
  }
}

const plan = planOrders(targets, positions, lastClose, {
  notionalUsd: Math.min(tradeConfig.notionalUsd, account.buyingPower),
  limitSlippageBps: tradeConfig.limitSlippageBps,
  maxOrderUsd: tradeConfig.maxOrderUsd,
  openOrderSymbols: openOrders.map((order) => order.symbol),
  allowlist: tradeConfig.allowlist,
});

for (const order of plan.orders) {
  log(`plan: ${order.side} ${order.qty} ${order.symbol} limit $${order.limitPrice.toFixed(2)} (${order.reason})`);
}
for (const item of plan.skipped) log(`skip: ${item.symbol}, ${item.reason}`);
if (plan.orders.length === 0) log('plan: nothing to do');

await appendJournal(journalDirectory, {
  at: new Date().toISOString(),
  kind: 'plan',
  researchDate: latest.date,
  targets,
  orders: plan.orders,
  skipped: plan.skipped,
  submit,
});

if (!submit) {
  log('dry run: no orders submitted. Re-run with --submit to place these on the Alpaca PAPER account.');
} else {
  const placed: string[] = [];
  for (const order of plan.orders) {
    const clientOrderId = `stocky-${latest.date}-${order.symbol}-${order.side}`;
    try {
      const result = await broker.submit({
        symbol: order.symbol,
        side: order.side,
        qty: order.qty,
        limitPrice: order.limitPrice,
        clientOrderId,
      });
      placed.push(`${order.side} ${order.qty} ${order.symbol} @ $${order.limitPrice.toFixed(2)} (${result.status})`);
      await appendJournal(journalDirectory, { at: new Date().toISOString(), kind: 'submit', clientOrderId, ...order, status: result.status });
      log(`submitted: ${order.side} ${order.qty} ${order.symbol} limit $${order.limitPrice.toFixed(2)} -> ${result.status}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await appendJournal(journalDirectory, { at: new Date().toISOString(), kind: 'error', clientOrderId, ...order, message });
      log(`failed: ${order.side} ${order.qty} ${order.symbol}: ${message}`);
    }
  }
  if (placed.length > 0) {
    await sendPush(
      process.env.RESEARCH_NTFY_URL,
      { title: `Paper orders ${latest.date}`, body: placed.join('\n') },
      { clickUrl: process.env.RESEARCH_PAGE_URL ?? null, log },
    );
  }
}
