jest.mock('react-native', () => ({
  Alert: { alert: jest.fn() },
  Share: { share: jest.fn() },
  Platform: { OS: 'android' },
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
const mockSave = jest.fn<Promise<boolean>, [string]>();
jest.mock('../../modules/chosen-file', () => ({
  canSaveChosenFile: true,
  saveChosenFile: (fingerprint: string) => mockSave(fingerprint),
}));
jest.mock('../SeedStorageService', () => ({
  __esModule: true,
  default: { getPendingWalletWipe: jest.fn().mockResolvedValue(null) },
}));
jest.mock('../DAppConnectionStore', () => ({ __esModule: true, default: {} }));
jest.mock('../WebViewService', () => ({
  __esModule: true,
  default: {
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
const REQUEST_ID = '0f'.repeat(16);
const FINGERPRINT = 'ab'.repeat(64);

describe('NativeBridge SAVE_FILE', () => {
  const handle = NativeBridge.handle.bind(NativeBridge);
  let send: jest.SpyInstance<boolean | undefined, Parameters<typeof NativeBridge.sendToWeb>>;
  const answers = () =>
    send.mock.calls
      .map(([message]) => message)
      .filter(({ type }) => type === 'SAVE_FILE_RESPONSE')
      .map(({ payload }) => payload);
  const save = (payload: Record<string, unknown>) =>
    handle({ type: 'SAVE_FILE', payload: { documentId: DOCUMENT_ID, ...payload } });

  beforeEach(async () => {
    jest.clearAllMocks();
    mockSave.mockReset().mockResolvedValue(true);
    NativeBridge.resetWebAppReady();
    NativeBridge.endWalletClear();
    NativeBridge.setNativeAuthorization(true);
    send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => true);
    await handle({ type: 'WEB_APP_READY', payload: { documentId: DOCUMENT_ID } });
    const challenge = send.mock.calls
      .map(([message]) => message)
      .find(({ type }) => type === 'WEB_DOCUMENT_CHALLENGE');
    await handle({
      type: 'WEB_DOCUMENT_READY',
      payload: { documentId: DOCUMENT_ID, challengeId: challenge?.payload?.challengeId },
    });
  });
  afterEach(() => {
    send.mockRestore();
  });

  it.each([true, false])('answers the request with what the phone did: %p', async (saved) => {
    mockSave.mockResolvedValue(saved);
    await save({ requestId: REQUEST_ID, fingerprint: FINGERPRINT });
    expect(mockSave.mock.calls).toEqual([[FINGERPRINT]]);
    expect(answers()).toEqual([{ requestId: REQUEST_ID, saved }]);
  });

  it.each([undefined, '', 'AB'.repeat(64), 'ab'.repeat(63), 7])(
    'saves nothing for the fingerprint %p, and still answers',
    async (fingerprint) => {
      await save({ requestId: REQUEST_ID, fingerprint });
      expect(mockSave).not.toHaveBeenCalled();
      expect(answers()).toEqual([{ requestId: REQUEST_ID, saved: false }]);
    },
  );

  it.each([undefined, 'request', '0F'.repeat(16)])(
    'does nothing for the request id %p, which no page waits for',
    async (requestId) => {
      await save({ requestId, fingerprint: FINGERPRINT });
      expect(mockSave).not.toHaveBeenCalled();
      expect(answers()).toEqual([]);
    },
  );

  it('does nothing while the wallet is locked, or for another document', async () => {
    await save({ documentId: 'ab'.repeat(16), requestId: REQUEST_ID, fingerprint: FINGERPRINT });
    NativeBridge.setNativeAuthorization(false);
    await save({ requestId: REQUEST_ID, fingerprint: FINGERPRINT });
    expect(mockSave).not.toHaveBeenCalled();
    expect(answers()).toEqual([]);
  });
});
