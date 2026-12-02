import React, { act } from 'react';
import type { ReactTestRenderer } from 'react-test-renderer';
import { Alert, AppState } from 'react-native';
import { router } from 'expo-router';
import * as LocalAuthentication from 'expo-local-authentication';
import AsyncStorage from '@react-native-async-storage/async-storage';
import SettingsScreen from '../../app/settings';
import BiometricService from '../BiometricService';
import { isRecord } from '../guards';
import { i18n } from '../../i18n';
import { isApprovalPinRequired, resetApprovalPinForTests, setApprovalPinRequired } from '../ApprovalPin';

function isPress(value: unknown): value is () => unknown {
  return typeof value === 'function';
}

function isSubmit(value: unknown): value is (pin: string) => unknown {
  return typeof value === 'function';
}

function isToggle(value: unknown): value is (next: boolean) => unknown {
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

describe('Settings approval PIN row', () => {
  let screen: ReactTestRenderer;

  beforeEach(async () => {
    resetApprovalPinForTests();
    jest.clearAllMocks();
    AppState.currentState = 'active';
    jest.spyOn(BiometricService, 'isDeviceLoginReady').mockResolvedValue(true);
    await i18n.changeLanguage('en');
    await setApprovalPinRequired(false);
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

  const row = () => {
    const found = screen.root.findAllByProps({ title: 'Ask for my PIN at every approval' })[0];
    if (!found) throw new Error('Missing approval PIN row');
    return found;
  };
  const toggle = async (value: boolean) => {
    const props: Record<string, unknown> = row().props;
    const right = props.right;
    if (!isRecord(right) || !isRecord(right.props)) throw new Error('Missing switch');
    const handler = right.props.onValueChange;
    if (!isToggle(handler)) throw new Error('Missing handler');
    await act(async () => {
      handler(value);
      await Promise.resolve();
      await Promise.resolve();
    });
  };
  const switchValue = () => {
    const props: Record<string, unknown> = row().props;
    const right = props.right;
    return isRecord(right) && isRecord(right.props) ? right.props.value : undefined;
  };

  it('shows the row with one line of hint and the switch off by default', () => {
    const props: Record<string, unknown> = row().props;
    expect(props.subtitle).toBe('The app does not give your PIN to the wallet, so every dApp request that signs asks for it.');
    expect(switchValue()).toBe(false);
  });

  it('turns on with no authentication, at once', async () => {
    const authenticate = jest.spyOn(BiometricService, 'authenticate').mockResolvedValue({ success: true });
    await toggle(true);
    expect(authenticate).not.toHaveBeenCalled();
    expect(isApprovalPinRequired()).toBe(true);
    expect(switchValue()).toBe(true);
  });

  const modalName: string = 'PinEntryModal';
  const offModal = () => {
    const modal = screen.root.findAll((node) => node.type === modalName)[0];
    return modal && modal.props.title === 'Stop asking for my PIN' ? modal : undefined;
  };
  const modalVisible = () =>
    screen.root.findAll((node) => node.type === modalName)[0]?.props.visible === true;
  const submitOffPin = async (pin: string) => {
    const modal = offModal();
    if (!modal) throw new Error('Missing PIN entry');
    const props: Record<string, unknown> = modal.props;
    const { onSubmit } = props;
    if (!isSubmit(onSubmit)) throw new Error('Missing onSubmit');
    await act(async () => {
      onSubmit(pin);
      await Promise.resolve();
    });
  };

  it('asks for the wallet PIN to turn off, and the phone check alone never does', async () => {
    await setApprovalPinRequired(true);
    const authenticate = jest.spyOn(BiometricService, 'authenticate').mockResolvedValue({ success: true });
    expect(modalVisible()).toBe(false);
    await toggle(false);
    // The phone's own check is not part of turning off, so it cannot do it.
    expect(authenticate).not.toHaveBeenCalled();
    expect(jest.mocked(LocalAuthentication.authenticateAsync)).not.toHaveBeenCalled();
    expect(modalVisible()).toBe(true);
    expect(offModal()).toBeDefined();
    expect(isApprovalPinRequired()).toBe(true);
    expect(await AsyncStorage.getItem('native_wallet_ask_pin_each_approval')).toBe('on');
  });

  it('queues the typed PIN for one check on the wallet screen and leaves the setting on', async () => {
    await setApprovalPinRequired(true);
    await toggle(false);
    await submitOffPin('123456');
    expect(BiometricService.hasPendingApprovalPinOff()).toBe(true);
    expect(jest.mocked(router.back)).toHaveBeenCalledTimes(1);
    expect(isApprovalPinRequired()).toBe(true);
    expect(modalVisible()).toBe(false);
    BiometricService.clearPendingSecurityOperations();
  });

  it('cancelling the PIN entry leaves it on and queues nothing', async () => {
    await setApprovalPinRequired(true);
    await toggle(false);
    const modal = offModal();
    if (!modal) throw new Error('Missing PIN entry');
    const props: Record<string, unknown> = modal.props;
    const { onCancel } = props;
    if (!isPress(onCancel)) throw new Error('Missing onCancel');
    await act(async () => {
      onCancel();
      await Promise.resolve();
    });
    expect(BiometricService.hasPendingApprovalPinOff()).toBe(false);
    expect(isApprovalPinRequired()).toBe(true);
    expect(modalVisible()).toBe(false);
  });

  it('shows the row only while Device Login is on, and a stored on stays on while it is hidden', async () => {
    await setApprovalPinRequired(true);
    await act<undefined>(() => { screen.unmount(); });
    jest.spyOn(BiometricService, 'isDeviceLoginReady').mockResolvedValue(false);
    await act(async () => {
      screen = await create(<SettingsScreen />);
    });
    expect(screen.root.findAllByProps({ title: 'Ask for my PIN at every approval' })).toHaveLength(0);
    expect(isApprovalPinRequired()).toBe(true);
  });

  it('tells the user when the save of on failed, and stays on', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    jest.mocked(AsyncStorage.setItem)
      .mockRejectedValueOnce(new Error('disk full'))
      .mockRejectedValueOnce(new Error('disk full'));
    await toggle(true);
    expect(alert).toHaveBeenCalledWith('Setting not saved', expect.stringContaining('Open Settings again'));
    expect(isApprovalPinRequired()).toBe(true);
  });

  describe('the note under "Lock the app"', () => {
    const noteText = async () => {
      const lockRow = screen.root.findAllByProps({ title: 'Lock the app' })[0];
      if (!lockRow) throw new Error('Missing lock row');
      const props: Record<string, unknown> = lockRow.props;
      const { onPress } = props;
      if (!isPress(onPress)) throw new Error('Missing onPress');
      await act(async () => {
        onPress();
        await Promise.resolve();
      });
      const textOf = (node: ReactTestRenderer['root']): string =>
        node.children.map(child => (typeof child === 'string' ? child : textOf(child))).join('');
      return screen.root.findAll(() => true).map(textOf).join('|');
    };

    it('says dApp requests can be approved without a check while the switch is off', async () => {
      expect(await noteText()).toContain('dApp requests can be approved without');
    });

    it('says every approval asks for the PIN while the switch is on', async () => {
      await toggle(true);
      const text = await noteText();
      expect(text).toContain('Every dApp request that signs and every send asks for your PIN.');
      expect(text).not.toContain('can be approved without');
    });
  });
});
