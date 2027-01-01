import { act, type ReactElement, type useEffect } from 'react';
import { Alert } from 'react-native';
import type { ReactTestInstance, ReactTestRenderer } from 'react-test-renderer';
import DAppConnectionsScreen from '../../app/dapp-connections';
import DAppConnectionStore, { type DAppConnectionRecord } from '../DAppConnectionStore';
import NativeBridge from '../NativeBridge';
import { i18n, t } from '../../i18n';
import { supportedLanguages } from '../../i18n/languages';

const { create } = jest.requireActual<{
  create: (element: ReactElement) => Promise<ReactTestRenderer>;
}>('@react-native/jest-preset/jest/renderer');

jest.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView' }));
jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));
jest.mock('expo-router', () => ({
  router: { back: jest.fn() },
  useNavigation: () => ({ setOptions: jest.fn() }),
  useFocusEffect: (callback: () => () => void) => {
    jest.requireActual<{ useEffect: typeof useEffect }>('react').useEffect(callback, [callback]);
  },
}));
jest.mock('../NativeBridge', () => ({ requestDAppDisconnect: jest.fn() }));
jest.mock('../Logger', () => ({ error: jest.fn(), warn: jest.fn(), debug: jest.fn() }));

const NOW = new Date(2027, 0, 2, 12).getTime();
const HOUR = 3_600_000;
const CHANNEL = '11111111-1111-4111-8111-111111111111';
const record = (name: string, more: Partial<DAppConnectionRecord> = {}): DAppConnectionRecord => ({
  channelId: CHANNEL,
  name,
  url: 'https://example.test',
  connectedAccount: `Q${'ab'.repeat(64)}`,
  connectedAt: NOW - 9 * HOUR,
  awaySince: null,
  disconnectedAt: null,
  explicitlyDisconnected: false,
  ...more,
});

describe('a dApp the wallet remembers', () => {
  let screen: ReactTestRenderer;
  const disconnect = jest.spyOn(NativeBridge, 'requestDAppDisconnect');
  const shown = () => JSON.stringify(screen.toJSON());
  const list = (
    active: DAppConnectionRecord[],
    remembered: DAppConnectionRecord[],
    recent: DAppConnectionRecord[] = [],
  ) => {
    jest.spyOn(DAppConnectionStore, 'getActive').mockResolvedValue(active);
    jest.spyOn(DAppConnectionStore, 'getRemembered').mockResolvedValue(remembered);
    jest.spyOn(DAppConnectionStore, 'getRecent').mockResolvedValue(recent);
  };
  const press = async (label: string) => {
    const pressed = screen.root.findAll(
      (node: ReactTestInstance) =>
        typeof node.props.onPress === 'function' &&
        node.findAll((child: ReactTestInstance) => child.props.children === label).length > 0,
    );
    const onPress: unknown = pressed[pressed.length - 1]?.props.onPress;
    if (typeof onPress !== 'function') throw new Error(`No button ${label}`);
    await act(async () => {
      Reflect.apply(onPress, undefined, []);
      await Promise.resolve();
    });
  };

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
    jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    disconnect.mockReset().mockResolvedValue({ success: true });
  });
  afterEach(async () => {
    await act<undefined>(() => { screen.unmount(); });
    await i18n.changeLanguage('en');
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it.each(supportedLanguages)('has a group of its own in %s', async (language) => {
    await i18n.changeLanguage(language);
    list(
      [record('Here')],
      [record('Away', { awaySince: NOW - 3 * HOUR })],
      [record('Over', { disconnectedAt: NOW - 5 * HOUR })],
    );
    screen = await create(<DAppConnectionsScreen />);

    const at = [t('dapps.active'), 'Here', t('dapps.remembered'), 'Away', t('dapps.recent'), 'Over']
      .map((text) => shown().indexOf(`"${text}"`));
    expect(at).not.toContain(-1);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(shown()).toContain(t('dapps.rememberedHint'));
    expect(shown()).toContain(t('dapps.lastHere', { time: t('dapps.hoursAgo', { count: 3 }) }));
    expect(shown()).toContain(t('dapps.disconnected', { time: t('dapps.hoursAgo', { count: 5 }) }));
  });

  it('has no group and no hint while none is away', async () => {
    list([record('Here')], []);
    screen = await create(<DAppConnectionsScreen />);
    expect(shown()).not.toContain(t('dapps.remembered'));
    expect(shown()).not.toContain(t('dapps.rememberedHint'));
  });

  it('is no empty list when every dApp is away', async () => {
    list([], [record('Away', { awaySince: NOW - HOUR })]);
    screen = await create(<DAppConnectionsScreen />);
    expect(shown()).not.toContain(t('dapps.empty'));
    expect(shown()).toContain('Away');
  });

  it('is forgotten at once, and the list follows', async () => {
    list([], [record('Away', { awaySince: NOW - HOUR })]);
    screen = await create(<DAppConnectionsScreen />);
    list([], [], [record('Away', { disconnectedAt: NOW })]);

    await press(t('dapps.forget'));

    expect(Alert.alert).not.toHaveBeenCalled();
    expect(disconnect).toHaveBeenCalledWith(CHANNEL);
    expect(shown()).toContain(t('dapps.disconnected', { time: t('dapps.justNow') }));
  });

  it('says so when it could not be ended', async () => {
    disconnect.mockResolvedValue({ success: false });
    list([], [record('Away', { awaySince: NOW - HOUR })]);
    screen = await create(<DAppConnectionsScreen />);

    await press(t('dapps.forget'));

    expect(Alert.alert).toHaveBeenCalledWith(t('common.error'), t('dapps.disconnectFailed'));
  });

  it('asks first for a dApp that is here', async () => {
    list([record('Here')], []);
    screen = await create(<DAppConnectionsScreen />);

    await press(t('common.disconnect'));

    expect(Alert.alert).toHaveBeenCalledTimes(1);
    expect(disconnect).not.toHaveBeenCalled();
  });

  it('shows since when a dApp is connected, also when its page has just left', async () => {
    list([record('Here', { awaySince: NOW - 30_000 })], []);
    screen = await create(<DAppConnectionsScreen />);
    expect(shown()).toContain(t('dapps.connected', { time: t('dapps.hoursAgo', { count: 9 }) }));
  });

  it('moves between the groups while the screen is open', async () => {
    list([record('Here')], []);
    screen = await create(<DAppConnectionsScreen />);
    list([], [record('Here', { awaySince: NOW })]);

    await act(async () => { await jest.advanceTimersByTimeAsync(30_000); });

    expect(shown()).toContain(t('dapps.remembered'));
  });
});
