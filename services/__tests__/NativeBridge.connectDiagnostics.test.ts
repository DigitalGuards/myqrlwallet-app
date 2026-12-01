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
import Diagnostics from '../Diagnostics';
import {
  CONNECT_DIAGNOSTIC_CODES,
  CONNECT_DIAGNOSTIC_EVENTS,
  CONNECT_DIAGNOSTIC_MAX_LINE_CHARS,
} from '../ConnectDiagnostic';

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



const diag = (payload: Record<string, unknown>) => handleBridge({ type: 'CONNECT_DIAGNOSTIC', payload });
const exported = () => Diagnostics.export();
const connectLines = () => exported().split('\n').filter((line) => line.includes('DAppConnect '));

describe('NativeBridge CONNECT_DIAGNOSTIC', () => {
  beforeEach(async () => {
    NativeBridge.resetWebAppReady();
    NativeBridge.endWalletClear();
    Diagnostics.clear();
    NativeBridge.setNativeAuthorization(true);
    await authenticateDocument();
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    jest.setSystemTime(1_000_000);
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('records every event, with every allowed code, as one line built by the app', async () => {
    let expected = 0;
    for (const event of CONNECT_DIAGNOSTIC_EVENTS) {
      const codes = CONNECT_DIAGNOSTIC_CODES[event] ?? [undefined];
      for (const code of codes) {
        jest.advanceTimersByTime(1000);
        await diag({ event, tag: '3fa1', n: 2, ...(code ? { code } : {}) });
        expected += 1;
      }
    }
    expect(Diagnostics.connectSize()).toBe(expected);
    expect(
      connectLines().some((line) => line.endsWith('DAppConnect join_refused tag=3fa1 n=2 code=wallet_already_connected')),
    ).toBe(true);
  });

  it('writes the plain line format', async () => {
    await diag({ event: 'socket_up' });
    await diag({ event: 'request_in', tag: '00ff', n: 9999, code: 'sign' });
    const lines = connectLines().map((line) => line.replace(/^\S+ /, ''));
    expect(lines).toEqual(['DAppConnect socket_up', 'DAppConnect request_in tag=00ff n=9999 code=sign']);
  });

  it.each([
    ['an unknown event', { event: 'free_text' }],
    ['no event', { tag: '3fa1' }],
    ['an event that is not a string', { event: 5 }],
    ['an inherited-looking name', { event: 'constructor' }],
    ['a code that does not belong to the event', { event: 'request_out', code: 'sign' }],
    ['a code on an event that takes none', { event: 'socket_up', code: 'other' }],
    ['a code that is not a string', { event: 'request_in', code: 5 }],
    ['an unknown code', { event: 'request_in', code: 'hello world' }],
    ['an upper-case tag', { event: 'socket_up', tag: '3FA1' }],
    ['a tag of five characters', { event: 'socket_up', tag: '3fa12' }],
    ['a tag of three characters', { event: 'socket_up', tag: '3fa' }],
    ['a tag that is not hex', { event: 'socket_up', tag: 'zzzz' }],
    ['a tag that is not a string', { event: 'socket_up', tag: 3141 }],
    ['n below zero', { event: 'socket_up', n: -1 }],
    ['n above 9999', { event: 'socket_up', n: 10000 }],
    ['a fractional n', { event: 'socket_up', n: 1.5 }],
    ['n as a string', { event: 'socket_up', n: '5' }],
    ['n as NaN', { event: 'socket_up', n: Number.NaN }],
    ['an extra field', { event: 'socket_up', note: 'free text' }],
    ['an extra field named like a prototype key', { event: 'socket_up', __proto__x: 1 }],
  ])('drops and counts %s', async (_name, payload) => {
    await diag(payload);
    expect(Diagnostics.connectSize()).toBe(0);
    expect(exported()).toContain('dropped invalid: 1');
    expect(exported()).not.toContain('free text');
  });

  it('drops a message with no payload fields, and counts it', async () => {
    await handleBridge({ type: 'CONNECT_DIAGNOSTIC' });
    expect(Diagnostics.connectSize()).toBe(0);
    expect(exported()).toContain('dropped invalid: 1');
  });

  it('records while locked and while away, and changes nothing else', async () => {
    NativeBridge.invalidateAuthorization();
    await diag({ event: 'socket_down', n: 1 });
    NativeBridge.setNativeAuthorization(true);
    NativeBridge.abandonOnLeave();
    await diag({ event: 'dapp_left', n: 2 });
    expect(Diagnostics.connectSize()).toBe(2);
    // Still away: the hold is as it was, and nothing was unlocked by the report.
    const onScan = jest.fn();
    NativeBridge.onQRScanRequest(onScan);
    await handleBridge({ type: 'SCAN_QR' });
    expect(onScan).not.toHaveBeenCalled();
  });

  it('drops a message from a document that is not the authenticated wallet document', async () => {
    await nativeHandle({
      type: 'CONNECT_DIAGNOSTIC',
      payload: { event: 'socket_up', documentId: 'ab'.repeat(16) },
    });
    await nativeHandle({ type: 'CONNECT_DIAGNOSTIC', payload: { event: 'socket_up' } });
    expect(Diagnostics.connectSize()).toBe(0);
    expect(exported()).toContain('dropped invalid: 0');
  });

  it('accepts at most 20 lines a second, drops the rest and counts them', async () => {
    for (let i = 0; i < 25; i += 1) await diag({ event: 'request_in', n: i });
    expect(Diagnostics.connectSize()).toBe(20);
    expect(exported()).toContain('dropped by rate limit: 5');
    jest.advanceTimersByTime(1000);
    await diag({ event: 'request_in', n: 30 });
    expect(Diagnostics.connectSize()).toBe(21);
  });

  it('keeps the newest 300 lines in a ring apart from the lifecycle lines', async () => {
    Diagnostics.event('Lifecycle', 'first lifecycle line');
    for (let i = 0; i < 350; i += 1) {
      if (i % 20 === 0) jest.advanceTimersByTime(1000);
      await diag({ event: 'request_in', n: i % 10000 });
    }
    expect(Diagnostics.connectSize()).toBe(300);
    expect(exported()).toContain('first lifecycle line');
    expect(exported()).toContain('n=349');
    expect(exported()).not.toMatch(/ n=0$/m);
    expect(connectLines()[0]).toMatch(/ n=50$/);
  });

  it('leaves the lifecycle ring unchanged for reports before the handshake and counts them', async () => {
    NativeBridge.resetWebAppReady();
    Diagnostics.clear();
    const before = Diagnostics.size();
    for (let i = 0; i < 500; i += 1) await nativeHandle({ type: 'CONNECT_DIAGNOSTIC', payload: { event: 'socket_up' } });
    await nativeHandle({
      type: 'CONNECT_DIAGNOSTIC',
      payload: { event: 'socket_up', documentId: 'ab'.repeat(16) },
    });
    expect(Diagnostics.size()).toBe(before);
    expect(Diagnostics.connectSize()).toBe(0);
    expect(exported()).toContain('dropped before handshake: 501');
  });

  it('bounds the connect part of the copied text by construction', async () => {
    expect(CONNECT_DIAGNOSTIC_MAX_LINE_CHARS).toBeLessThanOrEqual(90);
    for (let i = 0; i < 400; i += 1) {
      if (i % 20 === 0) jest.advanceTimersByTime(1000);
      await diag({ event: 'fail_closed', tag: 'ffff', n: 9999, code: 'status_persist_failed' });
    }
    const connectPart = connectLines().join('\n');
    expect(connectLines()).toHaveLength(300);
    expect(connectPart.length).toBeLessThanOrEqual(300 * (CONNECT_DIAGNOSTIC_MAX_LINE_CHARS + 26));
  });

  it('puts only listed words in the copied text', async () => {
    await diag({ event: 'fail_closed', tag: 'abcd', n: 7, code: 'origin_changed' });
    await diag({ event: 'socket_up', note: 'seed words here' });
    const copied = exported();
    expect(copied).toContain('DAppConnect fail_closed tag=abcd n=7 code=origin_changed');
    expect(copied).toContain('connect lines: 1, dropped invalid: 1, dropped by rate limit: 0');
    expect(copied).not.toContain('seed words here');
  });
});
