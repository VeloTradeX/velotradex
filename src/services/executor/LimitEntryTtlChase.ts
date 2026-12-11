import logger, { formatError } from '../../utils/logger';
import { StrategyPosition } from '../../models';
import { ParsedStrategy, StrategyRiskConfig } from '../parsers/types';
import { evaluateChaseEntry } from '../EntryDecision';
import { formatExecutionNumber, parseFinitePositiveNumber } from '../TradeMath';
import { nowOrSim } from '../../backtest/Clock';

/**
 * 限价入场单存活超时（TTL）后的处理（B）。
 *
 * 背景：outside_tolerance 时系统会挂一张「信号入场价」限价单。这类单子是 GTC、
 * 执行器又对限价单无限等待，于是价格不回来就会一直挂着（线上实测该路由 36%
 * 的限价单零成交）。这里在 TTL 到点时做一次有条件的处置：
 *
 *   - 已成交/已不在 PENDING → 什么都不做（交给 WS 监听/对账）；
 *   - 撤单失败（可能刚好成交）→ 什么都不做，绝不重复开仓；
 *   - 撤单成功但发现已部分成交 → 只补保护，绝不重复开仓；
 *   - 价差 ≤ maxChaseR 且剩余 RR ≥ minEntryRR → 撤单后按实时价市价重入；
 *   - 否则 → 撤单并放弃，避免无限期挂单。
 *
 * 「时间到了」只是触发检查，是否追单由价差与剩余盈亏比两把尺子共同决定，
 * 绝不做无条件追价。
 */
export interface LimitEntryTtlChaseDeps {
  exchange: any;
  auditService: any;
}

export interface LimitEntryTtlChaseParams {
  /** Order 模型实例（需支持 reload/save，且带 id/exchangeOrderId/filledAmount 等字段） */
  order: any;
  normalizedParsed: ParsedStrategy;
  riskConfig: StrategyRiskConfig;
  source: string;
  strategyId?: number;
  exchangeInstanceId?: string;
  routeId?: number;
  isLong: boolean;
  /** 当前限价单挂单价（padding 后的信号入场价） */
  limitPrice: number;
  stopLoss: number;
  takeProfit?: number;
  /** 信号 R（|limitPrice - stopLoss|），用于把价差换算成 R 倍数 */
  signalR: number;
  /** 追单价差上限（R 倍数） */
  maxChaseR: number;
  /** 触发本次检查的 TTL（毫秒），仅用于日志/审计 */
  ttlMs: number;
  /** 部分成交时的 post-fill 回调（补 SL/TP 保护） */
  onPostFill: (filledDetails: { amount?: string; price?: string }) => Promise<void>;
  /** 撤单后按市价重入的回调（调用方用标准开仓流程重新计算仓位/保护） */
  onReenter: (parsed: ParsedStrategy) => Promise<void>;
}

export type LimitEntryTtlOutcome =
  | 'skipped-not-pending'
  | 'cancel-rejected'
  | 'protected-partial-fill'
  | 'cancelled'
  | 'chased'
  | 'error';

export class LimitEntryTtlChase {
  constructor(private readonly deps: LimitEntryTtlChaseDeps) {}

  public async run(params: LimitEntryTtlChaseParams): Promise<LimitEntryTtlOutcome> {
    const {
      order, normalizedParsed, riskConfig, isLong, limitPrice, stopLoss,
      takeProfit, signalR, maxChaseR, ttlMs, onPostFill, onReenter,
    } = params;

    try {
      await order.reload();
      if (order.lifecycleStatus !== 'PENDING') {
        logger.info(`[LimitEntryTTL] Order ${order.id} not pending anymore (${order.lifecycleStatus}) — skip TTL handling`);
        return 'skipped-not-pending';
      }

      const ticker = await this.deps.exchange.getTicker(normalizedParsed.symbol);
      const livePrice = parseFinitePositiveNumber(ticker?.lastPrice);
      const plan = evaluateChaseEntry({
        side: isLong ? 'buy' : 'sell',
        referencePrice: (livePrice ?? Number.NaN) as number,
        signalEntryPrice: limitPrice,
        stopLoss,
        target: takeProfit,
        signalR,
        maxChaseR,
        minEntryRR: riskConfig.minEntryRR,
      });
      logger.info(
        `[LimitEntryTTL] Order ${order.id} unfilled after ${ttlMs}ms: `
        + `live=${livePrice}, limit=${limitPrice.toFixed(4)}, `
        + `deviation=${plan.deviationR.toFixed(3)}R, `
        + `RR=${plan.rewardRisk != null ? plan.rewardRisk.toFixed(2) : 'n/a'} `
        + `-> ${plan.shouldChase ? 'CHASE market' : `cancel (${plan.reason})`}`,
      );

      const cancelled = await this.deps.exchange.cancelOrder(
        order.exchangeOrderId as string,
        normalizedParsed.symbol,
      );
      // 复查是否已经有仓位（成交可能发生在撤单前后）。有仓位 → 只补保护，绝不重复开仓。
      const hasPosition = async (reason: string): Promise<boolean> => {
        await order.reload();
        const filledQty = parseFloat(order.filledAmount || '0') || 0;
        // reload 后状态可能已被 WS 持久化处理器改写，用宽类型读取避免 TS 收窄。
        const status: string = order.lifecycleStatus;
        if (filledQty <= 0 && status !== 'OPEN' && status !== 'PROTECTED') return false;
        logger.warn(`[LimitEntryTTL] Order ${order.id} has position (filled=${filledQty}) — protecting instead of re-entering`);
        await this.logAudit(params, 'LIMIT_ENTRY_TTL_PARTIAL_FILL', {
          filledAmount: order.filledAmount,
          reason,
        });
        await onPostFill({ amount: order.filledAmount, price: order.filledPrice });
        return true;
      };

      if (!cancelled) {
        // 撤单被拒通常意味着「刚成交」或订单已不在：先确认是否已有仓位需要补保护，
        // 没有仓位则把处置权交回 WS 监听/启动对账（调用方会解除 claimed）。
        if (await hasPosition('ttl-cancel-rejected-filled')) return 'protected-partial-fill';
        logger.warn(`[LimitEntryTTL] Cancel rejected for order ${order.id} — leaving to WS handler`);
        return 'cancel-rejected';
      }

      // 撤单与成交可能擦肩：复查是否已有仓位，有仓位就补保护而不是重复开仓。
      if (await hasPosition('ttl-cancel-race-partial-fill')) return 'protected-partial-fill';

      if (!plan.shouldChase) {
        await this.closeOrderLocally(params, plan.reason || 'entry-limit-ttl-expired', 'LIMIT_ENTRY_TTL_CANCELLED', {
          limitPrice,
          livePrice,
          deviationR: plan.deviationR,
          rewardRisk: plan.rewardRisk,
          maxChaseR,
          minEntryRR: riskConfig.minEntryRR ?? null,
          ttlMs,
        });
        return 'cancelled';
      }

      // 价差/盈亏比都合格：撤掉限价单，按实时价用标准开仓流程市价重入。
      // 重入会重新计算仓位与保护（等价于 A 的市价重锚），并生成新的订单记录。
      await this.closeOrderLocally(params, 'entry-limit-ttl-chase-market', 'LIMIT_ENTRY_TTL_CHASED', {
        limitPrice,
        livePrice,
        deviationR: plan.deviationR,
        effectiveR: plan.effectiveR,
        rewardRisk: plan.rewardRisk,
        maxChaseR,
        minEntryRR: riskConfig.minEntryRR ?? null,
        ttlMs,
      });
      if (!Number.isFinite(livePrice as number) || (livePrice as number) <= 0) {
        // 取不到有效实时价时不做市价重入（上面已撤单放弃，保持零敞口）。
        logger.warn(`[LimitEntryTTL] No valid live price (${livePrice}) — skipping market re-entry`);
        return 'cancelled';
      }
      const chaseParsed: ParsedStrategy = {
        ...normalizedParsed,
        entryPrice: formatExecutionNumber(livePrice as number),
        orderType: 'market',
      };
      logger.info(`[LimitEntryTTL] Re-entering ${normalizedParsed.symbol} ${normalizedParsed.side} at market after TTL (limit=${limitPrice}, live=${livePrice})`);
      await onReenter(chaseParsed);
      return 'chased';
    } catch (error: any) {
      logger.error(`[LimitEntryTTL] TTL handling failed for order ${order?.id}`, formatError(error));
      return 'error';
    }
  }

  private async closeOrderLocally(
    params: LimitEntryTtlChaseParams,
    reason: string,
    auditAction: string,
    detail: Record<string, unknown>,
  ): Promise<void> {
    const { order, normalizedParsed } = params;
    order.status = 'cancelled';
    order.lifecycleStatus = 'CLOSED';
    order.closedAt = nowOrSim();
    await order.save();
    try {
      await StrategyPosition.update(
        { status: 'CLOSED', remainingSize: '0', closedAt: nowOrSim() },
        { where: { orderId: order.id } },
      );
    } catch (error: any) {
      logger.warn(`[LimitEntryTTL] Failed to close strategy position row for order ${order.id}`, formatError(error));
    }
    await this.logAudit(params, auditAction, {
      reason,
      limitPrice: params.limitPrice,
      ...detail,
    });
    logger.info(`[LimitEntryTTL] Order ${order.id} closed locally (${auditAction}): ${reason}`);
  }

  private async logAudit(
    params: LimitEntryTtlChaseParams,
    action: string,
    detail: Record<string, unknown>,
  ): Promise<void> {
    const { order, normalizedParsed, strategyId, exchangeInstanceId } = params;
    if (!strategyId || !this.deps.auditService) return;
    await this.deps.auditService.log(strategyId, action, {
      orderId: order.id,
      exchangeOrderId: order.exchangeOrderId,
      symbol: normalizedParsed.symbol,
      side: normalizedParsed.side,
      ...detail,
    }, order.id, 'CLOSED', exchangeInstanceId);
  }
}
