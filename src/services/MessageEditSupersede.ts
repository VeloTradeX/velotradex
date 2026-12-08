import { Op } from 'sequelize';
import logger from '../utils/logger';
import { Strategy } from '../models';

/**
 * 「没有 TP 的开仓信号」先等一等同一条消息的补图版本。
 *
 * 本频道的习惯是：先发纯文字（只有入场 + 止损），几秒后再**编辑同一条消息**补上
 * 图表（图表里才有真正的 TP）。如果文字版立刻下单，只能用兜底 RR 算 TP；
 * 等带图的版本到达时，又会因为「近似重复」被丢弃——真实 TP 永远下不去
 * （2026-12-08 10:24 事故：挂 47,550，图上写 48,661.7）。
 *
 * 这里用「延迟执行 + 轮询」实现覆盖：等 RAIZEXBT_TP_GRACE_MS（默认 12 秒），
 * 期间只要发现同一 messageId 的带图版本已经成功执行，就放弃本条，
 * 由带图版本用真实 TP 下单。
 */

const DEFAULT_GRACE_MS = 12_000;
const DEFAULT_POLL_MS = 500;

export interface WaitForEditedVersionParams {
  messageId?: string | number | null;
  strategyId: number;
  symbol: string;
  side: string;
  graceMs?: number;
  pollMs?: number;
  /** 测试注入：返回 true 表示带图版本已经执行。 */
  findReplacement?: (lookup: {
    messageId: string;
    strategyId: number;
    symbol: string;
    side: string;
  }) => Promise<boolean>;
}

export function getTpGraceMs(): number {
  const raw = Number(process.env.RAIZEXBT_TP_GRACE_MS);
  if (Number.isFinite(raw) && raw >= 0) return raw;
  return DEFAULT_GRACE_MS;
}

export async function waitForEditedVersion(params: WaitForEditedVersionParams): Promise<boolean> {
  const messageId = String(params.messageId ?? '').trim();
  if (!messageId) return false;

  const graceMs = params.graceMs ?? getTpGraceMs();
  if (!(graceMs > 0)) return false;
  const pollMs = Math.min(params.pollMs ?? DEFAULT_POLL_MS, graceMs);

  const findReplacement = params.findReplacement ?? defaultFindReplacement;
  const deadline = Date.now() + graceMs;

  // 先等一个轮询周期：补图版本通常几秒后到，避免无谓的查询。
  while (true) {
    await sleep(pollMs);
    try {
      // 带图版本到达时会把本条的 status 直接改成 superseded
      const self = await Strategy.findByPk(params.strategyId);
      if (self && String(self.status) === 'superseded') {
        logger.info('[MessageEditSupersede] TP-less open marked superseded by edited message', {
          messageId,
          strategyId: params.strategyId,
        });
        return true;
      }
      if (await findReplacement({
        messageId,
        strategyId: params.strategyId,
        symbol: params.symbol,
        side: params.side,
      })) {
        logger.warn('[MessageEditSupersede] Edited message with chart levels already executed; dropping TP-less open', {
          messageId,
          strategyId: params.strategyId,
          symbol: params.symbol,
          side: params.side,
        });
        return true;
      }
    } catch (error: any) {
      logger.warn('[MessageEditSupersede] Replacement lookup failed', {
        messageId,
        strategyId: params.strategyId,
        error: error?.message,
      });
    }
    if (Date.now() >= deadline) return false;
  }
}

/**
 * 带图版本到达时调用：把同一 messageId 仍在 pending 的旧（无 TP）策略标记为
 * superseded，让它的等待循环立即退出，避免用兜底 TP 抢先成交。
 * 返回 true 表示确实顶替了一条旧的 pending 策略（调用方应放行近似重复拦截）。
 */
export async function registerEditedVersion(messageId?: string | number | null, strategyId?: number): Promise<boolean> {
  const id = String(messageId ?? '').trim();
  if (!id || strategyId == null) return false;
  try {
    const older = await Strategy.findAll({
      where: {
        id: { [Op.lt]: strategyId },
        status: 'pending',
        rawMessage: { [Op.like]: `%"id":"${id}"%` },
      },
    });
    for (const item of older) {
      item.status = 'superseded';
      await item.save();
    }
    if (older.length > 0) {
      logger.info('[MessageEditSupersede] Edited message supersedes TP-less open', {
        messageId: id,
        strategyId,
        supersededStrategyIds: older.map((item) => item.id),
      });
    }
    return older.length > 0;
  } catch (error: any) {
    logger.warn('[MessageEditSupersede] Failed to supersede TP-less open', {
      messageId: id,
      strategyId,
      error: error?.message,
    });
    return false;
  }
}

async function defaultFindReplacement(lookup: {
  messageId: string;
  strategyId: number;
  symbol: string;
  side: string;
}): Promise<boolean> {
  const replacement = await Strategy.findOne({
    where: {
      id: { [Op.gt]: lookup.strategyId },
      symbol: lookup.symbol,
      side: lookup.side,
      status: 'processed',
      // rawMessage 是原始 Discord 消息 JSON，同一个 id 即同一条消息（编辑前后）
      rawMessage: { [Op.like]: `%"id":"${lookup.messageId}"%` },
    },
    order: [['id', 'DESC']],
  });
  return !!replacement;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export default { waitForEditedVersion, getTpGraceMs };
