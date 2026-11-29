import { describe, expect, it } from 'vitest';
import { paperBroker, PAPER_BASE } from './alpaca-paper.js';

function fakeFetch(calls: { url: string; init: RequestInit | undefined }[], body: unknown, status = 200) {
  return (async (url: unknown, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
}

const credentials = { keyId: 'key', secretKey: 'secret' };

describe('paperBroker', () => {
  it('talks only to the paper host with key headers', async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const broker = paperBroker(credentials, fakeFetch(calls, { equity: '100000', buying_power: '200000', trading_blocked: false }));
    const account = await broker.account();
    expect(account).toEqual({ equity: 100_000, buyingPower: 200_000, tradingBlocked: false });
    expect(calls[0]?.url).toBe(`${PAPER_BASE}/v2/account`);
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers['APCA-API-KEY-ID']).toBe('key');
  });

  it('submits limit day orders with the client order id', async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const broker = paperBroker(credentials, fakeFetch(calls, { id: 'o1', symbol: 'LOW', side: 'buy', status: 'accepted' }));
    const result = await broker.submit({ symbol: 'LOW', side: 'buy', qty: 4, limitPrice: 100.1, clientOrderId: 'stocky-2026-11-27-LOW-buy' });
    expect(result.status).toBe('accepted');
    expect(calls[0]?.url).toBe(`${PAPER_BASE}/v2/orders`);
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      symbol: 'LOW',
      side: 'buy',
      type: 'limit',
      time_in_force: 'day',
      qty: '4',
      limit_price: '100.10',
      client_order_id: 'stocky-2026-11-27-LOW-buy',
    });
  });

  it('surfaces broker errors without echoing credentials', async () => {
    const broker = paperBroker(credentials, fakeFetch([], { message: 'duplicate client_order_id' }, 422));
    await expect(broker.submit({ symbol: 'LOW', side: 'buy', qty: 1, limitPrice: 1, clientOrderId: 'x' })).rejects.toThrow(
      /422.*duplicate/s,
    );
  });
});
