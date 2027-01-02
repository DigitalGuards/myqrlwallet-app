import { act, type ReactElement } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import { router } from 'expo-router';
import WalletScreen from '../../app/(tabs)/index';
import QRLWebView from '../../components/QRLWebView';
import QRScannerModal from '../../components/QRScannerModal';
import BiometricService from '../BiometricService';
import NativeBridge from '../NativeBridge';
import { GracePin } from '../GracePin';
import { resetLockDelayForTests, setLockDelay } from '../LockDelay';
import { isRecord } from '../guards';
import { runAsPromise } from '../runAsPromise';
import { setApprovalPinRequired } from '../ApprovalPin';

interface TestInstance {
  props: Record<string, unknown>;
  findByType: (type: unknown) => TestInstance;
  findAllByProps: (props: Record<string, unknown>) => TestInstance[];
}
interface TestRenderer {
  root: TestInstance;
  unmount: () => void;
  update: (element: ReactElement) => void;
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
const MIN = 60_000;

const mockClock: { value: number | null } = { value: 10_000 };
jest.mock('../../modules/sleep-clock', () => ({ sleepClockMs: () => mockClock.value }));
const mockInvalidationListeners = new Set<() => void>();
jest.mock('../../components/QRLWebView', () => 'QRLWebView');
jest.mock('../../components/PinEntryModal', () => 'PinEntryModal');
jest.mock('../../components/QRScannerModal', () => 'QRScannerModal');
jest.mock('../../components/QuantumLoadingScreen', () => 'QuantumLoadingScreen');
let mockPathname = '/';
jest.mock('expo-router', () => ({
  router: { push: jest.fn(), replace: jest.fn(), dismissTo: jest.fn() },
  usePathname: () => mockPathname,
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
  hasPendingApprovalPinOff: jest.fn(() => false),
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
  onOpenNativeDApps: jest.fn(),
  onQRScanRequest: jest.fn(),
  onDAppShowWebView: jest.fn(),
  onWalletClearStarted: jest.fn(),
  onWalletCleared: jest.fn(),
  onWebAppReady: jest.fn(),
}));

describe('WalletScreen with a lock delay', () => {
  let screen: TestRenderer | undefined;
  const listeners = new Set<(state: AppStateStatus) => void>();
  let original: AppStateStatus;
  const bridge = jest.mocked(NativeBridge);
  const forDocument = jest.spyOn(NativeBridge, 'sendUnlockWithPinForDocument');
  const setAuthorization = jest.spyOn(NativeBridge, 'setNativeAuthorization');
  const abandon = jest.spyOn(NativeBridge, 'abandonOnLeave');
  const clearOperations = jest.spyOn(BiometricService, 'clearPendingSecurityOperations');
  const biometric = jest.mocked(BiometricService);

  beforeEach(async () => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    listeners.clear();
    mockInvalidationListeners.clear();
    resetLockDelayForTests();
    GracePin.clear();
    mockClock.value = 10_000;
    mockPathname = '/';
    original = AppState.currentState;
    bridge.captureDocumentBinding.mockReturnValue(BINDING);
    bridge.getIsWebAppReady.mockReturnValue(true);
    bridge.sendUnlockWithPinIfReady.mockReturnValue(true);
    forDocument.mockReturnValue(true);
    biometric.isAuthenticationTransitionActive.mockReturnValue(false);
    biometric.getPinWithBiometric.mockResolvedValue({ success: true, pin: PIN });
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, callback) => {
      listeners.add(callback);
      return { remove: () => listeners.delete(callback) };
    });
    await setLockDelay('1m');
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
  async function mountUnlocked() {
    AppState.currentState = 'active';
    await act(async () => {
      screen = await nativeTestRenderer.create(<WalletScreen />);
    });
    await act(() => runAsPromise(() => {
      callProp(required(screen).root.findByType(QRLWebView).props, 'onDocumentLoadStart');
    }));
    await flush();
    // The unlock sent the PIN to the page and remembered it for the delay.
    expect(bridge.sendUnlockWithPinIfReady.mock.calls).toHaveLength(1);
    expect(setAuthorization).toHaveBeenLastCalledWith(true);
    bridge.invalidateAuthorization.mockClear();
    bridge.sendUnlockWithPinIfReady.mockClear();
  }
  async function transition(next: AppStateStatus) {
    await act(() => runAsPromise(() => {
      AppState.currentState = next;
      for (const listener of [...listeners]) listener(next);
    }));
  }
  async function wait(ms: number) {
    await act(() => runAsPromise(() => {
      mockClock.value = (mockClock.value ?? 0) + ms;
      jest.advanceTimersByTime(ms);
    }));
  }
  // After the lock the app asks again. Make that ask fail so the test sees the lock itself.
  function failNextUnlock() {
    biometric.getPinWithBiometric.mockResolvedValue({ success: false, error: 'cancelled' });
  }
  const cover = () => required(screen).root.findAllByProps({ testID: 'wallet-privacy-cover' });
  const locked = () => bridge.invalidateAuthorization.mock.calls.length > 0;

  it('remembers the unlock PIN in memory when a delay is set', async () => {
    await mountUnlocked();
    expect(GracePin.peek()).toEqual({ pin: PIN, ...BINDING });
  });

  it('remembers the unlock PIN whatever the delay is at unlock time', async () => {
    await setLockDelay('immediate');
    await mountUnlocked();
    expect(GracePin.peek()).toEqual({ pin: PIN, ...BINDING });
  });

  it('raised from right away to 1 minute after unlock: leaving and returning inside it re-sends the PIN', async () => {
    await setLockDelay('immediate');
    await mountUnlocked();
    await setLockDelay('1m');
    await transition('background');
    await wait(10_000);
    await transition('active');
    expect(locked()).toBe(false);
    expect(forDocument).toHaveBeenCalledWith(PIN, expect.objectContaining(BINDING));
  });

  it('locks fully on an in-delay return when Device Login is on and no PIN is held', async () => {
    await mountUnlocked();
    GracePin.clear();
    await transition('background');
    failNextUnlock();
    await transition('active');
    expect(locked()).toBe(true);
  });

  it('releases the page message hold on an in-delay return and not on a lock', async () => {
    await mountUnlocked();
    await transition('background');
    expect(bridge.releaseAwayHold.mock.calls).toHaveLength(0);
    await transition('active');
    expect(bridge.releaseAwayHold.mock.calls).toHaveLength(1);
  });

  it('keeps the moment the app was left when the delay ran out, for the loading screen', async () => {
    await setLockDelay('5m');
    await mountUnlocked();
    await transition('background');
    await wait(5 * MIN);
    expect(locked()).toBe(true);
    failNextUnlock();
    await transition('active');
    const props: Record<string, unknown> = required(screen).root.findByType(QRLWebView).props;
    expect(props.skipLoadingScreen).toBe(false);
  });

  it('keeps the wallet unlocked, covers it, and hands the PIN back on return inside the delay', async () => {
    await mountUnlocked();
    await transition('background');
    expect(locked()).toBe(false);
    expect(cover().length).toBeGreaterThan(0);
    await wait(MIN - 5000);
    await transition('active');
    expect(locked()).toBe(false);
    expect(cover()).toHaveLength(0);
    expect(forDocument).toHaveBeenCalledWith(PIN, expect.objectContaining(BINDING));
    expect(setAuthorization).toHaveBeenLastCalledWith(true);
  });

  it('ends everything that must not wait at once on leaving', async () => {
    await mountUnlocked();
    await act(() => runAsPromise(() => {
      required(bridge.onQRScanRequest.mock.calls[0])[0]({ requestId: 'scan', context: NativeBridge.captureSecurityContext() });
    }));
    expect(required(screen).root.findByType(QRScannerModal).props.visible).toBe(true);
    await transition('background');
    expect(required(screen).root.findByType(QRScannerModal).props.visible).toBe(false);
    expect(abandon).toHaveBeenCalledTimes(1);
    expect(clearOperations).toHaveBeenCalledWith('lock');
    expect(locked()).toBe(false);
  });

  it('locks by timer when the delay runs out and does not hand the PIN back', async () => {
    await mountUnlocked();
    await transition('background');
    await wait(MIN);
    expect(locked()).toBe(true);
    expect(GracePin.has()).toBe(false);
    forDocument.mockClear();
    await transition('active');
    expect(forDocument).not.toHaveBeenCalled();
  });

  it('keeps Settings open on a return inside the delay, and goes back to the wallet page after it', async () => {
    const dismissTo = jest.spyOn(router, 'dismissTo');
    await mountUnlocked();
    mockPathname = '/settings';
    await act(() => runAsPromise(() => { required(screen).update(<WalletScreen />); }));
    await transition('background');
    await wait(MIN - 5000);
    await transition('active');
    expect(locked()).toBe(false);
    expect(dismissTo).not.toHaveBeenCalled();
    await transition('background');
    failNextUnlock();
    mockClock.value = (mockClock.value ?? 0) + 2 * MIN;
    await transition('active');
    expect(locked()).toBe(true);
    expect(dismissTo.mock.calls).toEqual([['/']]);
  });

  it('locks on return when the clock check fails (time away at the delay)', async () => {
    await mountUnlocked();
    await transition('background');
    failNextUnlock();
    mockClock.value = (mockClock.value ?? 0) + 2 * MIN;
    await transition('active');
    expect(locked()).toBe(true);
    expect(GracePin.has()).toBe(false);
    expect(forDocument).not.toHaveBeenCalled();
  });

  it('locks on return when the clock went backwards', async () => {
    await mountUnlocked();
    await transition('background');
    failNextUnlock();
    mockClock.value = 1;
    await transition('active');
    expect(locked()).toBe(true);
    expect(GracePin.has()).toBe(false);
  });

  it('locks on return when the page cannot take the PIN (reloaded or not ready)', async () => {
    await mountUnlocked();
    await transition('background');
    failNextUnlock();
    forDocument.mockReturnValue(false);
    await transition('active');
    expect(locked()).toBe(true);
    expect(GracePin.has()).toBe(false);
  });

  it('clears the held PIN when the setting goes back to right away, and locks at the next change', async () => {
    await mountUnlocked();
    await transition('background');
    await setLockDelay('immediate');
    expect(GracePin.has()).toBe(false);
    await transition('active');
    expect(locked()).toBe(true);
    expect(forDocument).not.toHaveBeenCalled();
  });

  it('holds a screenshot-length iOS inactive blip as no event at all', async () => {
    await mountUnlocked();
    await transition('inactive');
    await wait(100);
    await transition('active');
    await wait(MIN * 2);
    expect(locked()).toBe(false);
    expect(abandon).not.toHaveBeenCalled();
  });

  it('does not wait when a Device Login result is still pending at leave', async () => {
    await mountUnlocked();
    biometric.isAuthenticationTransitionActive.mockReturnValue(true);
    await transition('background');
    expect(locked()).toBe(true);
    expect(abandon).not.toHaveBeenCalled();
  });

  it('locks at once, with a delay set, when the unlock was interrupted before leaving', async () => {
    biometric.getPinWithBiometric.mockResolvedValue({ success: false, error: 'cancelled' });
    AppState.currentState = 'active';
    await act(async () => {
      screen = await nativeTestRenderer.create(<WalletScreen />);
    });
    await act(() => runAsPromise(() => {
      callProp(required(screen).root.findByType(QRLWebView).props, 'onDocumentLoadStart');
    }));
    await flush();
    expect(GracePin.has()).toBe(false);
    bridge.invalidateAuthorization.mockClear();
    await transition('background');
    expect(locked()).toBe(true);
    expect(abandon).not.toHaveBeenCalled();
  });

  it('is exactly today with right away: lock at once, nothing held, no cover', async () => {
    await setLockDelay('immediate');
    await mountUnlocked();
    await transition('background');
    expect(locked()).toBe(true);
    expect(abandon).not.toHaveBeenCalled();
    expect(cover()).toHaveLength(0);
    await transition('active');
    expect(forDocument).not.toHaveBeenCalled();
  });
});


// These tests run with "ask for my PIN at every approval" off, the setting the
// earlier behaviour belongs to. The default before the stored value is known is on.
beforeEach(async () => {
  await setApprovalPinRequired(false);
});
