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
import { GracePin } from '../GracePin';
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

describe('NativeBridge and the approval PIN switch', () => {
  let send: jest.SpiedFunction<typeof NativeBridge.sendToWeb>;

  beforeEach(async () => {
    NativeBridge.resetWebAppReady();
    NativeBridge.endWalletClear();
    GracePin.clear();
    await setApprovalPinRequired(false);
    NativeBridge.setNativeAuthorization(true);
    await authenticateDocument();
    send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => true);
  });
  afterEach(() => {
    send.mockRestore();
  });

  const sentTypes = () => send.mock.calls.map(([message]) => message.type);

  it('sends the PIN to the page with the switch off, by every send path', () => {
    const binding = NativeBridge.captureDocumentBinding();
    if (!binding) throw new Error('No binding');
    const context = NativeBridge.captureSecurityContext();
    expect(NativeBridge.sendUnlockWithPinForContext(PIN, context)).toBe(true);
    expect(NativeBridge.sendUnlockWithPinIfReady(PIN, context)).toBe(true);
    expect(NativeBridge.sendUnlockWithPinForDocument(PIN, binding)).toBe(true);
    expect(sentTypes().filter((type) => type === 'UNLOCK_WITH_PIN')).toHaveLength(3);
  });

  it('sends no PIN by any send path with the switch on', async () => {
    const binding = NativeBridge.captureDocumentBinding();
    if (!binding) throw new Error('No binding');
    const context = NativeBridge.captureSecurityContext();
    await setApprovalPinRequired(true);
    send.mockClear();
    expect(NativeBridge.sendUnlockWithPinForContext(PIN, context)).toBe(false);
    expect(NativeBridge.sendUnlockWithPinIfReady(PIN, context)).toBe(false);
    expect(NativeBridge.sendUnlockWithPinForDocument(PIN, binding)).toBe(false);
    expect(sentTypes()).not.toContain('UNLOCK_WITH_PIN');
  });

  it('turning it on drops the page copy at once (APP_LOCKED) and clears the held PIN, without locking', async () => {
    GracePin.remember(PIN, NativeBridge.captureDocumentBinding());
    send.mockClear();
    await setApprovalPinRequired(true);
    expect(sentTypes()).toEqual(['APP_LOCKED']);
    expect(GracePin.has()).toBe(false);
    // Still authorized: the wallet stays open, only the page's PIN went.
    expect(NativeBridge.captureDocumentBinding()).not.toBeNull();
    const onScan = jest.fn();
    NativeBridge.onQRScanRequest(onScan);
    await handleBridge({ type: 'SCAN_QR' });
    expect(onScan).toHaveBeenCalledTimes(1);
  });

  it('turning it off sends nothing to the page', async () => {
    await setApprovalPinRequired(true);
    send.mockClear();
    await setApprovalPinRequired(false);
    expect(sentTypes()).toEqual([]);
  });

  it('leaves the locked allow-list and the document checks as they were', async () => {
    await setApprovalPinRequired(true);
    NativeBridge.invalidateAuthorization();
    const onScan = jest.fn();
    NativeBridge.onQRScanRequest(onScan);
    await handleBridge({ type: 'SCAN_QR' });
    expect(onScan).not.toHaveBeenCalled();
    await nativeHandle({ type: 'SCAN_QR', payload: { documentId: 'ab'.repeat(16) } });
    expect(onScan).not.toHaveBeenCalled();
  });
});
