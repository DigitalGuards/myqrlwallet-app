import type { RefObject } from 'react';
import { type AppStateStatus, BackHandler, Share, Platform, Linking } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as Crypto from 'expo-crypto';
import * as Haptics from 'expo-haptics';
import type WebView from 'react-native-webview';
import SeedStorageService from './SeedStorageService';
import DAppConnectionStore, { parseDAppPairings } from './DAppConnectionStore';
import WebViewService from './WebViewService';
import Logger from './Logger';
import Diagnostics from './Diagnostics';
import { isWalletOwnHost } from './ExternalLinkPolicy';
import { resolveDAppReturn } from './DAppReturnPolicy';
import { isQrlAddress } from './QrlAddress';
import { isRecord } from './guards';
import { NATIVE_WALLET_BLOCKCHAIN } from './NativeWalletProfile';
import DeviceLoginState from './DeviceLoginState';
import { GracePin, type GraceBinding } from './GracePin';
import { isApprovalPinRequired, subscribeApprovalPin } from './ApprovalPin';
import { parseConnectDiagnostic } from './ConnectDiagnostic';
import { isLanguage, type Language } from '../i18n/languages';
import { applyLanguage, restoreLanguagePreference, savedLanguagePreference } from '../i18n/preference';
import { saveChosenFile } from '../modules/chosen-file';
import {
  applyTheme,
  getThemeSnapshot,
  restoreThemeWithinDeadline,
  savedThemePreference,
  subscribeTheme,
} from '../theme/preference';
import { isThemePreference, type ThemePreference } from '../theme/themes';

export const NATIVE_PIN_COMMIT_ERROR = 'Native secure PIN commit failed';
export const NATIVE_PIN_CHANGE_AMBIGUOUS_ERROR = 'Native PIN change outcome is ambiguous';

const REQUEST_ID_PATTERN = /^[0-9a-f]{32}$/;
/** A SHA-512, as the Proof page writes it. */
const FILE_FINGERPRINT_PATTERN = /^[0-9a-f]{128}$/;
const CHANNEL_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PIN_PATTERN = /^\d{4,6}$/;
const MAX_CLIPBOARD_CHARS = 64 * 1024;
/** How long copied seed material may sit on the clipboard. */
const SENSITIVE_CLIPBOARD_TTL_MS = 60 * 1000;
const MAX_SHARE_TEXT_CHARS = 64 * 1024;
const MAX_SHARE_TITLE_CHARS = 256;
const MAX_LOG_CHARS = 4096;
const MAX_CONTACTS = 500;
const MAX_CONTACTS_JSON_CHARS = 256 * 1024;
const MAX_DAPP_NAME_CHARS = 128;
const MAX_DAPP_URL_CHARS = 2048;
// The wallet holds at most 10 accounts and a PIN change backs each up, then the
// rollback wave repeats it, so twice that stays queued before a flooding page
// is refused.
const MAX_QUEUED_SEED_WRITES = 20;
const DAPP_INTENT_TTL_MS = 120000;
// Shorter than the intent TTL so a stuck storage read cannot hold a pairing link until it expires.
const AUTHORIZED_SYNC_TIMEOUT_MS = 30000;
// dApp events the page sends while the wallet is locked wait for unlock.
const MAX_HELD_DAPP_CONNECTIONS = 16;
const MAX_HELD_DAPP_PAYLOAD_CHARS = 8192;

/** The page chooses message types, so only a fixed safe charset and length reach the diagnostics ring. */
function safeLogType(type: string): string {
  return type.replace(/[^A-Za-z0-9_]/g, '?').slice(0, 32);
}

export interface NativeSecurityContext {
  walletGeneration: number;
  documentGeneration: number;
  authorizationGeneration: number;
  documentId: string | null;
}

export interface NativeQrScanRequest {
  readonly requestId: string;
  readonly context: Readonly<NativeSecurityContext>;
}

interface PendingDAppIntent {
  uri: string;
  walletGeneration: number;
  documentId: string | null;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}

function createRequestId(): string {
  return Array.from(Crypto.getRandomBytes(16), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function isValidContact(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const contact = value;
  return (
    typeof contact.id === 'string' &&
    contact.id.length > 0 &&
    contact.id.length <= 128 &&
    typeof contact.name === 'string' &&
    contact.name.length > 0 &&
    contact.name.length <= 128 &&
    typeof contact.address === 'string' &&
    isQrlAddress(contact.address) &&
    typeof contact.createdAt === 'number' &&
    Number.isSafeInteger(contact.createdAt) &&
    contact.createdAt >= 0
  );
}

export interface NativePinChangeOptions {
  timeoutMs?: number;
  acceptAlreadyTarget?: boolean;
}

/** Parse the only URL class a privileged hosted WebView may open externally. */
export function parseExternalHttpUrl(value: string): string | null {
  if (value.length === 0 || value.length > 2048 || value.trim() !== value) return null;
  try {
    const parsed = new URL(value);
    const hostname = parsed.hostname.toLowerCase();
    // Loopback is a development convenience. A release build opening a local
    // service in the browser is never something the wallet needs.
    const isLoopback =
      __DEV__ &&
      (hostname === 'localhost' ||
        hostname.endsWith('.localhost') ||
        hostname === '127.0.0.1' ||
        hostname === '[::1]');
    if (
      (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.hostname === ''
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function parseDAppMetadataUrl(value: string): string | null {
  const parsedValue = parseExternalHttpUrl(value);
  if (!parsedValue) return null;
  const parsed = new URL(parsedValue);
  if (parsed.protocol === 'https:') return parsedValue;
  if (
    __DEV__ &&
    parsed.protocol === 'http:' &&
    (parsed.hostname.toLowerCase() === 'localhost' ||
      parsed.hostname.toLowerCase().endsWith('.localhost') ||
      ['127.0.0.1', '[::1]'].includes(parsed.hostname.toLowerCase()))
  ) {
    return parsedValue;
  }
  return null;
}

/**
 * Message types that can be received from the WebView
 */
export type WebToNativeMessageType =
  | 'LANGUAGE_CHANGED'
  | 'THEME_CHANGED' // The user picked a theme with the wallet's own Theme row
  | 'SCAN_QR'
  | 'COPY_TO_CLIPBOARD'
  | 'SHARE'
  | 'TX_CONFIRMED'
  | 'LOG'
  | 'OPEN_URL' // Open external URL in device browser
  | 'SAVE_FILE' // Copy the file chosen last in the page into the phone's Downloads
  | 'HAPTIC' // Trigger haptic feedback
  // Seed persistence messages
  | 'SEED_STORED' // Web stored encrypted seed, native should backup
  | 'DEVICE_CREDENTIAL_REQUEST' // Get/create the hardware-backed v5 wallet factor
  | 'REQUEST_BIOMETRIC_UNLOCK' // Web asks native to unlock with biometric
  | 'WALLET_CLEARED' // Web confirmed it cleared localStorage
  | 'WEB_APP_READY' // Web app is fully initialized and ready to receive data
  | 'WEB_DOCUMENT_READY' // Web echoes the native document challenge
  | 'PIN_VERIFIED' // Web responds to PIN verification request
  | 'PIN_CHANGED' // Web responds to PIN change request
  | 'CONTACTS_UPDATED' // Web address book changed, native should back it up
  // Navigation messages
  | 'OPEN_NATIVE_SETTINGS' // Request native app to open its settings screen
  | 'OPEN_NATIVE_DAPPS' // Request native app to open its list of connected dApps
  // DApp Connect messages
  | 'DAPP_SHOW_WEBVIEW' // Request native to show/focus WebView tab (for approval)
  | 'DAPP_CONNECTED' // Notify native that a dApp connected
  | 'DAPP_DISCONNECTED' // Notify native that a dApp disconnected
  | 'DAPP_PAIRINGS' // Every pairing the page holds, and since when its dApp is away
  | 'DAPP_DISCONNECT_RESPONSE' // Correlated durable dApp disconnect result
  | 'DAPP_HAPTIC' // Trigger haptic for dApp approve/reject
  | 'CONNECT_DIAGNOSTIC' // Fixed-vocabulary report of what the dApp connection does
  | 'DAPP_RETURN'; // Bounce back to the dApp after approval (peer redirect)

// Forced SET_THEME answers allowed per document in one window (see allowForcedThemeAnswer).
const FORCED_THEME_MAX_PER_WINDOW = 8;
const FORCED_THEME_WINDOW_MS = 5000;

const LOCKED_ALLOWED_MESSAGE_TYPES: ReadonlySet<string> = new Set<WebToNativeMessageType>([
  'LANGUAGE_CHANGED',
  'THEME_CHANGED',
  'LOG',
  'WEB_APP_READY',
  'WEB_DOCUMENT_READY',
  'PIN_VERIFIED',
  'PIN_CHANGED',
  'WALLET_CLEARED',
  'DAPP_DISCONNECT_RESPONSE',
  // Only marks a stored pairing disconnected. Dropping it while locked (the
  // user switched to the dApp right after tapping Disconnect, or the 90 s
  // peer-leave grace ran out in the background) left the dApp list showing
  // a connection that was gone, with nothing to resend it.
  'DAPP_DISCONNECTED',
  // Only says which of the listed connections are here, away or over.
  'DAPP_PAIRINGS',
  // Records one fixed-vocabulary line and changes nothing else, so it is
  // accepted while locked and while away.
  'CONNECT_DIAGNOSTIC',
]);

/**
 * Message types that can be sent to the WebView
 */
export type NativeToWebMessageType =
  | 'QR_RESULT'
  | 'QR_CANCELLED' // User closed QR scanner without scanning
  | 'BIOMETRIC_SUCCESS'
  | 'APP_STATE'
  | 'APP_UNLOCKED' // The lock cover lifted: the page restarts its approval window
  | 'APP_LOCKED' // Native authorization dropped: the page clears any injected Device Login PIN
  | 'CLIPBOARD_SUCCESS'
  | 'SHARE_SUCCESS'
  | 'SAVE_FILE_RESPONSE' // Whether that copy is in Downloads
  | 'ERROR'
  // Seed persistence messages
  | 'UNLOCK_WITH_PIN' // Native sends PIN after biometric success
  | 'RESTORE_SEED' // Native sends backup seed if localStorage empty
  | 'CLEAR_WALLET' // Native requests web to clear wallet
  | 'BIOMETRIC_SETUP_PROMPT' // Native prompts user to enable biometric
  | 'VERIFY_PIN' // Native asks web to verify PIN can decrypt seed
  | 'CHANGE_PIN' // Native requests web to change PIN (re-encrypt seeds)
  | 'SEED_STORED_RESPONSE' // Native durably acknowledged an exact seed revision
  | 'DEVICE_CREDENTIAL_RESPONSE' // Native returns the hardware-backed v5 wallet factor
  | 'WEB_DOCUMENT_CHALLENGE' // Native challenges the claimed document instance
  // DApp Connect messages
  | 'DAPP_URI' // Deep link URI forwarded to WebView
  | 'DAPP_DISCONNECT' // Request web to disconnect a specific dApp session
  | 'SET_DISPLAY_PREFS' // Set Home card visibility (showTokensCard / showNftsCard)
  | 'RESTORE_CONTACTS' // Send the backed-up address book to the web wallet
  | 'NAVIGATE' // Ask the web wallet to navigate to an in-app route
  | 'NATIVE_BACK' // Android hardware back: close a modal, go back, or answer at root
  | 'SET_LANGUAGE' // The app's saved language for the web wallet to follow
  | 'REQUEST_LANGUAGE' // Nothing saved: the web wallet reports its language
  | 'SET_THEME'; // The shell's theme choice and what it resolved to, for the wallet to apply

/**
 * A message from the WebView. `type` is wire input: `handle()` validates it and
 * drops anything outside the known set, so it is a string here.
 */
export interface BridgeMessage {
  type: string;
  payload?: Record<string, unknown> | undefined;
}

export interface BridgeResponse {
  type: NativeToWebMessageType;
  payload?: Record<string, unknown>;
}

/**
 * Callback for when QR scanning is requested
 */
type QRScanCallback = (request: NativeQrScanRequest) => void;

/**
 * Callback for when biometric unlock is requested
 */
type BiometricUnlockCallback = (context: NativeSecurityContext) => Promise<void>;

/**
 * Callback for when seed is stored (for biometric setup prompt)
 */
type SeedStoredCallback = (address: string) => void;

/**
 * Callback for when web app is fully initialized
 */
type WebAppReadyCallback = () => Promise<void>;

/**
 * Callback for when native settings should be opened
 */
type OpenNativeSettingsCallback = () => void;

/**
 * Callback for when the native list of connected dApps should be opened
 */
type OpenNativeDAppsCallback = () => void;

/**
 * Callback for when web app confirms wallet data cleared
 */
type WalletClearedCallback = () => void;
type WalletClearStartedCallback = () => void;

/**
 * Callback for PIN verification result
 */
type PinVerifiedCallback = (success: boolean, error?: string) => void;

/**
 * Callback for PIN change result
 */
type PinChangedCallback = (success: boolean, newPin?: string, error?: string) => void;

interface PendingPinChangeRequest {
  requestId: string;
  expectedPin: string;
}

interface PendingPinVerification {
  requestId: string;
  context: NativeSecurityContext;
  expiresAt: number;
  finish: PinVerifiedCallback;
}

interface PendingDAppDisconnect {
  requestId: string;
  channelId: string;
  documentGeneration: number;
  finish: (success: boolean, error?: string) => void;
}

interface PendingWalletClearRequest {
  requestId: string;
  documentGeneration: number;
  finish: (success: boolean, error?: string) => void;
}

interface PendingDocumentChallenge {
  documentId: string;
  challengeId: string;
  documentGeneration: number;
}

/**
 * Callback for when dApp requests WebView to be shown/focused
 */
type DAppShowWebViewCallback = () => void;

/**
 * Service for handling communication between native app and WebView
 */
class NativeBridge {
  private webViewRef: RefObject<WebView | null> | null = null;
  private sensitiveClipboardTimer: ReturnType<typeof setTimeout> | null = null;
  private qrScanCallback: QRScanCallback | null = null;
  private pendingQrScan: NativeQrScanRequest | null = null;
  private pendingDAppIntent: PendingDAppIntent | null = null;
  private authorizationInvalidatedListeners = new Set<() => void>();
  private biometricUnlockCallback: BiometricUnlockCallback | null = null;
  private seedStoredCallback: SeedStoredCallback | null = null;
  private webAppReadyCallback: WebAppReadyCallback | null = null;
  private languageAwaitingEcho: Language | null = null;
  // One subscription for the life of the app: a change of the choice or of the
  // OS appearance (for `system`) tells the wallet whenever it can hear it.
  private lastThemeSent: string | null = null;
  private forcedThemeAnswers: number[] = [];
  private forcedThemeWarned = false;
  readonly unsubscribeTheme = subscribeTheme(() => this.sendTheme());
  private openNativeSettingsCallback: OpenNativeSettingsCallback | null = null;
  private openNativeDAppsCallback: OpenNativeDAppsCallback | null = null;
  private walletClearedCallback: WalletClearedCallback | null = null;
  private walletClearStartedCallback: WalletClearStartedCallback | null = null;
  private pendingPinVerification: PendingPinVerification | null = null;
  private pinVerificationPending = false;
  private pinChangedCallback: PinChangedCallback | null = null;
  private pinChangePending = false;
  private pendingPinChangeRequest: PendingPinChangeRequest | null = null;
  private pinChangeSequence = 0;
  private pinCommitQueue: Promise<void> = Promise.resolve();
  private walletClearInProgress = false;
  private walletClearPromise: Promise<void> | null = null;
  private pendingWalletClearRequest: PendingWalletClearRequest | null = null;
  private walletMutationGeneration = 0;
  private documentGeneration = 0;
  private activeDocumentId: string | null = null;
  private pendingDocumentChallenges = new Map<string, PendingDocumentChallenge>();
  private authorizationGeneration = 0;
  private nativeAuthorized = false;
  // The app is away and the lock is held back by the delay. Messages from the
  // page are held or dropped exactly as in the locked state.
  private awayHold = false;
  // APP_UNLOCKED went out for the current authorization, so the sync that
  // follows does not send a second one.
  private appUnlockedSent = false;
  private authorizedSyncDocumentGeneration = -1;
  private authorizedSyncPromise: Promise<void> | null = null;
  private pendingDAppDisconnects = new Map<string, PendingDAppDisconnect>();
  private pendingSeedStoreRequestIds = new Set<string>();
  private seedWriteTail: Promise<void> = Promise.resolve();
  // Latest DAPP_CONNECTED per channel and one DAPP_SHOW_WEBVIEW, held while locked.
  private heldDAppConnections = new Map<string, { payload: Record<string, unknown>; at: number }>();
  private heldDAppShowWebViewAt: number | null = null;
  private heldDAppEventsGeneration = -1;
  private dappShowWebViewCallback: DAppShowWebViewCallback | null = null;
  private dappStoreWriteQueue: Promise<void> = Promise.resolve();
  private isWebAppReady: boolean = false;
  private webAppReadyResolvers: Array<{
    resolve: () => void;
    reject: (error: Error) => void;
    timeout: ReturnType<typeof setTimeout>;
  }> = [];

  /**
   * Set the WebView reference for sending messages back to web
   */
  setWebViewRef(ref: RefObject<WebView | null>) {
    this.webViewRef = ref;
    this.flushPendingDAppIntent();
  }

  /**
   * Register callback for QR scan requests
   */
  onQRScanRequest(callback: QRScanCallback) {
    this.qrScanCallback = callback;
  }

  /**
   * Register callback for biometric unlock requests
   */
  onBiometricUnlockRequest(callback: BiometricUnlockCallback) {
    this.biometricUnlockCallback = callback;
  }

  /**
   * Register callback for when seed is stored (to prompt biometric setup)
   */
  onSeedStored(callback: SeedStoredCallback) {
    this.seedStoredCallback = callback;
  }

  /**
   * Register callback for when web app is fully initialized
   */
  onWebAppReady(callback: WebAppReadyCallback) {
    this.webAppReadyCallback = callback;
  }

  /**
   * Check if web app is ready
   */
  getIsWebAppReady(): boolean {
    return this.isWebAppReady;
  }

  captureSecurityContext(): NativeSecurityContext {
    return {
      walletGeneration: this.walletMutationGeneration,
      documentGeneration: this.documentGeneration,
      authorizationGeneration: this.authorizationGeneration,
      documentId: this.activeDocumentId,
    };
  }

  isSecurityContextCurrent(context: NativeSecurityContext): boolean {
    return (
      !this.walletClearInProgress &&
      context.walletGeneration === this.walletMutationGeneration &&
      context.documentGeneration === this.documentGeneration &&
      context.authorizationGeneration === this.authorizationGeneration &&
      (context.documentId === null || context.documentId === this.activeDocumentId)
    );
  }

  /** Invalidate auth work when the native lock is engaged. */
  onAuthorizationInvalidated(listener: () => void): () => void {
    this.authorizationInvalidatedListeners.add(listener);
    return () => { this.authorizationInvalidatedListeners.delete(listener); };
  }

  /**
   * End a waiting QR scan that got no result and tell the page once, so its
   * scanning state clears. Sent only to the document that asked for the scan,
   * and also when the app is no longer authorized. The message carries no data.
   * The scan is cleared first, so a late result or cancel from the scanner
   * screen is refused and the page never hears a second message.
   */
  private cancelPendingQrScan(): void {
    const request = this.pendingQrScan;
    this.pendingQrScan = null;
    if (!request) return;
    if (request.context.documentId === null || request.context.documentId !== this.activeDocumentId) return;
    try {
      this.sendToWeb({ type: 'QR_CANCELLED' });
    } catch {
      Logger.warn('NativeBridge', 'Could not tell the page that the QR scan ended');
    }
  }

  private notifyAuthorizationInvalidated(): void {
    this.cancelPendingQrScan();
    for (const listener of this.authorizationInvalidatedListeners) {
      try { listener(); } catch { Logger.warn('NativeBridge', 'Authorization listener failed'); }
    }
  }

  /**
   * Tell the page the wallet locked so it drops an injected Device Login PIN
   * before anything else can run. Sent ahead of the invalidation; the page
   * only relies on it when the capability object advertises appLockedSignal.
   */
  private sendAppLocked(): void {
    if (this.isWebAppReady && this.activeDocumentId) this.sendToWeb({ type: 'APP_LOCKED' });
  }

  /**
   * Drop the page's copy of the PIN at once, without locking. The page's
   * APP_LOCKED handler clears the injected PIN and does nothing else, which is
   * what turning on "ask for my PIN at every approval" needs.
   */
  dropPagePin(): void {
    this.sendAppLocked();
  }

  /**
   * Tell the authenticated wallet document that the lock cover lifted, so it
   * restarts its approval window. No payload. Never sent while locked, while
   * away under the lock delay, or during a wallet clear.
   *
   * On Android the page also gets its focus here. After a fresh start the web
   * view would get it with the first touch only, and the page restarts its
   * approval window on that event too, so the first press on Approve would be
   * ignored.
   */
  sendAppUnlocked(): boolean {
    if (
      !this.nativeAuthorized ||
      this.awayHold ||
      this.walletClearInProgress ||
      !this.isWebAppReady ||
      !this.activeDocumentId
    ) {
      return false;
    }
    if (Platform.OS === 'android') this.webViewRef?.current?.requestFocus();
    return this.sendToWeb({ type: 'APP_UNLOCKED' }) ?? false;
  }

  /** Once per authorization: at the unlock itself, or when the page becomes ready later. */
  private sendAppUnlockedOnce(): void {
    if (this.appUnlockedSent) return;
    // The flag is set only when the message really went out, so a drop (the app
    // is away, a wallet clear) is tried again at the next opportunity.
    if (this.sendAppUnlocked()) this.appUnlockedSent = true;
  }

  invalidateAuthorization(options: { preservePendingDAppIntent?: boolean } = {}): void {
    GracePin.clear();
    this.awayHold = false;
    this.appUnlockedSent = false;
    this.sendAppLocked();
    this.nativeAuthorized = false;
    this.authorizationGeneration += 1;
    this.authorizedSyncDocumentGeneration = -1;
    Diagnostics.event('NativeBridge', 'authorization invalidated');
    if (!options.preservePendingDAppIntent) this.cancelPendingDAppIntent();
    this.cancelPendingPinVerification('App authorization changed');
    this.notifyAuthorizationInvalidated();
  }

  /**
   * End the work that must not outlive the moment the app is left, without
   * touching the unlocked state: a PIN check waiting for the page and a QR
   * scan waiting for a result. Used when the lock is held back by the delay.
   */
  abandonOnLeave(): void {
    this.cancelPendingPinVerification('The app was left');
    this.cancelPendingQrScan();
    this.awayHold = true;
  }

  /**
   * The app returned inside the delay. Page messages are accepted again, and
   * what an unlock would release is released.
   */
  releaseAwayHold(): void {
    if (!this.awayHold) return;
    this.awayHold = false;
    // The page hears that the cover lifted before anything held is flushed to
    // it, the same order as on a normal unlock.
    if (this.sendAppUnlocked()) this.appUnlockedSent = true;
    if (this.nativeAuthorized && this.isWebAppReady) {
      this.flushPendingDAppIntent();
      this.flushHeldDAppEvents();
    }
  }

  /** The loaded wallet page a PIN may be handed to again, or null before it is ready. */
  captureDocumentBinding(): GraceBinding | null {
    if (!this.isWebAppReady || this.activeDocumentId === null) return null;
    return { documentGeneration: this.documentGeneration, documentId: this.activeDocumentId };
  }

  /**
   * Hand a PIN to the page again after a return inside the lock delay. Only
   * the same loaded document that was unlocked before the app was left, and
   * only while the wallet is still unlocked.
   */
  sendUnlockWithPinForDocument(pin: string, binding: GraceBinding): boolean {
    if (
      !PIN_PATTERN.test(pin) ||
      !this.nativeAuthorized ||
      this.walletClearInProgress ||
      !this.isWebAppReady ||
      binding.documentGeneration !== this.documentGeneration ||
      binding.documentId !== this.activeDocumentId
    ) {
      return false;
    }
    return this.sendUnlockWithPin(pin);
  }

  setNativeAuthorization(authorized: boolean): void {
    if (!authorized && this.nativeAuthorized) this.invalidateAuthorization();
    if (authorized && !this.nativeAuthorized && !this.walletClearInProgress) {
      Diagnostics.event('NativeBridge', 'wallet unlocked');
    }
    this.nativeAuthorized = authorized && !this.walletClearInProgress;
    if (!this.nativeAuthorized) {
      this.authorizedSyncDocumentGeneration = -1;
      this.appUnlockedSent = false;
    }
    // The cover lifts on this call: tell a ready page now, before the sync's reads.
    this.sendAppUnlockedOnce();
    if (this.nativeAuthorized && this.isWebAppReady) {
      this.synchronizeAuthorizedDocument().catch((error: unknown) => {
        Logger.error('NativeBridge', 'Authorized document sync failed:', error);
      });
    }
  }

  private async synchronizeAuthorizedDocument(): Promise<void> {
    if (!this.nativeAuthorized || !this.isWebAppReady) return;
    const generation = this.documentGeneration;
    const context = this.captureSecurityContext();
    if (this.authorizedSyncDocumentGeneration === generation && this.authorizedSyncPromise) {
      return this.authorizedSyncPromise;
    }
    if (this.authorizedSyncDocumentGeneration === generation) {
      this.flushPendingDAppIntent();
      this.flushHeldDAppEvents();
      return;
    }

    this.authorizedSyncDocumentGeneration = generation;
    let abandoned = false;
    const stillCurrent = () =>
      !abandoned && this.nativeAuthorized && this.isSecurityContextCurrent(context);
    const work = (async () => {
      const displayPrefs = await WebViewService.getUserPreferences();
      if (!stillCurrent()) return;
      this.sendDisplayPrefs({
        showTokensCard: displayPrefs.showTokensCard ?? true,
        showNftsCard: displayPrefs.showNftsCard ?? true,
      });

      const contactsJson = await WebViewService.getContactsBackup();
      if (!stillCurrent()) return;
      if (contactsJson) {
        const contacts: unknown = JSON.parse(contactsJson);
        if (
          Array.isArray(contacts) &&
          contacts.length <= MAX_CONTACTS &&
          contactsJson.length <= MAX_CONTACTS_JSON_CHARS
        ) {
          // Restore whatever is still valid; a single stale record must not
          // block every other contact from coming back.
          const validContacts = contacts.filter(isValidContact);
          if (validContacts.length < contacts.length) {
            Logger.warn(
              'NativeBridge',
              `Contacts restore skipped ${contacts.length - validContacts.length} invalid record(s)`,
            );
          }
          if (validContacts.length > 0) {
            this.sendToWeb({ type: 'RESTORE_CONTACTS', payload: { contacts: validContacts } });
          }
        }
      }

      if (this.webAppReadyCallback && stillCurrent()) {
        await this.webAppReadyCallback();
      }
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        abandoned = true;
        Logger.error('NativeBridge', 'Authorized document sync timed out');
        reject(new Error('Authorized document sync timed out'));
      }, AUTHORIZED_SYNC_TIMEOUT_MS);
    });
    const operation = Promise.race([work, timeout]).finally(() => clearTimeout(timer));
    // The losing branch must not surface as an unhandled rejection.
    work.catch(() => undefined);
    const checked = operation.catch((error: unknown) => {
      if (this.authorizedSyncPromise === inFlight) {
        this.authorizedSyncDocumentGeneration = -1;
      }
      throw error;
    });
    const inFlight = checked.finally(() => {
      if (this.authorizedSyncPromise === inFlight) {
        this.authorizedSyncPromise = null;
        if (this.isSecurityContextCurrent(context)) {
          this.flushPendingDAppIntent();
          this.flushHeldDAppEvents();
          // A page that became ready after the unlock: after the PIN its ready
          // callback sent. A page that was ready already got it at the unlock.
          this.sendAppUnlockedOnce();
        }
      }
    });
    this.authorizedSyncPromise = inFlight;
    return inFlight;
  }

  /**
   * Keep a dApp event that arrived while locked. Nothing about it takes effect
   * until the wallet is authorized again: it is replayed through handle(),
   * which repeats every check.
   */
  private holdDAppEvent(
    type: 'DAPP_SHOW_WEBVIEW' | 'DAPP_CONNECTED',
    payload: Record<string, unknown> | undefined,
  ): void {
    if (this.walletClearInProgress) return;
    if (this.heldDAppEventsGeneration !== this.documentGeneration) this.clearHeldDAppEvents();
    this.heldDAppEventsGeneration = this.documentGeneration;
    if (type === 'DAPP_SHOW_WEBVIEW') {
      this.heldDAppShowWebViewAt = Date.now();
      Logger.debug('NativeBridge', 'Holding DAPP_SHOW_WEBVIEW until unlock');
      return;
    }
    const channelId = payload?.channelId;
    if (
      typeof channelId !== 'string' ||
      !CHANNEL_ID_PATTERN.test(channelId) ||
      JSON.stringify(payload).length > MAX_HELD_DAPP_PAYLOAD_CHARS
    ) {
      Logger.warn('NativeBridge', 'Dropped DAPP_CONNECTED with an invalid payload while locked');
      return;
    }
    if (
      !this.heldDAppConnections.has(channelId) &&
      this.heldDAppConnections.size >= MAX_HELD_DAPP_CONNECTIONS
    ) {
      Logger.error('NativeBridge', 'Dropped DAPP_CONNECTED while locked: too many held channels');
      return;
    }
    this.heldDAppConnections.set(channelId, { payload: { ...payload }, at: Date.now() });
  }

  private clearHeldDAppEvents(): void {
    this.heldDAppConnections.clear();
    this.heldDAppShowWebViewAt = null;
  }

  private flushHeldDAppEvents(): void {
    if (
      this.heldDAppEventsGeneration !== this.documentGeneration ||
      this.walletClearInProgress ||
      this.awayHold ||
      !this.nativeAuthorized ||
      !this.activeDocumentId
    ) {
      return;
    }
    const documentId = this.activeDocumentId;
    const now = Date.now();
    const connections = [...this.heldDAppConnections.values()]
      .filter((held) => now - held.at < DAPP_INTENT_TTL_MS)
      .map((held) => held.payload);
    const showAt = this.heldDAppShowWebViewAt;
    this.clearHeldDAppEvents();
    for (const payload of connections) {
      this.handle({ type: 'DAPP_CONNECTED', payload: { ...payload, documentId } }).catch((error: unknown) => {
        Logger.error('NativeBridge', 'Held DAPP_CONNECTED failed:', error);
      });
    }
    if (showAt !== null && Date.now() - showAt < DAPP_INTENT_TTL_MS) {
      this.handle({ type: 'DAPP_SHOW_WEBVIEW', payload: { documentId } }).catch((error: unknown) => {
        Logger.error('NativeBridge', 'Held DAPP_SHOW_WEBVIEW failed:', error);
      });
    }
  }

  private cancelPendingPinVerification(error: string): void {
    const pending = this.pendingPinVerification;
    this.pendingPinVerification = null;
    if (pending) pending.finish(false, error);
  }

  private isPendingPinVerificationCurrent(pending: PendingPinVerification): boolean {
    return (
      this.pendingPinVerification === pending &&
      this.isWebAppReady &&
      pending.context.documentId !== null &&
      Date.now() < pending.expiresAt &&
      this.isSecurityContextCurrent(pending.context)
    );
  }

  private cancelDocumentRequests(
    error: string,
    pinChangeError: string = NATIVE_PIN_CHANGE_AMBIGUOUS_ERROR,
  ): void {
    this.cancelPendingPinVerification(error);

    const disconnects = [...this.pendingDAppDisconnects.values()];
    for (const pending of disconnects) pending.finish(false, error);

    const walletClear = this.pendingWalletClearRequest;
    if (walletClear) walletClear.finish(false, error);

    if (this.pinChangedCallback) {
      this.pinChangedCallback(false, undefined, pinChangeError);
    }
  }

  /**
   * Flush all pending web app ready resolvers
   * @param action 'resolve' to fulfill promises, 'reject' to reject with error
   * @param error Error message when rejecting (ignored for resolve)
   */
  private flushWebAppReadyResolvers(action: 'resolve' | 'reject', error?: string) {
    // Iterate over a copy to prevent concurrent modification issues
    const resolvers = this.webAppReadyResolvers;
    this.webAppReadyResolvers = [];
    for (const resolver of resolvers) {
      clearTimeout(resolver.timeout);
      if (action === 'resolve') {
        resolver.resolve();
      } else {
        resolver.reject(new Error(error || 'Web app ready state was reset'));
      }
    }
  }

  /**
   * Reset web app ready state (call when app goes to background or WebView reloads)
   * Rejects any pending waitForWebAppReady promises to prevent stale operations
   */
  resetWebAppReady() {
    Logger.debug('NativeBridge', 'Resetting web app ready state');
    Diagnostics.event('NativeBridge', 'web document reset');
    GracePin.clear();
    this.awayHold = false;
    this.appUnlockedSent = false;
    this.isWebAppReady = false;
    this.languageAwaitingEcho = null;
    this.lastThemeSent = null;
    this.forcedThemeAnswers = [];
    this.forcedThemeWarned = false;
    this.nativeAuthorized = false;
    this.authorizedSyncDocumentGeneration = -1;
    this.activeDocumentId = null;
    this.pendingDocumentChallenges.clear();
    this.documentGeneration += 1;
    this.clearHeldDAppEvents();
    // iOS can kill the WebView content process while the user is in the dApp's
    // browser. Keep the intent for the next authenticated document: it still
    // waits for unlock and still expires on its own timer.
    if (this.pendingDAppIntent) this.pendingDAppIntent.documentId = null;
    this.notifyAuthorizationInvalidated();
    this.cancelDocumentRequests('Web app document changed');
    this.flushWebAppReadyResolvers('reject', 'Web app ready state was reset');
  }

  /**
   * Wait for web app to be ready
   * @param timeoutMs Maximum time to wait (default 15 seconds)
   * @returns Promise that resolves when ready or rejects on timeout or reset
   */
  waitForWebAppReady(timeoutMs: number = 15000): Promise<void> {
    Logger.debug('NativeBridge', `waitForWebAppReady called, isWebAppReady=${this.isWebAppReady}`);
    if (this.isWebAppReady) {
      Logger.debug('NativeBridge', 'Web app already ready, resolving immediately');
      return Promise.resolve();
    }
    Logger.debug('NativeBridge', `Web app not ready, waiting up to ${timeoutMs}ms`);

    return new Promise((resolve, reject) => {
      const resolver = {
        resolve,
        reject,
        timeout: setTimeout(() => {
          // Remove this resolver from the list
          this.webAppReadyResolvers = this.webAppReadyResolvers.filter((r) => r !== resolver);
          reject(new Error('Timeout waiting for web app to be ready'));
        }, timeoutMs),
      };

      this.webAppReadyResolvers.push(resolver);
    });
  }

  /**
   * Register callback for when native settings should be opened
   */
  onOpenNativeSettings(callback: OpenNativeSettingsCallback) {
    this.openNativeSettingsCallback = callback;
  }

  /**
   * Register callback for when the native dApps list should be opened
   */
  onOpenNativeDApps(callback: OpenNativeDAppsCallback) {
    this.openNativeDAppsCallback = callback;
  }

  /**
   * Register callback for when web app confirms wallet data cleared
   */
  onWalletCleared(callback: WalletClearedCallback) {
    this.walletClearedCallback = callback;
  }

  onWalletClearStarted(callback: WalletClearStartedCallback) {
    this.walletClearStartedCallback = callback;
  }

  /** Invalidate credential mutations before native wallet storage is wiped. */
  beginWalletClear(): void {
    if (this.walletClearInProgress) return;
    GracePin.clear();
    this.sendAppLocked();
    this.walletClearInProgress = true;
    this.nativeAuthorized = false;
    this.walletMutationGeneration += 1;
    this.authorizationGeneration += 1;
    this.cancelPendingDAppIntent();
    this.clearHeldDAppEvents();
    this.notifyAuthorizationInvalidated();
    if (this.walletClearStartedCallback) this.walletClearStartedCallback();
    this.cancelDocumentRequests('Wallet clear is in progress', 'Wallet clear is in progress');
  }

  /** Release the mutation guard only after native and web cleanup has ended. */
  endWalletClear(): void {
    this.walletClearInProgress = false;
  }

  /**
   * Register callback for when dApp requests WebView to be shown/focused
   */
  onDAppShowWebView(callback: DAppShowWebViewCallback) {
    this.dappShowWebViewCallback = callback;
  }

  /**
   * Forward a qrlconnect:// deep link URI to the WebView
   */
  sendDAppURI(uri: string): boolean {
    if (
      !this.nativeAuthorized ||
      uri.length === 0 ||
      uri.length > 4096 ||
      !uri.startsWith('qrlconnect:')
    ) {
      return false;
    }
    return this.sendToWeb({
      type: 'DAPP_URI',
      payload: { uri },
    }) ?? false;
  }

  /** Hold one external intent until the first eligible document is unlocked. */
  queueDAppURI(uri: string): boolean {
    if (this.walletClearInProgress || uri.length === 0 || uri.length > 4096 || !uri.startsWith('qrlconnect:')) {
      return false;
    }
    if (this.pendingDAppIntent?.uri === uri) return true;
    this.cancelPendingDAppIntent();
    const intent: PendingDAppIntent = {
      uri,
      walletGeneration: this.walletMutationGeneration,
      documentId: this.isWebAppReady ? this.activeDocumentId : null,
      expiresAt: Date.now() + DAPP_INTENT_TTL_MS,
      timer: setTimeout(() => {
        if (this.pendingDAppIntent === intent) this.cancelPendingDAppIntent();
      }, DAPP_INTENT_TTL_MS),
    };
    this.pendingDAppIntent = intent;
    Diagnostics.event('NativeBridge', 'dApp link queued');
    this.flushPendingDAppIntent();
    return true;
  }

  cancelPendingDAppIntent(): void {
    if (this.pendingDAppIntent) clearTimeout(this.pendingDAppIntent.timer);
    this.pendingDAppIntent = null;
  }

  private flushPendingDAppIntent(): void {
    const intent = this.pendingDAppIntent;
    if (!intent) return;
    if (this.walletClearInProgress || intent.walletGeneration !== this.walletMutationGeneration || Date.now() >= intent.expiresAt) {
      this.cancelPendingDAppIntent();
      return;
    }
    if (!this.isWebAppReady || !this.activeDocumentId) return;
    if (intent.documentId === null) intent.documentId = this.activeDocumentId;
    if (intent.documentId !== this.activeDocumentId) {
      this.cancelPendingDAppIntent();
      return;
    }
    if (this.awayHold) return;
    if (!this.nativeAuthorized || this.authorizedSyncDocumentGeneration !== this.documentGeneration || this.authorizedSyncPromise !== null) return;
    // Consume before forwarding so a synchronous callback cannot duplicate it.
    this.pendingDAppIntent = null;
    if (this.sendDAppURI(intent.uri)) {
      clearTimeout(intent.timer);
      Diagnostics.event('NativeBridge', 'dApp link delivered to the wallet page');
    } else {
      this.pendingDAppIntent = intent;
    }
  }

  /**
   * Request web to disconnect a specific dApp session
   */
  async requestDAppDisconnect(
    channelId: string,
    timeoutMs: number = 15000
  ): Promise<{ success: boolean; error?: string }> {
    const isNativeAuthorized = (): boolean => this.nativeAuthorized;
    if (!CHANNEL_ID_PATTERN.test(channelId)) {
      return { success: false, error: 'Invalid dApp channel ID' };
    }
    if (!this.nativeAuthorized) {
      return { success: false, error: 'Unlock the wallet app first' };
    }
    this.heldDAppConnections.delete(channelId);
    const context = this.captureSecurityContext();
    try {
      await this.waitForWebAppReady(timeoutMs);
    } catch {
      return { success: false, error: 'Web app not ready. Please try again.' };
    }
    if (!isNativeAuthorized() || !this.isSecurityContextCurrent(context)) {
      return { success: false, error: 'App authorization changed. Please try again.' };
    }

    const requestId = createRequestId();
    const documentGeneration = this.documentGeneration;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (success: boolean, error?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        this.pendingDAppDisconnects.delete(requestId);
        resolve(error === undefined ? { success } : { success, error });
      };
      const timeout = setTimeout(
        () => finish(false, 'dApp disconnect confirmation timed out'),
        timeoutMs,
      );
      this.pendingDAppDisconnects.set(requestId, {
        requestId,
        channelId,
        documentGeneration,
        finish,
      });
      if (
        !this.sendToWeb({
          type: 'DAPP_DISCONNECT',
          payload: { requestId, channelId },
        })
      ) {
        finish(false, 'Web app is unavailable');
      }
    });
  }

  /**
   * Push Home card-visibility prefs to the WebView. The web wallet stores
   * these in its WalletSettings and the Home screen re-reads them live.
   * Fire-and-forget: if sent while the WebView is throttled (Settings tab),
   * it is queued and applied when the WebView becomes active again.
   */
  sendDisplayPrefs(prefs: { showTokensCard?: boolean; showNftsCard?: boolean }) {
    this.sendToWeb({
      type: 'SET_DISPLAY_PREFS',
      payload: { ...prefs },
    });
  }

  /**
   * The Settings screen chose a language. Native views change at once and the
   * web wallet follows. A document that is not ready gets it when it activates.
   */
  setLanguage(language: Language): Promise<void> {
    const saved = applyLanguage(language);
    this.languageAwaitingEcho = this.sendToWeb({ type: 'SET_LANGUAGE', payload: { language } }) ? language : null;
    return saved;
  }

  /**
   * The Settings screen chose a theme. The native views repaint at once through
   * the store, and the store's change reaches the wallet as SET_THEME.
   */
  setTheme(theme: ThemePreference): Promise<void> {
    return applyTheme(theme);
  }

  /**
   * Tell the wallet which theme the shell resolved. Sent after every document
   * start and on every change; a document that cannot hear it yet gets it at
   * its start. The shell leads, so there is no request for it.
   */
  /**
   * A forced answer repeats a state the wallet already got, which is what a wallet with a stale
   * copy needs. The wallet never replies to SET_THEME, so this cannot loop with a correct wallet;
   * this guard keeps a misbehaving one that echoes from turning it into a flood.
   */
  private allowForcedThemeAnswer(): boolean {
    const now = Date.now();
    this.forcedThemeAnswers = this.forcedThemeAnswers.filter((at) => now - at < FORCED_THEME_WINDOW_MS);
    if (this.forcedThemeAnswers.length >= FORCED_THEME_MAX_PER_WINDOW) {
      if (!this.forcedThemeWarned) {
        this.forcedThemeWarned = true;
        Logger.warn('NativeBridge', 'Dropped repeated SET_THEME answers: the wallet is echoing theme changes');
      }
      return false;
    }
    this.forcedThemeWarned = false;
    this.forcedThemeAnswers.push(now);
    return true;
  }

  private sendTheme(force = false): void {
    if (!this.isWebAppReady || !this.activeDocumentId) return;
    const { theme, resolved } = getThemeSnapshot();
    // The restore at a document start publishes a change and the handshake
    // sends the state as well; the document hears each state once.
    const key = `${this.activeDocumentId}|${theme}|${resolved}`;
    if (!force && key === this.lastThemeSent) return;
    if (force && !this.allowForcedThemeAnswer()) return;
    if (this.sendToWeb({ type: 'SET_THEME', payload: { theme, resolved } })) this.lastThemeSent = key;
  }

  private async syncThemeWithDocument(documentId: string): Promise<void> {
    // The same deadline as the splash and the document: a read that never settles must not
    // leave the wallet without SET_THEME. The current snapshot is sent either way.
    await restoreThemeWithinDeadline();
    if (this.activeDocumentId !== documentId) return;
    this.sendTheme();
  }

  /**
   * A saved language leads the wallet's, as the Home card toggles do: the wallet
   * can lose its storage or miss a choice made while it was not ready. With
   * nothing saved the wallet's language counts, and its startup report can arrive
   * before the handshake, so the bridge asks for it here.
   */
  private async syncLanguageWithDocument(documentId: string): Promise<void> {
    await restoreLanguagePreference();
    if (this.activeDocumentId !== documentId) return;
    const language = savedLanguagePreference();
    this.sendToWeb(language ? { type: 'SET_LANGUAGE', payload: { language } } : { type: 'REQUEST_LANGUAGE' });
  }

  /**
   * Unregister wallet cleared callback
   */
  offWalletCleared() {
    this.walletClearedCallback = null;
  }

  /**
   * Send a message to the WebView
   * Uses a try-catch wrapper for iOS compatibility
   */
  sendToWeb(message: BridgeResponse): boolean | undefined {
    let boundMessage: BridgeResponse;
    if (message.type === 'WEB_DOCUMENT_CHALLENGE') {
      const documentId = message.payload?.documentId;
      const challengeId = message.payload?.challengeId;
      if (
        typeof documentId !== 'string' ||
        !REQUEST_ID_PATTERN.test(documentId) ||
        typeof challengeId !== 'string' ||
        !REQUEST_ID_PATTERN.test(challengeId)
      ) {
        return false;
      }
      boundMessage = message;
    } else {
      if (!this.activeDocumentId || !this.isWebAppReady) {
        Logger.warn('NativeBridge', 'Web document is not authenticated, message not sent:', message.type);
        return false;
      }
      boundMessage = {
        ...message,
        payload: { ...(message.payload ?? {}), documentId: this.activeDocumentId },
      };
    }

    if (this.webViewRef?.current) {
      const serializedMessage = JSON.stringify(boundMessage);
      // JSON-stringify again so it is always a safely quoted JS string literal.
      const escapedSerializedMessage = JSON.stringify(serializedMessage);
      // Wrap in try-catch and IIFE to prevent iOS from interpreting errors as navigation
      // The void(0) at the end ensures no return value that could trigger navigation
      const script =
        '(function() {' +
        'try {' +
        `var detail = JSON.parse(${escapedSerializedMessage});` +
        "window.dispatchEvent(new CustomEvent('nativeMessage', { detail: detail }));" +
        '} catch (e) {' +
        "console.error('[NativeBridge] Error dispatching message:', e);" +
        '}' +
        '})();' +
        'void(0);';
      this.webViewRef.current.injectJavaScript(script);
      return true;
    } else {
      Logger.warn('NativeBridge', 'WebView ref not available, message not sent:', message.type);
      return false;
    }
  }

  /**
   * Handle incoming message from WebView
   */
  async handle(message: BridgeMessage) {
    const { type, payload } = message;

    if (typeof type !== 'string' || type.length === 0 || type.length > 64) {
      Logger.warn('NativeBridge', 'Dropped bridge message with an invalid type');
      return;
    }

    if (
      type !== 'WEB_APP_READY' &&
      type !== 'WEB_DOCUMENT_READY' &&
      (!this.isWebAppReady ||
        !this.activeDocumentId ||
        payload?.documentId !== this.activeDocumentId)
    ) {
      // The wallet reports from the moment its connect service starts, so a
      // reconnect loop before the handshake must not fill the lifecycle ring
      // through Logger.warn. These reports are only counted.
      if (type === 'CONNECT_DIAGNOSTIC') {
        Diagnostics.countConnectUnauthenticated();
        return;
      }
      Logger.warn('NativeBridge', 'Dropped bridge message from an unauthenticated document');
      return;
    }

    // PIN verification needs the existing factor before the native lock can
    // open. Only the current native-initiated verification may read it while
    // locked; creating or replacing a factor still requires authorization.
    const lockedPinVerification =
      !this.nativeAuthorized &&
      type === 'DEVICE_CREDENTIAL_REQUEST' &&
      payload?.createIfMissing === false &&
      this.pendingPinVerification &&
      this.isPendingPinVerificationCurrent(this.pendingPinVerification)
        ? this.pendingPinVerification
        : null;
    if (
      (!this.nativeAuthorized || this.awayHold) &&
      !LOCKED_ALLOWED_MESSAGE_TYPES.has(type) &&
      !lockedPinVerification
    ) {
      if (type === 'DAPP_SHOW_WEBVIEW' || type === 'DAPP_CONNECTED') {
        this.holdDAppEvent(type, payload);
        return;
      }
      Logger.warn('NativeBridge', `Dropped ${safeLogType(type)} while the native wallet lock is active`);
      return;
    }

    switch (type) {
      case 'LANGUAGE_CHANGED': {
        if (!isLanguage(payload?.language)) {
          Logger.warn('NativeBridge', 'LANGUAGE_CHANGED has an unsupported language');
          return;
        }
        // While a Settings choice waits for its echo, any other report is a stale
        // echo or the wallet's catalog fallback. Only the choice counts.
        if (this.languageAwaitingEcho !== null) {
          if (payload.language === this.languageAwaitingEcho) this.languageAwaitingEcho = null;
          return;
        }
        await applyLanguage(payload.language);
        break;
      }

      case 'THEME_CHANGED': {
        if (!isThemePreference(payload?.theme)) {
          Logger.warn('NativeBridge', 'THEME_CHANGED has an unsupported theme');
          return;
        }
        // The same rule as the Settings row: a pick that is not saved yet is saved, even when it
        // equals the effective default, so it pins the choice against a later change of the
        // default. A pick that is already saved is not written again. The wallet always gets
        // the resolved value back, because its own copy may be stale. The wallet never
        // replies to SET_THEME, and a guard limits forced answers per document.
        const changed = payload.theme !== getThemeSnapshot().theme;
        if (savedThemePreference() !== payload.theme || changed) await applyTheme(payload.theme);
        // A change reaches the wallet through the store subscription; an equal pick does not.
        if (!changed) this.sendTheme(true);
        break;
      }

      case 'SCAN_QR':
        this.handleScanQR();
        break;

      case 'COPY_TO_CLIPBOARD': {
        const text = payload?.text;
        if (typeof text !== 'string' || text.length === 0 || text.length > MAX_CLIPBOARD_CHARS) {
          Logger.warn('NativeBridge', 'COPY_TO_CLIPBOARD missing or invalid text');
          this.sendToWeb({
            type: 'ERROR',
            payload: { message: 'Invalid clipboard text' },
          });
          return;
        }
        // The page marks seed material so native can keep it off the
        // clipboard's long-term memory and out of the reply.
        await this.handleCopyToClipboard(text, payload?.sensitive === true);
        break;
      }

      case 'SHARE': {
        const title = payload?.title;
        const text = payload?.text;
        const url = payload?.url;
        // At least text or url should be provided
        if (
          (title !== undefined && typeof title !== 'string') ||
          (text !== undefined && typeof text !== 'string') ||
          (url !== undefined && typeof url !== 'string') ||
          (typeof title === 'string' && title.length > MAX_SHARE_TITLE_CHARS) ||
          (typeof text === 'string' && text.length > MAX_SHARE_TEXT_CHARS) ||
          (typeof url === 'string' && url.length > 2048)
        ) {
          Logger.warn('NativeBridge', 'SHARE has invalid payload types');
          this.sendToWeb({
            type: 'ERROR',
            payload: { message: 'Invalid share payload' },
          });
          return;
        }
        await this.handleShare(title, text, url);
        break;
      }

      case 'SAVE_FILE': {
        const requestId = payload?.requestId;
        const fingerprint = payload?.fingerprint;
        if (typeof requestId !== 'string' || !REQUEST_ID_PATTERN.test(requestId)) {
          Logger.warn('NativeBridge', 'SAVE_FILE has an invalid request id');
          return;
        }
        // The page's button waits for the answer, so every request gets one.
        const saved =
          typeof fingerprint === 'string' &&
          FILE_FINGERPRINT_PATTERN.test(fingerprint) &&
          (await saveChosenFile(fingerprint));
        this.sendToWeb({ type: 'SAVE_FILE_RESPONSE', payload: { requestId, saved } });
        break;
      }

      case 'TX_CONFIRMED': {
        const txHash = payload?.txHash;
        const txType = payload?.type;
        if (
          typeof txHash !== 'string' ||
          txHash.length === 0 ||
          txHash.length > 256 ||
          (txType !== 'incoming' && txType !== 'outgoing')
        ) {
          Logger.warn('NativeBridge', 'TX_CONFIRMED has invalid payload');
          return;
        }
        this.handleTxConfirmed(txHash, txType);
        break;
      }

      case 'CONNECT_DIAGNOSTIC': {
        const parsed = parseConnectDiagnostic(payload);
        if (parsed) Diagnostics.recordConnect(parsed);
        else Diagnostics.countConnectInvalid();
        break;
      }

      case 'LOG': {
        const logMessage = payload?.message;
        if (typeof logMessage === 'string' && logMessage.length <= MAX_LOG_CHARS) {
          Logger.debug('WebView', logMessage);
        }
        break;
      }

      case 'HAPTIC':
        if (payload?.style === undefined || typeof payload.style === 'string') {
          this.handleHaptic(payload?.style);
        }
        break;

      case 'OPEN_URL': {
        const url = payload?.url;
        if (typeof url !== 'string') {
          Logger.warn('NativeBridge', 'OPEN_URL missing or invalid url');
          this.sendToWeb({
            type: 'ERROR',
            payload: { message: 'Invalid URL' },
          });
          return;
        }
        await this.handleOpenUrl(url);
        break;
      }

      // Seed persistence messages
      case 'SEED_STORED': {
        const requestId = payload?.requestId;
        const address = payload?.address;
        const encryptedSeed = payload?.encryptedSeed;
        const blockchain = payload?.blockchain;
        const revision = payload?.revision;
        const ciphertextHash = payload?.ciphertextHash;
        if (this.walletClearInProgress) {
          if (typeof requestId === 'string') {
            this.sendSeedStoredResponse(
              requestId,
              false,
              typeof revision === 'number' ? revision : undefined,
              typeof ciphertextHash === 'string' ? ciphertextHash : undefined,
              'STORAGE_ERROR'
            );
          }
          return;
        }
        if (
          typeof requestId !== 'string' ||
          !REQUEST_ID_PATTERN.test(requestId) ||
          !isQrlAddress(address) ||
          typeof encryptedSeed !== 'string' ||
          encryptedSeed.length === 0 ||
          encryptedSeed.length > 256 * 1024 ||
          typeof blockchain !== 'string' ||
          blockchain !== NATIVE_WALLET_BLOCKCHAIN ||
          typeof revision !== 'number' ||
          !Number.isSafeInteger(revision) ||
          revision < 1 ||
          typeof ciphertextHash !== 'string' ||
          !/^[0-9a-f]{64}$/.test(ciphertextHash)
        ) {
          Logger.warn('NativeBridge', 'SEED_STORED missing or invalid required fields');
          if (typeof requestId === 'string') {
            this.sendSeedStoredResponse(requestId, false, undefined, undefined, 'INVALID_REQUEST');
          }
          return;
        }
        if (this.pendingSeedStoreRequestIds.has(requestId)) {
          Logger.warn('NativeBridge', 'Ignoring duplicate in-flight SEED_STORED request');
          return;
        }
        if (this.pendingSeedStoreRequestIds.size >= MAX_QUEUED_SEED_WRITES) {
          Logger.error('NativeBridge', 'SEED_STORED refused: the seed backup queue is full');
          this.sendSeedStoredResponse(requestId, false, revision, ciphertextHash, 'STORAGE_ERROR');
          return;
        }
        this.pendingSeedStoreRequestIds.add(requestId);
        // Writes run one at a time in arrival order. A queued write that outlives
        // the authorization or wallet it arrived under is dropped.
        const context = this.captureSecurityContext();
        const write = this.seedWriteTail.then(async () => {
          if (this.walletClearInProgress || !this.isSecurityContextCurrent(context)) {
            throw new Error('Seed backup dropped: the wallet or authorization changed while queued');
          }
          await this.handleSeedStored(address, encryptedSeed, blockchain, revision, ciphertextHash);
        });
        this.seedWriteTail = write.catch(() => undefined);
        try {
          await write;
          this.sendSeedStoredResponse(requestId, true, revision, ciphertextHash);
        } catch (error) {
          Logger.error('NativeBridge', 'Seed backup request failed:', error);
          this.sendSeedStoredResponse(requestId, false, revision, ciphertextHash, 'STORAGE_ERROR');
        } finally {
          this.pendingSeedStoreRequestIds.delete(requestId);
        }
        break;
      }

      case 'DEVICE_CREDENTIAL_REQUEST': {
        const requestId = payload?.requestId;
        const createIfMissing = payload?.createIfMissing;
        const candidate = payload?.candidate;
        if (this.walletClearInProgress) {
          if (typeof requestId === 'string') {
            this.sendDeviceCredentialResponse(requestId, undefined, 'STORAGE_ERROR');
          }
          return;
        }
        if (
          typeof requestId !== 'string' ||
          !REQUEST_ID_PATTERN.test(requestId) ||
          typeof createIfMissing !== 'boolean' ||
          (createIfMissing && (typeof candidate !== 'string' || !/^[0-9a-f]{64}$/.test(candidate)))
        ) {
          Logger.warn('NativeBridge', 'DEVICE_CREDENTIAL_REQUEST has an invalid payload');
          if (typeof requestId === 'string') {
            this.sendDeviceCredentialResponse(requestId, undefined, 'INVALID_REQUEST');
          }
          return;
        }

        const context = this.captureSecurityContext();
        const mayRespond = () =>
          this.isSecurityContextCurrent(context) &&
          (lockedPinVerification
            ? this.isPendingPinVerificationCurrent(lockedPinVerification)
            : this.nativeAuthorized);
        try {
          const credential =
            createIfMissing && typeof candidate === 'string'
              ? await SeedStorageService.getOrCreateDeviceCredential(candidate)
              : await SeedStorageService.getDeviceCredential();
          if (!mayRespond()) return;
          if (!credential) {
            this.sendDeviceCredentialResponse(requestId, undefined, 'NOT_FOUND');
          } else {
            this.sendDeviceCredentialResponse(requestId, credential);
          }
        } catch (error) {
          if (!mayRespond()) return;
          Logger.error('NativeBridge', 'Device credential request failed:', error);
          this.sendDeviceCredentialResponse(requestId, undefined, 'STORAGE_ERROR');
        }
        break;
      }

      case 'CONTACTS_UPDATED': {
        // Durable backup of the web address book (plain public data:
        // names + addresses). Survives WebView data loss; deleted only by
        // the Remove All Wallets wipe.
        const contacts = payload?.contacts;
        if (this.walletClearInProgress) return;
        if (!Array.isArray(contacts) || contacts.length > MAX_CONTACTS) {
          Logger.warn('NativeBridge', 'CONTACTS_UPDATED has an invalid contacts array');
          return;
        }
        // Prune invalid entries (e.g. orphaned legacy Q40 contacts) instead of
        // silently disabling the whole durable backup. An all-invalid update
        // keeps the previous backup untouched.
        const validContacts = contacts.filter(isValidContact);
        if (validContacts.length < contacts.length) {
          Logger.warn(
            'NativeBridge',
            `CONTACTS_UPDATED dropped ${contacts.length - validContacts.length} invalid contact(s)`,
          );
        }
        if (validContacts.length === 0 && contacts.length > 0) return;
        const contactsJson = JSON.stringify(validContacts);
        if (contactsJson.length > MAX_CONTACTS_JSON_CHARS) {
          Logger.warn('NativeBridge', 'CONTACTS_UPDATED exceeds the storage budget');
          return;
        }
        await WebViewService.saveContactsBackupStrict(contactsJson);
        break;
      }

      case 'REQUEST_BIOMETRIC_UNLOCK':
        await this.handleBiometricUnlockRequest();
        break;

      case 'WALLET_CLEARED': {
        const requestId = typeof payload?.requestId === 'string' ? payload.requestId : '';
        const pending = this.pendingWalletClearRequest;
        if (
          !pending ||
          !REQUEST_ID_PATTERN.test(requestId) ||
          requestId !== pending.requestId ||
          pending.documentGeneration !== this.documentGeneration
        ) {
          Logger.warn('NativeBridge', 'Ignoring stale or unsolicited wallet clear response');
          break;
        }
        const success = payload?.success === true;
        const error =
          typeof payload?.error === 'string' && payload.error.length <= 256
            ? payload.error
            : undefined;
        pending.finish(success, error);
        // The wipe empties the wallet's own storage, including its copy of the theme.
        // The shell leads, so it tells the wallet again.
        if (success) this.sendTheme(true);
        break;
      }

      case 'WEB_APP_READY': {
        const documentId = typeof payload?.documentId === 'string' ? payload.documentId : '';
        if (!REQUEST_ID_PATTERN.test(documentId)) {
          Logger.warn('NativeBridge', 'Ignoring WEB_APP_READY with an invalid document ID');
          break;
        }
        if (this.isWebAppReady && this.activeDocumentId === documentId) break;

        // The frontend retries readiness while native storage checks are slow.
        // Coalesce those retries so an in-flight exact echo is not invalidated.
        let challenge = this.pendingDocumentChallenges.get(documentId);
        if (!challenge || challenge.documentGeneration !== this.documentGeneration) {
          challenge = {
            documentId,
            challengeId: createRequestId(),
            documentGeneration: this.documentGeneration,
          };
          this.pendingDocumentChallenges.set(documentId, challenge);
        }
        while (this.pendingDocumentChallenges.size > 4) {
          const oldest = this.pendingDocumentChallenges.keys().next().value;
          if (typeof oldest !== 'string') break;
          this.pendingDocumentChallenges.delete(oldest);
        }
        if (
          !this.sendToWeb({
            type: 'WEB_DOCUMENT_CHALLENGE',
            payload: { documentId, challengeId: challenge.challengeId },
          })
        ) {
          if (this.pendingDocumentChallenges.get(documentId) === challenge) {
            this.pendingDocumentChallenges.delete(documentId);
          }
        }
        break;
      }

      case 'WEB_DOCUMENT_READY': {
        const documentId = typeof payload?.documentId === 'string' ? payload.documentId : '';
        const challengeId = typeof payload?.challengeId === 'string' ? payload.challengeId : '';
        const challenge = this.pendingDocumentChallenges.get(documentId);
        if (
          !challenge ||
          !REQUEST_ID_PATTERN.test(documentId) ||
          !REQUEST_ID_PATTERN.test(challengeId) ||
          challenge.documentId !== documentId ||
          challenge.challengeId !== challengeId ||
          challenge.documentGeneration !== this.documentGeneration
        ) {
          Logger.warn('NativeBridge', 'Ignoring stale or invalid web document challenge echo');
          break;
        }

        let pendingWipe;
        try {
          pendingWipe = await SeedStorageService.getPendingWalletWipe();
        } catch (error) {
          Logger.error('NativeBridge', 'Cannot read wallet wipe journal:', error);
          return;
        }

        // Storage access above yields. A reset, eviction, or failed challenge
        // resend may have invalidated this echo while it was pending.
        if (this.pendingDocumentChallenges.get(documentId) !== challenge) {
          Logger.warn('NativeBridge', 'Ignoring superseded web document challenge echo');
          return;
        }

        this.pendingDocumentChallenges.clear();
        if (this.activeDocumentId !== null && this.activeDocumentId !== documentId) {
          this.documentGeneration += 1;
          this.invalidateAuthorization();
          this.cancelDocumentRequests('Web app document changed');
        }
        this.activeDocumentId = documentId;
        if (pendingWipe) this.beginWalletClear();

        // Resolve ready waiters only after the exact document challenge echo.
        Logger.debug('NativeBridge', 'Web document challenge completed');
        Diagnostics.event('NativeBridge', 'web document authenticated');
        this.isWebAppReady = true;
        this.flushPendingDAppIntent();
        this.flushWebAppReadyResolvers('resolve');
        // Before the wipe branch: a document that restarts after a wipe still has to be told.
        void this.syncThemeWithDocument(documentId);

        if (pendingWipe) {
          try {
            await this.clearWalletDurably();
          } catch (error) {
            Logger.error('NativeBridge', 'Pending wallet wipe remains incomplete:', error);
          }
          return;
        }

        void this.syncLanguageWithDocument(documentId);
        await this.synchronizeAuthorizedDocument();
        break;
      }

      case 'OPEN_NATIVE_SETTINGS':
        Logger.debug('NativeBridge', 'Opening native settings');
        if (this.openNativeSettingsCallback) {
          this.openNativeSettingsCallback();
        }
        break;

      case 'OPEN_NATIVE_DAPPS':
        Logger.debug('NativeBridge', 'Opening native dApps list');
        if (this.openNativeDAppsCallback) {
          this.openNativeDAppsCallback();
        }
        break;

      case 'PIN_VERIFIED': {
        const requestId = typeof payload?.requestId === 'string' ? payload.requestId : '';
        const pending = this.pendingPinVerification;
        if (
          !pending ||
          !REQUEST_ID_PATTERN.test(requestId) ||
          requestId !== pending.requestId ||
          !this.isPendingPinVerificationCurrent(pending)
        ) {
          Logger.warn('NativeBridge', 'Ignoring stale or unsolicited PIN verification response');
          break;
        }
        const success = payload?.success === true;
        const error =
          typeof payload?.error === 'string' && payload.error.length <= 256
            ? payload.error
            : undefined;
        Logger.debug('NativeBridge', `PIN verification result: ${success ? 'success' : 'failed'}`);
        pending.finish(success, error);
        break;
      }

      case 'PIN_CHANGED': {
        // A PIN held for the lock delay no longer decrypts after a change.
        GracePin.clear();
        const requestId = typeof payload?.requestId === 'string' ? payload.requestId : undefined;
        const pendingRequest = this.pendingPinChangeRequest;
        const callback = this.pinChangedCallback;
        if (
          this.walletClearInProgress ||
          !requestId ||
          !pendingRequest ||
          !callback ||
          requestId !== pendingRequest.requestId
        ) {
          Logger.warn('NativeBridge', 'Ignoring stale or unsolicited PIN change response');
          break;
        }

        let success = payload?.success === true;
        const newPin = typeof payload?.newPin === 'string' ? payload.newPin : undefined;
        let error = typeof payload?.error === 'string' ? payload.error : undefined;
        const expectedPin = pendingRequest.expectedPin;
        if (success) {
          if (newPin !== expectedPin) {
            success = false;
            error = 'PIN change response did not match the pending request';
          } else {
            try {
              // The web reports success only after every cross-network
              // ciphertext backup is acknowledged. Commit the one global PIN
              // before resolving the native caller, closing the prior gap in
              // which the UI reported success while SecureStore was still old.
              await this.enqueuePinCommit(expectedPin);
            } catch (storageError) {
              Logger.error('NativeBridge', 'Failed to commit changed PIN:', storageError);
              success = false;
              error = NATIVE_PIN_COMMIT_ERROR;
            }
          }
        }

        // A timeout may have installed a compensating request while the
        // SecureStore write above was still pending. Never resolve or clear
        // that newer request with this late response.
        if (
          this.pendingPinChangeRequest?.requestId !== requestId ||
          this.pinChangedCallback !== callback
        ) {
          Logger.warn('NativeBridge', 'Ignoring PIN change result superseded by compensation');
          break;
        }

        Logger.debug('NativeBridge', `PIN change result: ${success ? 'success' : 'failed'}`);
        callback(success, expectedPin, error);
        break;
      }

      // DApp Connect messages
      case 'DAPP_SHOW_WEBVIEW':
        Logger.debug('NativeBridge', 'dApp requesting WebView focus');
        if (this.dappShowWebViewCallback) {
          this.dappShowWebViewCallback();
        }
        break;

      case 'DAPP_CONNECTED': {
        if (this.walletClearInProgress) break;
        const name = typeof payload?.name === 'string' ? payload.name : 'Unknown dApp';
        const channelId = typeof payload?.channelId === 'string' ? payload.channelId : '';
        const url = typeof payload?.url === 'string' ? payload.url : '';
        const safeDAppUrl = parseDAppMetadataUrl(url);
        const connectedAccount =
          typeof payload?.connectedAccount === 'string' ? payload.connectedAccount : '';
        if (
          !isQrlAddress(connectedAccount) ||
          !CHANNEL_ID_PATTERN.test(channelId) ||
          name.length === 0 ||
          name.length > MAX_DAPP_NAME_CHARS ||
          url.length > MAX_DAPP_URL_CHARS ||
          safeDAppUrl === null
        ) {
          Logger.warn('NativeBridge', 'DAPP_CONNECTED has an invalid payload');
          return;
        }
        Logger.debug('NativeBridge', `dApp connected: ${name} (${channelId})`);
        if (channelId) {
          await this.enqueueDAppStoreWrite(async () => {
            await DAppConnectionStore.onConnected({
              channelId,
              name,
              url: safeDAppUrl,
              connectedAccount,
              connectedAt: Date.now(),
            });
          });
        }
        break;
      }

      case 'DAPP_DISCONNECTED': {
        const disconnectChannelId = typeof payload?.channelId === 'string' ? payload.channelId : '';
        const explicit = payload?.explicit === true;
        if (!CHANNEL_ID_PATTERN.test(disconnectChannelId)) {
          Logger.warn('NativeBridge', 'DAPP_DISCONNECTED has an invalid channel ID');
          return;
        }
        if (
          [...this.pendingDAppDisconnects.values()].some(
            (pending) => pending.channelId === disconnectChannelId,
          )
        ) {
          Logger.debug('NativeBridge', 'Deferring uncorrelated disconnect during explicit request');
          return;
        }
        // A connect held while locked is older than this disconnect. Replaying it
        // after unlock would mark the session active again.
        this.heldDAppConnections.delete(disconnectChannelId);
        Logger.debug(
          'NativeBridge',
          `dApp disconnected: ${disconnectChannelId} (explicit: ${explicit})`
        );
        if (disconnectChannelId) {
          await this.enqueueDAppStoreWrite(async () => {
            await DAppConnectionStore.onDisconnected(disconnectChannelId, explicit);
          });
        }
        break;
      }

      case 'DAPP_PAIRINGS': {
        if (this.walletClearInProgress) break;
        const pairings = parseDAppPairings(payload?.pairings);
        if (pairings === null) {
          Logger.warn('NativeBridge', 'DAPP_PAIRINGS has an invalid payload');
          return;
        }
        await this.enqueueDAppStoreWrite(() => DAppConnectionStore.onPairings(pairings));
        break;
      }

      case 'DAPP_DISCONNECT_RESPONSE': {
        const requestId = typeof payload?.requestId === 'string' ? payload.requestId : '';
        const channelId = typeof payload?.channelId === 'string' ? payload.channelId : '';
        const pending = this.pendingDAppDisconnects.get(requestId);
        if (
          !pending ||
          !REQUEST_ID_PATTERN.test(requestId) ||
          channelId !== pending.channelId ||
          pending.documentGeneration !== this.documentGeneration
        ) {
          Logger.warn('NativeBridge', 'Ignoring stale or unsolicited dApp disconnect response');
          break;
        }
        let success = payload?.success === true;
        let error =
          typeof payload?.error === 'string' && payload.error.length <= 256
            ? payload.error
            : undefined;
        if (success) {
          try {
            await this.enqueueDAppStoreWrite(() =>
              DAppConnectionStore.onDisconnected(channelId, true),
            );
          } catch {
            success = false;
            error = 'Native disconnect state could not be persisted';
          }
        }
        pending.finish(success, error);
        break;
      }

      case 'DAPP_HAPTIC':
        if (payload?.style === undefined || typeof payload.style === 'string') {
          this.handleHaptic(payload?.style);
        }
        break;

      case 'DAPP_RETURN': {
        // The user came from a browser tab, so the wallet gets out of the way
        // rather than opening a URL. Opening one made a new tab every time,
        // and that tab loses the connect SDK's cross-tab lock to the original
        // and goes silently DISCONNECTED, so the user was left looking at a
        // dead page after every approval. See services/DAppReturnPolicy.ts.
        const redirectUrl = typeof payload?.redirectUrl === 'string' ? payload.redirectUrl : '';
        // Still parsed and normalized, and the wallet's own hosts are still
        // refused, so a URL this app would not have opened cannot move it
        // around either.
        const parsedRedirect = parseExternalHttpUrl(redirectUrl);
        const outcome = resolveDAppReturn({
          platform: Platform.OS,
          redirectUrl: parsedRedirect,
          reason: typeof payload?.reason === 'string' ? payload.reason : undefined,
        });

        if (outcome.action === 'background-app') {
          Logger.debug('NativeBridge', 'Returning to the dApp by backgrounding the wallet');
          // Reaches invokeDefaultOnBackPressed, which the withBackgroundOnBack
          // config plugin makes moveTaskToBack on every API level, so Android
          // brings the task the user came from back to the front.
          BackHandler.exitApp();
          break;
        }

        Logger.debug('NativeBridge', `Not returning to the dApp (${outcome.reason})`);
        break;
      }

      default:
        Logger.warn('NativeBridge', `Unknown message type: ${safeLogType(type)}`);
    }
  }

  private enqueueDAppStoreWrite(writeFn: () => Promise<void>): Promise<void> {
    const operation = this.dappStoreWriteQueue.catch(() => undefined).then(writeFn);
    this.dappStoreWriteQueue = operation.catch((err: unknown) => {
      Logger.error('NativeBridge', 'Failed to persist dApp connection state:', err);
    });
    return operation;
  }

  /**
   * Handle QR scan request - trigger the registered callback
   */
  private handleScanQR() {
    if (this.qrScanCallback) {
      const request: NativeQrScanRequest = Object.freeze({
        requestId: createRequestId(),
        context: Object.freeze(this.captureSecurityContext()),
      });
      this.pendingQrScan = request;
      this.qrScanCallback(request);
    } else {
      Logger.warn('NativeBridge', 'QR scan requested but no callback registered');
      this.sendToWeb({
        type: 'ERROR',
        payload: { message: 'QR scanner not available' },
      });
    }
  }

  /**
   * Handle copy to clipboard request
   */
  private async handleCopyToClipboard(text: string, sensitive = false) {
    if (!text) {
      this.sendToWeb({
        type: 'ERROR',
        payload: { message: 'No text provided to copy' },
      });
      return;
    }

    try {
      await Clipboard.setStringAsync(text);
      if (sensitive) {
        // Seed material. Keyboard apps with clipboard history, clipboard
        // managers and the Android clipboard preview all retain whatever is
        // on it, so it does not stay there, and it is not echoed back into
        // the page either.
        this.scheduleSensitiveClipboardClear(text);
        this.sendToWeb({ type: 'CLIPBOARD_SUCCESS' });
        return;
      }
      this.sendToWeb({
        type: 'CLIPBOARD_SUCCESS',
        payload: { text },
      });
    } catch (error) {
      Logger.error('NativeBridge', 'Clipboard error:', error);
      this.sendToWeb({
        type: 'ERROR',
        payload: { message: 'Failed to copy to clipboard' },
      });
    }
  }

  /**
   * Remove copied seed material from the clipboard after a short window.
   *
   * Only if it is still there: overwriting whatever the user copied since
   * would be worse than leaving it. expo-clipboard exposes neither Android's
   * sensitive-content flag nor an iOS expiry date, so this is the part that
   * can be done without a native module.
   */
  private scheduleSensitiveClipboardClear(text: string) {
    if (this.sensitiveClipboardTimer) clearTimeout(this.sensitiveClipboardTimer);
    this.sensitiveClipboardTimer = setTimeout(() => {
      this.sensitiveClipboardTimer = null;
      void (async () => {
        try {
          const current = await Clipboard.getStringAsync();
          if (current === text) await Clipboard.setStringAsync('');
        } catch (error) {
          Logger.warn('NativeBridge', 'Could not clear the clipboard:', error);
        }
      })();
    }, SENSITIVE_CLIPBOARD_TTL_MS);
  }

  /**
   * Handle share request
   */
  private async handleShare(title?: string, text?: string, url?: string) {
    try {
      // Build message - at least one of text or url must be provided
      let message = text || '';
      if (url) {
        if (Platform.OS === 'ios') {
          // iOS supports url separately
          message = message || url;
        } else {
          // Android doesn't support url separately, append to message
          message = message ? `${message}\n${url}` : url;
        }
      }

      if (!message) {
        this.sendToWeb({
          type: 'ERROR',
          payload: { message: 'Nothing to share' },
        });
        return;
      }

      const shareContent: { title?: string; message: string; url?: string } = {
        message,
      };

      if (title) shareContent.title = title;
      if (url && Platform.OS === 'ios') shareContent.url = url;

      const result = await Share.share(shareContent);

      this.sendToWeb({
        type: 'SHARE_SUCCESS',
        payload: {
          action: result.action,
          activityType: result.activityType,
        },
      });
    } catch (error) {
      Logger.error('NativeBridge', 'Share error:', error);
      this.sendToWeb({
        type: 'ERROR',
        payload: { message: 'Failed to share' },
      });
    }
  }

  /**
   * Handle transaction confirmed notification
   * This can be used to trigger local notifications or update UI
   */
  private handleTxConfirmed(txHash: string, txType: 'incoming' | 'outgoing') {
    Logger.debug('NativeBridge', `Transaction ${txType}: ${txHash}`);
    // TODO: Integrate with NotificationService when implemented
    // NotificationService.showTransactionNotification(txHash, txType);
  }

  /**
   * Handle haptic feedback request
   * Supports: light, medium, heavy, success, warning, error
   */
  private handleHaptic(style?: string) {
    switch (style) {
      case 'light':
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        break;
      case 'medium':
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
        break;
      case 'heavy':
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
        break;
      case 'success':
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        break;
      case 'warning':
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
        break;
      case 'error':
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
        break;
      default:
        if (style === undefined) {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        }
    }
  }

  /**
   * Handle open URL request - opens in device's default browser
   */
  private async handleOpenUrl(url: string) {
    // The embedded wallet intercepts every external link and sends it here,
    // so this is the second half of the single external-open boundary. The
    // scheme rules are unchanged (https, plus http on loopback); what is added
    // is that the app never sends the user to the site it serves the wallet
    // from, which would show the live page the embedded build exists to stop
    // depending on.
    const parsedUrl = parseExternalHttpUrl(url);
    const safeUrl = parsedUrl !== null && !isWalletOwnHost(parsedUrl) ? parsedUrl : null;
    if (safeUrl === null) {
      Logger.warn('NativeBridge', 'Rejected unsafe external URL');
      this.sendToWeb({
        type: 'ERROR',
        payload: { message: 'Invalid URL' },
      });
      return;
    }
    try {
      const canOpen = await Linking.canOpenURL(safeUrl);
      if (canOpen) {
        await Linking.openURL(safeUrl);
      } else {
        Logger.warn('NativeBridge', 'Cannot open validated external URL');
        this.sendToWeb({
          type: 'ERROR',
          payload: { message: 'Cannot open this URL' },
        });
      }
    } catch {
      Logger.error('NativeBridge', 'Failed to open validated external URL');
      this.sendToWeb({
        type: 'ERROR',
        payload: { message: 'Failed to open URL' },
      });
    }
  }

  /**
   * Send QR scan result back to WebView
   */
  sendQRResult(address: string, request: NativeQrScanRequest): boolean {
    if (!this.consumeQrScan(request)) return false;
    if (address.length === 0 || address.length > 4096) return false;
    return this.sendToWeb({
      type: 'QR_RESULT',
      payload: { address },
    }) ?? false;
  }

  /**
   * Send QR scan cancelled notification to WebView
   * Called when user closes scanner without scanning
   */
  sendQRCancelled(request: NativeQrScanRequest): boolean {
    if (!this.consumeQrScan(request)) return false;
    return this.sendToWeb({
      type: 'QR_CANCELLED',
    }) ?? false;
  }

  private consumeQrScan(request: NativeQrScanRequest | null | undefined): boolean {
    if (!request || this.pendingQrScan !== request) return false;
    this.pendingQrScan = null;
    return this.nativeAuthorized && this.isWebAppReady && request.context.documentId !== null &&
      this.isSecurityContextCurrent(request.context);
  }

  /**
   * Send app state change to WebView
   */
  sendAppState(state: AppStateStatus) {
    this.sendToWeb({
      type: 'APP_STATE',
      payload: { state },
    });
  }

  /**
   * Send biometric auth result to WebView
   */
  sendBiometricResult(authenticated: boolean) {
    this.sendToWeb({
      type: 'BIOMETRIC_SUCCESS',
      payload: { authenticated },
    });
  }

  // ============================================================
  // Seed Persistence Handlers
  // ============================================================

  /**
   * Handle seed stored notification from web
   * Backup the encrypted seed and prompt for biometric setup if needed
   * Note: Validation is performed in handle() before this method is called
   */
  private async handleSeedStored(
    address: string,
    encryptedSeed: string,
    blockchain: string,
    revision: number,
    ciphertextHash: string
  ) {
    Logger.debug('NativeBridge', `Backing up seed for ${address}`);

    // Backup the encrypted seed to AsyncStorage
    await SeedStorageService.backupSeed(
      address,
      encryptedSeed,
      blockchain,
      revision,
      ciphertextHash
    );

    // Notify callback (to prompt biometric setup)
    if (this.seedStoredCallback) {
      this.seedStoredCallback(address);
    }
  }

  /**
   * Handle biometric unlock request from web
   */
  private async handleBiometricUnlockRequest() {
    if (this.biometricUnlockCallback) {
      const context = this.captureSecurityContext();
      await this.biometricUnlockCallback(context);
    } else {
      Logger.warn('NativeBridge', 'Biometric unlock requested but no callback registered');
      this.sendToWeb({
        type: 'ERROR',
        payload: { message: 'Biometric unlock not available' },
      });
    }
  }

  // ============================================================
  // Seed Persistence Send Methods
  // ============================================================

  /**
   * Send PIN to web after successful biometric authentication
   */
  private sendUnlockWithPin(pin: string): boolean {
    // With "ask for my PIN at every approval" on, the page never gets the PIN.
    if (isApprovalPinRequired()) return false;
    return this.sendToWeb({
      type: 'UNLOCK_WITH_PIN',
      payload: { pin },
    }) ?? false;
  }

  /** Inject a PIN only for the still-current wallet, document, and auth attempt. */
  sendUnlockWithPinForContext(pin: string, context: NativeSecurityContext): boolean {
    if (
      !PIN_PATTERN.test(pin) ||
      !this.isWebAppReady ||
      !this.isSecurityContextCurrent(context)
    ) {
      return false;
    }
    return this.sendUnlockWithPin(pin);
  }

  /**
   * Inject a PIN only when the current WebView has completed its ready
   * handshake. Callers retain it temporarily when a cold load is still pending.
   */
  sendUnlockWithPinIfReady(pin: string, context: NativeSecurityContext): boolean {
    return this.sendUnlockWithPinForContext(pin, context);
  }

  /**
   * Send backed up seed to web for restoration
   */
  sendRestoreSeed(
    address: string,
    encryptedSeed: string,
    blockchain: string,
    revision: number,
    ciphertextHash?: string
  ) {
    if (!isQrlAddress(address) || blockchain !== NATIVE_WALLET_BLOCKCHAIN) return;
    this.sendToWeb({
      type: 'RESTORE_SEED',
      payload: {
        address,
        encryptedSeed,
        blockchain,
        revision,
        ...(ciphertextHash ? { ciphertextHash } : {}),
      },
    });
  }

  private sendSeedStoredResponse(
    requestId: string,
    success: boolean,
    revision?: number,
    ciphertextHash?: string,
    error?: 'INVALID_REQUEST' | 'STORAGE_ERROR'
  ) {
    this.sendToWeb({
      type: 'SEED_STORED_RESPONSE',
      payload: {
        requestId,
        success,
        ...(revision !== undefined ? { revision } : {}),
        ...(ciphertextHash ? { ciphertextHash } : {}),
        ...(error ? { error } : {}),
      },
    });
  }

  private sendDeviceCredentialResponse(
    requestId: string,
    credential?: string,
    error?: 'INVALID_REQUEST' | 'NOT_FOUND' | 'STORAGE_ERROR'
  ) {
    this.sendToWeb({
      type: 'DEVICE_CREDENTIAL_RESPONSE',
      payload: {
        requestId,
        ...(credential ? { credential } : {}),
        ...(error ? { error } : {}),
      },
    });
  }

  /** Request correlation only; this identifier is not an authentication secret. */
  private nextPinChangeRequestId(): string {
    this.pinChangeSequence += 1;
    if (!Number.isSafeInteger(this.pinChangeSequence)) this.pinChangeSequence = 1;
    const timestamp = Date.now().toString(16).padStart(12, '0').slice(-12);
    const sequence = this.pinChangeSequence.toString(16).padStart(20, '0').slice(-20);
    return `${timestamp}${sequence}`;
  }

  /** Ensure a timed-out old commit cannot finish after its compensating commit. */
  private enqueuePinCommit(pin: string): Promise<void> {
    const walletGeneration = SeedStorageService.getWalletGeneration();
    const operation = this.pinCommitQueue
      .catch(() => undefined)
      .then(() => {
        if (!SeedStorageService.isWalletGenerationCurrent(walletGeneration)) {
          throw new Error('Wallet changed before the PIN commit could run');
        }
        return DeviceLoginState.commitRotatedPin(pin);
      });
    this.pinCommitQueue = operation.then(
      () => undefined,
      () => undefined
    );
    return operation;
  }

  /**
   * Ask the web wallet to navigate to an in-app route (e.g. /address-book)
   */
  sendNavigate(path: string) {
    this.sendToWeb({
      type: 'NAVIGATE',
      payload: { path },
    });
  }

  /**
   * Request web to clear all wallet data (from native settings)
   */
  private requestWebWalletClear(
    requestId: string,
    timeoutMs: number,
  ): Promise<{ success: boolean; error?: string }> {
    if (this.pendingWalletClearRequest) {
      return Promise.resolve({ success: false, error: 'A wallet clear request is already pending' });
    }
    const documentGeneration = this.documentGeneration;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (success: boolean, error?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (this.pendingWalletClearRequest?.requestId === requestId) {
          this.pendingWalletClearRequest = null;
        }
        resolve(error === undefined ? { success } : { success, error });
      };
      const timeout = setTimeout(
        () => finish(false, 'Wallet clear confirmation timed out'),
        timeoutMs,
      );
      this.pendingWalletClearRequest = {
        requestId,
        documentGeneration,
        finish,
      };
      if (
        !this.sendToWeb({
          type: 'CLEAR_WALLET',
          payload: { requestId },
        })
      ) {
        finish(false, 'Web app is unavailable');
      }
    });
  }

  /**
   * Converge native storage, hosted wallet storage, and dApp history under a
   * durable request marker. Any failure leaves the marker for a later retry.
   */
  async clearWalletDurably(timeoutMs: number = 15000, isAuthorized?: () => boolean): Promise<void> {
    if (isAuthorized && !isAuthorized()) throw new Error('App authorization changed');
    if (this.walletClearPromise) return this.walletClearPromise;

    const operation = (async () => {
      const existing = await SeedStorageService.getPendingWalletWipe();
      if (isAuthorized && !isAuthorized()) throw new Error('App authorization changed');
      this.beginWalletClear();

      let pending;
      try {
        pending = existing ?? (await SeedStorageService.beginWalletWipe(createRequestId()));
      } catch (error) {
        if (!existing) this.endWalletClear();
        throw error;
      }

      await SeedStorageService.clearWallet();
      await WebViewService.clearContactsBackupStrict();
      await this.waitForWebAppReady(timeoutMs);

      const webResult = await this.requestWebWalletClear(pending.requestId, timeoutMs);
      if (!webResult.success) {
        throw new Error(webResult.error || 'Hosted wallet clear failed');
      }

      await DAppConnectionStore.clear();
      await SeedStorageService.completeWalletWipe(pending.requestId);
      this.endWalletClear();
      if (this.walletClearedCallback) this.walletClearedCallback();
    })();

    const inFlight = operation.finally(() => {
      if (this.walletClearPromise === inFlight) this.walletClearPromise = null;
    });
    this.walletClearPromise = inFlight;
    return inFlight;
  }

  /**
   * Prompt web that biometric setup is being shown
   */
  sendBiometricSetupPrompt() {
    this.sendToWeb({
      type: 'BIOMETRIC_SETUP_PROMPT',
    });
  }

  /**
   * Request web to verify PIN can decrypt the stored seed
   * Waits for web app to be ready before sending the request
   * @param pin The PIN to verify
   * @param timeoutMs Timeout in milliseconds for verification (default 10 seconds)
   * @returns Promise that resolves with verification result
   */
  async verifyPin(
    pin: string,
    timeoutMs: number = 10000
  ): Promise<{ success: boolean; error?: string }> {
    if (!PIN_PATTERN.test(pin)) {
      return { success: false, error: 'PIN must contain 4 to 6 digits' };
    }
    if (this.walletClearInProgress) {
      return { success: false, error: 'Wallet clear is in progress' };
    }
    if (this.pinVerificationPending) {
      return {
        success: false,
        error: 'A PIN verification is already in progress',
      };
    }
    this.pinVerificationPending = true;
    const context = this.captureSecurityContext();

    // Wait for web app to be ready first (with its own timeout)
    try {
      Logger.debug('NativeBridge', 'Waiting for web app to be ready before PIN verification...');
      await this.waitForWebAppReady();
      if (!this.isSecurityContextCurrent(context)) {
        return { success: false, error: 'App authorization changed. Please try again.' };
      }
      Logger.debug('NativeBridge', 'Web app is ready, proceeding with PIN verification');
    } catch (error) {
      Logger.error('NativeBridge', 'Web app not ready for PIN verification:', error);
      return { success: false, error: 'Web app not ready. Please try again.' };
    } finally {
      if (!this.isWebAppReady || !this.isSecurityContextCurrent(context)) {
        this.pinVerificationPending = false;
      }
    }

    // Readiness may have bound the first document after the initial capture.
    // The verification itself must be scoped to that authenticated document.
    const verificationContext = this.captureSecurityContext();
    const result = await new Promise<{ success: boolean; error?: string }>((resolve) => {
      const requestId = createRequestId();
      let settled = false;
      const finish = (success: boolean, error?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (this.pendingPinVerification?.requestId === requestId) {
          this.pendingPinVerification = null;
        }
        resolve(error === undefined ? { success } : { success, error });
      };
      // Set up timeout
      const timeout = setTimeout(() => {
        finish(false, 'PIN verification timed out');
      }, timeoutMs);

      // Set up callback for response
      this.pendingPinVerification = {
        requestId,
        context: verificationContext,
        expiresAt: Date.now() + timeoutMs,
        finish,
      };

      // Send verification request to web
      if (!this.sendToWeb({ type: 'VERIFY_PIN', payload: { requestId, pin } })) {
        finish(false, 'Web app is unavailable');
      }
    });
    this.pinVerificationPending = false;
    return result;
  }

  /**
   * Request web to change PIN (re-encrypt all seeds)
   * Waits for web app to be ready before sending the request
   * @param oldPin The current PIN to verify
   * @param newPin The new PIN to encrypt seeds with
   * @param options Timeout and compensation behavior
   * @returns Promise that resolves with change result
   */
  async changePin(
    oldPin: string,
    newPin: string,
    options: number | NativePinChangeOptions = {}
  ): Promise<{ success: boolean; error?: string }> {
    const isWalletClearInProgress = (): boolean => this.walletClearInProgress;
    const timeoutMs = typeof options === 'number' ? options : (options.timeoutMs ?? 120000);
    const acceptAlreadyTarget =
      typeof options === 'number' ? false : (options.acceptAlreadyTarget ?? false);
    if (this.walletClearInProgress) {
      return { success: false, error: 'Wallet clear is in progress' };
    }
    const walletGeneration = this.walletMutationGeneration;
    // Reserve the operation before the readiness await so two callers cannot
    // both pass the callback check and overwrite each other's expected PIN.
    if (this.pinChangePending) {
      return { success: false, error: 'A PIN change is already in progress' };
    }
    this.pinChangePending = true;

    // Wait for web app to be ready first (with its own timeout)
    try {
      Logger.debug('NativeBridge', 'Waiting for web app to be ready before PIN change...');
      await this.waitForWebAppReady();
      if (isWalletClearInProgress() || walletGeneration !== this.walletMutationGeneration) {
        this.pinChangePending = false;
        return { success: false, error: 'Wallet clear is in progress' };
      }
      Logger.debug('NativeBridge', 'Web app is ready, proceeding with PIN change');
    } catch (error) {
      this.pinChangePending = false;
      Logger.error('NativeBridge', 'Web app not ready for PIN change:', error);
      return { success: false, error: 'Web app not ready. Please try again.' };
    }

    return new Promise((resolve) => {
      const requestId = this.nextPinChangeRequestId();

      const finish = (success: boolean, error?: string) => {
        if (this.pendingPinChangeRequest?.requestId !== requestId) return;
        clearTimeout(timeout);
        this.pinChangedCallback = null;
        this.pinChangePending = false;
        this.pendingPinChangeRequest = null;
        resolve(error === undefined ? { success } : { success, error });
      };

      // Set up timeout
      const timeout = setTimeout(() => {
        finish(false, NATIVE_PIN_CHANGE_AMBIGUOUS_ERROR);
      }, timeoutMs);

      // Set up callback for response
      this.pinChangedCallback = (success: boolean, _newPin?: string, error?: string) => {
        finish(success, error);
      };
      this.pendingPinChangeRequest = { requestId, expectedPin: newPin };

      // Send change request to web. An unsent request would otherwise wait the
      // full timeout, so report it at once.
      const sent = this.sendToWeb({
        type: 'CHANGE_PIN',
        payload: { requestId, oldPin, newPin, acceptAlreadyTarget },
      });
      if (sent === false) {
        Logger.error('NativeBridge', 'CHANGE_PIN could not be delivered to the web document');
        finish(false, 'Web app is unavailable');
      }
    });
  }
}

const nativeBridge = new NativeBridge();
// Turning the approval PIN switch on drops the page's copy at once.
subscribeApprovalPin(() => {
  if (isApprovalPinRequired()) nativeBridge.dropPagePin();
});

export default nativeBridge;
