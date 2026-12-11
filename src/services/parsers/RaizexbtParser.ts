import { IStrategyParser, ParsedStrategy, StrategyRiskConfig, DiscordMessage } from './types';
import logger, { formatError } from '../../utils/logger';
import axios from 'axios';
import { HttpsProxyAgent } from 'https-proxy-agent';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import aiParserService from '../AIParserService';
import marketService from '../MarketService';
import { AILog, ImageDownloadCache } from '../../models';
import { assertSafeFetchUrl } from '../../utils/ssrfProtection';
import {
    ReplyContext,
    applyReplyTargetToResult,
    buildManagementFallback,
    formatReplyContextXml,
    replyContextResolver,
} from './ReplyContextResolver';
import {
    extractEnglishText,
    isIgnorableMessage,
    isShortManagementText,
    escapeXML,
    areStrategiesEqual,
    buildDedupInfo
} from './RaizexbtTextMatchers';
import {
    RISK_NOTE_WINDOW_MS,
    detectStandaloneRiskNote,
    isCancelEntryIntent,
    isConditionalCancelIntent,
    isCuttingEntryIntent,
    isFullCloseExpectation,
    isOneRManagementPlan,
    type StandaloneRiskNote,
} from './RaizexbtRiskRules';
import {
    LLMResult,
    SYSTEM_PROMPT,
    VISION_RULES,
    TEXT_RULES,
    OUTPUT_FORMAT,
    MARKET_PRICE_RULES,
    parseResponseContent
} from './RaizexbtAiPrompts';
import { convertToStrategies } from './RaizexbtStrategyConversion';

// ─── Types ───────────────────────────────────────────────────────────────────

interface ContextMessage {
    text: string;
    hasImage: boolean;
    ts: number;
}

export interface AIChartParserOptions {
    name?: string;
    debugLogName?: string;
    systemPrompt?: string;
    visionRules?: string;
    textRules?: string;
    outputFormat?: string;
}

// ─── Parser ──────────────────────────────────────────────────────────────────

export class RaizexbtParser implements IStrategyParser {
    name = 'RaizexbtParser';
    protected readonly systemPrompt: string;
    protected readonly visionRules: string;
    protected readonly textRules: string;
    protected readonly outputFormat: string;

    protected contextWindow: ContextMessage[] = [];
    protected readonly MAX_CONTEXT = 8;

    // Dedup
    protected processedMessageKeys: Map<string, number> = new Map();
    protected lastParsedStrategies: Map<string, ParsedStrategy[]> = new Map();
    protected readonly DEDUP_WINDOW_MS = 1000 * 60 * 10; // 10 min

    // ── 半 R 规则（raizexbt 频道专有，其他解析器不使用）────────────────────
    // 交易员会在开仓后几秒补一条独立的 "0.5R" / "0.3R" / "low risk" 风险便签，
    // 表示该单要缩到目标 R；偶尔也会先发风险便签、紧接着发开仓信号。
    protected lastOpenSignal: { symbol: string; side?: 'buy' | 'sell'; ts: number } | null = null;
    protected pendingRiskNote: { multiplier: number; ts: number; sourceMessageId?: string; label: string } | null = null;

    // TODO: Debug logging - 记录原始消息、提示词和 LLM 解析结果到 JSONL 文件，后续删除
    protected readonly DEBUG_LOG_DIR: string;

    // Image download retry
    protected readonly IMAGE_RETRY_DELAYS_MS = [1000, 3000, 6000];
    protected readonly IMAGE_MAX_RETRIES = this.IMAGE_RETRY_DELAYS_MS.length + 1;
    protected readonly LLM_MAX_RETRIES = 2;
    protected readonly LLM_RETRY_DELAY_MS = 3000;

    constructor(options: AIChartParserOptions = {}) {
        this.name = options.name || 'RaizexbtParser';
        this.systemPrompt = options.systemPrompt || SYSTEM_PROMPT;
        this.visionRules = options.visionRules || VISION_RULES;
        this.textRules = options.textRules || TEXT_RULES;
        this.outputFormat = options.outputFormat || OUTPUT_FORMAT;
        this.DEBUG_LOG_DIR = path.resolve(process.cwd(), 'debug_logs', options.debugLogName || 'raizexbt');
    }

    protected get logPrefix(): string {
        return `${this.name}:`;
    }

    // ─── Interface ──────────────────────────────────────────────────────────

    public getRiskConfig(): StrategyRiskConfig {
        return {
            riskMode: 'fixed',
            riskValue: 10,
            defaultLeverage: '20',
            priceTolerance: 0.1, // 0.1R (fast-market tolerance; route riskSettings can override)
            entryOrderMode: 'taker',
            tpDistribution: [0.5, 0.3, 0.2],
            tpOrderType: 'limit',
            tpOrderMode: 'maker',
            autoCloseOppositePosition: true,
            positionSizingMode: 'risk_based',
            // 迟到入场：市价追单时按实际执行价重算 R/仓位，避免实际风险超出预算。
            reanchorEntryOnChase: true,
            minEntryRR: 1.2,
            // 信号入场价已偏离市价（outside_tolerance）：不再挂一张大概率等不回来的
            // 限价单，改按实时价市价重锚入场；价差 > 0.5R 或剩余 RR < minEntryRR 时回落限价。
            reanchorOutsideTolerance: true,
            maxChaseR: 0.5,
            // 限价挂单 5 分钟未成交：价差仍 ≤ 0.5R 且剩余 RR 达标才撤单改市价追，
            // 否则直接撤单放弃，避免限价单无限挂着等一个不会回来的价格。
            limitEntryTtlMs: 5 * 60 * 1000,
        };
    }

    /**
     * 串行化入口：频道消息必须按到达顺序解析。
     * 半 R 规则（风险便签↔开仓信号配对）、去重、上下文窗口都依赖严格顺序；
     * 并发解析（Redis pub/sub 回调不等待）会让「先信号、几秒后 0.5R」的配对失败。
     */
    private parseQueue: Promise<unknown> = Promise.resolve();

    public parse(message: any, isDryRun: boolean = false): Promise<ParsedStrategy[] | null> {
        const run = this.parseQueue.then(
            () => this.parseInternal(message, isDryRun),
            () => this.parseInternal(message, isDryRun),
        );
        this.parseQueue = run.then(() => undefined, () => undefined);
        return run;
    }

    protected async parseInternal(message: any, isDryRun: boolean): Promise<ParsedStrategy[] | null> {
        const msg = message as DiscordMessage;
        const content = msg.content || '';
        const attachments: any[] = (message as any).attachments || [];

        // TODO: Debug audit trace - 记录完整的解析生命周期，后续删除
        const audit: Record<string, any> = {
            type: 'parse_trace',
            messageId: msg.id,
            isDryRun,
            rawMessage: { id: msg.id, content, attachments, ts: (message as any).ts },
            steps: [],
        };
        const addStep = (step: Record<string, any>) => audit.steps.push({ ...step, at: new Date().toISOString() });

        try {
            // 1. Message dedup (message.id first; fallback to channel+time bucket+content)
            if (!isDryRun && content) {
                const now = Date.now();
                const dedupInfo = buildDedupInfo(msg, attachments);
                const isShortMgmtText = isShortManagementText(content);
                const lastSeen = this.processedMessageKeys.get(dedupInfo.key);
                const hasPriorParsedState = !!msg.id && this.lastParsedStrategies.has(msg.id);

                if (lastSeen && (now - lastSeen < this.DEDUP_WINDOW_MS)) {
                    // For edited messages, skip message_id dedup so edit detection can compare revisions.
                    const shouldBypassDedupForRevision = dedupInfo.type === 'message_id' && hasPriorParsedState;
                    if ((!isShortMgmtText || dedupInfo.type === 'message_id') && !shouldBypassDedupForRevision) {
                        logger.info(`${this.logPrefix} Message dedup hit`, {
                            id: msg.id,
                            dedupType: dedupInfo.type,
                            isShortManagementText: isShortMgmtText,
                            hasPriorParsedState
                        });
                        addStep({
                            name: 'dedup',
                            status: 'hit',
                            dedupType: dedupInfo.type,
                            keyHash: dedupInfo.keyHash,
                            lastSeenAgo: now - lastSeen,
                            isShortManagementText: isShortMgmtText,
                            hasPriorParsedState
                        });
                        audit.outcome = 'dedup_hit';
                        return null;
                    }
                }

                this.processedMessageKeys.set(dedupInfo.key, now);
                this.cleanupMap(this.processedMessageKeys);
                addStep({
                    name: 'dedup',
                    status: 'pass',
                    dedupType: dedupInfo.type,
                    keyHash: dedupInfo.keyHash,
                    hasAttachmentFingerprint: dedupInfo.hasAttachmentFingerprint,
                    isShortManagementText: isShortMgmtText,
                    hasPriorParsedState
                });
            } else {
                addStep({ name: 'dedup', status: 'skipped', reason: isDryRun ? 'dry_run' : 'empty_content' });
            }

            // 2. Extract English text (strip Chinese translations)
            const englishText = extractEnglishText(content);
            audit.englishText = englishText;
            addStep({ name: 'extract_english', inputLength: content.length, outputLength: englishText.length });

            // 2.1 Resolve the Discord quote chain (reply target).
            // Management messages ("stops to entry", "cutting here") are replies;
            // without this the LLM has to guess the symbol (and guesses wrong).
            let replyContext: ReplyContext | null = null;
            try {
                replyContext = await replyContextResolver.resolve(message);
                if (replyContext.chain.length > 0) {
                    addStep({
                        name: 'reply_context',
                        status: 'resolved',
                        chainIds: replyContext.chain.map(item => item.id),
                        originSymbol: replyContext.origin?.symbol || null,
                        originStrategyId: replyContext.origin?.strategyId ?? null,
                        originOrderId: replyContext.origin?.orderId ?? null,
                        originLifecycle: replyContext.origin?.lifecycleStatus || null,
                    });
                    audit.replyContext = {
                        chainIds: replyContext.chain.map(item => item.id),
                        origin: replyContext.origin,
                    };
                }
            } catch (error: any) {
                logger.warn(`${this.logPrefix} Reply context resolution failed`, formatError(error));
                addStep({ name: 'reply_context', status: 'error', error: error.message });
            }

            // 2.2 半 R 规则：识别「独立风险便签」（0.5R / .5R / low risk / risky / 0.3-0.5R ...）
            // 这类消息本身不是开仓信号：要么缩放到前一条仓位，要么暂存给下一条开仓信号。
            const messageTs = this.resolveMessageTs(message);
            const hasImageAttachment = attachments.some((a: any) => a.is_image);
            const riskNote: StandaloneRiskNote | null = detectStandaloneRiskNote(englishText);
            let llmResult: LLMResult | null = null;
            let skipLLM = false;

            if (riskNote) {
                addStep({
                    name: 'risk_note',
                    status: 'detected',
                    multiplier: riskNote.multiplier,
                    label: riskNote.label,
                    hasImage: hasImageAttachment,
                });
                if (!hasImageAttachment) {
                    const target = this.resolveRiskNoteTarget(replyContext, messageTs);
                    if (target) {
                        // 有明确目标（引用链 / 150 秒内的上一条开仓）→ 直接生成「缩放到目标 R」
                        // 的管理策略，不调用 LLM（避免 LLM 把它误判成新开仓）。
                        llmResult = {
                            action: 'update',
                            symbol: target.symbol,
                            side: target.side,
                            riskMultiplier: riskNote.multiplier,
                            riskMultiplierSource: 'deterministic',
                            riskResize: true,
                            confidence: 0.99,
                            reasoning: `Half-R rule: resize position/order to ${riskNote.multiplier}R (${riskNote.label}).`,
                            referencedSymbol: target.symbol,
                            replyStrategyId: target.replyStrategyId ?? null,
                            replyOrderId: target.replyOrderId ?? null,
                            replyOrderStatus: target.replyOrderStatus ?? null,
                        };
                        skipLLM = true;
                        addStep({
                            name: 'half_r_resize',
                            status: 'applied',
                            symbol: target.symbol,
                            side: target.side ?? null,
                            multiplier: riskNote.multiplier,
                        });
                    } else {
                        // 没有近邻目标 → 暂存给下一条开仓信号（窗口 150 秒）。
                        // 注意：具体数字便签（0.3R / 0.3-0.5R）优先于泛化措辞（low risk）；
                        // 例如 "Low risk> 0.3-0.5R only" 紧跟 "Low risk again" 时，应保留 0.3。
                        const genericLabels = new Set(['risk-word']);
                        const existing = this.pendingRiskNote
                            && Math.abs(messageTs - this.pendingRiskNote.ts) <= RISK_NOTE_WINDOW_MS
                            ? this.pendingRiskNote
                            : null;
                        const keepExisting = !!existing
                            && genericLabels.has(riskNote.label)
                            && !genericLabels.has(existing.label);
                        if (!keepExisting) {
                            this.pendingRiskNote = {
                                multiplier: riskNote.multiplier,
                                ts: messageTs,
                                sourceMessageId: msg.id,
                                label: riskNote.label,
                            };
                        }
                        addStep({
                            name: 'risk_note',
                            status: 'deferred_to_next_open',
                            multiplier: keepExisting ? existing!.multiplier : riskNote.multiplier,
                            keptPriorSpecificNote: keepExisting,
                        });
                        if (!isDryRun) {
                            this.addToContext(englishText, false, (message as any).ts);
                        }
                        audit.outcome = 'risk_note_deferred';
                        return null;
                    }
                }
            }

            // 3. Pre-filter obvious non-trading messages (save API cost)
            if (!skipLLM && !hasImageAttachment && isIgnorableMessage(englishText)) {
                logger.debug(`${this.logPrefix} Pre-filtered ignorable message`, { text: englishText });
                addStep({ name: 'pre_filter', status: 'filtered', reason: 'isIgnorableMessage' });
                audit.outcome = 'pre_filtered';
                // Still add to context window for future reference
                if (!isDryRun) {
                    this.addToContext(englishText, false, (message as any).ts);
                }
                return null;
            }
            addStep({ name: 'pre_filter', status: 'pass' });

            // 4. Call LLM via AIParserService
            if (!skipLLM && !aiParserService.isConfigured()) {
                logger.warn(`${this.logPrefix} AIParserService not configured, skipping`);
                addStep({ name: 'llm_client_check', status: 'not_configured' });
                audit.outcome = 'client_not_configured';
                return null;
            }

            const imageAttachment = attachments.find((a: any) => a.is_image);
            audit.hasImage = !!imageAttachment;

            if (skipLLM) {
                addStep({ name: 'llm_call', mode: 'skipped', status: 'deterministic_half_r' });
            } else if (imageAttachment) {
                // Vision path: download image and analyze with VLM
                const imageUrl = imageAttachment.proxy_url || imageAttachment.url;
                const downloadStart = Date.now();
                const imageBase64 = await this.downloadImageAsBase64(imageUrl);
                const downloadMs = Date.now() - downloadStart;

                if (imageBase64) {
                    addStep({
                        name: 'image_download',
                        status: 'success',
                        url: imageUrl.substring(0, 120),
                        sizeBytes: Math.round(imageBase64.length * 3 / 4),
                        durationMs: downloadMs,
                    });
                    llmResult = await this.analyzeWithVision(message, englishText, imageBase64, (message as any).ts, audit, addStep, replyContext);
                } else {
                    addStep({
                        name: 'image_download',
                        status: 'failed',
                        url: imageUrl.substring(0, 120),
                        durationMs: downloadMs,
                        fallback: 'text_only',
                    });
                    // Image download failed, fall back to text-only
                    logger.warn(`${this.logPrefix} Image download failed, falling back to text-only analysis`);
                    llmResult = await this.analyzeTextOnly(message, englishText, (message as any).ts, audit, addStep, replyContext);
                }
            } else {
                // Text-only path
                llmResult = await this.analyzeTextOnly(message, englishText, (message as any).ts, audit, addStep, replyContext);
            }

            // 5. Update context window (after analysis, so context doesn't include current message)
            if (!isDryRun) {
                this.addToContext(englishText, !!imageAttachment, (message as any).ts);
            }

            // 5.1 Last-resort deterministic fallback: never silently drop close/BE
            // management verbs when the LLM reply could not be parsed.
            if (!llmResult) {
                const fallback = buildManagementFallback(englishText, replyContext);
                if (fallback) {
                    llmResult = fallback;
                    addStep({
                        name: 'deterministic_fallback',
                        status: 'used',
                        action: fallback.action,
                        symbol: fallback.symbol,
                    });
                    logger.warn(`${this.logPrefix} Used deterministic management fallback`, {
                        action: fallback.action,
                        symbol: fallback.symbol,
                    });
                }
            }

            if (!llmResult) {
                audit.outcome = audit.outcome || 'llm_returned_null';
                logger.error(`${this.logPrefix} Dropped message after parse failure`, {
                    messageId: msg.id,
                    content: englishText.slice(0, 300),
                });
                return null;
            }

            // 5.15 频道确定性规则覆盖（在 LLM 输出之上兜底）：
            // - 风险便签 + 图表 = 以该风险倍数开仓；
            // - 待配对的半 R 便签 → 应用到本条开仓；
            // - 取消/剪切入场、期望性措辞、1R 管理计划。
            if (!skipLLM) {
                const overridden = this.applyDeterministicOverrides(llmResult, {
                    englishText,
                    riskNote,
                    hasImage: !!imageAttachment,
                    replyContext,
                    messageTs,
                    addStep,
                });
                if (!overridden) {
                    audit.outcome = 'deterministic_override_dropped';
                    addStep({ name: 'deterministic_override', status: 'dropped' });
                    return null;
                }
                llmResult = overridden;
            }

            // 5.2 Resolve target symbol/order from the reply chain for management actions.
            if (replyContext?.origin) {
                applyReplyTargetToResult(llmResult, englishText, replyContext);
                addStep({
                    name: 'apply_reply_target',
                    status: 'applied',
                    action: llmResult.action,
                    symbol: llmResult.symbol,
                    replyStrategyId: llmResult.replyStrategyId ?? null,
                    replyOrderId: llmResult.replyOrderId ?? null,
                    replyOrderStatus: llmResult.replyOrderStatus || null,
                });
            }

            llmResult = this.normalizeLLMResultBeforeConvert(llmResult, message);
            if (!llmResult) {
                addStep({
                    name: 'normalize_llm_result',
                    status: 'empty',
                    reason: 'parser_specific_guard_returned_null',
                });
                audit.outcome = 'no_strategy';
                return null;
            }

            // 6. Convert LLM result to ParsedStrategy
            const strategies = convertToStrategies(llmResult, message, this.logPrefix);

            // 半 R 规则：记录最近一条开仓信号，供紧随其后的风险便签配对。
            const openStrategy = strategies?.find(strategy => strategy.action === 'open');
            if (openStrategy) {
                this.lastOpenSignal = {
                    symbol: openStrategy.symbol,
                    side: openStrategy.side,
                    ts: messageTs,
                };
                addStep({
                    name: 'last_open_signal',
                    status: 'tracked',
                    symbol: openStrategy.symbol,
                    side: openStrategy.side ?? null,
                });
            }

            if (strategies && strategies.length > 0 && llmResult.replyStrategyId != null) {
                for (const strategy of strategies) {
                    strategy.referencedSymbol = llmResult.referencedSymbol || undefined;
                    strategy.replyStrategyId = llmResult.replyStrategyId ?? undefined;
                    strategy.replyOrderId = llmResult.replyOrderId ?? undefined;
                    strategy.replyOrderStatus = llmResult.replyOrderStatus || undefined;
                }
            }

            if (!strategies || strategies.length === 0) {
                addStep({
                    name: 'convert_to_strategies',
                    status: 'empty',
                    llmAction: llmResult.action,
                    reason: llmResult.action === 'ignore' ? 'action_is_ignore' : 'conversion_returned_null',
                    reasoning: llmResult.reasoning,
                });
                audit.outcome = 'no_strategy';
                audit.llmResult = llmResult;
                return null;
            }

            const cleanStrategies = strategies.map(s => { const { raw, ...rest } = s; return rest; });
            addStep({
                name: 'convert_to_strategies',
                status: 'success',
                count: strategies.length,
                strategies: cleanStrategies,
            });

            // 7. Edit detection (same as other parsers)
            if (!isDryRun) {
                const oldStrategies = this.lastParsedStrategies.get(msg.id);
                if (oldStrategies) {
                    if (areStrategiesEqual(oldStrategies, strategies)) {
                        logger.info(`${this.logPrefix} Unchanged edit`, { id: msg.id });
                        addStep({ name: 'edit_detection', status: 'unchanged_edit' });
                        audit.outcome = 'unchanged_edit';
                        return null;
                    }
                    addStep({ name: 'edit_detection', status: 'message_edited' });
                } else {
                    addStep({ name: 'edit_detection', status: 'new_message' });
                }
                this.lastParsedStrategies.set(msg.id, strategies);
            }

            audit.outcome = 'success';
            audit.finalStrategies = cleanStrategies;
            return strategies;

        } catch (error: any) {
            logger.error(`${this.logPrefix} parse() failed`, formatError(error), error.response?.data);
            addStep({
                name: 'error',
                error: error.message,
                stack: error.stack?.split('\n').slice(0, 5),
                responseData: error.response?.data,
            });
            audit.outcome = 'error';
            return null;
        } finally {
            // TODO: 无论成功还是失败都写入审计日志，后续删除
            this.writeDebugLog(audit);
        }
    }

    // ─── Context Management ─────────────────────────────────────────────────

    protected addToContext(text: string, hasImage: boolean, ts: number): void {
        this.contextWindow.push({ text, hasImage, ts: ts || Date.now() });
        if (this.contextWindow.length > this.MAX_CONTEXT) {
            this.contextWindow.shift();
        }
    }

    protected formatContextXML(): string {
        if (this.contextWindow.length === 0) return '<context>\n  <empty>No recent messages</empty>\n</context>';

        const messages = this.contextWindow.map(msg => {
            const escapedText = escapeXML(msg.text);
            return `  <message ts="${msg.ts}">\n    <text>${escapedText}</text>\n    <has_image>${msg.hasImage}</has_image>\n  </message>`;
        }).join('\n');

        return `<context>\n${messages}\n</context>`;
    }

    // ─── LLM Calls ─────────────────────────────────────────────────────────

    protected async analyzeWithVision(
        rawMessage: any, text: string, imageBase64: string, ts: number,
        audit: Record<string, any>, addStep: (step: Record<string, any>) => void,
        replyContext?: ReplyContext | null,
    ): Promise<LLMResult | null> {
        const positionsXml = await aiParserService.buildPositions(this.name);
        const marketPricesXml = await marketService.getCommonMarketPricesXml();
        const context = this.formatContextXML();
        const replyXml = formatReplyContextXml(replyContext);
        const escapedText = escapeXML(text || '(no text, image only)');

        const userTextPrompt = `${positionsXml}\n\n${marketPricesXml}\n\n${context}\n\n${replyXml ? `${replyXml}\n\n` : ''}<current_message ts="${ts}">\n  <text>${escapedText}</text>\n  <image>attached (see image below)</image>\n</current_message>\n\n${MARKET_PRICE_RULES}\n\n${this.visionRules}\n\n${this.outputFormat}`;

        const userContent: any[] = [
            { type: 'text', text: userTextPrompt },
            {
                type: 'image_url',
                image_url: { url: `data:image/jpeg;base64,${imageBase64}` }
            }
        ];

        logger.info(`${this.logPrefix} Sending vision request to AIParserService`, { textLength: text.length });

        // TODO: 记录 LLM 请求和响应全过程，后续删除
        const llmStart = Date.now();
        let rawContent: string | null = null;
        let usage: any;
        let responseRaw: any;
        let firstLogId: number | undefined;
        let successAttempt = 0;
        let lastError: any = null;

        for (let attempt = 1; attempt <= this.LLM_MAX_RETRIES + 1; attempt++) {
            try {
                const aiResponse = await aiParserService.analyzeRaw({
                    systemPrompt: this.systemPrompt,
                    userContent: userContent,
                    originalMessage: rawMessage,
                    timeout: 60000
                });

                if (!aiResponse) throw new Error('AI analysis disabled or returned null');

                rawContent = aiResponse.content;
                if (firstLogId == null) firstLogId = aiResponse.logId;
                usage = aiResponse.usage;
                responseRaw = aiResponse.raw;
                successAttempt = attempt;
                break;
            } catch (error: any) {
                lastError = error;
                logger.warn(`${this.logPrefix} Vision LLM call attempt ${attempt}/${this.LLM_MAX_RETRIES + 1} failed`, formatError(error, {
                    httpStatus: error.response?.status
                }));
                if (attempt <= this.LLM_MAX_RETRIES) {
                    await this.sleep(this.LLM_RETRY_DELAY_MS);
                }
            }
        }

        if (!rawContent) {
            const error = lastError || new Error('LLM call failed without detailed error');
            const llmMs = Date.now() - llmStart;
            addStep({
                name: 'llm_call',
                mode: 'vision',
                status: 'error',
                durationMs: llmMs,
                retries: this.LLM_MAX_RETRIES,
                error: error.message,
                httpStatus: error.response?.status,
                responseData: error.response?.data,
                prompt: { system: this.systemPrompt, userText: userTextPrompt.substring(0, 500) + '...(truncated)', hasImage: true },
            });
            audit.outcome = 'llm_call_error';
            throw error; // re-throw to be caught by parse()
        }

        const llmMs = Date.now() - llmStart;
        let result = parseResponseContent(rawContent, usage, this.logPrefix);
        if (!result) {
            result = await this.repairJsonResponse(rawMessage, userContent, 'vision', addStep, firstLogId);
        }
        addStep({
            name: 'llm_call',
            mode: 'vision',
            status: result ? 'success' : 'parse_failed',
            durationMs: llmMs,
            prompt: {
                system: this.systemPrompt,
                userText: userTextPrompt,
                hasImage: true,
                imageBase64Length: imageBase64.length,
            },
            llmRawResponse: rawContent,
            llmParsedResult: result,
            usage: usage || null,
            responseId: responseRaw?.id,
            attempt: successAttempt,
        });

        // 汇总 token usage 到审计顶层
        if (usage) {
            audit.tokenUsage = {
                promptTokens: usage.prompt_tokens,
                completionTokens: usage.completion_tokens,
                totalTokens: usage.total_tokens,
            };
        }

        return result;
    }

    protected async analyzeTextOnly(
        rawMessage: any, text: string, ts: number,
        audit: Record<string, any>, addStep: (step: Record<string, any>) => void,
        replyContext?: ReplyContext | null,
    ): Promise<LLMResult | null> {
        const positionsXml = await aiParserService.buildPositions(this.name);
        const marketPricesXml = await marketService.getCommonMarketPricesXml();
        const context = this.formatContextXML();
        const replyXml = formatReplyContextXml(replyContext);
        const escapedText = escapeXML(text);

        const userPrompt = `${positionsXml}\n\n${marketPricesXml}\n\n${context}\n\n${replyXml ? `${replyXml}\n\n` : ''}<current_message ts="${ts}">\n  <text>${escapedText}</text>\n</current_message>\n\n${MARKET_PRICE_RULES}\n\n${this.textRules}\n\n${this.outputFormat}`;

        logger.info(`${this.logPrefix} Sending text-only request to AIParserService`, { textLength: text.length });

        // TODO: 记录 LLM 请求和响应全过程，后续删除
        const llmStart = Date.now();
        let rawContent: string | null = null;
        let usage: any;
        let responseRaw: any;
        let firstLogId: number | undefined;
        let successAttempt = 0;
        let lastError: any = null;

        for (let attempt = 1; attempt <= this.LLM_MAX_RETRIES + 1; attempt++) {
            try {
                const aiResponse = await aiParserService.analyzeRaw({
                    systemPrompt: this.systemPrompt,
                    userContent: userPrompt,
                    originalMessage: rawMessage,
                    timeout: 60000
                });

                if (!aiResponse) throw new Error('AI analysis disabled or returned null');

                rawContent = aiResponse.content;
                if (firstLogId == null) firstLogId = aiResponse.logId;
                usage = aiResponse.usage;
                responseRaw = aiResponse.raw;
                successAttempt = attempt;
                break;
            } catch (error: any) {
                lastError = error;
                logger.warn(`${this.logPrefix} Text-only LLM call attempt ${attempt}/${this.LLM_MAX_RETRIES + 1} failed`, formatError(error, {
                    httpStatus: error.response?.status
                }));
                if (attempt <= this.LLM_MAX_RETRIES) {
                    await this.sleep(this.LLM_RETRY_DELAY_MS);
                }
            }
        }

        if (!rawContent) {
            const error = lastError || new Error('LLM call failed without detailed error');
            const llmMs = Date.now() - llmStart;
            addStep({
                name: 'llm_call',
                mode: 'text_only',
                status: 'error',
                durationMs: llmMs,
                retries: this.LLM_MAX_RETRIES,
                error: error.message,
                httpStatus: error.response?.status,
                responseData: error.response?.data,
                prompt: { system: this.systemPrompt, userText: userPrompt, hasImage: false },
            });
            audit.outcome = 'llm_call_error';
            throw error; // re-throw to be caught by parse()
        }

        const llmMs = Date.now() - llmStart;
        let result = parseResponseContent(rawContent, usage, this.logPrefix);
        if (!result) {
            result = await this.repairJsonResponse(rawMessage, userPrompt, 'text', addStep, firstLogId);
        }

        addStep({
            name: 'llm_call',
            mode: 'text_only',
            status: result ? 'success' : 'parse_failed',
            durationMs: llmMs,
            prompt: {
                system: this.systemPrompt,
                userText: userPrompt,
                hasImage: false,
            },
            llmRawResponse: rawContent,
            llmParsedResult: result,
            usage: usage || null,
            responseId: responseRaw?.id,
            attempt: successAttempt,
        });

        // 汇总 token usage 到审计顶层
        if (usage) {
            audit.tokenUsage = {
                promptTokens: usage.prompt_tokens,
                completionTokens: usage.completion_tokens,
                totalTokens: usage.total_tokens,
            };
        }

        return result;
    }

    /**
     * One-shot JSON repair retry. Called only when the first response cannot
     * be parsed even after extracting the first balanced object. The provider
     * occasionally appends `<function...` tool-call leftovers; a stricter
     * instruction usually fixes it. The failed call is marked in ai_logs so
     * dropped messages are observable instead of silently succeeding.
     */
    private async repairJsonResponse(
        rawMessage: any,
        userContent: any,
        mode: 'vision' | 'text',
        addStep: (step: Record<string, any>) => void,
        failedLogId?: number,
    ): Promise<LLMResult | null> {
        if (failedLogId != null) {
            try {
                await AILog.update(
                    { status: 'parse_failed', error: 'LLM returned invalid JSON (repair retry attempted)' },
                    { where: { id: failedLogId } },
                );
            } catch (error: any) {
                logger.warn(`${this.logPrefix} Failed to mark ai_log as parse_failed`, formatError(error));
            }
        }

        const instruction = 'IMPORTANT: your previous reply was not valid JSON. Return exactly one JSON object and nothing else. No markdown, no code block, no function calls, no trailing text.';
        const hinted = Array.isArray(userContent)
            ? [...userContent, { type: 'text', text: instruction }]
            : `${userContent}\n\n${instruction}`;

        logger.warn(`${this.logPrefix} LLM JSON parse failed; retrying once with JSON-only instruction`, { mode });

        try {
            const aiResponse = await aiParserService.analyzeRaw({
                systemPrompt: `${this.systemPrompt} You must respond with exactly one JSON object and no other text.`,
                userContent: hinted,
                originalMessage: rawMessage,
                timeout: 60000,
            });
            if (!aiResponse) {
                addStep({ name: 'llm_json_repair', mode, status: 'empty_response' });
                return null;
            }

            const result = parseResponseContent(aiResponse.content, aiResponse.usage, this.logPrefix);
            if (!result && aiResponse.logId != null) {
                try {
                    await AILog.update(
                        { status: 'parse_failed', error: 'LLM returned invalid JSON after repair retry' },
                        { where: { id: aiResponse.logId } },
                    );
                } catch (logError: any) {
                    logger.warn(`${this.logPrefix} Failed to mark repair ai_log as parse_failed`, formatError(logError));
                }
            }
            addStep({
                name: 'llm_json_repair',
                mode,
                status: result ? 'success' : 'failed',
                rawResponse: String(aiResponse.content || '').slice(0, 500),
            });
            return result;
        } catch (error: any) {
            addStep({ name: 'llm_json_repair', mode, status: 'error', error: error.message });
            logger.warn(`${this.logPrefix} JSON repair retry failed`, formatError(error));
            return null;
        }
    }



    // ─── Image Download ─────────────────────────────────────────────────────

    /**
     * Download image from URL and return as base64 string.
     * Supports proxy configuration and retries up to 3 times.
     */
    protected async downloadImageAsBase64(url: string): Promise<string | null> {
        const normalizedUrl = String(url || '').trim();
        if (!normalizedUrl) {
            return null;
        }

        // SSRF protection: reject unsafe/inner-network URLs before any request is made.
        try {
            await assertSafeFetchUrl(normalizedUrl);
        } catch (error: any) {
            logger.warn(`${this.logPrefix} Image URL rejected by SSRF protection`, formatError(error));
            return null;
        }

        const urlHash = crypto.createHash('sha256').update(normalizedUrl).digest('hex');
        try {
            const cache = await ImageDownloadCache.findOne({ where: { urlHash } });
            if (cache?.imageBase64) {
                await cache.update({
                    hitCount: (cache.hitCount || 0) + 1,
                    lastAccessedAt: new Date()
                });
                logger.info(`${this.logPrefix} Image cache hit`, { urlHash });
                return cache.imageBase64;
            }
        } catch (error: any) {
            logger.warn(`${this.logPrefix} Failed to read image cache`, formatError(error));
        }

        const proxyUrl =
            process.env.ALL_PROXY ||
            process.env.HTTPS_PROXY ||
            process.env.HTTP_PROXY ||
            '';

        for (let attempt = 1; attempt <= this.IMAGE_MAX_RETRIES; attempt++) {
            try {
                logger.info(`${this.logPrefix} Downloading image (attempt ${attempt}/${this.IMAGE_MAX_RETRIES})`, { url: normalizedUrl.substring(0, 80) + '...' });

                const axiosConfig: any = {
                    url: normalizedUrl,
                    method: 'GET',
                    responseType: 'arraybuffer',
                    timeout: 30000,
                    // Protect against unbounded downloads (10 MB hard limit).
                    maxContentLength: 10 * 1024 * 1024,
                    maxBodyLength: 10 * 1024 * 1024,
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (compatible; CopyTrader/1.0)'
                    }
                };

                // Configure proxy if specified
                if (proxyUrl) {
                    const agent = new HttpsProxyAgent(proxyUrl);
                    axiosConfig.httpsAgent = agent;
                    axiosConfig.httpAgent = agent;
                }

                const response = await axios(axiosConfig);
                const buffer = Buffer.from(response.data);
                if (buffer.length > 10 * 1024 * 1024) {
                    throw new Error(`Image download exceeds maximum allowed size (${buffer.length} bytes)`);
                }
                const base64 = buffer.toString('base64');
                const mimeTypeHeader = response.headers?.['content-type'];
                const mimeType = typeof mimeTypeHeader === 'string' ? mimeTypeHeader.split(';')[0] : null;
                if (mimeType && !mimeType.startsWith('image/')) {
                    throw new Error(`Refused non-image response content-type: ${mimeType}`);
                }

                logger.info(`${this.logPrefix} Image downloaded successfully`, { sizeBytes: buffer.length });
                try {
                    await ImageDownloadCache.upsert({
                        url: normalizedUrl,
                        urlHash,
                        imageBase64: base64,
                        mimeType,
                        sizeBytes: buffer.length,
                        hitCount: 0,
                        lastAccessedAt: new Date()
                    });
                } catch (cacheError: any) {
                    logger.warn(`${this.logPrefix} Failed to write image cache`, formatError(cacheError));
                }
                return base64;

            } catch (error: any) {
                logger.warn(`${this.logPrefix} Image download attempt ${attempt} failed`, formatError(error));
                if (attempt < this.IMAGE_MAX_RETRIES) {
                    await this.sleep(this.IMAGE_RETRY_DELAYS_MS[attempt - 1]);
                }
            }
        }

        logger.error(`${this.logPrefix} All image download attempts failed`, { url: normalizedUrl.substring(0, 80) + '...' });
        return null;
    }

    // ─── Helpers ────────────────────────────────────────────────────────────

    // ─── Half-R / deterministic channel rules ───────────────────────────────

    protected resolveMessageTs(message: any): number {
        const raw = (message as any)?.ts ?? (message as any)?.timestamp;
        const numeric = typeof raw === 'number' ? raw : Number(new Date(raw));
        return Number.isFinite(numeric) && numeric > 0 ? numeric : Date.now();
    }

    /**
     * 风险便签（0.5R / low risk ...）的归属目标：
     * 1) 明确回复的开仓信号（reply context，不受时间窗口限制）；
     * 2) 120 秒内最近的一条开仓信号；
     * 否则返回 null，由调用方暂存给下一条开仓信号。
     */
    protected resolveRiskNoteTarget(
        replyContext: ReplyContext | null,
        messageTs: number,
    ): {
        symbol: string;
        side?: 'buy' | 'sell';
        replyStrategyId?: number | null;
        replyOrderId?: number | null;
        replyOrderStatus?: string | null;
    } | null {
        const origin = replyContext?.origin;
        if (origin?.symbol) {
            const originSide = origin.side === 'buy' || origin.side === 'sell' ? origin.side : undefined;
            return {
                symbol: origin.symbol,
                side: originSide,
                replyStrategyId: origin.strategyId,
                replyOrderId: origin.orderId,
                replyOrderStatus: origin.lifecycleStatus,
            };
        }

        const last = this.lastOpenSignal;
        if (!last) return null;
        if (Math.abs(messageTs - last.ts) > RISK_NOTE_WINDOW_MS) return null;
        return {
            symbol: last.symbol,
            side: last.side,
            replyStrategyId: null,
            replyOrderId: null,
            replyOrderStatus: null,
        };
    }

    /**
     * LLM 输出之后的确定性覆盖（raizexbt 频道专有语义）。
     * 只调整/补全 LLM 结果，不改变其他解析器路径。
     */
    protected applyDeterministicOverrides(
        result: LLMResult,
        params: {
            englishText: string;
            riskNote: StandaloneRiskNote | null;
            hasImage: boolean;
            replyContext: ReplyContext | null;
            messageTs: number;
            addStep: (step: Record<string, any>) => void;
        },
    ): LLMResult | null {
        const { englishText, riskNote, hasImage, replyContext, messageTs, addStep } = params;
        let next: LLMResult = { ...result };

        // (a) 风险便签 + 图表：以该风险倍数开仓（如 "0.3R" + 完整图表）。
        if (riskNote && hasImage && next.action === 'open') {
            next.riskMultiplier = riskNote.multiplier;
            next.riskMultiplierSource = 'deterministic';
            addStep({
                name: 'deterministic_override',
                rule: 'risk_note_with_chart',
                riskMultiplier: riskNote.multiplier,
            });
        }

        // (b) 待配对的半 R 便签 → 应用到本条开仓信号。
        if (!riskNote && next.action === 'open' && this.pendingRiskNote) {
            const age = Math.abs(messageTs - this.pendingRiskNote.ts);
            if (age <= RISK_NOTE_WINDOW_MS) {
                next.riskMultiplier = this.pendingRiskNote.multiplier;
                next.riskMultiplierSource = 'deterministic';
                addStep({
                    name: 'deterministic_override',
                    rule: 'pending_half_r_applied',
                    riskMultiplier: this.pendingRiskNote.multiplier,
                    sourceMessageId: this.pendingRiskNote.sourceMessageId ?? null,
                });
            } else {
                addStep({
                    name: 'risk_note',
                    status: 'expired',
                    ageMs: age,
                });
            }
            this.pendingRiskNote = null;
        }

        // (c) 取消挂单 / 剪切入场（仅在明确回复某条开仓信号时生效）。
        if (isCancelEntryIntent(englishText) && replyContext?.origin?.symbol) {
            const origin = replyContext.origin;
            const originSymbol = String(origin.symbol);
            const lifecycle = String(origin.lifecycleStatus || '').toUpperCase();
            const isPendingEntry = lifecycle === 'INIT' || lifecycle === 'PENDING';
            if (isCuttingEntryIntent(englishText) && !isPendingEntry) {
                // 已成交：平掉持仓；未成交时由执行层自动撤单。
                next = {
                    ...next,
                    action: 'close',
                    symbol: originSymbol,
                    closePercentage: 100,
                    stopLoss: null,
                    closePrice: null,
                };
                addStep({ name: 'deterministic_override', rule: 'cutting_entry_close', symbol: origin.symbol });
            } else {
                next = { ...next, action: 'cancel', symbol: originSymbol };
                addStep({ name: 'deterministic_override', rule: 'cancel_pending_entry', symbol: origin.symbol });
            }
        }

        // (d) 期望性措辞（"full tp soon" / "stops alr flat"）不是指令。
        if (isFullCloseExpectation(englishText) && (next.action === 'close' || next.action === 'update')) {
            next = { ...next, action: 'ignore', closePercentage: null, closePrice: null, stopLoss: null, targets: [] };
            addStep({ name: 'deterministic_override', rule: 'full_close_expectation_ignored' });
        }

        // (e) 1R 管理计划：到 1R 平 50% 并移保本（执行层加挂 reduce-only 限价止盈单）。
        if (isOneRManagementPlan(englishText) && next.action !== 'cancel') {
            next = {
                ...next,
                action: 'update',
                stopLoss: null,
                planRMultiple: 1,
                planClosePercentage: 50,
            };
            addStep({ name: 'deterministic_override', rule: 'one_r_management_plan' });
        }

        // (f) 条件式撤单不是当期指令：等条件成立后由后续消息驱动，解析器不提前撤。
        // 例："If we tap 59.7k first then remove limit"（2026-12-02 12:53 事故）。
        if (next.action === 'cancel' && isConditionalCancelIntent(englishText)) {
            next = {
                ...next,
                action: 'ignore',
                side: undefined,
                closePercentage: null,
                closePrice: null,
                stopLoss: null,
                targets: [],
            };
            addStep({ name: 'deterministic_override', rule: 'conditional_cancel_ignored' });
        }

        return next;
    }

    protected normalizeLLMResultBeforeConvert(result: LLMResult, _rawMessage: any): LLMResult | null {
        return result;
    }

    protected cleanupMap(map: Map<string, number>): void {
        if (map.size > 1000) {
            const now = Date.now();
            for (const [k, v] of map.entries()) {
                if (now - v > this.DEDUP_WINDOW_MS) map.delete(k);
            }
        }
    }

    protected sleep(ms: number): Promise<void> {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    // ─── TODO: Debug JSONL Logging (后续删除) ────────────────────────────────

    /**
     * TODO: 将每次解析的原始消息、提示词和 LLM 返回结果写入 JSONL 文件，方便排查。
     * 文件按日期分片: debug_logs/raizexbt/2026-04-11.jsonl
     * 每行一条 JSON 记录，包含 timestamp、type 和对应的数据。
     * 后续功能稳定后删除此方法及相关调用。
     */
    protected writeDebugLog(data: Record<string, any>): void {
        try {
            if (!fs.existsSync(this.DEBUG_LOG_DIR)) {
                fs.mkdirSync(this.DEBUG_LOG_DIR, { recursive: true });
            }

            const now = new Date();
            const dateStr = now.toISOString().slice(0, 10); // YYYY-MM-DD
            const filePath = path.join(this.DEBUG_LOG_DIR, `${dateStr}.jsonl`);

            const record = {
                timestamp: now.toISOString(),
                ...data,
            };

            fs.appendFileSync(filePath, JSON.stringify(record) + '\n', 'utf-8');
        } catch (err: any) {
            // Debug logging 不应影响主流程
            logger.warn(`${this.logPrefix} Failed to write debug log`, formatError(err));
        }
    }
}
