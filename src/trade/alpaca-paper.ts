// Alpaca PAPER trading adapter: fictional money on the broker's own
// sandbox. The paper host below is the only trading host this module
// knows, hard-coded on purpose: going live one day means a deliberate,
// reviewed change, never a config flip. paper-only.test.ts fails the
// build if the live host appears anywhere under src/trade, and
// no-orders.test.ts keeps src/research unable to import any of this.

export const PAPER_BASE = 'https://paper-api.alpaca.markets';

export interface AlpacaCredentials {
  keyId: string;
  secretKey: string;
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface PaperAccount {
  equity: number;
  buyingPower: number;
  tradingBlocked: boolean;
}

export interface PaperPosition {
  symbol: string;
  qty: number;
  marketValue: number;
}

export interface OpenOrder {
  id: string;
  symbol: string;
  side: 'buy' | 'sell';
}

export interface OrderRequest {
  symbol: string;
  side: 'buy' | 'sell';
  qty: number;
  limitPrice: number; // dollars, two decimals
  clientOrderId: string;
}

export interface SubmittedOrder {
  id: string;
  symbol: string;
  side: string;
  status: string;
}

async function request(
  credentials: AlpacaCredentials,
  fetchImpl: FetchLike,
  method: 'GET' | 'POST',
  pathname: string,
  body?: unknown,
): Promise<unknown> {
  const response = await fetchImpl(`${PAPER_BASE}${pathname}`, {
    method,
    headers: {
      'APCA-API-KEY-ID': credentials.keyId,
      'APCA-API-SECRET-KEY': credentials.secretKey,
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    // Body text carries the reason; never echo request headers, which
    // hold the keys.
    const reason = (await response.text()).slice(0, 200);
    throw new Error(`Alpaca paper answered ${response.status} for ${pathname}: ${reason}`);
  }
  return response.json();
}

export function paperBroker(credentials: AlpacaCredentials, fetchImpl: FetchLike = fetch) {
  return {
    async account(): Promise<PaperAccount> {
      const raw = (await request(credentials, fetchImpl, 'GET', '/v2/account')) as Record<string, unknown>;
      return {
        equity: Number(raw.equity),
        buyingPower: Number(raw.buying_power),
        tradingBlocked: raw.trading_blocked === true,
      };
    },

    async positions(): Promise<PaperPosition[]> {
      const raw = (await request(credentials, fetchImpl, 'GET', '/v2/positions')) as Record<string, unknown>[];
      return raw.map((position) => ({
        symbol: String(position.symbol),
        qty: Number(position.qty),
        marketValue: Number(position.market_value),
      }));
    },

    async openOrders(): Promise<OpenOrder[]> {
      const raw = (await request(credentials, fetchImpl, 'GET', '/v2/orders?status=open&limit=500')) as Record<
        string,
        unknown
      >[];
      return raw.map((order) => ({
        id: String(order.id),
        symbol: String(order.symbol),
        side: order.side === 'sell' ? 'sell' : 'buy',
      }));
    },

    // Limit, day, whole shares only. The client order id makes a
    // crash-and-retry safe: Alpaca rejects a duplicate id instead of
    // placing a second order.
    async submit(order: OrderRequest): Promise<SubmittedOrder> {
      const raw = (await request(credentials, fetchImpl, 'POST', '/v2/orders', {
        symbol: order.symbol,
        side: order.side,
        type: 'limit',
        time_in_force: 'day',
        qty: String(order.qty),
        limit_price: order.limitPrice.toFixed(2),
        client_order_id: order.clientOrderId,
      })) as Record<string, unknown>;
      return {
        id: String(raw.id),
        symbol: String(raw.symbol),
        side: String(raw.side),
        status: String(raw.status),
      };
    },
  };
}

export type PaperBroker = ReturnType<typeof paperBroker>;
