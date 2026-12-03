jest.mock('react-native', () => ({
  Alert: { alert: jest.fn() },
  Share: { share: jest.fn() },
  Platform: { OS: 'ios' },
  Linking: { canOpenURL: jest.fn(), openURL: jest.fn() },
}));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }));
jest.mock('expo-crypto', () => ({ getRandomBytes: jest.fn(() => new Uint8Array(16).fill(1)) }));
jest.mock('expo-haptics', () => ({
  impactAsync: jest.fn(),
  notificationAsync: jest.fn(),
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium', Heavy: 'heavy' },
  NotificationFeedbackType: { Success: 'success', Warning: 'warning', Error: 'error' },
}));

jest.mock('../SeedStorageService', () => ({
  __esModule: true,
  default: {
    getDeviceCredential: jest.fn(),
    getOrCreateDeviceCredential: jest.fn(),
    backupSeed: jest.fn(),
    storePinSecurely: jest.fn(),
    clearStoredPin: jest.fn().mockResolvedValue(undefined),
    getWalletGeneration: jest.fn(() => 0),
    isWalletGenerationCurrent: jest.fn(() => true),
    isBiometricEnabled: jest.fn().mockResolvedValue(true),
    getPendingWalletWipe: jest.fn().mockResolvedValue(null),
  },
}));
jest.mock('../DAppConnectionStore', () => ({
  __esModule: true,
  default: {},
}));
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

import NativeBridge, {
  type BridgeMessage,
  NATIVE_PIN_CHANGE_AMBIGUOUS_ERROR,
  NATIVE_PIN_COMMIT_ERROR,
} from '../NativeBridge';
import SeedStorageService, { type SeedBackup } from '../SeedStorageService';
import Logger from '../Logger';
import { runAsPromise } from '../runAsPromise';
import { malformed } from '../../test-utils/malformed';
import { setApprovalPinRequired } from '../ApprovalPin';

const mockGetDeviceCredential =
  jest.spyOn(SeedStorageService, 'getDeviceCredential');
const mockGetOrCreate =
  jest.spyOn(SeedStorageService, 'getOrCreateDeviceCredential');
const mockBackupSeed = jest.spyOn(SeedStorageService, 'backupSeed');
const mockStorePin = jest.spyOn(SeedStorageService, 'storePinSecurely');
type SendToWebSpy = jest.SpyInstance<
  ReturnType<typeof NativeBridge.sendToWeb>,
  Parameters<typeof NativeBridge.sendToWeb>
>;

const REQUEST_ID = '12'.repeat(16);
const CREDENTIAL = 'ab'.repeat(32);
const ADDRESS = `Q${'aB'.repeat(64)}`;
const CIPHERTEXT_HASH = 'cd'.repeat(32);
const DOCUMENT_ID = 'de'.repeat(16);
const nativeHandle = NativeBridge.handle.bind(NativeBridge);

async function authenticateDocument(): Promise<void> {
  if (NativeBridge.getIsWebAppReady()) return;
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
  if (message.type === 'WEB_APP_READY') return authenticateDocument();
  return nativeHandle({
    ...message,
    payload: { ...(message.payload ?? {}), documentId: DOCUMENT_ID },
  });
}

function lastPinChangeRequestId(send: SendToWebSpy): string {
  const message = [...send.mock.calls]
    .reverse()
    .map(call => call[0])
    .find(candidate => candidate.type === 'CHANGE_PIN');
  const requestId = message?.payload?.requestId;
  if (typeof requestId !== 'string') throw new Error('CHANGE_PIN requestId was not sent');
  return requestId;
}

describe('NativeBridge device credential protocol', () => {
  beforeEach(async () => {
    NativeBridge.resetWebAppReady();
    NativeBridge.endWalletClear();
    NativeBridge.setNativeAuthorization(true);
    await authenticateDocument();
    jest.clearAllMocks();
    mockStorePin.mockResolvedValue(undefined);
    jest.mocked(SeedStorageService).getWalletGeneration.mockReturnValue(0);
    jest.mocked(SeedStorageService).isWalletGenerationCurrent.mockReturnValue(true);
  });

  it('returns a credential only after SecureStore get-or-create resolves', async () => {
    mockGetOrCreate.mockResolvedValue(CREDENTIAL);
    const send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => undefined);

    await handleBridge({
      type: 'DEVICE_CREDENTIAL_REQUEST',
      payload: { requestId: REQUEST_ID, createIfMissing: true, candidate: CREDENTIAL },
    });

    expect(mockGetOrCreate).toHaveBeenCalledWith(CREDENTIAL);
    expect(send).toHaveBeenCalledWith({
      type: 'DEVICE_CREDENTIAL_RESPONSE',
      payload: { requestId: REQUEST_ID, credential: CREDENTIAL },
    });
    send.mockRestore();
  });

  it('does not create a replacement when decryption asks for an existing factor', async () => {
    mockGetDeviceCredential.mockResolvedValue(null);
    const send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => undefined);

    await handleBridge({
      type: 'DEVICE_CREDENTIAL_REQUEST',
      payload: { requestId: REQUEST_ID, createIfMissing: false },
    });

    expect(mockGetOrCreate).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith({
      type: 'DEVICE_CREDENTIAL_RESPONSE',
      payload: { requestId: REQUEST_ID, error: 'NOT_FOUND' },
    });
    send.mockRestore();
  });

  it('reads the existing credential during a native-initiated locked PIN verification', async () => {
    mockGetDeviceCredential.mockResolvedValue(CREDENTIAL);
    NativeBridge.invalidateAuthorization();
    const send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => true);
    const verification = NativeBridge.verifyPin('1234');
    await Promise.resolve();

    try {
      const verifyRequest = send.mock.calls.find(([message]) => message.type === 'VERIFY_PIN')?.[0];
      expect(verifyRequest).toBeDefined();
      await handleBridge({
        type: 'DEVICE_CREDENTIAL_REQUEST',
        payload: { requestId: REQUEST_ID, createIfMissing: false },
      });

      expect(mockGetDeviceCredential).toHaveBeenCalledTimes(1);
      expect(mockGetOrCreate).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledWith({
        type: 'DEVICE_CREDENTIAL_RESPONSE',
        payload: { requestId: REQUEST_ID, credential: CREDENTIAL },
      });
      await handleBridge({
        type: 'PIN_VERIFIED',
        payload: { requestId: verifyRequest?.payload?.requestId, success: true },
      });
      await expect(verification).resolves.toEqual({ success: true, error: undefined });
    } finally {
      NativeBridge.invalidateAuthorization();
      await verification;
      send.mockRestore();
    }
  });

  describe('locked device credential boundaries', () => {
    let send: SendToWebSpy;

    beforeEach(() => {
      NativeBridge.invalidateAuthorization();
      mockGetDeviceCredential.mockReset().mockResolvedValue(CREDENTIAL);
      mockGetOrCreate.mockReset();
      send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => true);
    });

    afterEach(() => {
      NativeBridge.invalidateAuthorization();
      jest.restoreAllMocks();
      jest.useRealTimers();
    });

    async function startVerification(timeoutMs = 1000) {
      const result = NativeBridge.verifyPin('1234', timeoutMs);
      await Promise.resolve();
      const request = [...send.mock.calls].reverse()
        .find(([message]) => message.type === 'VERIFY_PIN')?.[0];
      expect(request).toBeDefined();
      const requestId = request?.payload?.requestId;
      if (typeof requestId !== 'string') throw new Error('VERIFY_PIN requestId was not sent');
      return { result, requestId };
    }

    const readCredential = () => handleBridge({
      type: 'DEVICE_CREDENTIAL_REQUEST',
      payload: { requestId: REQUEST_ID, createIfMissing: false },
    });

    const credentialResponses = () => send.mock.calls
      .filter(([message]) => message.type === 'DEVICE_CREDENTIAL_RESPONSE');

    it('does not read an existing factor without a pending native PIN verification', async () => {
      await readCredential();
      expect(mockGetDeviceCredential).not.toHaveBeenCalled();
      expect(mockGetOrCreate).not.toHaveBeenCalled();
      expect(credentialResponses()).toHaveLength(0);
    });

    it('does not create a factor even during a pending native PIN verification', async () => {
      const verification = await startVerification();
      await handleBridge({
        type: 'DEVICE_CREDENTIAL_REQUEST',
        payload: { requestId: REQUEST_ID, createIfMissing: true, candidate: CREDENTIAL },
      });
      expect(mockGetDeviceCredential).not.toHaveBeenCalled();
      expect(mockGetOrCreate).not.toHaveBeenCalled();
      expect(credentialResponses()).toHaveLength(0);
      NativeBridge.invalidateAuthorization();
      await verification.result;
    });

    it('does not read for a different document during a pending verification', async () => {
      const verification = await startVerification();
      await nativeHandle({
        type: 'DEVICE_CREDENTIAL_REQUEST',
        payload: { requestId: REQUEST_ID, createIfMissing: false, documentId: 'ff'.repeat(16) },
      });
      expect(mockGetDeviceCredential).not.toHaveBeenCalled();
      expect(credentialResponses()).toHaveLength(0);
      NativeBridge.invalidateAuthorization();
      await verification.result;
    });

    it('reports a missing factor without creating one during verification', async () => {
      mockGetDeviceCredential.mockResolvedValue(null);
      const verification = await startVerification();
      await readCredential();
      expect(mockGetOrCreate).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledWith({
        type: 'DEVICE_CREDENTIAL_RESPONSE',
        payload: { requestId: REQUEST_ID, error: 'NOT_FOUND' },
      });
      NativeBridge.invalidateAuthorization();
      await verification.result;
    });

    it('does not read after the deadline even if the timeout callback has not run', async () => {
      jest.useFakeTimers();
      const verification = await startVerification();
      jest.setSystemTime(Date.now() + 1000);
      await readCredential();
      expect(mockGetDeviceCredential).not.toHaveBeenCalled();
      expect(credentialResponses()).toHaveLength(0);
      NativeBridge.invalidateAuthorization();
      await verification.result;
    });

    it.each(['authorization', 'document', 'wallet wipe', 'completion', 'replacement', 'deadline']) (
      'discards a pending credential read after %s changes',
      async change => {
        jest.useFakeTimers();
        let resolveRead!: (value: string) => void;
        mockGetDeviceCredential.mockReturnValue(new Promise(resolve => { resolveRead = resolve; }));
        const verification = await startVerification();
        const handled = readCredential();
        expect(mockGetDeviceCredential).toHaveBeenCalledTimes(1);

        let replacement: Awaited<ReturnType<typeof startVerification>> | undefined;
        if (change === 'authorization') NativeBridge.invalidateAuthorization();
        if (change === 'document') NativeBridge.resetWebAppReady();
        if (change === 'wallet wipe') NativeBridge.beginWalletClear();
        if (change === 'deadline') jest.setSystemTime(Date.now() + 1000);
        if (change === 'completion' || change === 'replacement') {
          await handleBridge({
            type: 'PIN_VERIFIED',
            payload: { requestId: verification.requestId, success: true },
          });
          await verification.result;
          if (change === 'replacement') replacement = await startVerification();
        }

        resolveRead(CREDENTIAL);
        await handled;
        expect(credentialResponses()).toHaveLength(0);
        expect(mockGetOrCreate).not.toHaveBeenCalled();
        NativeBridge.invalidateAuthorization();
        await verification.result;
        if (replacement) await replacement.result;
      },
    );

    it('discards a delayed storage error after the verification is invalidated', async () => {
      let rejectRead!: (error: Error) => void;
      mockGetDeviceCredential.mockReturnValue(new Promise((_resolve, reject) => { rejectRead = reject; }));
      const verification = await startVerification();
      const handled = readCredential();
      NativeBridge.invalidateAuthorization();
      rejectRead(new Error('Test storage unavailable'));
      await handled;
      await verification.result;
      expect(credentialResponses()).toHaveLength(0);
    });

    it('discards an authorized read if the app locks before storage resolves', async () => {
      NativeBridge.setNativeAuthorization(true);
      let resolveRead!: (value: string) => void;
      mockGetDeviceCredential.mockReturnValue(new Promise(resolve => { resolveRead = resolve; }));
      const handled = readCredential();
      NativeBridge.invalidateAuthorization();
      resolveRead(CREDENTIAL);
      await handled;
      expect(credentialResponses()).toHaveLength(0);
    });
  });

  it('injects a PIN only after the current WebView is ready', async () => {
    NativeBridge.resetWebAppReady();
    NativeBridge.setNativeAuthorization(true);
    const context = NativeBridge.captureSecurityContext();
    const preReadySend = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => true);

    expect(NativeBridge.sendUnlockWithPinIfReady('1234', context)).toBe(false);
    expect(preReadySend).not.toHaveBeenCalled();
    preReadySend.mockRestore();

    await handleBridge({ type: 'WEB_APP_READY' });
    const send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => true);
    expect(NativeBridge.sendUnlockWithPinIfReady('1234', context)).toBe(true);
    expect(send).toHaveBeenCalledWith({
      type: 'UNLOCK_WITH_PIN',
      payload: { pin: '1234' },
    });
    send.mockRestore();
  });

  it('rejects malformed candidates before secure storage is touched', async () => {
    const send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => undefined);
    await handleBridge({
      type: 'DEVICE_CREDENTIAL_REQUEST',
      payload: { requestId: REQUEST_ID, createIfMissing: true, candidate: 'abcd' },
    });

    expect(mockGetOrCreate).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith({
      type: 'DEVICE_CREDENTIAL_RESPONSE',
      payload: { requestId: REQUEST_ID, error: 'INVALID_REQUEST' },
    });
    send.mockRestore();
  });

  it('acknowledges an exact seed revision only after backup persistence resolves', async () => {
    let releaseBackup!: () => void;
    mockBackupSeed.mockReturnValueOnce(
      new Promise((resolve) => {
        releaseBackup = () => {
          resolve({
            address: ADDRESS,
            encryptedSeed: 'ciphertext',
            blockchain: 'TEST_NET_V3',
            revision: 7,
            ciphertextHash: CIPHERTEXT_HASH,
            storedAt: 1,
          });
        };
      }),
    );
    const send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => undefined);

    const handled = handleBridge({
      type: 'SEED_STORED',
      payload: {
        requestId: REQUEST_ID,
        address: ADDRESS,
        encryptedSeed: 'ciphertext',
        blockchain: 'TEST_NET_V3',
        revision: 7,
        ciphertextHash: CIPHERTEXT_HASH,
      },
    });
    expect(send).not.toHaveBeenCalled();
    releaseBackup();
    await handled;

    expect(mockBackupSeed).toHaveBeenCalledWith(
      ADDRESS,
      'ciphertext',
      'TEST_NET_V3',
      7,
      CIPHERTEXT_HASH,
    );
    expect(send).toHaveBeenCalledWith({
      type: 'SEED_STORED_RESPONSE',
      payload: {
        requestId: REQUEST_ID,
        success: true,
        revision: 7,
        ciphertextHash: CIPHERTEXT_HASH,
      },
    });
    send.mockRestore();
  });

  describe('seed backup queue', () => {
    const idFor = (index: number) => index.toString(16).padStart(32, '0');
    const seedMessage = (index: number): BridgeMessage => ({
      type: 'SEED_STORED',
      payload: {
        requestId: idFor(index),
        address: ADDRESS,
        encryptedSeed: `ciphertext-${index}`,
        blockchain: 'TEST_NET_V3',
        revision: index,
        ciphertextHash: CIPHERTEXT_HASH,
      },
    });
    const flush = async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    };

    it('serializes five or more concurrent backups in arrival order', async () => {
      const started: string[] = [];
      const release: Array<() => void> = [];
      mockBackupSeed.mockImplementation(
        (_address, encryptedSeed) =>
          new Promise((resolve) => {
            started.push(encryptedSeed);
            release.push(() => { resolve(malformed<SeedBackup>({})); });
          }),
      );
      const send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => undefined);

      const handled = [1, 2, 3, 4, 5, 6].map((index) => handleBridge(seedMessage(index)));
      await flush();
      expect(started).toEqual(['ciphertext-1']);
      for (let step = 0; step < 6; step += 1) {
        const releaseBackup = release[step];
        if (!releaseBackup) throw new Error('Seed backup was not started');
        releaseBackup();
        await flush();
      }
      await Promise.all(handled);

      expect(started).toEqual([1, 2, 3, 4, 5, 6].map((index) => `ciphertext-${index}`));
      const responses = send.mock.calls
        .map(([message]) => message)
        .filter((message) => message.type === 'SEED_STORED_RESPONSE');
      expect(responses.map((message) => message.payload?.requestId)).toEqual(
        [1, 2, 3, 4, 5, 6].map(idFor),
      );
      expect(responses.every((message) => message.payload?.success === true)).toBe(true);
      send.mockRestore();
    });

    it('refuses backups beyond the queue bound and logs the refusal', async () => {
      const release: Array<() => void> = [];
      mockBackupSeed.mockImplementation(
        () =>
          new Promise((resolve) => {
            release.push(() => { resolve(malformed<SeedBackup>({})); });
          }),
      );
      const send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => undefined);

      const handled = Array.from({ length: 21 }, (_, offset) => handleBridge(seedMessage(offset + 1)));
      await flush();
      expect(send).toHaveBeenCalledWith({
        type: 'SEED_STORED_RESPONSE',
        payload: {
          requestId: idFor(21),
          success: false,
          revision: 21,
          ciphertextHash: CIPHERTEXT_HASH,
          error: 'STORAGE_ERROR',
        },
      });
      expect(Logger.error).toHaveBeenCalledWith('NativeBridge', expect.stringContaining('queue is full'));
      for (let step = 0; step < 20; step += 1) {
        const releaseBackup = release[step];
        if (!releaseBackup) throw new Error('Seed backup was not started');
        releaseBackup();
        await flush();
      }
      await Promise.all(handled);
      send.mockRestore();
    });

    it('drops a queued backup once the authorization it arrived under is gone', async () => {
      const release: Array<() => void> = [];
      mockBackupSeed.mockImplementation(
        () =>
          new Promise((resolve) => {
            release.push(() => { resolve(malformed<SeedBackup>({})); });
          }),
      );
      const send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => undefined);

      const first = handleBridge(seedMessage(1));
      const second = handleBridge(seedMessage(2));
      await flush();
      NativeBridge.invalidateAuthorization();
      const releaseBackup = release[0];
      if (!releaseBackup) throw new Error('Seed backup was not started');
      releaseBackup();
      await Promise.all([first, second]);

      expect(mockBackupSeed).toHaveBeenCalledTimes(1);
      NativeBridge.setNativeAuthorization(true);
      send.mockRestore();
    });
  });

  it.each([`q${'12'.repeat(64)}`, `Q${'12'.repeat(20)}`])(
    'rejects a non-Q+128 seed address before native persistence',
    async (address) => {
      const send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => undefined);

      await handleBridge({
        type: 'SEED_STORED',
        payload: {
          requestId: REQUEST_ID,
          address,
          encryptedSeed: 'ciphertext',
          blockchain: 'TEST_NET_V3',
          revision: 7,
          ciphertextHash: CIPHERTEXT_HASH,
        },
      });

      expect(mockBackupSeed).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledWith({
        type: 'SEED_STORED_RESPONSE',
        payload: {
          requestId: REQUEST_ID,
          success: false,
          error: 'INVALID_REQUEST',
        },
      });
      send.mockRestore();
    },
  );

  it.each(['TEST_NET', 'MAIN_NET', 'TEST_NET_V4'])('rejects a seed backup for an unqualified network: %s', async blockchain => {
    const send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => undefined);
    await handleBridge({
      type: 'SEED_STORED',
      payload: {
        requestId: REQUEST_ID,
        address: ADDRESS,
        encryptedSeed: 'ciphertext',
        blockchain,
        revision: 1,
        ciphertextHash: CIPHERTEXT_HASH,
      },
    });
    expect(mockBackupSeed).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith({
      type: 'SEED_STORED_RESPONSE',
      payload: { requestId: REQUEST_ID, success: false, error: 'INVALID_REQUEST' },
    });
    send.mockRestore();
  });

  it('returns a correlated failure when durable seed backup fails', async () => {
    mockBackupSeed.mockRejectedValueOnce(new Error('disk full'));
    const send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => undefined);

    await handleBridge({
      type: 'SEED_STORED',
      payload: {
        requestId: REQUEST_ID,
        address: ADDRESS,
        encryptedSeed: 'ciphertext',
        blockchain: 'TEST_NET_V3',
        revision: 3,
        ciphertextHash: CIPHERTEXT_HASH,
      },
    });

    expect(send).toHaveBeenCalledWith({
      type: 'SEED_STORED_RESPONSE',
      payload: {
        requestId: REQUEST_ID,
        success: false,
        revision: 3,
        ciphertextHash: CIPHERTEXT_HASH,
        error: 'STORAGE_ERROR',
      },
    });
    send.mockRestore();
  });

  it('commits only the expected new global PIN after web backup success', async () => {
    await handleBridge({ type: 'WEB_APP_READY' });
    const send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => undefined);
    const change = NativeBridge.changePin('1234', '5678');
    await Promise.resolve();
    const requestId = lastPinChangeRequestId(send);

    await handleBridge({
      type: 'PIN_CHANGED',
      payload: { requestId, success: true, newPin: '5678' },
    });

    await expect(change).resolves.toEqual({ success: true, error: undefined });
    expect(mockStorePin).toHaveBeenCalledWith('5678');
    send.mockRestore();
  });

  it('fails a PIN change fast when the request cannot reach the page', async () => {
    await handleBridge({ type: 'WEB_APP_READY' });
    const send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => false);

    await expect(NativeBridge.changePin('1234', '5678')).resolves.toEqual({
      success: false,
      error: 'Web app is unavailable',
    });
    expect(Logger.error).toHaveBeenCalledWith(
      'NativeBridge',
      expect.stringContaining('CHANGE_PIN'),
    );
    // The reservation is released so the next attempt is not refused.
    send.mockImplementation(() => true);
    const retry = NativeBridge.changePin('1234', '5678', 1);
    await expect(retry).resolves.toEqual({
      success: false,
      error: NATIVE_PIN_CHANGE_AMBIGUOUS_ERROR,
    });
    send.mockRestore();
  });

  it('rejects a PIN_CHANGED response that does not match the pending request', async () => {
    await handleBridge({ type: 'WEB_APP_READY' });
    const send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => undefined);
    const change = NativeBridge.changePin('1234', '5678');
    await Promise.resolve();
    const requestId = lastPinChangeRequestId(send);

    await handleBridge({
      type: 'PIN_CHANGED',
      payload: { requestId, success: true, newPin: '9999' },
    });

    await expect(change).resolves.toEqual({
      success: false,
      error: 'PIN change response did not match the pending request',
    });
    expect(mockStorePin).not.toHaveBeenCalled();
    send.mockRestore();
  });

  it('fails the request when the expected PIN cannot be committed securely', async () => {
    mockStorePin.mockRejectedValueOnce(new Error('secure store unavailable'));
    await handleBridge({ type: 'WEB_APP_READY' });
    const send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => undefined);
    const change = NativeBridge.changePin('1234', '5678');
    await Promise.resolve();
    const requestId = lastPinChangeRequestId(send);

    await handleBridge({
      type: 'PIN_CHANGED',
      payload: { requestId, success: true, newPin: '5678' },
    });

    await expect(change).resolves.toEqual({
      success: false,
      error: NATIVE_PIN_COMMIT_ERROR,
    });
    send.mockRestore();
  });

  it('compensates a secure PIN write that committed before reporting failure', async () => {
    let effectiveSecurePin = '1234';
    let effectiveCiphertextPin = '1234';
    mockStorePin
      .mockImplementationOnce(pin => runAsPromise(() => {
        effectiveSecurePin = pin;
        throw new Error('marker write failed after secure commit');
      }))
      .mockImplementationOnce(pin => runAsPromise(() => {
        effectiveSecurePin = pin;
      }));
    await handleBridge({ type: 'WEB_APP_READY' });
    const send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => undefined);

    const original = NativeBridge.changePin('1234', '5678');
    await Promise.resolve();
    const originalRequestId = lastPinChangeRequestId(send);
    effectiveCiphertextPin = '5678';
    await handleBridge({
      type: 'PIN_CHANGED',
      payload: { requestId: originalRequestId, success: true, newPin: '5678' },
    });
    await expect(original).resolves.toEqual({
      success: false,
      error: NATIVE_PIN_COMMIT_ERROR,
    });
    expect(effectiveSecurePin).toBe('5678');

    const compensation = NativeBridge.changePin('5678', '1234', {
      acceptAlreadyTarget: true,
    });
    await Promise.resolve();
    const compensationRequestId = lastPinChangeRequestId(send);
    expect(compensationRequestId).not.toBe(originalRequestId);

    // Re-delivery of the original ACK is harmless while compensation owns the
    // request slot.
    await handleBridge({
      type: 'PIN_CHANGED',
      payload: { requestId: originalRequestId, success: true, newPin: '5678' },
    });
    effectiveCiphertextPin = '1234';
    await handleBridge({
      type: 'PIN_CHANGED',
      payload: { requestId: compensationRequestId, success: true, newPin: '1234' },
    });
    await expect(compensation).resolves.toEqual({ success: true, error: undefined });

    expect(effectiveCiphertextPin).toBe('1234');
    expect(effectiveSecurePin).toBe('1234');
    expect(mockStorePin.mock.calls.map(([pin]) => pin)).toEqual(['5678', '1234']);
    send.mockRestore();
  });

  it('ignores unsolicited PIN_CHANGED messages instead of storing their PIN', async () => {
    await handleBridge({
      type: 'PIN_CHANGED',
      payload: { requestId: REQUEST_ID, success: true, newPin: '9999' },
    });

    expect(mockStorePin).not.toHaveBeenCalled();
  });

  it('reserves a PIN change before readiness work so concurrent requests cannot race', async () => {
    await handleBridge({ type: 'WEB_APP_READY' });
    const send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => undefined);
    const first = NativeBridge.changePin('1234', '5678');
    const second = NativeBridge.changePin('1234', '9999');

    await expect(second).resolves.toEqual({
      success: false,
      error: 'A PIN change is already in progress',
    });
    await Promise.resolve();
    const requestId = lastPinChangeRequestId(send);
    await handleBridge({
      type: 'PIN_CHANGED',
      payload: { requestId, success: false, error: 'cancelled' },
    });
    await expect(first).resolves.toEqual({ success: false, error: 'cancelled' });
    send.mockRestore();
  });

  it.each([false, true])(
    'rejects a PIN change when a wipe starts during readiness (wipe finished: %s)',
    async (finishWipe) => {
      let finishReadiness: (() => void) | undefined;
      const readiness = jest.spyOn(NativeBridge, 'waitForWebAppReady').mockImplementationOnce(
        () => new Promise<void>((resolve) => { finishReadiness = resolve; }),
      );
      const send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => true);
      try {
        const change = NativeBridge.changePin('1234', '5678');
        NativeBridge.beginWalletClear();
        if (finishWipe) NativeBridge.endWalletClear();
        if (!finishReadiness) throw new Error('Readiness was not requested');
        finishReadiness();

        await expect(change).resolves.toEqual({
          success: false,
          error: 'Wallet clear is in progress',
        });
        expect(send.mock.calls.some(([message]) => message.type === 'CHANGE_PIN')).toBe(false);
        expect(mockStorePin).not.toHaveBeenCalled();

        NativeBridge.endWalletClear();
        send.mockImplementation(() => false);
        await expect(NativeBridge.changePin('1234', '5678')).resolves.toEqual({
          success: false,
          error: 'Web app is unavailable',
        });
      } finally {
        NativeBridge.endWalletClear();
        readiness.mockRestore();
        send.mockRestore();
      }
    },
  );

  it('ignores a late success after timeout and commits only the compensation target', async () => {
    jest.useFakeTimers();
    try {
      await handleBridge({ type: 'WEB_APP_READY' });
      const send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => undefined);
      const original = NativeBridge.changePin('1234', '5678', { timeoutMs: 10 });
      await Promise.resolve();
      const originalRequestId = lastPinChangeRequestId(send);

      jest.advanceTimersByTime(10);
      await expect(original).resolves.toEqual({
        success: false,
        error: NATIVE_PIN_CHANGE_AMBIGUOUS_ERROR,
      });

      const compensation = NativeBridge.changePin('5678', '1234', {
        timeoutMs: 100,
        acceptAlreadyTarget: true,
      });
      await Promise.resolve();
      const compensationRequestId = lastPinChangeRequestId(send);
      expect(compensationRequestId).not.toBe(originalRequestId);
      expect(send).toHaveBeenLastCalledWith({
        type: 'CHANGE_PIN',
        payload: {
          requestId: compensationRequestId,
          oldPin: '5678',
          newPin: '1234',
          acceptAlreadyTarget: true,
        },
      });

      // Model the original web rotation committing before timeout while its
      // acknowledgement is delivered only after compensation has started.
      await handleBridge({
        type: 'PIN_CHANGED',
        payload: { requestId: originalRequestId, success: true, newPin: '5678' },
      });
      expect(mockStorePin).not.toHaveBeenCalled();

      await handleBridge({
        type: 'PIN_CHANGED',
        payload: { requestId: compensationRequestId, success: true, newPin: '1234' },
      });
      await expect(compensation).resolves.toEqual({ success: true, error: undefined });
      expect(mockStorePin).toHaveBeenCalledTimes(1);
      expect(mockStorePin).toHaveBeenCalledWith('1234');
      send.mockRestore();
    } finally {
      jest.useRealTimers();
    }
  });

  it('orders compensation after a PIN commit that is still pending at timeout', async () => {
    jest.useFakeTimers();
    try {
      let releaseNewPinCommit!: () => void;
      const newPinCommitBlocked = new Promise<void>(resolve => {
        releaseNewPinCommit = resolve;
      });
      mockStorePin.mockImplementation(pin =>
        pin === '5678' ? newPinCommitBlocked : Promise.resolve(),
      );
      await handleBridge({ type: 'WEB_APP_READY' });
      const send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => undefined);
      const original = NativeBridge.changePin('1234', '5678', { timeoutMs: 10 });
      await Promise.resolve();
      const originalRequestId = lastPinChangeRequestId(send);

      const originalResponse = handleBridge({
        type: 'PIN_CHANGED',
        payload: { requestId: originalRequestId, success: true, newPin: '5678' },
      });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      for (let i = 0; i < 10 && mockStorePin.mock.calls.length === 0; i++) await Promise.resolve();
      expect(mockStorePin).toHaveBeenCalledWith('5678');

      jest.advanceTimersByTime(10);
      await expect(original).resolves.toEqual({
        success: false,
        error: NATIVE_PIN_CHANGE_AMBIGUOUS_ERROR,
      });

      const compensation = NativeBridge.changePin('5678', '1234', {
        timeoutMs: 100,
        acceptAlreadyTarget: true,
      });
      await Promise.resolve();
      const compensationRequestId = lastPinChangeRequestId(send);
      const compensationResponse = handleBridge({
        type: 'PIN_CHANGED',
        payload: { requestId: compensationRequestId, success: true, newPin: '1234' },
      });
      await Promise.resolve();
      expect(mockStorePin).toHaveBeenCalledTimes(1);

      releaseNewPinCommit();
      await Promise.all([originalResponse, compensationResponse]);
      await expect(compensation).resolves.toEqual({ success: true, error: undefined });
      expect(mockStorePin.mock.calls.map(([pin]) => pin)).toEqual(['5678', '1234']);
      send.mockRestore();
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not let a delayed compensation commit target a replacement wallet', async () => {
    jest.useFakeTimers();
    let generation = 1;
    jest.mocked(SeedStorageService).getWalletGeneration.mockImplementation(() => generation);
    jest.mocked(SeedStorageService).isWalletGenerationCurrent.mockImplementation(value => value === generation);
    let releaseCommit: (() => void) | undefined;
    mockStorePin.mockImplementationOnce(() => new Promise<void>(resolve => { releaseCommit = resolve; }));
    const send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => true);
    try {
      const original = NativeBridge.changePin('1234', '5678', { timeoutMs: 10 });
      await Promise.resolve();
      const originalResponse = handleBridge({
        type: 'PIN_CHANGED',
        payload: { requestId: lastPinChangeRequestId(send), success: true, newPin: '5678' },
      });
      for (let i = 0; i < 30 && !releaseCommit; i++) await Promise.resolve();
      expect(releaseCommit).toBeDefined();
      if (!releaseCommit) throw new Error('Secure PIN commit was not started');
      jest.advanceTimersByTime(10);
      await original;
      const compensation = NativeBridge.changePin('5678', '1234');
      await Promise.resolve();
      const compensationResponse = handleBridge({
        type: 'PIN_CHANGED',
        payload: { requestId: lastPinChangeRequestId(send), success: true, newPin: '1234' },
      });
      generation = 2;
      releaseCommit();
      await Promise.all([originalResponse, compensationResponse]);
      await expect(compensation).resolves.toEqual({ success: false, error: NATIVE_PIN_COMMIT_ERROR });
      expect(mockStorePin.mock.calls).toEqual([['5678']]);
    } finally {
      send.mockRestore();
      jest.useRealTimers();
    }
  });

  it('invalidates a pending PIN change before wipe and ignores its late response', async () => {
    await handleBridge({ type: 'WEB_APP_READY' });
    const send = jest.spyOn(NativeBridge, 'sendToWeb').mockImplementation(() => undefined);
    const change = NativeBridge.changePin('1234', '5678');
    await Promise.resolve();
    const requestId = lastPinChangeRequestId(send);

    NativeBridge.beginWalletClear();
    await expect(change).resolves.toEqual({
      success: false,
      error: 'Wallet clear is in progress',
    });
    NativeBridge.endWalletClear();

    // Model PIN_CHANGED arriving after native and web clear have completed.
    await handleBridge({
      type: 'PIN_CHANGED',
      payload: { requestId, success: true, newPin: '5678' },
    });
    expect(mockStorePin).not.toHaveBeenCalled();
    send.mockRestore();
  });
});


// These tests run with "ask for my PIN at every approval" off, the setting the
// earlier behaviour belongs to. The default before the stored value is known is on.
beforeEach(async () => {
  await setApprovalPinRequired(false);
});
