import { Op } from 'sequelize';
import { IdempotencyKey } from '../../src/models';
import { IdempotencyService } from '../../src/services/IdempotencyService';

jest.mock('../../src/models', () => ({
  IdempotencyKey: {
    findOne: jest.fn(),
    create: jest.fn(),
    destroy: jest.fn(),
  },
}));

jest.mock('../../src/services/AuditService', () => ({
  __esModule: true,
  default: {
    log: jest.fn(),
  },
}));

jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
  },
}));

describe('IdempotencyService', () => {
  const mockedIdempotencyKey = IdempotencyKey as jest.Mocked<typeof IdempotencyKey>;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useRealTimers();
  });

  it('only treats keys within the 1-minute TTL window as duplicates', async () => {
    mockedIdempotencyKey.findOne.mockResolvedValue({ id: 1 } as any);
    const service = new IdempotencyService();

    const result = await service.checkMessage('channel-1', 'same content');

    expect(result).toEqual({ isDuplicate: true, existingKeyId: 1 });
    expect(mockedIdempotencyKey.findOne).toHaveBeenCalledWith({
      where: {
        channelId: 'channel-1',
        contentHash: expect.any(String),
        firstSeenAt: {
          [Op.gte]: expect.any(Date),
        },
      },
    });
  });

  it('includes the attachment list in the hash so an image edit is not treated as a duplicate', async () => {
    mockedIdempotencyKey.findOne.mockResolvedValue(null);
    const service = new IdempotencyService();

    // Discord 允许“先发文字、再编辑补图”：正文相同，但补图后语义完全不同。
    await service.checkMessage('channel-1', '$BTC \nlimits', []);
    await service.checkMessage('channel-1', '$BTC \nlimits', [
      { id: '1577547600549249115', url: 'https://cdn.discordapp.com/attachments/1/a.jpg?ex=1' },
    ]);

    const hashes = mockedIdempotencyKey.findOne.mock.calls.map(
      (call) => (call[0] as any).where.contentHash
    );
    expect(hashes).toHaveLength(2);
    expect(hashes[0]).not.toBe(hashes[1]);
  });

  it('treats the same attachment as identical even when the CDN signature query changes', async () => {
    mockedIdempotencyKey.findOne.mockResolvedValue(null);
    const service = new IdempotencyService();

    await service.checkMessage('channel-1', '$BTC limits', [
      { id: '1577547600549249115', url: 'https://cdn.discordapp.com/attachments/1/a.jpg?ex=aaa' },
    ]);
    await service.checkMessage('channel-1', '$BTC limits', [
      { id: '1577547600549249115', url: 'https://cdn.discordapp.com/attachments/1/a.jpg?ex=bbb' },
    ]);

    const hashes = mockedIdempotencyKey.findOne.mock.calls.map(
      (call) => (call[0] as any).where.contentHash
    );
    expect(hashes[0]).toBe(hashes[1]);
  });

  it('hashes the attachment set order-independently', async () => {
    mockedIdempotencyKey.findOne.mockResolvedValue(null);
    const service = new IdempotencyService();
    const a = { id: '100' };
    const b = { id: '200' };

    await service.checkMessage('channel-1', 'same', [a, b]);
    await service.checkMessage('channel-1', 'same', [b, a]);

    const hashes = mockedIdempotencyKey.findOne.mock.calls.map(
      (call) => (call[0] as any).where.contentHash
    );
    expect(hashes[0]).toBe(hashes[1]);
  });

  it('keeps the content-only hash stable for messages without attachments', async () => {
    mockedIdempotencyKey.findOne.mockResolvedValue(null);
    const service = new IdempotencyService();

    await service.checkMessage('channel-1', 'Longed $BTC');
    await service.checkMessage('channel-1', 'Longed $BTC', []);

    const hashes = mockedIdempotencyKey.findOne.mock.calls.map(
      (call) => (call[0] as any).where.contentHash
    );
    expect(hashes[0]).toBe(hashes[1]);
  });

  it('uses the same hash for checkMessage and writeKey (read/write symmetry)', async () => {
    mockedIdempotencyKey.findOne.mockResolvedValue(null);
    mockedIdempotencyKey.create.mockResolvedValue({} as any);
    const service = new IdempotencyService();
    const attachments = [{ id: '42', url: 'https://cdn.discordapp.com/attachments/1/a.jpg?ex=1' }];

    await service.checkMessage('channel-1', '$BTC limits', attachments);
    await service.writeKey('channel-1', '$BTC limits', 1, 2, attachments);

    const readHash = (mockedIdempotencyKey.findOne.mock.calls[0][0] as any).where.contentHash;
    const writeHash = (mockedIdempotencyKey.create.mock.calls[0][0] as any).contentHash;
    expect(writeHash).toBe(readHash);
  });

  it('cleans up keys older than 1 minute', async () => {
    mockedIdempotencyKey.destroy.mockResolvedValue(2 as any);
    const service = new IdempotencyService();

    const deleted = await service.cleanupExpiredKeys();

    expect(deleted).toBe(2);
    expect(mockedIdempotencyKey.destroy).toHaveBeenCalledWith({
      where: {
        firstSeenAt: {
          [Op.lt]: expect.any(Date),
        },
      },
    });
  });

  it('starts an internal cleanup loop instead of relying on an external script', async () => {
    jest.useFakeTimers();
    mockedIdempotencyKey.destroy.mockResolvedValue(0 as any);
    const service = new IdempotencyService();

    service.start();
    await Promise.resolve();
    await jest.advanceTimersByTimeAsync(30_000);

    expect(mockedIdempotencyKey.destroy).toHaveBeenCalledTimes(2);

    service.stop();
  });
});
