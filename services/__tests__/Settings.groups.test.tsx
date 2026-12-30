import React, { act } from 'react';
import type { ReactTestInstance, ReactTestRenderer } from 'react-test-renderer';
import SettingsScreen from '../../app/settings';
import BiometricService from '../BiometricService';
import SeedStorageService from '../SeedStorageService';
import { i18n } from '../../i18n';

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
jest.mock('../Logger', () => ({ error: jest.fn(), warn: jest.fn() }));
jest.mock('../NativeBridge', () => ({
  captureSecurityContext: jest.fn(() => ({ authorizationGeneration: 0 })),
  isSecurityContextCurrent: jest.fn(() => true),
  onAuthorizationInvalidated: jest.fn(() => () => undefined),
  invalidateAuthorization: jest.fn(),
}));

describe('Settings groups', () => {
  let screen: ReactTestRenderer | undefined;

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.spyOn(BiometricService, 'isDeviceLoginReady').mockResolvedValue(true);
    jest.spyOn(BiometricService, 'isBiometricAvailable').mockResolvedValue(true);
    await i18n.changeLanguage('en');
  });

  afterEach(async () => {
    await act<undefined>(() => {
      screen?.unmount();
    });
    screen = undefined;
  });

  // Groups and rows are the screen's own components: a row has an icon name and
  // a title, a group has a title only.
  const isOwn = (node: ReactTestInstance) =>
    typeof node.type === 'function' && typeof node.props.title === 'string';
  const groups = async () => {
    await act(async () => {
      screen = await create(<SettingsScreen />);
    });
    if (!screen) throw new Error('Missing screen');
    return screen.root
      .findAll(node => isOwn(node) && typeof node.type === 'function' && node.type.name === 'Section')
      .map(section => [
        String(section.props.title),
        section
          .findAll(node => isOwn(node) && typeof node.props.icon === 'string')
          .map(node => String(node.props.title)),
      ]);
  };

  const general = ['General', ['Language', 'Theme', 'Show Tokens Card', 'Show NFTs Card', 'Notifications']];
  const data = ['Data', ['Reset Session Data', 'Remove All Wallets']];
  const about = ['About', ['QRL Website', 'Documentation', 'GitHub', 'Copy Diagnostics']];

  it('shows four groups with their rows in order', async () => {
    await expect(groups()).resolves.toEqual([
      general,
      ['Security', [
        'Device Login',
        'Prevent Screenshots',
        'Lock the app',
        'Ask for my PIN at every approval',
        'Change PIN',
      ]],
      data,
      about,
    ]);
  });

  it('keeps wallet removal when native storage holds no wallet', async () => {
    jest.mocked(SeedStorageService).hasWallet.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    jest.spyOn(BiometricService, 'isDeviceLoginReady').mockResolvedValue(false);
    await expect(groups()).resolves.toEqual([
      general,
      ['Security', ['Security options']],
      data,
      about,
    ]);
  });
});
