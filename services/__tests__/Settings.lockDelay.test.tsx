import React, { act } from 'react';
import type { ReactTestInstance, ReactTestRenderer } from 'react-test-renderer';
import { AppState } from 'react-native';
import { setApprovalPinRequired } from '../ApprovalPin';
import SettingsScreen from '../../app/settings';
import BiometricService from '../BiometricService';
import { isRecord } from '../guards';
import { i18n } from '../../i18n';
import { getLockDelayChoice, resetLockDelayForTests } from '../LockDelay';

function isCallback(value: unknown): value is () => unknown {
  return typeof value === 'function';
}


const { create } = jest.requireActual<{
  create: (element: React.ReactElement) => Promise<ReactTestRenderer>;
}>('@react-native/jest-preset/jest/renderer');

jest.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView' }));
jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(() => Promise.resolve()) }));
jest.mock('expo-constants', () => ({ expoConfig: { version: '1.5.3' } }));
jest.mock('expo-router', () => ({
  router: { back: jest.fn(), push: jest.fn() },
  useNavigation: () => ({ setOptions: jest.fn() }),
  useFocusEffect: jest.fn(),
}));
jest.mock('../../components/ChangePinOverlay', () => ({ ChangePinOverlay: 'ChangePinOverlay' }));
jest.mock('../../components/PinEntryModal', () => ({ PinEntryModal: 'PinEntryModal' }));
jest.mock('expo-local-authentication', () => ({
  SecurityLevel: { NONE: 0 },
  getEnrolledLevelAsync: jest.fn(() => Promise.resolve(3)),
  authenticateAsync: jest.fn(() => Promise.resolve({ success: true })),
}));
jest.mock('../WebViewService', () => ({ getUserPreferences: jest.fn(() => Promise.resolve({})) }));
jest.mock('../SeedStorageService', () => ({
  hasWallet: jest.fn(() => Promise.resolve(true)),
  requiresWalletRemovalAuthentication: jest.fn(() => Promise.resolve(true)),
  getWalletGeneration: jest.fn(() => 0),
  isWalletGenerationCurrent: jest.fn(() => true),
}));
jest.mock('../ScreenSecurityService', () => ({ isEnabled: jest.fn(() => Promise.resolve(false)) }));
jest.mock('../DAppConnectionStore', () => ({ activeCount: jest.fn(() => Promise.resolve(0)) }));
jest.mock('../Logger', () => ({ error: jest.fn(), warn: jest.fn() }));
jest.mock('../NativeBridge', () => ({
  captureSecurityContext: jest.fn(() => ({ authorizationGeneration: 0 })),
  isSecurityContextCurrent: jest.fn(() => true),
  onAuthorizationInvalidated: jest.fn(() => () => undefined),
  invalidateAuthorization: jest.fn(),
}));

describe('Settings lock row', () => {
  let screen: ReactTestRenderer;

  beforeEach(async () => {
    resetLockDelayForTests();
    await setApprovalPinRequired(false);
    jest.clearAllMocks();
    AppState.currentState = 'active';
    jest.spyOn(BiometricService, 'isDeviceLoginReady').mockResolvedValue(false);
    await i18n.changeLanguage('en');
    await act(async () => {
      screen = await create(<SettingsScreen />);
    });
  });

  afterEach(async () => {
    await act<undefined>(() => {
      screen.unmount();
    });
    await i18n.changeLanguage('en');
  });

  const textOf = (node: ReactTestInstance): string =>
    node.children.map(child => (typeof child === 'string' ? child : textOf(child))).join('');
  const row = () => {
    const found = screen.root.findAllByProps({ title: 'Lock the app' })[0];
    if (!found) throw new Error('Missing lock row');
    return found;
  };
  const names = ['Right away', 'After 1 minute', 'After 5 minutes'];
  const options = () => screen.root.findAll(
    node => node.props.accessibilityRole === 'radio' && names.includes(textOf(node)),
    { deep: false },
  );
  const press = (node: ReactTestInstance) => act(async () => {
    const props: Record<string, unknown> = node.props;
    const { onPress } = props;
    if (!isCallback(onPress)) throw new Error('Missing onPress');
    onPress();
    await Promise.resolve();
  });
  const isChecked = (node: ReactTestInstance) => {
    const props: Record<string, unknown> = node.props;
    return isRecord(props.accessibilityState) && props.accessibilityState.checked === true;
  };

  it('defaults to right away and shows one line of explanation', () => {
    expect(textOf(row())).toContain('Right away');
    const props: Record<string, unknown> = row().props;
    expect(props.subtitle).toBe('How long the wallet stays unlocked after you leave the app.');
    expect(options()).toHaveLength(0);
  });

  it('opens the three choices and says the price plainly', async () => {
    await press(row());
    expect(options().map(textOf)).toEqual(names);
    expect(options().filter(isChecked).map(textOf)).toEqual(['Right away']);
    const all = screen.root.findAll(() => true).map(textOf).join('|');
    expect(all).toContain('dApp requests can be approved without');
    expect(all).toContain('Sending from the wallet always asks for your PIN.');
  });

  const choose = async (name: string) => {
    await press(row());
    const option = options().find(node => textOf(node) === name);
    if (!option) throw new Error(`Missing ${name}`);
    await press(option);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  };

  it('asks for device authentication before raising from right away, then applies the choice', async () => {
    const authenticate = jest.spyOn(BiometricService, 'authenticate').mockResolvedValue({ success: true });
    await choose('After 5 minutes');
    expect(authenticate).toHaveBeenCalledTimes(1);
    expect(getLockDelayChoice()).toBe('5m');
    expect(options()).toHaveLength(0);
    expect(textOf(row())).toContain('After 5 minutes');
  });

  it('asks again when raising from 1 to 5 minutes', async () => {
    const authenticate = jest.spyOn(BiometricService, 'authenticate').mockResolvedValue({ success: true });
    await choose('After 1 minute');
    await choose('After 5 minutes');
    expect(authenticate).toHaveBeenCalledTimes(2);
    expect(getLockDelayChoice()).toBe('5m');
  });

  it.each([
    ['cancelled', { success: false, cancelled: true }],
    ['failed', { success: false }],
  ])('stores nothing and keeps showing the old value when the check is %s', async (_name, result) => {
    jest.spyOn(BiometricService, 'authenticate').mockResolvedValue(result);
    await choose('After 5 minutes');
    expect(getLockDelayChoice()).toBe('immediate');
    expect(textOf(row())).toContain('Right away');
    expect(textOf(row())).not.toContain('After 5 minutes');
  });

  it('lowers the delay with no prompt', async () => {
    const authenticate = jest.spyOn(BiometricService, 'authenticate').mockResolvedValue({ success: true });
    await choose('After 5 minutes');
    authenticate.mockClear();
    await choose('After 1 minute');
    await choose('Right away');
    expect(authenticate).not.toHaveBeenCalled();
    expect(getLockDelayChoice()).toBe('immediate');
  });
});
