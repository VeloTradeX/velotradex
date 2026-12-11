import { StrategyPosition } from '../../src/models';
import { LimitEntryTtlChase, LimitEntryTtlChaseParams } from '../../src/services/executor/LimitEntryTtlChase';
import { ParsedStrategy } from '../../src/services/parsers/types';

/**
 * 2026-12-10 23:18 事故复盘参数：r-raizexbt 空单
 *   信号入场 47964.6（padding 后挂 47957.426）
 *   SL 48682 → 48689.174，TP 46084.8 → 46091.974，信号 R = 717.4
 *   下单时 live = 47738.4（价差 0.305R > 0.25R 容忍度 → 旧逻辑挂限价，23 分钟未成交）
 */
const LIMIT_PRICE = 47_957.426;
const STOP_LOSS = 48_689.174;
const TAKE_PROFIT = 46_091.974;
const SIGNAL_R = 717.4;

function makeOrder(overrides: Record<string, any> = {}) {
  const order: any = {
    id: 342,
    strategyId: 611,
    exchangeOrderId: 'ex-342',
    symbol: 'BTC_USDT',
    side: 'sell',
    amount: '273',
    price: '47957.4',
    filledAmount: null,
    filledPrice: null,
    status: 'open',
    lifecycleStatus: 'PENDING',
    closedAt: null,
    save: jest.fn(async () => undefined),
    reload: jest.fn(async () => undefined),
    ...overrides,
  };
  return order;
}

function makeHarness(options: {
  order: any;
  livePrice?: string | null;
  cancelResult?: boolean;
  onCancel?: () => void;
}) {
  const exchange = {
    getTicker: jest.fn(async () => (options.livePrice === null ? {} : { lastPrice: options.livePrice ?? '47738.4' })),
    cancelOrder: jest.fn(async () => {
      options.onCancel?.();
      return options.cancelResult ?? true;
    }),
  };
  const audit = { log: jest.fn(async () => undefined) };
  const service = new LimitEntryTtlChase({ exchange: exchange as any, auditService: audit as any });
  return { exchange, audit, service };
}

function baseParams(order: any): LimitEntryTtlChaseParams {
  const parsed: ParsedStrategy = {
    action: 'open',
    symbol: 'BTC_USDT',
    side: 'sell',
    entryPrice: '47964.6',
    stopLoss: '48682',
    targets: ['46084.8'],
    orderType: 'limit',
    raw: { routeId: 11 },
  };
  return {
    order,
    normalizedParsed: parsed,
    riskConfig: { minEntryRR: 1.2, limitEntryTtlMs: 300_000 } as any,
    source: 'discord',
    strategyId: 611,
    exchangeInstanceId: 'gate_main',
    routeId: 11,
    isLong: false,
    limitPrice: LIMIT_PRICE,
    stopLoss: STOP_LOSS,
    takeProfit: TAKE_PROFIT,
    signalR: SIGNAL_R,
    maxChaseR: 0.5,
    ttlMs: 300_000,
    onPostFill: jest.fn(async () => undefined),
    onReenter: jest.fn(async () => undefined),
  };
}

describe('LimitEntryTtlChase (B: 限价超时 + 条件追单)', () => {
  beforeEach(() => {
    jest.spyOn(StrategyPosition, 'update').mockResolvedValue([1] as any);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('does nothing when the order is no longer pending (filled/cancelled elsewhere)', async () => {
    const order = makeOrder({ lifecycleStatus: 'OPEN', filledAmount: '273' });
    const { service, exchange, audit } = makeHarness({ order });

    const outcome = await service.run(baseParams(order));

    expect(outcome).toBe('skipped-not-pending');
    expect(exchange.cancelOrder).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('keeps the order untouched when the exchange rejects the cancel (possible just-filled)', async () => {
    const order = makeOrder();
    const { service, exchange, audit } = makeHarness({ order, cancelResult: false });

    const outcome = await service.run(baseParams(order));

    expect(outcome).toBe('cancel-rejected');
    expect(order.save).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('protects the position when the cancel is rejected because the order just filled', async () => {
    const order = makeOrder();
    const { service, audit } = makeHarness({
      order,
      cancelResult: false,
      onCancel: () => {
        // 撤单被拒 = 订单已成交
        order.filledAmount = '273';
        order.filledPrice = '47957.4';
        order.lifecycleStatus = 'OPEN';
      },
    });
    const params = baseParams(order);

    const outcome = await service.run(params);

    expect(outcome).toBe('protected-partial-fill');
    expect(params.onReenter).not.toHaveBeenCalled();
    expect(params.onPostFill).toHaveBeenCalledWith({ amount: '273', price: '47957.4' });
    expect(audit.log).toHaveBeenCalledWith(
      611,
      'LIMIT_ENTRY_TTL_PARTIAL_FILL',
      expect.objectContaining({ reason: 'ttl-cancel-rejected-filled' }),
      342,
      'CLOSED',
      'gate_main',
    );
  });

  it('cancels the limit when the price gap is no longer reasonable (no blind chase)', async () => {
    const order = makeOrder();
    // live 47000 → 偏离 1.335R > maxChaseR 0.5R
    const { service, exchange, audit } = makeHarness({ order, livePrice: '47000' });
    const params = baseParams(order);

    const outcome = await service.run(params);

    expect(outcome).toBe('cancelled');
    expect(exchange.cancelOrder).toHaveBeenCalledWith('ex-342', 'BTC_USDT');
    expect(order.lifecycleStatus).toBe('CLOSED');
    expect(order.status).toBe('cancelled');
    expect(order.save).toHaveBeenCalled();
    expect(params.onReenter).not.toHaveBeenCalled();
    expect(params.onPostFill).not.toHaveBeenCalled();
    expect(audit.log).toHaveBeenCalledWith(
      611,
      'LIMIT_ENTRY_TTL_CANCELLED',
      expect.objectContaining({ symbol: 'BTC_USDT', limitPrice: LIMIT_PRICE }),
      342,
      'CLOSED',
      'gate_main',
    );
  });

  it('cancels and re-enters at market when gap and remaining RR are both acceptable', async () => {
    const order = makeOrder();
    const { service, exchange, audit } = makeHarness({ order, livePrice: '47738.4' });
    const params = baseParams(order);

    const outcome = await service.run(params);

    expect(outcome).toBe('chased');
    expect(exchange.cancelOrder).toHaveBeenCalledWith('ex-342', 'BTC_USDT');
    expect(order.lifecycleStatus).toBe('CLOSED');
    expect(params.onReenter).toHaveBeenCalledTimes(1);
    const reentered = (params.onReenter as jest.Mock).mock.calls[0][0] as ParsedStrategy;
    expect(reentered.orderType).toBe('market');
    expect(reentered.entryPrice).toBe('47738.4');
    expect(reentered.symbol).toBe('BTC_USDT');
    expect(audit.log).toHaveBeenCalledWith(
      611,
      'LIMIT_ENTRY_TTL_CHASED',
      expect.objectContaining({ limitPrice: LIMIT_PRICE, livePrice: 47_738.4 }),
      342,
      'CLOSED',
      'gate_main',
    );
  });

  it('protects a partial fill instead of re-entering (never doubles the position)', async () => {
    const order = makeOrder();
    // cancel 期间成交了 10 张：撤单成功后 reload 会看到 filledAmount
    const { service, audit } = makeHarness({
      order,
      livePrice: '47738.4',
      onCancel: () => {
        order.filledAmount = '10';
        order.filledPrice = '47956.1';
      },
    });
    const params = baseParams(order);

    const outcome = await service.run(params);

    expect(outcome).toBe('protected-partial-fill');
    expect(params.onReenter).not.toHaveBeenCalled();
    expect(params.onPostFill).toHaveBeenCalledWith({ amount: '10', price: '47956.1' });
    expect(audit.log).toHaveBeenCalledWith(
      611,
      'LIMIT_ENTRY_TTL_PARTIAL_FILL',
      expect.objectContaining({ filledAmount: '10' }),
      342,
      'CLOSED',
      'gate_main',
    );
  });

  it('cancels instead of chasing when the remaining RR is below minEntryRR', async () => {
    const order = makeOrder();
    // live 47700 → 价差 0.359R 合格；但把 TP 抬到 47500 → 剩余 RR = 200/989 ≈ 0.20 < minEntryRR 1.2
    const { service } = makeHarness({ order, livePrice: '47700' });
    const params = baseParams(order);
    params.takeProfit = 47_500;

    const outcome = await service.run(params);

    expect(outcome).toBe('cancelled');
    expect(params.onReenter).not.toHaveBeenCalled();
  });

  it('cancels when no live price is available (fail safe)', async () => {
    const order = makeOrder();
    const { service, exchange } = makeHarness({ order, livePrice: null });

    const outcome = await service.run(baseParams(order));

    expect(outcome).toBe('cancelled');
    // 价格缺失时仍然先把死单撤掉，保持零敞口
    expect(exchange.cancelOrder).toHaveBeenCalled();
  });
});
