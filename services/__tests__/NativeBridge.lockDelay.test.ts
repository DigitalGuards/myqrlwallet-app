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

import NativeBridge, { type BridgeMessage } from '../NativeBridge';
import * as Clipboard from 'expo-clipboard';
import { GracePin } from '../GracePin';
import { malformed } from '../../test-utils/malformed';
import { setApprovalPinRequired } from '../ApprovalPin';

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

async function handleBridge(message: BridgeMessage): Promise<void> {
  return nativeHandle({
    ...message,
    payload: { ...(message.payload ?? {}), documentId: DOCUMENT_ID },
  });
}


const PIN = '1234';

describe('NativeBridge hand-back of the PIN inside the lock delay', () => {
  let send: jest.SpiedFunction<typeof NativeBridge.sendToWeb>;

  beforeEach(async () => {
    NativeBridge.resetWebAppReady();
    NativeBridge.endWalletClear();
    GracePin.clear();
    NativeBridge.setNativeAuthorization(true);
    await authenticateDocument();
    send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => true);
  });
  afterEach(() => {
    send.mockRestore();
  });

  const unlockMessages = () =>
    send.mock.calls.map(([message]) => message).filter((message) => message.type === 'UNLOCK_WITH_PIN');

  it('binds to the loaded, ready document', () => {
    const binding = NativeBridge.captureDocumentBinding();
    expect(binding?.documentId).toBe(DOCUMENT_ID);
    NativeBridge.resetWebAppReady();
    expect(NativeBridge.captureDocumentBinding()).toBeNull();
  });

  it('sends the PIN again to the same document while unlocked', () => {
    const binding = NativeBridge.captureDocumentBinding();
    if (!binding) throw new Error('No binding');
    expect(NativeBridge.sendUnlockWithPinForDocument(PIN, binding)).toBe(true);
    expect(unlockMessages()).toHaveLength(1);
  });

  it('refuses after a lock', () => {
    const binding = NativeBridge.captureDocumentBinding();
    if (!binding) throw new Error('No binding');
    NativeBridge.invalidateAuthorization();
    expect(NativeBridge.sendUnlockWithPinForDocument(PIN, binding)).toBe(false);
    expect(unlockMessages()).toHaveLength(0);
  });

  it('refuses a reloaded document', () => {
    const binding = NativeBridge.captureDocumentBinding();
    if (!binding) throw new Error('No binding');
    NativeBridge.resetWebAppReady();
    expect(NativeBridge.sendUnlockWithPinForDocument(PIN, binding)).toBe(false);
  });

  it('refuses a binding of another document and a malformed PIN', () => {
    const binding = NativeBridge.captureDocumentBinding();
    if (!binding) throw new Error('No binding');
    expect(NativeBridge.sendUnlockWithPinForDocument(PIN, { ...binding, documentId: 'ff'.repeat(16) })).toBe(false);
    expect(NativeBridge.sendUnlockWithPinForDocument(PIN, { ...binding, documentGeneration: binding.documentGeneration - 1 })).toBe(false);
    expect(NativeBridge.sendUnlockWithPinForDocument('12', binding)).toBe(false);
    expect(NativeBridge.sendUnlockWithPinForDocument('abcd', binding)).toBe(false);
    expect(unlockMessages()).toHaveLength(0);
  });

  it('refuses during a wallet clear', () => {
    const binding = NativeBridge.captureDocumentBinding();
    if (!binding) throw new Error('No binding');
    NativeBridge.beginWalletClear();
    expect(NativeBridge.sendUnlockWithPinForDocument(PIN, binding)).toBe(false);
  });

  it.each([
    ['a real lock', () => { NativeBridge.invalidateAuthorization(); }],
    ['a document reload', () => { NativeBridge.resetWebAppReady(); }],
    ['a wallet removal', () => { NativeBridge.beginWalletClear(); }],
  ])('clears the held PIN on %s', (_name, act) => {
    GracePin.remember(PIN, NativeBridge.captureDocumentBinding());
    expect(GracePin.has()).toBe(true);
    act();
    expect(GracePin.has()).toBe(false);
  });

  it('keeps the held PIN when the delay only holds the lock back', () => {
    GracePin.remember(PIN, NativeBridge.captureDocumentBinding());
    NativeBridge.abandonOnLeave();
    expect(GracePin.has()).toBe(true);
  });

  it('has no message that reads or writes the lock setting', async () => {
    send.mockClear();
    await handleBridge(malformed<BridgeMessage>({ type: 'LOCK_AFTER', payload: { value: '5m' } }));
    await handleBridge({ type: 'LOG', payload: { key: 'native_wallet_lock_after', value: '5m' } });
    expect(send.mock.calls).toHaveLength(0);
  });

  describe('while the app is away inside the delay', () => {
    it('opens no camera, as in the locked state, and opens one after the hold is released', async () => {
      const onScan = jest.fn();
      NativeBridge.onQRScanRequest(onScan);
      await handleBridge({ type: 'SCAN_QR' });
      expect(onScan).toHaveBeenCalledTimes(1);
      onScan.mockClear();

      NativeBridge.abandonOnLeave();
      await handleBridge({ type: 'SCAN_QR' });
      expect(onScan).not.toHaveBeenCalled();

      NativeBridge.releaseAwayHold();
      await handleBridge({ type: 'SCAN_QR' });
      expect(onScan).toHaveBeenCalledTimes(1);

      // The locked state gives the same answer.
      onScan.mockClear();
      NativeBridge.invalidateAuthorization();
      await handleBridge({ type: 'SCAN_QR' });
      expect(onScan).not.toHaveBeenCalled();
    });

    it('drops a page message that the locked state drops', async () => {
      const copied = () => jest.mocked(Clipboard).setStringAsync.mock.calls.length;
      const before = copied();
      NativeBridge.abandonOnLeave();
      await handleBridge({ type: 'COPY_TO_CLIPBOARD', payload: { text: 'hello' } });
      expect(copied()).toBe(before);
      NativeBridge.releaseAwayHold();
      await handleBridge({ type: 'COPY_TO_CLIPBOARD', payload: { text: 'hello' } });
      expect(copied()).toBe(before + 1);
    });

    it('holds a dApp show request and releases it on return, as an unlock would', async () => {
      const show = jest.fn();
      NativeBridge.onDAppShowWebView(show);
      NativeBridge.abandonOnLeave();
      await handleBridge({ type: 'DAPP_SHOW_WEBVIEW' });
      expect(show).not.toHaveBeenCalled();
      NativeBridge.releaseAwayHold();
      await Promise.resolve();
      await Promise.resolve();
      expect(show).toHaveBeenCalledTimes(1);
    });

    it('does not release a held request after a lock', async () => {
      const show = jest.fn();
      NativeBridge.onDAppShowWebView(show);
      NativeBridge.abandonOnLeave();
      await handleBridge({ type: 'DAPP_SHOW_WEBVIEW' });
      NativeBridge.invalidateAuthorization();
      NativeBridge.releaseAwayHold();
      await Promise.resolve();
      expect(show).not.toHaveBeenCalled();
    });
  });
});


// These tests run with "ask for my PIN at every approval" off, the setting the
// earlier behaviour belongs to. The default before the stored value is known is on.
beforeEach(async () => {
  await setApprovalPinRequired(false);
});
