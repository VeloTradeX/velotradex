import { RaizexbtParser } from '../../../src/services/parsers/RaizexbtParser';

describe('RaizexbtParser chase policy (A + B)', () => {
  it('enables outside-tolerance re-anchor (A) and limit-entry TTL chase (B)', () => {
    const cfg = new RaizexbtParser().getRiskConfig();

    // 迟到入场重锚（历史行为，保留）
    expect(cfg.reanchorEntryOnChase).toBe(true);
    expect(cfg.minEntryRR).toBe(1.2);

    // A: 信号价已偏离市价 → 按实时价市价重锚，而不是挂等不回来的限价单
    expect(cfg.reanchorOutsideTolerance).toBe(true);
    // 追单价差上限 0.5R（A/B 共用）
    expect(cfg.maxChaseR).toBe(0.5);
    // B: 限价单挂 5 分钟未成交 → 按价差/盈亏比决定追单还是撤单
    expect(cfg.limitEntryTtlMs).toBe(5 * 60 * 1000);
  });

  it('keeps other parsers on the legacy behaviour by default', async () => {
    const { DefaultParser } = await import('../../../src/services/parsers/DefaultParser');
    const cfg = new DefaultParser().getRiskConfig();
    expect(cfg.reanchorOutsideTolerance).toBeUndefined();
    expect(cfg.limitEntryTtlMs).toBeUndefined();
  });
});
