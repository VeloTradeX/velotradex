import {
  classifyEntryDecision,
  evaluateChaseEntry,
  isMarketEntryPrice,
  planChaseReanchor,
  selectEntryDecisionPrice,
} from '../../src/services/EntryDecision';

describe('selectEntryDecisionPrice', () => {
  it('prefers the receipt-time snapshot over the live price', () => {
    expect(selectEntryDecisionPrice(78_234.8, 78_267.3)).toEqual({
      price: 78_267.3,
      source: 'snapshot',
    });
  });

  it('falls back to the live price when the snapshot is missing or invalid', () => {
    expect(selectEntryDecisionPrice(78_234.8, null)).toEqual({ price: 78_234.8, source: 'live' });
    expect(selectEntryDecisionPrice(78_234.8, 0)).toEqual({ price: 78_234.8, source: 'live' });
    expect(selectEntryDecisionPrice(78_234.8, Number.NaN)).toEqual({ price: 78_234.8, source: 'live' });
  });
});

describe('isMarketEntryPrice', () => {
  const R = 433.3;
  const tolerance = R * 0.1; // widened route tolerance

  it('uses the snapshot price to keep the 08:09 short inside tolerance', () => {
    // Chart entry 78,295.967, receipt snapshot 78,267.3 -> 0.066R -> market.
    expect(isMarketEntryPrice({
      side: 'sell',
      currentPrice: 78_267.3,
      entryPrice: 78_295.967,
      tolerance,
    })).toBe(true);
  });

  it('would have kept a limit with the live execution price', () => {
    // Live at execution 78,234.8 -> 0.141R -> outside the widened 0.1R.
    expect(isMarketEntryPrice({
      side: 'sell',
      currentPrice: 78_234.8,
      entryPrice: 78_295.967,
      tolerance,
    })).toBe(false);
  });

  it('markets a short when price is at or through the entry', () => {
    expect(isMarketEntryPrice({
      side: 'sell',
      currentPrice: 78_320,
      entryPrice: 78_295.967,
      tolerance,
    })).toBe(true);
  });

  it('mirrors the behaviour for longs', () => {
    expect(isMarketEntryPrice({
      side: 'buy',
      currentPrice: 78_330,
      entryPrice: 78_300,
      tolerance: 43.33,
    })).toBe(true);
    expect(isMarketEntryPrice({
      side: 'buy',
      currentPrice: 78_360,
      entryPrice: 78_300,
      tolerance: 43.33,
    })).toBe(false);
  });

  it('markets a long when price is at or through the entry', () => {
    expect(isMarketEntryPrice({
      side: 'buy',
      currentPrice: 78_250,
      entryPrice: 78_300,
      tolerance,
    })).toBe(true);
  });
});

describe('classifyEntryDecision', () => {
  // Production case: 2026-11-09 raizexbt short, entry 75,461.118, SL 75,999.882.
  const signalEntry = 75_461.118;
  const receiptPrice = 75_336.1;
  const signalR = Math.abs(75_999.882 - signalEntry);

  it('classifies a chase beyond the configured tolerance as a limit', () => {
    const result = classifyEntryDecision({
      side: 'sell',
      currentPrice: receiptPrice,
      entryPrice: signalEntry,
      tolerance: signalR * 0.1,
    });
    expect(result.isMarket).toBe(false);
    expect(result.reason).toBe('outside_tolerance');
    expect(result.deviation).toBeCloseTo(125.018, 3);
  });

  it('classifies the same chase as within tolerance when the route allows 0.25R', () => {
    const result = classifyEntryDecision({
      side: 'sell',
      currentPrice: receiptPrice,
      entryPrice: signalEntry,
      tolerance: signalR * 0.25,
    });
    expect(result.isMarket).toBe(true);
    expect(result.reason).toBe('within_tolerance');
  });

  it('classifies prices already through the entry as passed_entry', () => {
    const result = classifyEntryDecision({
      side: 'sell',
      currentPrice: 75_500,
      entryPrice: signalEntry,
      tolerance: signalR * 0.1,
    });
    expect(result.isMarket).toBe(true);
    expect(result.reason).toBe('passed_entry');
    expect(result.deviation).toBeCloseTo(38.882, 3);
  });

  it('mirrors tolerance classification for longs', () => {
    expect(classifyEntryDecision({
      side: 'buy',
      currentPrice: 78_330,
      entryPrice: 78_300,
      tolerance: 43.33,
    }).reason).toBe('within_tolerance');
    expect(classifyEntryDecision({
      side: 'buy',
      currentPrice: 78_360,
      entryPrice: 78_300,
      tolerance: 43.33,
    }).reason).toBe('outside_tolerance');
  });
});

describe('planChaseReanchor', () => {
  const stopLoss = 75_999.882;
  const target = 74_224.582;

  it('re-anchors R and sizing to the execution price while keeping absolute SL/TP', () => {
    const plan = planChaseReanchor({
      side: 'sell',
      executionEntryPrice: 75_336.1,
      stopLoss,
      target,
      minEntryRR: 1.2,
    });
    expect(plan.invalidReason).toBeUndefined();
    expect(plan.entryPrice).toBe(75_336.1);
    expect(plan.R).toBeCloseTo(663.782, 3);
    expect(plan.rewardRisk).toBeCloseTo(1.6745, 4);
    // 20 USDT risk budget => 301 contracts instead of 371 at the signal entry.
    expect(Math.floor(20 / (plan.R * 0.0001))).toBe(301);
  });

  it('rejects the chase when the remaining reward/risk is below minEntryRR', () => {
    const plan = planChaseReanchor({
      side: 'sell',
      executionEntryPrice: 75_336.1,
      stopLoss,
      target,
      minEntryRR: 2,
    });
    expect(plan.invalidReason).toContain('minEntryRR');
  });

  it('rejects a stop loss on the wrong side of the execution price', () => {
    const plan = planChaseReanchor({
      side: 'sell',
      executionEntryPrice: 76_100,
      stopLoss,
      target,
    });
    expect(plan.invalidReason).toContain('wrong side');
  });

  it('rejects a target that is already behind the execution price', () => {
    const plan = planChaseReanchor({
      side: 'sell',
      executionEntryPrice: 74_100,
      stopLoss,
      target,
    });
    expect(plan.invalidReason).toContain('wrong side');
  });

  it('mirrors the calculation for longs', () => {
    const plan = planChaseReanchor({
      side: 'buy',
      executionEntryPrice: 78_360,
      stopLoss: 78_300,
      target: 78_500,
      minEntryRR: 1.2,
    });
    expect(plan.R).toBe(60);
    expect(plan.rewardRisk).toBeCloseTo(140 / 60, 6);
    expect(plan.invalidReason).toBeUndefined();
  });
});

describe('evaluateChaseEntry (A/B 追单可行性)', () => {
  // 2026-12-10 23:18 事故复盘：r-raizexbt 空单，信号入场 47964.6（padding 后挂 47957.426），
  // SL 48682（padding 后 48689.174），TP 46084.8（padding 后 46091.974），信号 R = 717.4。
  // 下单时 live = 47738.4，价差 0.305R > 0.25R 容忍度，旧逻辑挂限价单，23 分钟未成交后被撤。
  const incident = {
    side: 'sell' as const,
    signalEntryPrice: 47_957.426,
    stopLoss: 48_689.174,
    target: 46_091.974,
    signalR: 717.4,
    maxChaseR: 0.5,
    minEntryRR: 1.2,
  };

  it('replays the 2026-12-10 miss as a market chase (A)', () => {
    const plan = evaluateChaseEntry({ ...incident, referencePrice: 47_738.4 });
    expect(plan.shouldChase).toBe(true);
    expect(plan.deviationR).toBeCloseTo(219.026 / 717.4, 4); // 0.3054R
    expect(plan.effectiveR).toBeCloseTo(950.774, 3);
    expect(plan.rewardRisk).toBeCloseTo(1646.426 / 950.774, 4); // 1.73 > minEntryRR 1.2
    expect(plan.reason).toBeUndefined();
  });

  it('chases at the price the trader quoted on the chart (47834.5)', () => {
    const plan = evaluateChaseEntry({ ...incident, referencePrice: 47_834.5 });
    expect(plan.shouldChase).toBe(true);
    expect(plan.deviationR).toBeCloseTo(0.1713, 3);
    expect(plan.rewardRisk).toBeCloseTo(2.04, 1);
  });

  it('refuses to chase when the signal price is too far away (B: 价差不合理就撤单)', () => {
    const plan = evaluateChaseEntry({ ...incident, referencePrice: 47_000 });
    expect(plan.shouldChase).toBe(false);
    expect(plan.deviationR).toBeCloseTo(957.426 / 717.4, 4); // 1.33R > maxChaseR 0.5
    expect(plan.reason).toContain('maxChaseR');
  });

  it('refuses to chase when remaining reward/risk is below minEntryRR', () => {
    const plan = evaluateChaseEntry({
      side: 'sell',
      signalEntryPrice: 100,
      stopLoss: 110, // R = 10
      target: 101,
      signalR: 10,
      referencePrice: 104, // deviation 0.4R ok, but RR = 3/6 = 0.5
      maxChaseR: 0.5,
      minEntryRR: 1.2,
    });
    expect(plan.shouldChase).toBe(false);
    expect(plan.reason).toContain('minEntryRR');
  });

  it('treats deviation exactly at the cap as chaseable', () => {
    const plan = evaluateChaseEntry({
      side: 'sell',
      signalEntryPrice: 100,
      stopLoss: 120,
      target: 80,
      signalR: 20,
      referencePrice: 110, // exactly 0.5R
      maxChaseR: 0.5,
      minEntryRR: 1.2,
    });
    expect(plan.deviationR).toBeCloseTo(0.5, 6);
    expect(plan.shouldChase).toBe(true);
  });

  it('rejects a price already through the stop loss (wrong side)', () => {
    const plan = evaluateChaseEntry({
      side: 'sell',
      signalEntryPrice: 100,
      stopLoss: 110,
      target: 80,
      signalR: 10,
      referencePrice: 115,
      minEntryRR: 1.2,
    });
    expect(plan.shouldChase).toBe(false);
    expect(plan.reason).toContain('wrong side');
  });

  it('rejects a price already through the target', () => {
    const plan = evaluateChaseEntry({
      side: 'sell',
      signalEntryPrice: 100,
      stopLoss: 110,
      target: 90,
      signalR: 10,
      referencePrice: 85,
    });
    expect(plan.shouldChase).toBe(false);
    expect(plan.reason).toContain('wrong side');
  });

  it('rejects invalid inputs instead of chasing', () => {
    expect(evaluateChaseEntry({ ...incident, referencePrice: Number.NaN }).shouldChase).toBe(false);
    expect(evaluateChaseEntry({ ...incident, referencePrice: 47_738.4, signalR: 0 }).shouldChase).toBe(false);
    expect(evaluateChaseEntry({ ...incident, referencePrice: 47_738.4, signalEntryPrice: 0 }).shouldChase).toBe(false);
  });

  it('mirrors the logic for longs', () => {
    const plan = evaluateChaseEntry({
      side: 'buy',
      signalEntryPrice: 78_300,
      stopLoss: 77_700, // R = 600
      target: 79_500,
      signalR: 600,
      referencePrice: 78_360, // 0.1R
      maxChaseR: 0.5,
      minEntryRR: 1.2,
    });
    expect(plan.shouldChase).toBe(true);
    expect(plan.deviationR).toBeCloseTo(0.1, 6);
    expect(plan.effectiveR).toBe(660);
    expect(plan.rewardRisk).toBeCloseTo(1140 / 660, 6);
  });

  it('skips the deviation cap when maxChaseR is not configured', () => {
    const plan = evaluateChaseEntry({
      side: 'sell',
      signalEntryPrice: 100,
      stopLoss: 200,
      target: 0.1,
      signalR: 100,
      referencePrice: 250, // 1.5R away
      maxChaseR: null,
    });
    // 价差不再拦截，但方向校验（250 已在 SL 200 之上）仍然生效。
    expect(plan.shouldChase).toBe(false);
    expect(plan.reason).toContain('wrong side');
  });
});
