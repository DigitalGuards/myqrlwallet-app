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
import { GracePin } from '../GracePin';
import { setApprovalPinRequired } from '../ApprovalPin';
import type WebView from 'react-native-webview';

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

const PIN = '1234';

async function settle() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

describe('NativeBridge APP_UNLOCKED', () => {
  let send: jest.SpiedFunction<typeof NativeBridge.sendToWeb>;

  beforeEach(async () => {
    NativeBridge.resetWebAppReady();
    NativeBridge.endWalletClear();
    GracePin.clear();
    await setApprovalPinRequired(false);
    NativeBridge.setNativeAuthorization(false);
    await authenticateDocument();
    send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => true);
  });
  afterEach(() => {
    send.mockRestore();
  });

  const sent = () => send.mock.calls.map(([message]) => message);
  const types = () => sent().map((message) => message.type);

  it.each([
    ['off', false],
    ['on', true],
  ])('is sent once to the page on an unlock, with the switch %s, and carries no payload', async (_name, required) => {
    await setApprovalPinRequired(required);
    send.mockClear();
    NativeBridge.setNativeAuthorization(true);
    await settle();
    expect(types().filter((type) => type === 'APP_UNLOCKED')).toHaveLength(1);
    expect(sent().find((message) => message.type === 'APP_UNLOCKED')?.payload).toBeUndefined();
  });

  it('comes after UNLOCK_WITH_PIN when that is sent', async () => {
    const context = NativeBridge.captureSecurityContext();
    NativeBridge.setNativeAuthorization(true);
    await settle();
    NativeBridge.invalidateAuthorization();
    send.mockClear();
    const fresh = NativeBridge.captureSecurityContext();
    expect(context).not.toEqual(fresh);
    NativeBridge.sendUnlockWithPinIfReady(PIN, fresh);
    NativeBridge.setNativeAuthorization(true);
    await settle();
    expect(types()).toEqual(expect.arrayContaining(['UNLOCK_WITH_PIN', 'APP_UNLOCKED']));
    expect(types().indexOf('UNLOCK_WITH_PIN')).toBeLessThan(types().indexOf('APP_UNLOCKED'));
  });

  it('is sent again on every later unlock', async () => {
    NativeBridge.setNativeAuthorization(true);
    await settle();
    NativeBridge.invalidateAuthorization();
    send.mockClear();
    NativeBridge.setNativeAuthorization(true);
    await settle();
    expect(types().filter((type) => type === 'APP_UNLOCKED')).toHaveLength(1);
  });

  it('is never sent while locked', async () => {
    send.mockClear();
    NativeBridge.sendAppUnlocked();
    NativeBridge.setNativeAuthorization(false);
    await settle();
    expect(types()).not.toContain('APP_UNLOCKED');
  });

  it('is never sent while the app is away under the lock delay, and is sent once when the hold is released', async () => {
    NativeBridge.setNativeAuthorization(true);
    await settle();
    NativeBridge.abandonOnLeave();
    send.mockClear();
    expect(NativeBridge.sendAppUnlocked()).toBe(false);
    expect(types()).not.toContain('APP_UNLOCKED');
    NativeBridge.releaseAwayHold();
    expect(types().filter((type) => type === 'APP_UNLOCKED')).toHaveLength(1);
  });

  it.each([
    ['off', false],
    ['on', true],
  ])('reaches the page before a held dApp link on an in-delay return, with the switch %s', async (_name, required) => {
    await setApprovalPinRequired(required);
    NativeBridge.setNativeAuthorization(true);
    await settle();
    NativeBridge.abandonOnLeave();
    send.mockClear();
    // A link that arrives while away waits for the return.
    NativeBridge.queueDAppURI('qrlconnect://pairing-test');
    expect(types()).not.toContain('DAPP_URI');
    // With the switch off the PIN goes back first, as the wallet screen does on return.
    const binding = NativeBridge.captureDocumentBinding();
    if (!required && binding) NativeBridge.sendUnlockWithPinForDocument(PIN, binding);
    NativeBridge.releaseAwayHold();
    const order = types();
    expect(order).toContain('APP_UNLOCKED');
    expect(order).toContain('DAPP_URI');
    expect(order.indexOf('APP_UNLOCKED')).toBeLessThan(order.indexOf('DAPP_URI'));
    if (!required) expect(order.indexOf('UNLOCK_WITH_PIN')).toBeLessThan(order.indexOf('APP_UNLOCKED'));
  });

  it('is sent once at the next opportunity when the first attempt was dropped by the away hold', async () => {
    NativeBridge.setNativeAuthorization(false);
    NativeBridge.abandonOnLeave();
    send.mockClear();
    // Authorization is granted while the hold is on: the message is dropped.
    NativeBridge.setNativeAuthorization(true);
    expect(types()).not.toContain('APP_UNLOCKED');
    // The sync that follows does not send it either, because the app is still away.
    await settle();
    expect(types()).not.toContain('APP_UNLOCKED');
    // Release: now it goes out, once, also after the sync finishes later.
    NativeBridge.releaseAwayHold();
    await settle();
    expect(types().filter((type) => type === 'APP_UNLOCKED')).toHaveLength(1);
  });

  it('is not sent to a document that is not ready', async () => {
    NativeBridge.setNativeAuthorization(true);
    await settle();
    NativeBridge.resetWebAppReady();
    send.mockClear();
    NativeBridge.sendAppUnlocked();
    expect(types()).toEqual([]);
  });

  it('goes out when authorization is granted to a ready page, before the sync reads finish', async () => {
    // The sync reads display preferences first; hold that read.
    const prefs = jest.requireMock<{ default: { getUserPreferences: jest.Mock } }>('../WebViewService').default;
    let release: (value: Record<string, unknown>) => void = () => undefined;
    prefs.getUserPreferences.mockImplementationOnce(
      () => new Promise<Record<string, unknown>>((resolve) => { release = resolve; }),
    );
    send.mockClear();
    NativeBridge.setNativeAuthorization(true);
    expect(types()).toContain('APP_UNLOCKED');
    expect(types().filter((type) => type === 'APP_UNLOCKED')).toHaveLength(1);
    release({});
    await settle();
    // The sync that follows does not send a second one.
    expect(types().filter((type) => type === 'APP_UNLOCKED')).toHaveLength(1);
  });

  it('is sent once the page is ready when it was not ready at the unlock', async () => {
    NativeBridge.resetWebAppReady();
    NativeBridge.setNativeAuthorization(true);
    send.mockClear();
    // The handshake, with this test's own recording kept in place.
    await nativeHandle({ type: 'WEB_APP_READY', payload: { documentId: DOCUMENT_ID } });
    const challenge = send.mock.calls
      .map(([message]) => message)
      .find((message) => message.type === 'WEB_DOCUMENT_CHALLENGE');
    const challengeId = challenge?.payload?.challengeId;
    if (typeof challengeId !== 'string') throw new Error('Document challenge was not sent');
    expect(types()).not.toContain('APP_UNLOCKED');
    await nativeHandle({ type: 'WEB_DOCUMENT_READY', payload: { documentId: DOCUMENT_ID, challengeId } });
    await settle();
    expect(types().filter((type) => type === 'APP_UNLOCKED')).toHaveLength(1);
  });
});

// After a fresh start the web view gets its focus with the first touch only. The
// page restarts its approval window on that event, so the first press on
// Approve was ignored until the app asked for the focus at the unlock.
describe('the focus of the page at the unlock', () => {
  const platform = jest.requireMock<{ Platform: { OS: string } }>('react-native').Platform;
  let order: string[];
  let send: jest.SpiedFunction<typeof NativeBridge.sendToWeb>;

  function standIn(): WebView {
    return {
      injectJavaScript: jest.fn(),
      goBack: jest.fn(),
      goForward: jest.fn(),
      reload: jest.fn(),
      stopLoading: jest.fn(),
      requestFocus: () => { order.push('focus'); },
      postMessage: jest.fn(),
      clearCache: jest.fn(),
      props: {},
      state: {},
      context: undefined,
      setState: jest.fn(),
      forceUpdate: jest.fn(),
      render: jest.fn(() => null),
    };
  }
  const signals = () => order.filter((step) => step === 'focus' || step === 'APP_UNLOCKED');

  beforeEach(async () => {
    platform.OS = 'android';
    order = [];
    NativeBridge.resetWebAppReady();
    NativeBridge.endWalletClear();
    GracePin.clear();
    await setApprovalPinRequired(false);
    NativeBridge.setNativeAuthorization(false);
    NativeBridge.setWebViewRef({ current: standIn() });
    await authenticateDocument();
    send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation((message) => {
      order.push(message.type);
      return true;
    });
  });
  afterEach(() => {
    send.mockRestore();
    NativeBridge.setWebViewRef({ current: null });
    platform.OS = 'ios';
  });

  it('comes once, before the page hears of the unlock', async () => {
    NativeBridge.setNativeAuthorization(true);
    await settle();
    expect(signals()).toEqual(['focus', 'APP_UNLOCKED']);
  });

  it('comes when the page is ready, if that is later than the unlock', async () => {
    send.mockRestore();
    NativeBridge.resetWebAppReady();
    NativeBridge.setNativeAuthorization(true);
    expect(signals()).toEqual([]);
    await authenticateDocument();
    await settle();
    expect(signals()).toEqual(['focus']);
  });

  it('comes on a return inside the lock delay, and when another screen of the app is closed', async () => {
    NativeBridge.setNativeAuthorization(true);
    await settle();
    NativeBridge.abandonOnLeave();
    order = [];
    NativeBridge.releaseAwayHold();
    expect(signals()).toEqual(['focus', 'APP_UNLOCKED']);
    order = [];
    NativeBridge.sendAppUnlocked();
    expect(signals()).toEqual(['focus', 'APP_UNLOCKED']);
  });

  it('never comes while the wallet is locked, while the app is away, during a wallet clear or before the page is ready', async () => {
    NativeBridge.sendAppUnlocked();
    expect(signals()).toEqual([]);
    NativeBridge.setNativeAuthorization(true);
    await settle();
    order = [];
    NativeBridge.abandonOnLeave();
    NativeBridge.sendAppUnlocked();
    expect(signals()).toEqual([]);
    NativeBridge.releaseAwayHold();
    NativeBridge.beginWalletClear();
    order = [];
    NativeBridge.sendAppUnlocked();
    expect(signals()).toEqual([]);
    NativeBridge.endWalletClear();
    NativeBridge.resetWebAppReady();
    order = [];
    NativeBridge.sendAppUnlocked();
    expect(signals()).toEqual([]);
  });

  it('is left alone on the iPhone', async () => {
    platform.OS = 'ios';
    NativeBridge.setNativeAuthorization(true);
    await settle();
    expect(signals()).toEqual(['APP_UNLOCKED']);
  });
});
