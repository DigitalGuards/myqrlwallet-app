const mockAsyncData = new Map<string, string>();

jest.mock('@react-native-async-storage/async-storage', () => {
  const { runAsPromise } = jest.requireActual<typeof import('../runAsPromise')>('../runAsPromise');
  return {
    getItem: jest.fn((key: string) => runAsPromise(() => mockAsyncData.get(key) ?? null)),
    setItem: jest.fn((key: string, value: string) => runAsPromise(() => {
      mockAsyncData.set(key, value);
    })),
    removeItem: jest.fn((key: string) => runAsPromise(() => {
      mockAsyncData.delete(key);
    })),
  };
});
jest.mock('../Logger', () => ({
  __esModule: true,
  default: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import DAppConnectionStore, { parseDAppPairings } from '../DAppConnectionStore';
import AsyncStorage from '@react-native-async-storage/async-storage';

const mockGetItem = jest.mocked(AsyncStorage.getItem);
const QIP55_ADDRESS = `Q${'aB'.repeat(64)}`;
const LEGACY_Q40_ADDRESS = `Q${'12'.repeat(20)}`;

describe('DAppConnectionStore wallet boundary', () => {
  it('shares one AsyncStorage load across concurrent callers', async () => {
    let resolveLoad: ((value: string | null) => void) | undefined;
    mockGetItem.mockImplementationOnce(
      () => new Promise<string | null>((resolve) => {
        resolveLoad = resolve;
      }),
    );

    const first = DAppConnectionStore.load();
    const second = DAppConnectionStore.load();
    expect(mockGetItem).toHaveBeenCalledTimes(1);
    resolveLoad?.(null);
    await Promise.all([first, second]);
    expect(mockGetItem).toHaveBeenCalledWith('@dapp_connection_history_v3');
  });

  it('removes active dApp history when the wallet is cleared', async () => {
    await DAppConnectionStore.onConnected({
      channelId: '11111111-1111-4111-8111-111111111111',
      name: 'Old wallet dApp',
      url: 'https://example.test',
      connectedAccount: QIP55_ADDRESS,
      connectedAt: 1,
    });
    expect(await DAppConnectionStore.activeCount()).toBe(1);

    await DAppConnectionStore.clear();

    expect(await DAppConnectionStore.getAll()).toEqual([]);
    expect([...mockAsyncData.values()]).toContain('[]');
  });

  it('rejects a legacy Q+40 connected account before persistence', async () => {
    await expect(
      DAppConnectionStore.onConnected({
        channelId: '22222222-2222-4222-8222-222222222222',
        name: 'dApp',
        url: 'https://example.test',
        connectedAccount: LEGACY_Q40_ADDRESS,
        connectedAt: 2,
      })
    ).rejects.toThrow('Invalid dApp connected account');
  });

  it('round-trips the exact Q+128 connected account without truncation', async () => {
    await DAppConnectionStore.clear();
    mockAsyncData.set('@dapp_connection_history', 'preserved legacy history');
    const channelId = '22222222-2222-4222-8222-222222222223';
    await DAppConnectionStore.onConnected({
      channelId,
      name: 'QIP-55 dApp',
      url: 'https://example.test',
      connectedAccount: QIP55_ADDRESS,
      connectedAt: 2,
    });

    expect(await DAppConnectionStore.getAll()).toEqual([
      expect.objectContaining({ channelId, connectedAccount: QIP55_ADDRESS }),
    ]);
    expect(JSON.parse(mockAsyncData.get('@dapp_connection_history_v3') || '[]')).toEqual([
      expect.objectContaining({ connectedAccount: QIP55_ADDRESS }),
    ]);
    expect(mockAsyncData.get('@dapp_connection_history')).toBe('preserved legacy history');
    await DAppConnectionStore.clear();
    expect(mockAsyncData.has('@dapp_connection_history')).toBe(false);
  });

  it('does not downgrade an explicit disconnect with a late passive event', async () => {
    await DAppConnectionStore.clear();
    const channelId = '33333333-3333-4333-8333-333333333333';
    await DAppConnectionStore.onConnected({
      channelId,
      name: 'dApp',
      url: 'https://example.test',
      connectedAccount: `Q${'34'.repeat(64)}`,
      connectedAt: 3,
    });
    await DAppConnectionStore.onDisconnected(channelId, true);
    await DAppConnectionStore.onDisconnected(channelId, false);

    expect(await DAppConnectionStore.getAll()).toEqual([
      expect.objectContaining({ channelId, explicitlyDisconnected: true }),
    ]);
  });
});

describe('what the wallet page says about its pairings', () => {
  const KEY = '@dapp_connection_history_v3';
  const ONE = '44444444-4444-4444-8444-444444444441';
  const TWO = '44444444-4444-4444-8444-444444444442';
  const NOW = 1_800_000_000_000;
  const connect = (channelId: string) =>
    DAppConnectionStore.onConnected({
      channelId,
      name: 'dApp',
      url: 'https://example.test',
      connectedAccount: QIP55_ADDRESS,
      connectedAt: 1,
    });
  const ids = (records: { channelId: string }[]) => records.map((r) => r.channelId);
  const groups = async () => ({
    active: ids(await DAppConnectionStore.getActive()),
    remembered: ids(await DAppConnectionStore.getRemembered()),
    recent: ids(await DAppConnectionStore.getRecent()),
  });

  beforeEach(async () => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
    await DAppConnectionStore.clear();
  });
  afterEach(() => jest.restoreAllMocks());

  it('tells the dApps that are here from those that are away, seen last first', async () => {
    await connect(ONE);
    await connect(TWO);

    await DAppConnectionStore.onPairings([
      { channelId: ONE, awaySince: null },
      { channelId: TWO, awaySince: 50 },
    ]);
    expect(await groups()).toEqual({ active: [ONE], remembered: [TWO], recent: [] });

    await DAppConnectionStore.onPairings([
      { channelId: ONE, awaySince: 70 },
      { channelId: TWO, awaySince: 50 },
    ]);
    expect(await groups()).toEqual({ active: [], remembered: [ONE, TWO], recent: [] });

    await DAppConnectionStore.onPairings([
      { channelId: ONE, awaySince: 70 },
      { channelId: TWO, awaySince: null },
    ]);
    expect(await groups()).toEqual({ active: [TWO], remembered: [ONE], recent: [] });
  });

  it('counts a dApp as here until it has been away for 90 seconds', async () => {
    await connect(ONE);
    await DAppConnectionStore.onPairings([{ channelId: ONE, awaySince: NOW }]);

    jest.mocked(Date.now).mockReturnValue(NOW + 89_999);
    expect(await groups()).toEqual({ active: [ONE], remembered: [], recent: [] });
    jest.mocked(Date.now).mockReturnValue(NOW + 90_000);
    expect(await groups()).toEqual({ active: [], remembered: [ONE], recent: [] });
  });

  it('ends a connection the page no longer has, and keeps when one ended before', async () => {
    await connect(ONE);
    await connect(TWO);
    await DAppConnectionStore.onDisconnected(TWO, true);
    jest.mocked(Date.now).mockReturnValue(NOW + 5);

    await DAppConnectionStore.onPairings([]);

    expect(await DAppConnectionStore.getRecent()).toEqual([
      expect.objectContaining({
        channelId: TWO,
        disconnectedAt: NOW,
        explicitlyDisconnected: true,
      }),
      expect.objectContaining({
        channelId: ONE,
        disconnectedAt: NOW + 5,
        explicitlyDisconnected: false,
      }),
    ]);
  });

  it('brings a connection back that was taken for ended while the page still has it', async () => {
    await connect(ONE);
    await DAppConnectionStore.onDisconnected(ONE, true);

    await DAppConnectionStore.onPairings([{ channelId: ONE, awaySince: 50 }]);

    expect(await DAppConnectionStore.getRemembered()).toEqual([
      expect.objectContaining({ awaySince: 50, disconnectedAt: null, explicitlyDisconnected: false }),
    ]);
  });

  it('knows that a dApp is away when its connection is written down after the list', async () => {
    await DAppConnectionStore.onPairings([{ channelId: ONE, awaySince: 50 }]);
    expect(await DAppConnectionStore.getAll()).toEqual([]);

    await connect(ONE);
    await connect(TWO);

    expect(await groups()).toEqual({ active: [TWO], remembered: [ONE], recent: [] });
  });

  it('forgets the list with the wallet', async () => {
    await DAppConnectionStore.onPairings([{ channelId: ONE, awaySince: 50 }]);
    await DAppConnectionStore.clear();
    await connect(ONE);
    expect(await groups()).toEqual({ active: [ONE], remembered: [], recent: [] });
  });

  it('no longer remembers a dApp whose pairing has ended', async () => {
    await connect(ONE);
    await DAppConnectionStore.onPairings([{ channelId: ONE, awaySince: 50 }]);
    await DAppConnectionStore.onDisconnected(ONE, false);
    expect(await DAppConnectionStore.getRemembered()).toEqual([]);
    expect(await DAppConnectionStore.getRecent()).toEqual([
      expect.objectContaining({ channelId: ONE, disconnectedAt: NOW }),
    ]);
  });

  it('writes only when something changed', async () => {
    await connect(ONE);
    await DAppConnectionStore.onPairings([{ channelId: ONE, awaySince: 50 }]);
    const setItem = jest.mocked(AsyncStorage.setItem);
    setItem.mockClear();
    await DAppConnectionStore.onPairings([{ channelId: ONE, awaySince: 50 }]);
    expect(setItem).not.toHaveBeenCalled();
    await DAppConnectionStore.onPairings([{ channelId: ONE, awaySince: null }]);
    expect(setItem).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['kept', 50, 50],
    ['missing, as before this version', undefined, null],
    ['broken', 'yesterday', null],
  ])('reads the stored time of a dApp that is away: %s', async (_what, stored, read) => {
    await connect(ONE);
    const [record] = await DAppConnectionStore.getAll();
    mockAsyncData.set(KEY, JSON.stringify([{ ...record, awaySince: stored }]));

    let reloaded: typeof DAppConnectionStore | undefined;
    jest.isolateModules(() => {
      reloaded = jest.requireActual<typeof import('../DAppConnectionStore')>(
        '../DAppConnectionStore',
      ).default;
    });

    expect((await reloaded?.getAll())?.map((r) => r.awaySince)).toEqual([read]);
  });

  it('accepts a complete list and refuses one with anything wrong in it', () => {
    const good = [
      { channelId: ONE, awaySince: null, more: 'is left out' },
      { channelId: TWO, awaySince: 50 },
    ];
    expect(parseDAppPairings(good)).toEqual([
      { channelId: ONE, awaySince: null },
      { channelId: TWO, awaySince: 50 },
    ]);
    expect(parseDAppPairings([])).toEqual([]);
    for (const bad of [
      undefined,
      {},
      [...good, null],
      [...good, { channelId: 'not a channel', awaySince: null }],
      [...good, { channelId: ONE }],
      [...good, { channelId: ONE, awaySince: -1 }],
      [...good, { channelId: ONE, awaySince: 1.5 }],
      [...good, { channelId: ONE, awaySince: '50' }],
      Array.from({ length: 301 }, () => ({ channelId: ONE, awaySince: null })),
    ]) {
      expect(parseDAppPairings(bad)).toBeNull();
    }
  });
});
