import { RaizexbtParser } from '../../../src/services/parsers/RaizexbtParser';
import { LLMResult } from '../../../src/services/parsers/RaizexbtAiPrompts';

function cancelResult(overrides: Partial<LLMResult> = {}): LLMResult {
    return {
        action: 'cancel',
        symbol: 'BTC_USDT',
        closePercentage: null,
        closePrice: null,
        entryPrice: null,
        stopLoss: null,
        targets: [],
        confidence: 0.8,
        reasoning: 'LLM treated the conditional sentence as a cancel instruction',
        ...overrides,
    };
}

function runOverride(englishText: string, result: LLMResult, replyContext: any = null) {
    const parser: any = new RaizexbtParser();
    const steps: any[] = [];
    const out = parser.applyDeterministicOverrides(result, {
        englishText,
        riskNote: null,
        hasImage: false,
        replyContext,
        messageTs: Date.now(),
        addStep: (step: any) => steps.push(step),
    });
    return { out, steps };
}

describe('raizexbt 条件式撤单不能当场执行', () => {
    // 2026-12-02 12:53 事故：群主说 "如果先触及 5.97 万就撤掉限价单"，
    // 解析器没有判断条件，直接把 12:51 挂出的单子撤了。
    it('把 "If we tap 59.7k first then remove limit" 降级成 ignore', () => {
        const { out, steps } = runOverride(
            'If we tap 59.7k first then remove limit',
            cancelResult(),
        );

        expect(out?.action).toBe('ignore');
        expect(steps.some((step) => step.rule === 'conditional_cancel_ignored')).toBe(true);
    });

    it('中文条件句同样不撤单', () => {
        const { out } = runOverride('如果先触及 5.97 万美元，那就撤掉限价单。', cancelResult());
        expect(out?.action).toBe('ignore');
    });

    it('回复链上的条件式撤单也不撤单（确定性 override 分支）', () => {
        const { out } = runOverride(
            'If we tap 59.7k first then remove limit',
            cancelResult(),
            { origin: { symbol: 'BTC_USDT', lifecycleStatus: 'PENDING' } },
        );
        expect(out?.action).toBe('ignore');
    });

    it('明确的当期撤单仍然撤单', () => {
        const { out } = runOverride('remove limit', cancelResult());
        expect(out?.action).toBe('cancel');
    });

    it('"no limits for now, will enter manually" 仍然撤单', () => {
        const { out } = runOverride('not limits will enter manually and update', cancelResult({
            symbol: 'ETH_USDT',
        }));
        expect(out?.action).toBe('cancel');
    });
});
