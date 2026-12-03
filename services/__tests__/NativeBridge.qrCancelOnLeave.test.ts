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

import NativeBridge, { type NativeQrScanRequest } from '../NativeBridge';
import { GracePin } from '../GracePin';
import type WebView from 'react-native-webview';

const DOCUMENT_ID = 'de'.repeat(16);
const nativeHandle = NativeBridge.handle.bind(NativeBridge);
function standIn(injectJavaScript: (script: string) => void): WebView {
  return {
    injectJavaScript,
    goBack: jest.fn(),
    goForward: jest.fn(),
    reload: jest.fn(),
    stopLoading: jest.fn(),
    requestFocus: jest.fn(),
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

const OTHER_DOCUMENT_ID = 'ab'.repeat(16);

async function authenticateDocument(documentId: string): Promise<void> {
  const send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => true);
  await nativeHandle({ type: 'WEB_APP_READY', payload: { documentId } });
  const challenge = send.mock.calls
    .map(([message]) => message)
    .find((message) => message.type === 'WEB_DOCUMENT_CHALLENGE');
  const challengeId = challenge?.payload?.challengeId;
  if (typeof challengeId !== 'string') throw new Error('Document challenge was not sent');
  await nativeHandle({ type: 'WEB_DOCUMENT_READY', payload: { documentId, challengeId } });
  send.mockRestore();
}

describe('NativeBridge ends a waiting QR scan toward the page', () => {
  const injected: string[] = [];
  const scan = jest.fn<undefined, [NativeQrScanRequest]>();

  // The real sendToWeb runs; only the web view is a stand-in that records scripts.
  const parseScript = (script: string): { type: string; payload: unknown } => {
    const literal = /JSON\.parse\((".*")\);/.exec(script)?.[1];
    if (!literal) throw new Error('Injected script has no message');
    const text: unknown = JSON.parse(literal);
    if (typeof text !== 'string') throw new Error('Injected message is not a string');
    const message: unknown = JSON.parse(text);
    if (typeof message !== 'object' || message === null || !('type' in message) || typeof message.type !== 'string') {
      throw new Error('Injected message has no type');
    }
    return { type: message.type, payload: 'payload' in message ? message.payload : undefined };
  };
  const pageMessages = () => injected.map(parseScript);
  const cancelled = () => pageMessages().filter((message) => message.type === 'QR_CANCELLED');
  const CANCEL_MESSAGE = { type: 'QR_CANCELLED', payload: { documentId: DOCUMENT_ID } };

  async function startScan(): Promise<NativeQrScanRequest> {
    scan.mockClear();
    await nativeHandle({ type: 'SCAN_QR', payload: { documentId: DOCUMENT_ID } });
    const request = scan.mock.calls[0]?.[0];
    if (!request) throw new Error('QR scan was not requested');
    return request;
  }

  beforeEach(async () => {
    NativeBridge.resetWebAppReady();
    NativeBridge.endWalletClear();
    GracePin.clear();
    NativeBridge.setNativeAuthorization(true);
    await authenticateDocument(DOCUMENT_ID);
    NativeBridge.setWebViewRef({
      current: standIn((script) => {
        injected.push(script);
      }),
    });
    NativeBridge.onQRScanRequest(scan);
    injected.length = 0;
  });

  it('tells the page once when the scan is abandoned on a leave', async () => {
    const request = await startScan();
    NativeBridge.abandonOnLeave();
    expect(cancelled()).toHaveLength(1);
    expect(cancelled()).toEqual([CANCEL_MESSAGE]);
    expect(NativeBridge.sendQRResult('qrlconnect://?q=fixture', request)).toBe(false);
    expect(NativeBridge.sendQRCancelled(request)).toBe(false);
    expect(pageMessages().filter((message) => message.type === 'QR_RESULT')).toHaveLength(0);
    expect(cancelled()).toHaveLength(1);
  });

  it('tells the page once after APP_LOCKED when the lock engages', async () => {
    const request = await startScan();
    NativeBridge.invalidateAuthorization();
    expect(pageMessages().map((message) => message.type)).toEqual(['APP_LOCKED', 'QR_CANCELLED']);
    expect(cancelled()).toEqual([CANCEL_MESSAGE]);
    expect(NativeBridge.sendQRResult('qrlconnect://?q=fixture', request)).toBe(false);
    expect(NativeBridge.sendQRCancelled(request)).toBe(false);
    expect(cancelled()).toHaveLength(1);
  });

  it('sends one message when the leave is followed by the lock', async () => {
    await startScan();
    NativeBridge.abandonOnLeave();
    NativeBridge.invalidateAuthorization();
    expect(cancelled()).toHaveLength(1);
  });

  it('sends no QR_CANCELLED when no scan waits', () => {
    NativeBridge.abandonOnLeave();
    NativeBridge.invalidateAuthorization();
    expect(cancelled()).toHaveLength(0);
  });

  it('sends no QR_CANCELLED after the scan ended through the scanner screen', async () => {
    const request = await startScan();
    expect(NativeBridge.sendQRCancelled(request)).toBe(true);
    expect(cancelled()).toHaveLength(1);
    NativeBridge.abandonOnLeave();
    NativeBridge.invalidateAuthorization();
    expect(cancelled()).toHaveLength(1);
  });

  it('a document reset ends the waiting scan with no message and nothing reaches the new document', async () => {
    await startScan();
    NativeBridge.resetWebAppReady();
    await authenticateDocument(OTHER_DOCUMENT_ID);
    injected.length = 0;
    NativeBridge.abandonOnLeave();
    NativeBridge.invalidateAuthorization();
    expect(cancelled()).toHaveLength(0);
  });

  it('does not throw into the lock path when the page cannot be reached', async () => {
    await startScan();
    NativeBridge.setWebViewRef({ current: null });
    expect(() => {
      NativeBridge.invalidateAuthorization();
    }).not.toThrow();
  });

  describe('when the injection throws', () => {
    beforeEach(() => {
      NativeBridge.setWebViewRef({
        // Only the QR_CANCELLED injection fails: APP_LOCKED is sent by code that is not part of this change.
        current: standIn((script) => {
          if (parseScript(script).type === 'QR_CANCELLED') throw new Error('injection failed');
        }),
      });
    });

    it('the leave does not throw and still holds the app away', async () => {
      await startScan();
      expect(() => {
        NativeBridge.abandonOnLeave();
      }).not.toThrow();
      scan.mockClear();
      await nativeHandle({ type: 'SCAN_QR', payload: { documentId: DOCUMENT_ID } });
      expect(scan).not.toHaveBeenCalled();
    });

    it('the lock does not throw and the app is unauthorized afterwards', async () => {
      await startScan();
      expect(() => {
        NativeBridge.invalidateAuthorization();
      }).not.toThrow();
      // sendAppUnlocked refuses while the app is not authorized.
      expect(NativeBridge.sendAppUnlocked()).toBe(false);
    });
  });

  it('clears the scan before it sends, so a cancel from inside the injection is refused', async () => {
    const request = await startScan();
    const reentrant: boolean[] = [];
    NativeBridge.setWebViewRef({
      current: standIn((script) => {
        injected.push(script);
        if (parseScript(script).type === 'QR_CANCELLED') reentrant.push(NativeBridge.sendQRCancelled(request));
      }),
    });
    NativeBridge.abandonOnLeave();
    expect(reentrant).toEqual([false]);
    expect(cancelled()).toEqual([CANCEL_MESSAGE]);
  });

  it('a wallet clear tells the asking page after APP_LOCKED, once, and refuses late calls', async () => {
    const request = await startScan();
    NativeBridge.beginWalletClear();
    expect(pageMessages().map((message) => message.type)).toEqual(['APP_LOCKED', 'QR_CANCELLED']);
    expect(cancelled()).toEqual([CANCEL_MESSAGE]);
    expect(NativeBridge.sendQRResult('qrlconnect://?q=fixture', request)).toBe(false);
    expect(NativeBridge.sendQRCancelled(request)).toBe(false);
    expect(cancelled()).toHaveLength(1);
    expect(pageMessages().filter((message) => message.type === 'QR_RESULT')).toHaveLength(0);
    NativeBridge.endWalletClear();
  });
});
