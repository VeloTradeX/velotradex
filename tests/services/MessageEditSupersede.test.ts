import { waitForEditedVersion } from '../../src/services/MessageEditSupersede';

jest.mock('../../src/models', () => ({
  Strategy: {
    findByPk: jest.fn(async () => null),
    findAll: jest.fn(async () => []),
    findOne: jest.fn(async () => null),
  },
}));

describe('waitForEditedVersion', () => {
  it('发现同一 messageId 的补图版本已执行时放弃本条', async () => {
    let calls = 0;
    const superseded = await waitForEditedVersion({
      messageId: '1579684927421681817',
      strategyId: 581,
      symbol: 'BTC_USDT',
      side: 'buy',
      graceMs: 200,
      pollMs: 5,
      findReplacement: async () => ++calls >= 2,
    });

    expect(superseded).toBe(true);
    expect(calls).toBe(2);
  });

  it('等待窗口内没有补图版本时返回 false', async () => {
    const superseded = await waitForEditedVersion({
      messageId: '1579684927421681817',
      strategyId: 581,
      symbol: 'BTC_USDT',
      side: 'buy',
      graceMs: 40,
      pollMs: 10,
      findReplacement: async () => false,
    });

    expect(superseded).toBe(false);
  });

  it('没有 messageId 时立即返回 false', async () => {
    const superseded = await waitForEditedVersion({
      messageId: '',
      strategyId: 1,
      symbol: 'BTC_USDT',
      side: 'buy',
      graceMs: 1000,
      findReplacement: async () => true,
    });

    expect(superseded).toBe(false);
  });

  it('graceMs=0 时不等待', async () => {
    const superseded = await waitForEditedVersion({
      messageId: '1',
      strategyId: 1,
      symbol: 'BTC_USDT',
      side: 'buy',
      graceMs: 0,
      findReplacement: async () => true,
    });

    expect(superseded).toBe(false);
  });

  it('查询异常不会中断执行（继续等满窗口）', async () => {
    const superseded = await waitForEditedVersion({
      messageId: '1',
      strategyId: 1,
      symbol: 'BTC_USDT',
      side: 'buy',
      graceMs: 30,
      pollMs: 10,
      findReplacement: async () => { throw new Error('db down'); },
    });

    expect(superseded).toBe(false);
  });
});
