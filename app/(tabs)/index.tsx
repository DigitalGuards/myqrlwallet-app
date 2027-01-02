import { nativeMessage, type NativeKey } from '../../i18n/nativeMessage';
import { t } from '../../i18n';
import { useNativeLanguage } from '../../i18n/useNativeLanguage';
import { useEffect, useState, useRef, useCallback } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  type AppStateStatus,
  BackHandler,
  InteractionManager,
  Linking,
  Platform,
  StatusBar,
  Text,
  TouchableOpacity,
  View as RNView,
} from 'react-native';
import QRLWebView, { type QRLWebViewRef } from '../../components/QRLWebView';
import PinEntryModal from '../../components/PinEntryModal';
import QRScannerModal from '../../components/QRScannerModal';
import QuantumLoadingScreen from '../../components/QuantumLoadingScreen';
import WebViewService from '../../services/WebViewService';
import BiometricService from '../../services/BiometricService';
import SeedStorageService from '../../services/SeedStorageService';
import NativeBridge, { type NativeSecurityContext, type NativeQrScanRequest } from '../../services/NativeBridge';
import Logger from '../../services/Logger';
import Diagnostics from '../../services/Diagnostics';
import { createBackgroundLock } from '../../services/BackgroundLock';
import { GracePin } from '../../services/GracePin';
import { isApprovalPinRequired } from '../../services/ApprovalPin';
import { getLockDelayMs, subscribeLockDelay } from '../../services/LockDelay';
import EmbeddedRouteIntent from '../../services/EmbeddedRouteIntent';
import { waitForForegroundAuthorization } from '../../services/ForegroundAuthorization';
import { router, useFocusEffect, useIsFocused, usePathname } from 'expo-router';
import { createThemedStyles, usePalette, useResolvedTheme } from '../../theme/useAppTheme';

// Time threshold for showing loading screen (5 minutes in ms)
const LOADING_SCREEN_THRESHOLD_MS = 5 * 60 * 1000;

interface PendingUnlockPin {
  pin: string;
  context: NativeSecurityContext;
}

export default function WalletScreen() {
  useNativeLanguage();
  const palette = usePalette();
  const resolvedTheme = useResolvedTheme();
  const styles = useStyles();
  const [isAuthorized, setIsAuthorized] = useState(false);
  const [pinModalVisible, setPinModalVisible] = useState(false);
  const [pinModalTitle, setPinModalTitle] = useState<NativeKey>('pin.title');
  const [pinModalMessage, setPinModalMessage] = useState<NativeKey>('pin.enter');
  const [pendingPinAction, setPendingPinAction] = useState<((pin: string) => Promise<void>) | null>(null);
  const [qrScanRequest, setQrScanRequest] = useState<NativeQrScanRequest | null>(null);
  const [skipLoadingScreen, setSkipLoadingScreen] = useState(false);
  const [processingMessage, setProcessingMessage] = useState<NativeKey | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [isUnlocking, setIsUnlocking] = useState(false);
  const [isDeviceAuthenticating, setIsDeviceAuthenticating] = useState(false);
  const [isVerifyingPin, setIsVerifyingPin] = useState(false);
  const [authCheckNonce, setAuthCheckNonce] = useState(0);
  const [webViewDocumentLoaded, setWebViewDocumentLoaded] = useState(false);
  // Set when the WebView cannot show a document at all. A failure raised
  // before the first load start leaves initialDocumentStarted false, so the
  // authorization effect never runs and the lock overlay would sit on top of
  // the only working way out, which is the WebView's own Retry.
  const [documentError, setDocumentError] = useState<string | null>(null);
  // Covers the wallet while the app is away and the lock is held back by the
  // "lock after" delay. It needs no authentication to leave.
  const [coverVisible, setCoverVisible] = useState(false);
  const isFocused = useIsFocused();
  const pathname = usePathname();
  const appState = useRef(AppState.currentState);
  const webViewRef = useRef<QRLWebViewRef>(null);
  const pendingUnlockPin = useRef<PendingUnlockPin | null>(null);
  const hasRestoredSeeds = useRef<boolean>(false);
  const deviceLoginSetupTriggered = useRef<boolean>(false);
  const approvalPinOffTriggered = useRef<boolean>(false);
  const needsReauth = useRef(AppState.currentState !== 'active');
  const manualRetryRequired = useRef(false);
  const pinVerificationGeneration = useRef<number | null>(null);
  const activeQrScan = useRef<NativeQrScanRequest | null>(null);
  // Track when biometric auth is showing - iOS marks app as 'inactive' during biometric prompt
  const isAuthenticating = useRef(false);
  // Track when app went to background for loading screen threshold
  const backgroundedAt = useRef<number | null>(null);
  // Track if PIN change is in progress
  const pinChangeTriggered = useRef(false);
  // Show the "biometric is off for this app" hint at most once per app session
  const biometricOffNudgeShown = useRef(false);
  const initialDocumentStarted = useRef(false);
  const authAttemptGeneration = useRef(0);
  const mounted = useRef(true);
  // Mirrors of render state for the background lock, which outlives renders.
  const isAuthorizedRef = useRef(false);
  const documentErrorRef = useRef<string | null>(null);
  // True when the last unlock went through Device Login, so a return inside the
  // delay that holds no PIN cannot resume the unlocked state.
  const deviceLoginUnlocked = useRef(false);
  // The lock being decided came from leaving under a delay: keep the moment the
  // app was left for the long-absence loading screen.
  const leftUnderGrace = useRef(false);
  // The wallet page that was loaded when the app was left under a lock delay.
  const graceDocument = useRef<ReturnType<typeof NativeBridge.captureDocumentBinding>>(null);
  useEffect(() => {
    isAuthorizedRef.current = isAuthorized;
    documentErrorRef.current = documentError;
  }, [isAuthorized, documentError]);

  // The PIN that unlocked the wallet is held in memory only, bound to the
  // loaded page, so it can be handed back on return inside a lock delay.
  // Every unlock path remembers it, whatever the delay is at that moment, and
  // a lock clears it.
  const rememberUnlockPin = useCallback((pin: string) => {
    // With the approval PIN switch on there is no PIN to keep for the page.
    if (isApprovalPinRequired()) return;
    GracePin.remember(pin, NativeBridge.captureDocumentBinding());
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // Navigate to settings
  const navigateToSettings = useCallback(() => {
    Logger.debug('WalletScreen', 'Navigating to settings');
    router.push('/settings');
  }, []);

  // The wallet page's "dApps" row opens the app's own list
  const navigateToDApps = useCallback(() => {
    Logger.debug('WalletScreen', 'Navigating to dApp connections');
    router.push('/dapp-connections');
  }, []);

  // Hint shown only when a biometric IS enrolled on the device but turned OFF
  // for this app (the per-app Face ID / Touch ID toggle in Settings is off, from
  // a sticky "Don't Allow"). BiometricService classifies this precisely via a
  // biometrics-only probe, so not-enrolled and lockout never reach here. Without
  // the nudge, iOS silently presents the device-passcode sheet and the user
  // concludes Face ID is broken. Shown at most once per session.
  const showBiometricOffNudge = useCallback((biometricType?: 'face' | 'fingerprint' | 'iris' | null) => {
    if (biometricOffNudgeShown.current) return;
    biometricOffNudgeShown.current = true;
    const isIOS = Platform.OS === 'ios';
    const label =
      biometricType === 'fingerprint'
        ? (isIOS ? 'Touch ID' : t('biometric.fingerprint'))
        : biometricType === 'iris'
        ? t('biometric.iris')
        : biometricType === 'face'
        ? (isIOS ? 'Face ID' : t('biometric.face'))
        : t('biometric.generic');
    InteractionManager.runAfterInteractions(() => {
      Alert.alert(
        t('biometric.offTitle', { method: label }),
        t('biometric.offHint', { method: label }),
        [
          { text: t('common.openSettings'), onPress: () => { Linking.openSettings().catch(() => {}); } },
          { text: t('common.notNow'), style: 'cancel' },
        ]
      );
    });
  }, []);

  const resumePendingReauth = useCallback(() => {
    if (
      !needsReauth.current ||
      !initialDocumentStarted.current ||
      manualRetryRequired.current ||
      isAuthenticating.current ||
      AppState.currentState !== 'active'
    ) {
      return;
    }

    needsReauth.current = false;
    const timeSinceBackground = backgroundedAt.current
      ? Date.now() - backgroundedAt.current
      : Infinity;
    setSkipLoadingScreen(timeSinceBackground < LOADING_SCREEN_THRESHOLD_MS);
    setIsAuthorized(false);
    setAuthCheckNonce((value) => value + 1);
  }, []);

  // Handle device login unlock and send PIN to web
  const performDeviceLoginUnlock = useCallback(async (context: NativeSecurityContext) => {
    if (isAuthenticating.current) return;
    const attemptGeneration = authAttemptGeneration.current;
    const isAttemptBound = () => mounted.current &&
      attemptGeneration === authAttemptGeneration.current &&
      NativeBridge.isSecurityContextCurrent(context);
    Logger.debug('WalletScreen', 'Device Login unlock requested');
    // With the approval PIN switch on there is no PIN to give, so the device
    // prompt would ask for nothing. The page gets BIOMETRIC_SUCCESS with
    // authenticated false, the answer it already understands as a refusal.
    if (isApprovalPinRequired()) {
      Logger.debug('WalletScreen', 'Device Login unlock request answered without a prompt: the approval PIN switch is on');
      NativeBridge.sendBiometricResult(false);
      return;
    }
    isAuthenticating.current = true;
    setIsDeviceAuthenticating(true);
    try {
      const result = await BiometricService.getPinWithBiometric(isAttemptBound);
      if (!(await waitForForegroundAuthorization(isAttemptBound))) return;
      if (result.success && result.pin && isApprovalPinRequired()) {
        // The page never gets the PIN and nothing keeps it.
        deviceLoginUnlocked.current = true;
        Logger.debug('WalletScreen', 'Device Login succeeded, PIN kept from the page');
      } else if (
        result.success &&
        result.pin &&
        NativeBridge.sendUnlockWithPinForContext(result.pin, context)
      ) {
        deviceLoginUnlocked.current = true;
        rememberUnlockPin(result.pin);
        Logger.debug('WalletScreen', 'Device Login succeeded');
      } else {
        Logger.debug('WalletScreen', 'Device Login failed, cancelled, or became stale');
        if (result.biometricOffForApp) {
          showBiometricOffNudge(result.biometricType);
        }
      }
    } finally {
      isAuthenticating.current = false;
      if (mounted.current) setIsDeviceAuthenticating(false);
      resumePendingReauth();
    }
  }, [rememberUnlockPin, resumePendingReauth, showBiometricOffNudge]);

  // Handle PIN modal submission
  const handlePinSubmit = useCallback(async (pin: string) => {
    setPinModalVisible(false);
    if (pendingPinAction) {
      setPendingPinAction(null);
      await pendingPinAction(pin);
    }
  }, [pendingPinAction]);

  // Handle PIN modal cancel
  const handlePinCancel = useCallback(() => {
    setPinModalVisible(false);
    setPendingPinAction(null);
  }, []);

  // Show PIN modal with a callback
  const showPinModal = useCallback((
    action: (pin: string) => Promise<void>,
    title: NativeKey = 'pin.title',
    message: NativeKey = 'settings.enableLoginPin',
  ) => {
    setPinModalTitle(title);
    setPinModalMessage(message);
    setPendingPinAction(() => action);
    setPinModalVisible(true);
  }, []);

  // Handle seed stored event - Device Login prompt shown on next launch
  const handleSeedStored = useCallback((_address: string) => {
    // Device Login setup prompt is shown on app reopen, not immediately during import
  }, []);

  // Prompt user to enable Device Login
  const promptDeviceLoginSetup = useCallback(() => {
    Alert.alert(
      t('wallet.enableTitle'),
      t('wallet.enableHint'),
      [
        {
          text: t('common.notNow'),
          style: 'cancel',
          onPress: async () => {
            // Mark prompt as shown so we don't ask again
            await SeedStorageService.setBiometricPromptShown(true);
          },
        },
        {
          text: t('common.enable'),
          onPress: () => {
            // Show secure PIN modal
            showPinModal(async (pin: string) => {
              const setupResult = await BiometricService.setupDeviceLogin(pin);
              if (setupResult.success) {
                await SeedStorageService.setBiometricPromptShown(true);
                Alert.alert(t('common.success'), t('wallet.loginEnabled'));
              } else {
                Alert.alert(t('common.error'), setupResult.error ? nativeMessage(setupResult.error) : t('wallet.enableFailed'));
              }
            });
          },
        },
      ]
    );
  }, [showPinModal]);

  const closeQrScanner = useCallback(() => {
    activeQrScan.current = null;
    setQrScanRequest(null);
  }, []);

  // Handle QR scan request from web
  const handleQRScanRequest = useCallback((request: NativeQrScanRequest) => {
    Logger.debug('WalletScreen', 'QR scan requested from web');
    if (AppState.currentState !== 'active') {
      NativeBridge.sendQRCancelled(request);
      return;
    }
    activeQrScan.current = request;
    setQrScanRequest(request);
  }, []);

  // Handle QR scan result
  const handleQRScanResult = useCallback((data: string, request: NativeQrScanRequest | null) => {
    if (!request || activeQrScan.current !== request) return;
    if (data.length === 0 || data.length > 4096) {
      Logger.warn('WalletScreen', 'QR scan result exceeded the bridge budget');
      return;
    }
    Logger.debug('WalletScreen', `QR scan completed (${data.length} characters, payload redacted)`);
    // Send the scanned data to the WebView
    NativeBridge.sendQRResult(data, request);
    closeQrScanner();
  }, [closeQrScanner]);

  // Close QR scanner
  const handleQRScannerClose = useCallback((request: NativeQrScanRequest | null) => {
    if (!request || activeQrScan.current !== request) return;
    NativeBridge.sendQRCancelled(request);
    closeQrScanner();
  }, [closeQrScanner]);

  useEffect(() => {
    const unsubscribe = NativeBridge.onAuthorizationInvalidated(closeQrScanner);
    return () => {
      unsubscribe();
      if (activeQrScan.current) NativeBridge.sendQRCancelled(activeQrScan.current);
      activeQrScan.current = null;
    };
  }, [closeQrScanner]);

  // Only navigate if another screen is in front, and go back to this one.
  // replace('/') would mount a second WebView, which loads the wallet page
  // anew and orphans any live socket.io connection. The fresh page then
  // hits a reconnect storm behind CF's cold polling path.
  const returnToWallet = useCallback(() => {
    if (pathname !== '/') {
      router.dismissTo('/');
    }
  }, [pathname]);

  // Handle DAPP_SHOW_WEBVIEW - switch to WebView tab when dApp needs approval
  const handleDAppShowWebView = useCallback(() => {
    Logger.debug('WalletScreen', 'dApp requesting WebView focus');
    returnToWallet();
  }, [returnToWallet]);

  const handleWalletClearStarted = useCallback(() => {
    manualRetryRequired.current = true;
    needsReauth.current = false;
    pinVerificationGeneration.current = null;
    setIsVerifyingPin(false);
    authAttemptGeneration.current += 1;
    BiometricService.clearPendingSecurityOperations();
    pendingUnlockPin.current = null;
    hasRestoredSeeds.current = false;
    deviceLoginSetupTriggered.current = false;
    pinChangeTriggered.current = false;
    setPinModalVisible(false);
    setPendingPinAction(null);
    setProcessingMessage(null);
    setIsUnlocking(false);
    setIsAuthorized(false);
    setAuthError('Finishing wallet removal...');
    closeQrScanner();
  }, [closeQrScanner]);

  const handleWalletCleared = useCallback(() => {
    if (!mounted.current) return;
    authAttemptGeneration.current += 1;
    manualRetryRequired.current = false;
    needsReauth.current = true;
    pendingUnlockPin.current = null;
    setAuthError(null);
    // NativeBridge emits completion only after native and hosted storage agree.
    // A fresh state check can then open the empty wallet for a new import.
    resumePendingReauth();
  }, [resumePendingReauth]);

  // Register bridge callbacks
  useEffect(() => {
    NativeBridge.onBiometricUnlockRequest(performDeviceLoginUnlock);
    NativeBridge.onSeedStored(handleSeedStored);
    NativeBridge.onOpenNativeSettings(navigateToSettings);
    NativeBridge.onOpenNativeDApps(navigateToDApps);
    NativeBridge.onQRScanRequest(handleQRScanRequest);
    NativeBridge.onDAppShowWebView(handleDAppShowWebView);
    NativeBridge.onWalletClearStarted(handleWalletClearStarted);
    NativeBridge.onWalletCleared(handleWalletCleared);
  }, [
    performDeviceLoginUnlock,
    handleSeedStored,
    handleQRScanRequest,
    navigateToSettings,
    navigateToDApps,
    handleDAppShowWebView,
    handleWalletClearStarted,
    handleWalletCleared,
  ]);

  // Check wallet state and authenticate. Every error leaves an existing wallet
  // behind the native lock so transient storage failures cannot bypass it.
  useEffect(() => {
    if (
      !isFocused ||
      !initialDocumentStarted.current ||
      isAuthorized ||
      manualRetryRequired.current ||
      isAuthenticating.current ||
      AppState.currentState !== 'active'
    ) {
      return;
    }

    let cancelled = false;
    const attemptGeneration = ++authAttemptGeneration.current;
    const isAttemptBound = () =>
      mounted.current &&
      !cancelled &&
      attemptGeneration === authAttemptGeneration.current;
    const isAttemptCurrent = () => {
      if (!isAttemptBound()) return false;
      if (AppState.currentState !== 'active') {
        // A short inactive interval can finish a storage read before the
        // background lock runs. Resume this preflight when active returns.
        needsReauth.current = true;
        return false;
      }
      return true;
    };

    const authCheck = async () => {
      setIsUnlocking(true);
      setAuthError(null);
      try {
        const pendingWipe = await SeedStorageService.getPendingWalletWipe();
        if (pendingWipe) {
          BiometricService.clearPendingSecurityOperations();
          setAuthError('Finishing wallet removal...');
          await NativeBridge.clearWalletDurably();
          if (isAttemptCurrent()) {
            setAuthError(null);
            setIsAuthorized(true);
          }
          return;
        }

        const hasWallet = await SeedStorageService.hasWallet();
        if (!isAttemptCurrent()) return;
        if (!hasWallet) {
          setIsAuthorized(true);
          return;
        }

        const deviceLoginEnabled = await SeedStorageService.isBiometricEnabled();
        if (!isAttemptCurrent()) return;
        if (deviceLoginEnabled) {
          const context = NativeBridge.captureSecurityContext();
          isAuthenticating.current = true;
          setIsDeviceAuthenticating(true);
          let result;
          try {
            const isContextCurrent = () =>
              isAttemptBound() && NativeBridge.isSecurityContextCurrent(context);
            result = await BiometricService.getPinWithBiometric(isContextCurrent);
            // Successful login waits for foreground inside the service before
            // it reads the PIN. Keep a final delivery fence for all callers.
            if (result.success && !(await waitForForegroundAuthorization(isContextCurrent))) {
              if (isAttemptBound()) {
                manualRetryRequired.current = true;
                needsReauth.current = false;
                setAuthError('Device Login was interrupted. Try again or use your wallet PIN.');
              }
              return;
            }
          } finally {
            isAuthenticating.current = false;
            if (mounted.current) setIsDeviceAuthenticating(false);
            resumePendingReauth();
          }
          if (!isAttemptBound() || !NativeBridge.isSecurityContextCurrent(context)) return;

          if (result.success && result.pin && isAttemptCurrent()) {
            const pending = { pin: result.pin, context };
            deviceLoginUnlocked.current = true;
            if (isApprovalPinRequired()) {
              // The page never gets the PIN and nothing keeps it.
            } else if (NativeBridge.sendUnlockWithPinIfReady(result.pin, context)) {
              rememberUnlockPin(result.pin);
            } else {
              pendingUnlockPin.current = pending;
            }
            setIsAuthorized(true);
            return;
          }

          manualRetryRequired.current = true;
          needsReauth.current = false;
          setAuthError(result.error || 'Device Login did not complete. Try again or use your wallet PIN.');
          if (result.biometricOffForApp) {
            showBiometricOffNudge(result.biometricType);
          }
          return;
        }

        // Device Login is disabled, so the hosted wallet retains responsibility
        // for its normal PIN screen. The native overlay is not an extra factor.
        const [deviceLoginAvailable, promptAlreadyShown] = await Promise.all([
          BiometricService.isBiometricAvailable(),
          SeedStorageService.wasBiometricPromptShown(),
        ]);
        if (!isAttemptCurrent()) return;
        deviceLoginUnlocked.current = false;
        setIsAuthorized(true);
        if (deviceLoginAvailable && !promptAlreadyShown) promptDeviceLoginSetup();
      } catch (error) {
        Logger.error('WalletScreen', 'Wallet authorization check failed:', error);
        if (isAttemptBound()) {
          manualRetryRequired.current = true;
          needsReauth.current = false;
          setIsAuthorized(false);
          setAuthError('Wallet security state could not be verified. Please try again.');
        }
      } finally {
        if (isAttemptBound()) setIsUnlocking(false);
      }
    };

    void authCheck();
    return () => {
      cancelled = true;
      if (mounted.current && attemptGeneration === authAttemptGeneration.current) {
        setIsUnlocking(false);
        if (isAuthenticating.current) {
          manualRetryRequired.current = true;
          needsReauth.current = false;
        }
      }
    };
  }, [
    authCheckNonce,
    isAuthorized,
    isFocused,
    promptDeviceLoginSetup,
    rememberUnlockPin,
    resumePendingReauth,
    showBiometricOffNudge,
  ]);

  const retryAuthentication = useCallback(() => {
    if (
      isAuthenticating.current ||
      pinVerificationGeneration.current !== null ||
      AppState.currentState !== 'active'
    ) return;
    manualRetryRequired.current = false;
    needsReauth.current = false;
    authAttemptGeneration.current += 1;
    NativeBridge.invalidateAuthorization({ preservePendingDAppIntent: true });
    pendingUnlockPin.current = null;
    setAuthError(null);
    setIsUnlocking(false);
    setAuthCheckNonce((value) => value + 1);
  }, []);

  const unlockWithWalletPin = useCallback(() => {
    if (pinVerificationGeneration.current !== null || AppState.currentState !== 'active') return;
    // Choosing PIN immediately supersedes a pending Device Login result,
    // including when the user later cancels the PIN dialog.
    manualRetryRequired.current = true;
    needsReauth.current = false;
    const attemptGeneration = ++authAttemptGeneration.current;
    NativeBridge.invalidateAuthorization({ preservePendingDAppIntent: true });
    const context = NativeBridge.captureSecurityContext();
    pendingUnlockPin.current = null;
    setIsUnlocking(false);
    setAuthError(null);
    showPinModal(
      async (pin: string) => {
        const isCurrent = () =>
          mounted.current &&
          attemptGeneration === authAttemptGeneration.current &&
          AppState.currentState === 'active' &&
          NativeBridge.isSecurityContextCurrent(context);
        if (!isCurrent() || pinVerificationGeneration.current !== null) return;
        pinVerificationGeneration.current = attemptGeneration;
        setIsVerifyingPin(true);
        setIsUnlocking(true);
        setAuthError(null);
        try {
          const result = await NativeBridge.verifyPin(pin, 30000);
          if (!isCurrent()) return;
          if (!result.success) {
            setAuthError(result.error || 'Incorrect wallet PIN.');
            return;
          }

          if (isApprovalPinRequired()) {
            // The page never gets the PIN and nothing keeps it.
          } else if (NativeBridge.sendUnlockWithPinIfReady(pin, context)) {
            rememberUnlockPin(pin);
          } else {
            pendingUnlockPin.current = { pin, context };
          }
          manualRetryRequired.current = false;
          setIsAuthorized(true);
        } catch {
          if (isCurrent()) setAuthError('Wallet PIN could not be verified. Please try again.');
        } finally {
          if (pinVerificationGeneration.current === attemptGeneration) {
            pinVerificationGeneration.current = null;
            if (mounted.current) setIsVerifyingPin(false);
          }
          if (mounted.current && attemptGeneration === authAttemptGeneration.current) {
            setIsUnlocking(false);
          }
        }
      },
      'wallet.unlock',
      'wallet.unlockPin',
    );
  }, [showPinModal, rememberUnlockPin]);

  // Helper to mark app as needing re-auth
  const markForReauth = useCallback(() => {
    Logger.debug('WalletScreen', 'App backgrounded, marking for re-auth');
    Diagnostics.event('WalletScreen', 'app backgrounded, re-auth required');
    GracePin.clear();
    manualRetryRequired.current =
      manualRetryRequired.current ||
      isAuthenticating.current ||
      pinVerificationGeneration.current !== null;
    needsReauth.current = !manualRetryRequired.current;
    pinVerificationGeneration.current = null;
    setIsVerifyingPin(false);
    if (manualRetryRequired.current) {
      setAuthError('Login was interrupted. Try again or use your wallet PIN.');
    }
    authAttemptGeneration.current += 1;
    // A pairing link waiting for unlock survives the lock and keeps its expiry.
    NativeBridge.invalidateAuthorization({ preservePendingDAppIntent: true });
    BiometricService.clearPendingSecurityOperations('lock');
    hasRestoredSeeds.current = false;
    // Drop any PIN held between a successful biometric unlock and WEB_APP_READY.
    // A later authorized attempt must repopulate it.
    pendingUnlockPin.current = null;
    setPinModalVisible(false);
    setPendingPinAction(null);
    setIsUnlocking(false);
    setIsAuthorized(false);
    closeQrScanner();
    // The lock cover and the login belong to this screen, so it comes to the front.
    returnToWallet();
    if (!leftUnderGrace.current || backgroundedAt.current === null) backgroundedAt.current = Date.now();
    leftUnderGrace.current = false;
    // Don't reset web app ready - WebView is always mounted (off-screen) and maintains state
  }, [closeQrScanner, returnToWallet]);

  // The part of the lock that never waits for the "lock after" delay. It runs
  // when the app is left with the wallet unlocked and quiet. Each line ends
  // something that must not outlive the moment the app was left:
  //  - the generation bump cancels any native attempt bound to it
  //  - the PIN check, the pending PIN verification and the scan result are abandoned
  //  - pending security operations (PIN change, Device Login setup) are dropped
  //  - a PIN waiting for the page is dropped, the PIN dialog and QR scanner close
  // Only "the wallet is unlocked" waits: isAuthorized, the native authorization
  // and the PIN held for the delay stay as they are.
  const leaveForGrace = useCallback(() => {
    Diagnostics.event('WalletScreen', 'app left, lock held back by the lock delay');
    authAttemptGeneration.current += 1;
    pinVerificationGeneration.current = null;
    setIsVerifyingPin(false);
    NativeBridge.abandonOnLeave();
    BiometricService.clearPendingSecurityOperations('lock');
    pendingUnlockPin.current = null;
    setPinModalVisible(false);
    setPendingPinAction(null);
    setIsUnlocking(false);
    closeQrScanner();
    backgroundedAt.current = Date.now();
    leftUnderGrace.current = true;
    graceDocument.current = NativeBridge.captureDocumentBinding();
    setCoverVisible(true);
  }, [closeQrScanner]);

  // Nothing may wait when anything is in progress or the session is not a
  // plain unlocked one. Then the full lock runs at the trigger point.
  const isSessionQuiet = useCallback(
    () =>
      isAuthorizedRef.current &&
      documentErrorRef.current === null &&
      !needsReauth.current &&
      !manualRetryRequired.current &&
      !isAuthenticating.current &&
      pinVerificationGeneration.current === null &&
      pendingUnlockPin.current === null &&
      !pinChangeTriggered.current &&
      !deviceLoginSetupTriggered.current &&
      !BiometricService.hasPendingPinChange() &&
      !BiometricService.hasPendingDeviceLoginSetup() &&
      !approvalPinOffTriggered.current &&
      !BiometricService.hasPendingApprovalPinOff() &&
      NativeBridge.getIsWebAppReady(),
    [],
  );

  // Return inside the delay. The unlocked state resumes only for the same
  // loaded page that was there when the app was left. With the approval PIN
  // switch off the held PIN is handed to that page again, and a page that was
  // reloaded or is not ready cannot take it, so the lock runs. With the switch
  // on no PIN is held on purpose and a held one is never handed over, so the
  // check of the page itself carries that guard.
  const resumeWithinGrace = useCallback((): boolean => {
    const held = GracePin.peek();
    // Device Login is on and no PIN is held: the page could not sign without
    // a prompt, so the full lock runs.
    if (isApprovalPinRequired()) {
      GracePin.clear();
      const before = graceDocument.current;
      const now = NativeBridge.captureDocumentBinding();
      if (
        !before ||
        !now ||
        before.documentId !== now.documentId ||
        before.documentGeneration !== now.documentGeneration
      ) {
        return false;
      }
    } else if (!held) {
      if (deviceLoginUnlocked.current) return false;
    } else if (!NativeBridge.sendUnlockWithPinForDocument(held.pin, held)) {
      return false;
    }
    leftUnderGrace.current = false;
    // Sends APP_UNLOCKED (after the PIN above when one was sent) and then
    // flushes what was held while away.
    NativeBridge.releaseAwayHold();
    return true;
  }, []);

  // The lock outlives renders: its callbacks are read through this ref so the
  // away record survives a change of callback identity.
  const lockCallbacks = useRef({ markForReauth, leaveForGrace, isSessionQuiet, resumeWithinGrace });
  useEffect(() => {
    lockCallbacks.current = { markForReauth, leaveForGrace, isSessionQuiet, resumeWithinGrace };
  }, [markForReauth, leaveForGrace, isSessionQuiet, resumeWithinGrace]);

  // Auto-lock app when it goes to background
  // Platform-specific handling for iOS lifecycle quirks
  useEffect(() => {
    const backgroundLock = createBackgroundLock({
      isIOS: Platform.OS === 'ios',
      getCurrentState: () => AppState.currentState,
      isAuthenticating: () => BiometricService.isAuthenticationTransitionActive(),
      onLock: () => lockCallbacks.current.markForReauth(),
      getLockDelayMs,
      subscribeLockDelay,
      isQuiet: () => lockCallbacks.current.isSessionQuiet(),
      onLeave: () => lockCallbacks.current.leaveForGrace(),
      onResume: () => lockCallbacks.current.resumeWithinGrace(),
    });
    const unsubscribeAuthentication = BiometricService.onAuthenticationPromptSettled(
      () => backgroundLock.onAuthenticationSettled(),
    );
    const subscription = AppState.addEventListener('change', (nextAppState: AppStateStatus) => {
      backgroundLock.onChange(appState.current, nextAppState);
      if (nextAppState === 'active') setCoverVisible(false);

      // A previously unlocked session may authenticate once when it returns.
      if (appState.current !== 'active' && nextAppState === 'active') {
        resumePendingReauth();
      }

      // Notify WebView of every app state transition (single source of truth)
      NativeBridge.sendAppState(nextAppState);
      appState.current = nextAppState;
    });

    return () => {
      subscription.remove();
      unsubscribeAuthentication();
      backgroundLock.dispose();
    };
  }, [resumePendingReauth]);

  // Handle WebView load
  // Device Login auth is already handled in authCheck effect, which stores PIN in pendingUnlockPin
  const handleWebViewLoad = useCallback(() => {
    // WebView content loaded - web app will signal WEB_APP_READY when fully initialized
    setWebViewDocumentLoaded(true);
  }, []);

  const handleDocumentLoadStart = useCallback(() => {
    // The wrapper has reset bridge document authority before this callback.
    // Start initial auth in that context without waiting for authorized-only
    // WEB_APP_READY delivery. Later loads still invalidate every old attempt.
    initialDocumentStarted.current = true;
    setWebViewDocumentLoaded(false);
    manualRetryRequired.current =
      manualRetryRequired.current ||
      isAuthenticating.current ||
      pinVerificationGeneration.current !== null;
    needsReauth.current = !manualRetryRequired.current && AppState.currentState !== 'active';
    pinVerificationGeneration.current = null;
    setIsVerifyingPin(false);
    setPinModalVisible(false);
    setPendingPinAction(null);
    authAttemptGeneration.current += 1;
    // resetWebAppReady already discarded intents bound to an earlier document.
    NativeBridge.invalidateAuthorization({ preservePendingDAppIntent: true });
    closeQrScanner();
    pendingUnlockPin.current = null;
    hasRestoredSeeds.current = false;
    setIsAuthorized(false);
    setIsUnlocking(false);
    setAuthError(null);
    setAuthCheckNonce((value) => value + 1);
  }, [closeQrScanner]);

  // Handle WEB_APP_READY message from web - safe to send data now
  const handleWebAppReady = useCallback(async () => {
    Logger.debug('WalletScreen', 'Web app ready signal received');
    const documentSecurityContext = NativeBridge.captureSecurityContext();

    // Prevent double execution (web app may send WEB_APP_READY multiple times)
    if (hasRestoredSeeds.current) {
      Logger.debug('WalletScreen', 'Seeds already restored, skipping');
      return;
    }
    hasRestoredSeeds.current = true;

    // Send pending unlock PIN if we have one
    const pendingUnlock = pendingUnlockPin.current;
    if (pendingUnlock) {
      Logger.debug('WalletScreen', 'Sending pending unlock PIN to web');
      if (
        !isApprovalPinRequired() &&
        NativeBridge.sendUnlockWithPinForContext(pendingUnlock.pin, pendingUnlock.context)
      ) {
        rememberUnlockPin(pendingUnlock.pin);
      }
      pendingUnlockPin.current = null;
    }

    // Check if we need to restore any seeds
    let restoreSnapshot: Awaited<ReturnType<typeof SeedStorageService.getRestoreSnapshot>>;
    try {
      restoreSnapshot = await SeedStorageService.getRestoreSnapshot();
    } catch (error) {
      Logger.warn('WalletScreen', `Skipping stale seed restore: ${String(error)}`);
      return;
    }
    const { backups, generation, legacyAddressBackupCount } = restoreSnapshot;
    if (legacyAddressBackupCount > 0) {
      Logger.warn(
        'WalletScreen',
        `Preserved ${legacyAddressBackupCount} pre-QIP-55 seed backup(s) pending seed-aware migration`,
      );
      Alert.alert(
        t('wallet.legacyTitle'),
        t('wallet.legacyHint'),
      );
    }
    if (backups.length > 0) {
      Logger.debug('WalletScreen', `Restoring ${backups.length} seed backup(s)`);
      for (const backup of backups) {
        // A wipe invalidates the whole snapshot synchronously, even if this
        // callback was already awaiting AsyncStorage when removal began. An
        // app lock or document change independently invalidates bridge access.
        if (
          !SeedStorageService.isWalletGenerationCurrent(generation) ||
          !NativeBridge.isSecurityContextCurrent(documentSecurityContext)
        ) {
          Logger.debug('WalletScreen', 'Wallet changed during restore; dropping stale backups');
          return;
        }
        NativeBridge.sendRestoreSeed(
          backup.address,
          backup.encryptedSeed,
          backup.blockchain,
          backup.revision,
          backup.ciphertextHash,
        );
      }
    }
  }, [rememberUnlockPin]);

  // Register WEB_APP_READY handler
  useEffect(() => {
    NativeBridge.onWebAppReady(handleWebAppReady);
  }, [handleWebAppReady]);

  useEffect(() => {
    NativeBridge.setNativeAuthorization(isAuthorized);
  }, [isAuthorized]);

  // Handle pending operations from Settings screen when this screen regains focus.
  // Settings queues operations in BiometricService and calls router.back().
  // When this screen regains focus, we detect and execute the pending operation.
  // WebView must be active (visible) for the JS bridge to process messages reliably.
  useFocusEffect(
    useCallback(() => {
      if (!isAuthorized) return;

      if (BiometricService.consumePinChangeDroppedByLock()) {
        Alert.alert(
          t('settings.pinNotChanged'),
          t('wallet.pinChangeDropped'),
        );
      }

      // Check for a pending "stop asking for my PIN" confirmation. The wallet PIN
      // typed in Settings is checked with the page here, once.
      if (BiometricService.hasPendingApprovalPinOff() && !approvalPinOffTriggered.current) {
        approvalPinOffTriggered.current = true;
        setProcessingMessage('loading.checkPin');

        InteractionManager.runAfterInteractions(async () => {
          Logger.debug('WalletScreen', 'Checking the PIN to turn off the approval PIN switch');
          const result = await BiometricService.executePendingApprovalPinOff();

          setProcessingMessage(null);

          if (result.success) {
            Alert.alert(t('common.success'), t('settings.approvalPinOffDone'), [
              { text: t('common.ok'), onPress: () => router.push('/settings') }
            ]);
          } else {
            // The PIN was right but the change did not happen: say so truly.
            const [title, body] =
              result.reason === 'save'
                ? [t('settings.approvalPinNotSaved'), t('settings.approvalPinOffNotSaved')]
                : result.reason === 'stale'
                  ? [t('settings.approvalPinNotChanged'), t('settings.approvalPinOffStale')]
                  : [
                      t('settings.approvalPinNotChanged'),
                      result.error ? nativeMessage(result.error) : t('settings.approvalPinCheckFailed'),
                    ];
            Alert.alert(title, body, [{ text: t('common.ok'), onPress: () => router.push('/settings') }]);
          }

          approvalPinOffTriggered.current = false;
        });
      }

      // Check for pending Device Login setup
      if (BiometricService.hasPendingDeviceLoginSetup() && !deviceLoginSetupTriggered.current) {
        deviceLoginSetupTriggered.current = true;
        setProcessingMessage('loading.enableLogin');

        InteractionManager.runAfterInteractions(async () => {
          Logger.debug('WalletScreen', 'Executing queued Device Login setup');
          const result = await BiometricService.executePendingDeviceLoginSetup();

          setProcessingMessage(null);

          if (result.success) {
            Alert.alert(t('common.success'), t('wallet.loginEnabled'), [
              { text: t('common.ok'), onPress: () => router.push('/settings') }
            ]);
          } else {
            Alert.alert(t('common.error'), result.error ? nativeMessage(result.error) : t('wallet.enableFailed'), [
              { text: t('common.ok'), onPress: () => router.push('/settings') }
            ]);
          }

          deviceLoginSetupTriggered.current = false;
        });
      }

      // Check for pending PIN change
      if (BiometricService.hasPendingPinChange() && !pinChangeTriggered.current) {
        pinChangeTriggered.current = true;
        setProcessingMessage('loading.changePin');

        InteractionManager.runAfterInteractions(async () => {
          Logger.debug('WalletScreen', 'Executing queued PIN change');
          const result = await BiometricService.executePendingPinChange();

          setProcessingMessage(null);

          if (result.success) {
            if (result.error) {
              Alert.alert(t('common.warning'), nativeMessage(result.error), [
                { text: t('common.ok'), onPress: () => router.push('/settings') }
              ]);
            } else {
              Alert.alert(t('common.success'), t('wallet.pinChanged'), [
                { text: t('common.ok'), onPress: () => router.push('/settings') }
              ]);
            }
          } else {
            Alert.alert(t('common.error'), result.error ? nativeMessage(result.error) : t('wallet.changePinFailed'), [
              { text: t('common.ok'), onPress: () => router.push('/settings') }
            ]);
          }

          pinChangeTriggered.current = false;
        });
      }
    }, [isAuthorized])
  );

  // Another screen of the app covered the wallet page and is gone. On Android
  // the page stayed on the window under it and noticed nothing, so an approval
  // that opened meanwhile starts its window again, as after the lock cover.
  const wasCovered = useRef(false);
  useEffect(() => {
    if (isFocused && wasCovered.current) NativeBridge.sendAppUnlocked();
    wasCovered.current = !isFocused;
  }, [isFocused]);

  // Update session timestamp on screen focus
  useEffect(() => {
    if (isFocused && isAuthorized) {
      void WebViewService.updateLastSession();
    }
  }, [isFocused, isAuthorized]);

  // A qrlwallet.com link tapped outside the app cannot be loaded as a
  // document any more, so app/_layout.tsx recorded the matching wallet route.
  // Apply it only once the app is unlocked, and drop it while locked so a
  // stale tap cannot steer the wallet later.
  useEffect(() => {
    if (!isAuthorized || !webViewDocumentLoaded) return;
    const applyRoute = (route: string) => {
      webViewRef.current?.navigateToEmbeddedRoute(route);
    };
    const pending = EmbeddedRouteIntent.consume();
    if (pending) applyRoute(pending);
    return EmbeddedRouteIntent.subscribe((route) => {
      EmbeddedRouteIntent.clear();
      applyRoute(route);
    });
  }, [isAuthorized, webViewDocumentLoaded]);

  // Log WebView visibility changes
  useEffect(() => {
    Logger.debug('WalletScreen', `WebView visibility changed: isAuthorized=${isAuthorized}, webViewRef=${webViewRef.current ? 'exists' : 'null'}`);
  }, [isAuthorized]);

  // While locked, swallow the Android hardware back button. The WebView now
  // stays mounted under the lock overlay, so without this the back button
  // could navigate the WebView behind the lock. Returning true marks the
  // event handled; when unlocked we return false so normal back behaviour
  // (and the WebView's own back handler) applies.
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => !isAuthorized);
    return () => sub.remove();
  }, [isAuthorized]);

  return (
    <RNView style={styles.container}>
      <StatusBar
        barStyle={resolvedTheme === 'light' ? 'dark-content' : 'light-content'}
        backgroundColor={palette.background}
      />
      {/* Keep the WebView mounted AND on-screen at full size even while locked.
          Moving it off-screen (left/top:-9999) throttles its JS, which stalled
          the dApp-connect relay reconnect (reconnectAll) during re-auth on
          resume. Instead we leave it un-throttled and cover wallet content with
          an opaque lock overlay below while re-auth is pending. */}
      <RNView style={styles.webViewVisible}>
        <QRLWebView
          ref={webViewRef}
          onLoad={handleWebViewLoad}
          onDocumentLoadStart={handleDocumentLoadStart}
          onDocumentError={setDocumentError}
          skipLoadingScreen={skipLoadingScreen}
        />
      </RNView>
      {/* Opaque lock cover: hides wallet content during re-auth and blocks
          touches to the WebView underneath, while letting its JS keep running. */}
      {/* While the document itself is unusable there is no wallet content to
          cover, and the WebView is showing the error and its Retry button, so
          the overlay stands aside rather than sealing the app. */}
      {!isAuthorized && documentError === null && (
        <RNView
          style={styles.lockOverlay}
          pointerEvents="auto"
          accessibilityViewIsModal
          accessibilityLabel={t('wallet.lockedLabel')}
        >
          <Text style={styles.lockTitle}>{t('wallet.locked')}</Text>
          <Text style={styles.lockMessage}>
            {authError ? nativeMessage(authError) : t('wallet.authenticate')}
          </Text>
          {isUnlocking ? <ActivityIndicator color={palette.primary} size="small" /> : null}
          {!authError?.startsWith('Finishing wallet removal') ? (
            <RNView style={styles.lockActions}>
              <TouchableOpacity
                style={[styles.lockButton, styles.lockButtonPrimary]}
                onPress={retryAuthentication}
                disabled={isUnlocking || isDeviceAuthenticating}
                accessibilityRole="button"
              >
                <Text style={styles.lockButtonPrimaryText}>{t('wallet.tryLogin')}</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.lockButton, styles.lockButtonSecondary]}
                onPress={unlockWithWalletPin}
                disabled={isVerifyingPin}
                accessibilityRole="button"
              >
                <Text style={styles.lockButtonSecondaryText}>{t('wallet.usePin')}</Text>
              </TouchableOpacity>
            </RNView>
          ) : null}
        </RNView>
      )}
      {/* Same opaque cover as the lock, shown while the app is away and the
          lock is held back by the delay. It leaves on return with no check. */}
      {coverVisible && isAuthorized && documentError === null && (
        <RNView
          style={styles.lockOverlay}
          pointerEvents="auto"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          testID="wallet-privacy-cover"
        />
      )}
      <PinEntryModal
        visible={pinModalVisible}
        title={t(pinModalTitle)}
        message={t(pinModalMessage)}
        onSubmit={handlePinSubmit}
        onCancel={handlePinCancel}
      />
      <QRScannerModal
        key={qrScanRequest?.requestId ?? 'closed'}
        visible={qrScanRequest !== null}
        onScan={(data) => handleQRScanResult(data, qrScanRequest)}
        onClose={() => handleQRScannerClose(qrScanRequest)}
      />
      {/* Processing overlay - shown during operations like PIN change */}
      <QuantumLoadingScreen
        visible={!!processingMessage}
        customMessage={processingMessage ? t(processingMessage) : undefined}
      />
    </RNView>
  );
}

const useStyles = createThemedStyles((p) => ({
  container: {
    flex: 1,
    backgroundColor: p.background,
  },
  webViewVisible: {
    flex: 1,
  },
  // Opaque full-bleed cover shown over the (still on-screen, still running)
  // WebView while re-auth is pending, so wallet content is hidden without
  // throttling the WebView's JS by relocating it off-screen.
  lockOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: p.background,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 28,
  },
  lockTitle: {
    color: p.foreground,
    fontSize: 24,
    fontWeight: '700',
    marginBottom: 10,
  },
  lockMessage: {
    color: p.mutedForeground,
    fontSize: 14,
    lineHeight: 20,
    maxWidth: 360,
    textAlign: 'center',
    marginBottom: 20,
  },
  lockActions: {
    width: '100%',
    maxWidth: 340,
    gap: 10,
    marginTop: 18,
  },
  lockButton: {
    borderRadius: 12,
    paddingHorizontal: 18,
    paddingVertical: 14,
    alignItems: 'center',
  },
  lockButtonPrimary: {
    backgroundColor: p.primary,
  },
  lockButtonSecondary: {
    backgroundColor: p.elevated,
    borderColor: p.border,
    borderWidth: 1,
  },
  lockButtonPrimaryText: {
    color: p.primaryForeground,
    fontSize: 15,
    fontWeight: '700',
  },
  lockButtonSecondaryText: {
    color: p.foreground,
    fontSize: 15,
    fontWeight: '600',
  },
}));
