import crypto from 'crypto';
import { Op } from 'sequelize';
import { IdempotencyKey } from '../models';
import auditService from './AuditService';
import logger, { formatError } from '../utils/logger';

// 幂等键的有效期：60 秒（分钟）
const KEY_TTL_MS = 60 * 1000;
// 过期幂等键清理间隔：30 秒
const CLEANUP_INTERVAL_MS = 30 * 1000;

export interface MessageCheckResult {
  isDuplicate: boolean;
  existingKeyId?: number;
}

export class IdempotencyService {
  private cleanupInterval: NodeJS.Timeout | null = null;

  public start(): void {
    if (this.cleanupInterval) return;

    this.cleanupInterval = setInterval(() => {
      void this.cleanupExpiredKeys().catch((e: any) => {
        logger.warn('[IdempotencyService] Failed to cleanup expired idempotency keys', formatError(e));
      });
    }, CLEANUP_INTERVAL_MS);

    this.cleanupInterval.unref?.();
    void this.cleanupExpiredKeys().catch((e: any) => {
      logger.warn('[IdempotencyService] Failed to cleanup expired idempotency keys on startup', formatError(e));
    });
  }

  public stop(): void {
    if (!this.cleanupInterval) return;
    clearInterval(this.cleanupInterval);
    this.cleanupInterval = null;
  }

  private getCutoffDate(): Date {
    return new Date(Date.now() - KEY_TTL_MS);
  }

  public async cleanupExpiredKeys(): Promise<number> {
    const count = await IdempotencyKey.destroy({
      where: {
        firstSeenAt: { [Op.lt]: this.getCutoffDate() },
      },
    });

    if (count > 0) {
      logger.info('[IdempotencyService] Cleaned expired idempotency keys', {
        count,
        ttlMs: KEY_TTL_MS,
      });
    }

    return count;
  }

  /**
   * 幂等哈希的输入：正文 + 附件标识列表。
   *
   * 为什么要把附件算进去：Discord 允许「先发文字、再编辑补图」，补图后正文不变，
   * 但语义可能完全不同（例：`$BTC limits` 单独看只是币种标签，配上图才是一个
   * 完整的限价 setup）。只哈希正文会把「补图后的版本」当成重复投递丢掉，
   * 正确的解析结果于是永远不会执行（2026-12-02 12:50 事故）。
   *
   * 附件用 snowflake id 作为稳定标识（缺失时退化为去掉 query 的 CDN 路径，
   * 因为 `ex/is/hm` 签名参数会过期）；排序后再拼接，保证同一条消息重复投递时
   * 哈希稳定，而换图 / 补图 / 删图时哈希变化。
   */
  private buildContentHash(content: string, attachments?: any[]): string {
    const attachmentKeys = (attachments || [])
      .map((attachment) => this.attachmentKey(attachment))
      .filter((key) => key !== '')
      .sort();
    const payload = attachmentKeys.length > 0
      ? `${content}\n--attachments--\n${attachmentKeys.join('\n')}`
      : content;
    return crypto.createHash('sha256').update(payload).digest('hex');
  }

  private attachmentKey(attachment: any): string {
    if (!attachment) return '';
    if (attachment.id != null && String(attachment.id).trim() !== '') {
      return `id:${attachment.id}`;
    }
    const url = String(attachment.url || attachment.proxy_url || '');
    if (!url) return '';
    // 去掉 CDN 的签名 query，只保留稳定的路径（含 attachment id 与文件名）
    return `url:${url.split('?')[0]}`;
  }

  /**
   * 检查消息是否重复（第一层幂等）
   * @param channelId 频道 ID
   * @param content 消息内容
   * @param attachments 消息附件（图片等），参与哈希
   * @returns isDuplicate: true = 重复，false = 新消息
   */
  public async checkMessage(
    channelId: string,
    content: string,
    attachments?: any[]
  ): Promise<MessageCheckResult> {
    // content 为空时跳过幂等检查
    if (!content || content.trim() === '') {
      return { isDuplicate: false };
    }

    const contentHash = this.buildContentHash(content, attachments);

    const existing = await IdempotencyKey.findOne({
      where: {
        channelId,
        contentHash,
        firstSeenAt: { [Op.gte]: this.getCutoffDate() },
      },
    });

    if (existing) {
      logger.info(`[IdempotencyService] Duplicate message detected: channel=${channelId}, hash=${contentHash.slice(0, 8)}`);
      return { isDuplicate: true, existingKeyId: existing.id };
    }

    return { isDuplicate: false };
  }

  /**
   * 写入幂等键（在 Strategy 创建成功后调用）
   */
  public async writeKey(
    channelId: string,
    content: string,
    messageId: number | null,
    strategyId: number,
    attachments?: any[]
  ): Promise<void> {
    if (!content || content.trim() === '') return;

    const contentHash = this.buildContentHash(content, attachments);

    try {
      await IdempotencyKey.create({
        channelId,
        contentHash,
        firstSeenAt: new Date(),
        messageId: messageId ?? null,
        strategyId,
      });
    } catch (e: unknown) {
      // UNIQUE 冲突时忽略（并发写入情况）
      if ((e as any).name !== 'SequelizeUniqueConstraintError') {
        logger.warn('[IdempotencyService] Failed to write idempotency key', formatError(e));
      }
    }
  }

  /**
   * 记录消息幂等命中的审计日志
   */
  public async logDuplicate(
    channelId: string,
    content: string,
    messageId?: number,
    attachments?: any[]
  ): Promise<void> {
    const contentHash = this.buildContentHash(content, attachments);
    await auditService.log(0, 'MESSAGE_DEDUPED', {
      channelId,
      messageId,
      contentHash,
    });
  }
}

export default new IdempotencyService();
