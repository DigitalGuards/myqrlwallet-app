jest.mock('react-native', () => ({
  Alert: { alert: jest.fn() },
  Share: { share: jest.fn() },
  Platform: { OS: 'ios' },
  Linking: { canOpenURL: jest.fn(), openURL: jest.fn() },
}));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }));
jest.mock('expo-crypto', () => ({ getRandomBytes: jest.fn(() => new Uint8Array(16).fill(2)) }));
jest.mock('expo-haptics', () => ({
  impactAsync: jest.fn(),
  notificationAsync: jest.fn(),
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium', Heavy: 'heavy' },
  NotificationFeedbackType: { Success: 'success', Warning: 'warning', Error: 'error' },
}));

jest.mock('../SeedStorageService', () => ({
  __esModule: true,
  default: {
    getPendingWalletWipe: jest.fn().mockResolvedValue(null),
    beginWalletWipe: jest.fn((requestId: string) => Promise.resolve({
      version: 1,
      requestId,
      startedAt: 1,
    })),
    clearWallet: jest.fn().mockResolvedValue(undefined),
    completeWalletWipe: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock('../DAppConnectionStore', () => ({
  __esModule: true,
  default: {
    clear: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock('../WebViewService', () => ({
  __esModule: true,
  default: {
    clearContactsBackupStrict: jest.fn().mockResolvedValue(undefined),
    getUserPreferences: jest.fn(() => Promise.resolve({})),
    getContactsBackup: jest.fn().mockResolvedValue(null),
  },
}));
jest.mock('../Logger', () => ({
  __esModule: true,
  default: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import NativeBridge from '../NativeBridge';

const DOCUMENT_ID = 'de'.repeat(16);
const nativeHandle = NativeBridge.handle.bind(NativeBridge);

async function authenticateDocument(): Promise<void> {
  const send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => true);
  await nativeHandle({ type: 'WEB_APP_READY', payload: { documentId: DOCUMENT_ID } });
  const challenge = send.mock.calls
    .map(([message]) => message)
    .find((message) => message.type === 'WEB_DOCUMENT_CHALLENGE');
  const challengeId = challenge?.payload?.challengeId;
  if (typeof challengeId !== 'string') throw new Error('Document challenge was not sent');
  await nativeHandle({
    type: 'WEB_DOCUMENT_READY',
    payload: { documentId: DOCUMENT_ID, challengeId },
  });
  send.mockRestore();
}

const open = (documentId?: string) =>
  nativeHandle({ type: 'OPEN_NATIVE_DAPPS', payload: documentId ? { documentId } : {} });

describe('NativeBridge OPEN_NATIVE_DAPPS', () => {
  const callback = jest.fn();

  beforeEach(async () => {
    jest.clearAllMocks();
    NativeBridge.resetWebAppReady();
    NativeBridge.endWalletClear();
    NativeBridge.setNativeAuthorization(true);
    await authenticateDocument();
    NativeBridge.onOpenNativeDApps(callback);
  });

  it('calls the callback while the wallet is unlocked', async () => {
    await open(DOCUMENT_ID);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it('does nothing while the wallet is locked', async () => {
    NativeBridge.setNativeAuthorization(false);
    await open(DOCUMENT_ID);
    expect(callback).not.toHaveBeenCalled();
  });

  it.each([
    ['no document id', undefined],
    ['another document id', 'ab'.repeat(16)],
  ])('does nothing for a message with %s', async (_name, documentId) => {
    await open(documentId);
    expect(callback).not.toHaveBeenCalled();
  });
});
