import logger from '../utils/logger';
import { StrategyPosition } from '../models';

interface CancelledOrderLike {
  id: number;
  symbol?: string | null;
  amount?: string | null;
  filledAmount?: string | null;
}

/**
 * 订单在成交前被撤销（交易所侧撤单 / 本地主动撤单）时回收 strategy_positions。
 *
 * 背景：挂单创建时就会落一条 `status=OPEN`、`remainingSize=全量` 的 position 行；
 * 撤单只改 orders，不动 position，于是残留一条「永远 OPEN 的幽灵仓位」
 * （2026-12-02 的 287 / 289 / 290 三笔都是这样：orders 已 cancelled，
 * strategy_positions 还是 OPEN、remainingSize 全量）。
 *
 * 规则：
 * - 完全未成交：position 关闭（status=CLOSED, remainingSize=0, closedAt=now）。
 * - 部分成交后撤单：仓位就是已成交的那部分，remainingSize/totalSize 收敛到 filledAmount，
 *   保持 OPEN（这笔仓位仍然真实存在，不能被当成未成交关掉）。
 *
 * 幂等：只处理 status=OPEN 的行，重复调用安全。
 */
export async function closeStrategyPositionsForCancelledOrder(
  order: CancelledOrderLike,
  reason: string,
): Promise<number> {
  if (!order || order.id == null) return 0;

  const filled = Math.abs(Number.parseFloat(String(order.filledAmount ?? '0')));
  const hasFill = Number.isFinite(filled) && filled > 0;

  let positions: StrategyPosition[];
  try {
    positions = await StrategyPosition.findAll({ where: { orderId: order.id } });
  } catch (error: any) {
    logger.warn('[StrategyPosition] Failed to load positions for cancelled order', {
      orderId: order.id,
      reason,
      error: error?.message,
    });
    return 0;
  }

  let changed = 0;
  for (const position of positions) {
    if (String(position.status || '').toUpperCase() !== 'OPEN') continue;
    try {
      if (hasFill) {
        await position.update({
          totalSize: String(filled),
          remainingSize: String(filled),
        });
        logger.warn('[StrategyPosition] Order cancelled after partial fill — keeping the filled position', {
          orderId: order.id,
          positionId: position.id,
          symbol: position.symbol,
          filledAmount: filled,
          reason,
        });
      } else {
        await position.update({
          remainingSize: '0',
          status: 'CLOSED',
          closedAt: new Date(),
        });
        logger.info('[StrategyPosition] Closed position row for cancelled order', {
          orderId: order.id,
          positionId: position.id,
          symbol: position.symbol,
          reason,
        });
      }
      changed += 1;
    } catch (error: any) {
      logger.warn('[StrategyPosition] Failed to update position for cancelled order', {
        orderId: order.id,
        positionId: position.id,
        reason,
        error: error?.message,
      });
    }
  }

  return changed;
}

export default { closeStrategyPositionsForCancelledOrder };
