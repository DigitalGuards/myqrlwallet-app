import { act, type ReactElement } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import WalletScreen from '../../app/(tabs)/index';
import QRLWebView from '../../components/QRLWebView';
import BiometricService from '../BiometricService';
import NativeBridge from '../NativeBridge';
import { GracePin } from '../GracePin';
import { resetLockDelayForTests, setLockDelay } from '../LockDelay';
import { resetApprovalPinForTests, setApprovalPinRequired } from '../ApprovalPin';
import { isRecord } from '../guards';
import { runAsPromise } from '../runAsPromise';

interface TestInstance {
  props: Record<string, unknown>;
  findByType: (type: unknown) => TestInstance;
  findAllByProps: (props: Record<string, unknown>) => TestInstance[];
  children: unknown[];
}
interface TestRenderer {
  root: TestInstance;
  unmount: () => void;
}

function isNativeTestRenderer(value: unknown): value is {
  create: (element: ReactElement) => Promise<TestRenderer>;
} {
  return isRecord(value) && typeof value.create === 'function';
}
const nativeRendererModule: unknown = jest.requireActual('@react-native/jest-preset/jest/renderer');
if (!isNativeTestRenderer(nativeRendererModule)) throw new TypeError('Missing native test renderer');
const nativeTestRenderer = nativeRendererModule;

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new TypeError('Missing test value');
  return value;
}
function callProp(props: Record<string, unknown>, key: string, ...args: unknown[]): unknown {
  const callback = props[key];
  if (typeof callback !== 'function') throw new TypeError(`Missing callback ${key}`);
  return Reflect.apply(callback, props, args);
}

const PIN = '123456';
const BINDING = { documentGeneration: 3, documentId: 'doc-1' };

const mockClock: { value: number | null } = { value: 10_000 };
jest.mock('../../modules/sleep-clock', () => ({ sleepClockMs: () => mockClock.value }));
const mockInvalidationListeners = new Set<() => void>();
jest.mock('../../components/QRLWebView', () => 'QRLWebView');
jest.mock('../../components/PinEntryModal', () => 'PinEntryModal');
jest.mock('../../components/QRScannerModal', () => 'QRScannerModal');
jest.mock('../../components/QuantumLoadingScreen', () => 'QuantumLoadingScreen');
jest.mock('expo-router', () => ({
  router: { push: jest.fn(), replace: jest.fn() },
  usePathname: () => '/',
  useIsFocused: () => true,
  useFocusEffect: jest.fn(),
}));
jest.mock('../Logger', () => ({ debug: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../WebViewService', () => ({ updateLastSession: jest.fn() }));
jest.mock('../SeedStorageService', () => ({
  getPendingWalletWipe: jest.fn(() => Promise.resolve(null)),
  hasWallet: jest.fn(() => Promise.resolve(true)),
  isBiometricEnabled: jest.fn(() => Promise.resolve(true)),
}));
jest.mock('../BiometricService', () => ({
  getPinWithBiometric: jest.fn(),
  isAuthenticationPromptActive: jest.fn(() => false),
  isAuthenticationTransitionActive: jest.fn(() => false),
  onAuthenticationPromptSettled: jest.fn(() => jest.fn()),
  clearPendingSecurityOperations: jest.fn(),
  hasPendingPinChange: jest.fn(() => false),
  hasPendingDeviceLoginSetup: jest.fn(() => false),
}));
jest.mock('../NativeBridge', () => ({
  captureSecurityContext: jest.fn(() => ({ walletGeneration: 0, documentGeneration: 0, authorizationGeneration: 0, documentId: null })),
  captureDocumentBinding: jest.fn(),
  getIsWebAppReady: jest.fn(() => true),
  isSecurityContextCurrent: jest.fn(() => true),
  invalidateAuthorization: jest.fn(() => {
    for (const listener of mockInvalidationListeners) listener();
  }),
  abandonOnLeave: jest.fn(),
  verifyPin: jest.fn(() => Promise.resolve({ success: true })),
  releaseAwayHold: jest.fn(),
  sendAppUnlocked: jest.fn(),
  onAuthorizationInvalidated: jest.fn((listener: () => void) => {
    mockInvalidationListeners.add(listener);
    return () => mockInvalidationListeners.delete(listener);
  }),
  setNativeAuthorization: jest.fn(),
  sendAppState: jest.fn(),
  sendQRResult: jest.fn(() => true),
  sendQRCancelled: jest.fn(() => true),
  sendUnlockWithPinIfReady: jest.fn(() => true),
  sendUnlockWithPinForContext: jest.fn(() => true),
  sendUnlockWithPinForDocument: jest.fn(() => true),
  onBiometricUnlockRequest: jest.fn(),
  onSeedStored: jest.fn(),
  onOpenNativeSettings: jest.fn(),
  onQRScanRequest: jest.fn(),
  onDAppShowWebView: jest.fn(),
  onWalletClearStarted: jest.fn(),
  onWalletCleared: jest.fn(),
  onWebAppReady: jest.fn(),
}));

describe('WalletScreen and the approval PIN switch', () => {
  let screen: TestRenderer | undefined;
  const listeners = new Set<(state: AppStateStatus) => void>();
  let original: AppStateStatus;
  const bridge = jest.mocked(NativeBridge);
  const forDocument = jest.spyOn(NativeBridge, 'sendUnlockWithPinForDocument');
  const biometric = jest.mocked(BiometricService);
  const setAuthorization = jest.spyOn(NativeBridge, 'setNativeAuthorization');
  const appUnlocked = jest.spyOn(NativeBridge, 'sendAppUnlocked');

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    listeners.clear();
    mockInvalidationListeners.clear();
    resetLockDelayForTests();
    resetApprovalPinForTests();
    GracePin.clear();
    mockClock.value = 10_000;
    original = AppState.currentState;
    bridge.captureDocumentBinding.mockReturnValue(BINDING);
    bridge.getIsWebAppReady.mockReturnValue(true);
    bridge.sendUnlockWithPinIfReady.mockReturnValue(true);
    bridge.sendUnlockWithPinForContext.mockReturnValue(true);
    forDocument.mockReturnValue(true);
    biometric.isAuthenticationTransitionActive.mockReturnValue(false);
    biometric.getPinWithBiometric.mockResolvedValue({ success: true, pin: PIN });
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, callback) => {
      listeners.add(callback);
      return { remove: () => listeners.delete(callback) };
    });
  });
  afterEach(async () => {
    if (screen) await act(() => runAsPromise(() => { screen?.unmount(); }));
    screen = undefined;
    AppState.currentState = original;
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  async function flush() {
    await act(async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
  }
  async function mountAndUnlockWithDeviceLogin() {
    AppState.currentState = 'active';
    await act(async () => {
      screen = await nativeTestRenderer.create(<WalletScreen />);
    });
    await act(() => runAsPromise(() => {
      callProp(required(screen).root.findByType(QRLWebView).props, 'onDocumentLoadStart');
    }));
    await flush();
  }
  async function transition(next: AppStateStatus) {
    await act(() => runAsPromise(() => {
      AppState.currentState = next;
      for (const listener of [...listeners]) listener(next);
    }));
  }
  function isTestInstance(value: unknown): value is TestInstance {
    return isRecord(value) && Array.isArray(value.children);
  }
  const textOf = (node: TestInstance): string =>
    node.children
      .map((child) => {
        if (typeof child === 'string') return child;
        return isTestInstance(child) ? textOf(child) : '';
      })
      .join('');

  describe('with the switch on', () => {
    beforeEach(async () => {
      await setApprovalPinRequired(true);
      bridge.sendUnlockWithPinIfReady.mockClear();
    });

    it('does not hand the PIN to the page after Device Login at start, and keeps none', async () => {
      await mountAndUnlockWithDeviceLogin();
      expect(biometric.getPinWithBiometric.mock.calls).toHaveLength(1);
      expect(bridge.sendUnlockWithPinIfReady.mock.calls).toHaveLength(0);
      expect(bridge.sendUnlockWithPinForContext.mock.calls).toHaveLength(0);
      expect(GracePin.has()).toBe(false);
      expect(setAuthorization).toHaveBeenLastCalledWith(true);
    });

    it('does not hand over or keep a PIN when the page asks for a Device Login unlock', async () => {
      await mountAndUnlockWithDeviceLogin();
      biometric.getPinWithBiometric.mockClear();
      const request = required(bridge.onBiometricUnlockRequest.mock.calls[0])[0];
      await act(async () => { await request(NativeBridge.captureSecurityContext()); });
      expect(biometric.getPinWithBiometric.mock.calls).toHaveLength(1);
      expect(bridge.sendUnlockWithPinForContext.mock.calls).toHaveLength(0);
      expect(GracePin.has()).toBe(false);
    });

    it('does not send a PIN that was waiting for the page to be ready', async () => {
      bridge.sendUnlockWithPinIfReady.mockReturnValue(false);
      await mountAndUnlockWithDeviceLogin();
      const ready = required(bridge.onWebAppReady.mock.calls.at(-1))[0];
      await act(async () => { await ready(); });
      expect(bridge.sendUnlockWithPinForContext.mock.calls).toHaveLength(0);
      expect(GracePin.has()).toBe(false);
    });

    it('does not hand over or keep the typed wallet PIN after a PIN unlock', async () => {
      biometric.getPinWithBiometric.mockResolvedValue({ success: false, error: 'cancelled' });
      await mountAndUnlockWithDeviceLogin();
      const usePin = required(
        required(screen).root
          .findAllByProps({ accessibilityRole: 'button' })
          .find((node) => node.props.onPress && textOf(node) === 'Use Wallet PIN'),
      );
      await act(() => runAsPromise(() => { callProp(usePin.props, 'onPress'); }));
      const modal = required(screen).root.findByType('PinEntryModal');
      await act(async () => { await callProp(modal.props, 'onSubmit', PIN); });
      await flush();
      expect(bridge.verifyPin.mock.calls.length).toBeGreaterThan(0);
      expect(bridge.sendUnlockWithPinIfReady.mock.calls).toHaveLength(0);
      expect(GracePin.has()).toBe(false);
      expect(setAuthorization).toHaveBeenLastCalledWith(true);
    });

    it('returns inside the lock delay without a PIN, stays unlocked, and sends nothing', async () => {
      await setLockDelay('1m');
      await mountAndUnlockWithDeviceLogin();
      await transition('background');
      await act(() => runAsPromise(() => { jest.advanceTimersByTime(1000); mockClock.value = 11_000; }));
      await transition('active');
      expect(bridge.invalidateAuthorization.mock.calls.length).toBe(1);
      expect(forDocument).not.toHaveBeenCalled();
    });

    it('tells the page the cover lifted on an in-delay return, with no PIN sent', async () => {
      await setLockDelay('1m');
      await mountAndUnlockWithDeviceLogin();
      await transition('background');
      expect(appUnlocked.mock.calls).toHaveLength(0);
      await transition('active');
      expect(appUnlocked.mock.calls).toHaveLength(1);
      expect(forDocument).not.toHaveBeenCalled();
    });

    it('keeps the PIN from the page across a lock and a new unlock when the phone check is all that was passed', async () => {
      await mountAndUnlockWithDeviceLogin();
      expect(bridge.sendUnlockWithPinIfReady.mock.calls).toHaveLength(0);
      // Leave and come back with the lock right away: Device Login runs again.
      await transition('background');
      await transition('active');
      await flush();
      expect(biometric.getPinWithBiometric.mock.calls).toHaveLength(2);
      expect(bridge.sendUnlockWithPinIfReady.mock.calls).toHaveLength(0);
      expect(bridge.sendUnlockWithPinForContext.mock.calls).toHaveLength(0);
      expect(GracePin.has()).toBe(false);
    });

    it('never hands over a PIN that was held before the switch went on', async () => {
      await setLockDelay('1m');
      await mountAndUnlockWithDeviceLogin();
      GracePin.remember(PIN, BINDING);
      await transition('background');
      await transition('active');
      expect(forDocument).not.toHaveBeenCalled();
      expect(GracePin.has()).toBe(false);
    });
  });

  describe('with the switch off', () => {
    beforeEach(async () => {
      await setApprovalPinRequired(false);
    });

    it('hands the PIN to the page after Device Login and keeps it for the delay', async () => {
      await mountAndUnlockWithDeviceLogin();
      expect(bridge.sendUnlockWithPinIfReady.mock.calls).toHaveLength(1);
      expect(GracePin.peek()).toEqual({ pin: PIN, ...BINDING });
    });

    it('sends the PIN first and then APP_UNLOCKED on an in-delay return, and nothing when it locks instead', async () => {
      await setLockDelay('1m');
      await mountAndUnlockWithDeviceLogin();
      await transition('background');
      await transition('active');
      expect(forDocument).toHaveBeenCalledTimes(1);
      expect(appUnlocked.mock.calls).toHaveLength(1);
      expect(forDocument.mock.invocationCallOrder[0]).toBeLessThan(appUnlocked.mock.invocationCallOrder[0] ?? 0);
      appUnlocked.mockClear();
      biometric.getPinWithBiometric.mockResolvedValue({ success: false, error: 'cancelled' });
      await transition('background');
      forDocument.mockReturnValue(false);
      await transition('active');
      expect(appUnlocked.mock.calls).toHaveLength(0);
    });

    it('sends a PIN that was waiting for the page to be ready', async () => {
      bridge.sendUnlockWithPinIfReady.mockReturnValue(false);
      await mountAndUnlockWithDeviceLogin();
      const ready = required(bridge.onWebAppReady.mock.calls.at(-1))[0];
      await act(async () => { await ready(); });
      expect(bridge.sendUnlockWithPinForContext.mock.calls).toHaveLength(1);
    });

    it('hands the typed wallet PIN over after a PIN unlock', async () => {
      biometric.getPinWithBiometric.mockResolvedValue({ success: false, error: 'cancelled' });
      await mountAndUnlockWithDeviceLogin();
      const usePin = required(
        required(screen).root
          .findAllByProps({ accessibilityRole: 'button' })
          .find((node) => node.props.onPress && textOf(node) === 'Use Wallet PIN'),
      );
      await act(() => runAsPromise(() => { callProp(usePin.props, 'onPress'); }));
      const modal = required(screen).root.findByType('PinEntryModal');
      await act(async () => { await callProp(modal.props, 'onSubmit', PIN); });
      await flush();
      expect(bridge.sendUnlockWithPinIfReady.mock.calls).toHaveLength(1);
      expect(GracePin.has()).toBe(true);
    });

    it('answers a page request for a Device Login unlock by sending the PIN', async () => {
      await mountAndUnlockWithDeviceLogin();
      bridge.sendUnlockWithPinForContext.mockClear();
      const request = required(bridge.onBiometricUnlockRequest.mock.calls[0])[0];
      await act(async () => { await request(NativeBridge.captureSecurityContext()); });
      expect(bridge.sendUnlockWithPinForContext.mock.calls).toHaveLength(1);
    });
  });
});
