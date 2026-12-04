import { StrategyPosition } from '../../src/models';
import { closeStrategyPositionsForCancelledOrder } from '../../src/services/StrategyPositionLifecycle';

jest.mock('../../src/models', () => ({
  StrategyPosition: {
    findAll: jest.fn(),
  },
}));

jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

function makePosition(overrides: Record<string, any> = {}) {
  return {
    id: 251,
    orderId: 290,
    symbol: 'BTC_USDT',
    status: 'OPEN',
    totalSize: '355',
    remainingSize: '355',
    closedAt: null,
    update: jest.fn(async function (this: any, patch: any) {
      Object.assign(this, patch);
      return this;
    }),
    ...overrides,
  };
}

describe('closeStrategyPositionsForCancelledOrder', () => {
  const mockedFindAll = StrategyPosition.findAll as jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('closes the OPEN position row of an entry that was cancelled before any fill', async () => {
    const position = makePosition();
    mockedFindAll.mockResolvedValue([position]);

    const changed = await closeStrategyPositionsForCancelledOrder(
      { id: 290, symbol: 'BTC_USDT', amount: '355', filledAmount: null },
      'exchange_order_cancelled',
    );

    expect(changed).toBe(1);
    expect(mockedFindAll).toHaveBeenCalledWith({ where: { orderId: 290 } });
    expect(position.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'CLOSED', remainingSize: '0', closedAt: expect.any(Date) }),
    );
  });

  it('keeps a partially filled entry open at the filled size instead of closing it', async () => {
    const position = makePosition();
    mockedFindAll.mockResolvedValue([position]);

    const changed = await closeStrategyPositionsForCancelledOrder(
      { id: 290, symbol: 'BTC_USDT', amount: '355', filledAmount: '100' },
      'exchange_order_cancelled',
    );

    expect(changed).toBe(1);
    expect(position.update).toHaveBeenCalledWith({ totalSize: '100', remainingSize: '100' });
    expect(position.status).toBe('OPEN');
  });

  it('is idempotent: already closed rows are skipped', async () => {
    const position = makePosition({ status: 'CLOSED' });
    mockedFindAll.mockResolvedValue([position]);

    const changed = await closeStrategyPositionsForCancelledOrder({ id: 290 }, 'repeat');

    expect(changed).toBe(0);
    expect(position.update).not.toHaveBeenCalled();
  });

  it('never throws when the position lookup fails', async () => {
    mockedFindAll.mockRejectedValue(new Error('db down'));

    await expect(
      closeStrategyPositionsForCancelledOrder({ id: 290 }, 'exchange_order_cancelled'),
    ).resolves.toBe(0);
  });
});
