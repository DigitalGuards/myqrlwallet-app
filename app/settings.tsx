import { i18n, t } from '../i18n';
import { isLanguage, languageNames, supportedLanguages, type Language } from '../i18n/languages';
import { useNativeLanguage } from '../i18n/useNativeLanguage';
import React, { useEffect, useLayoutEffect, useState, useCallback, useRef, useSyncExternalStore } from 'react';
import {
  StyleSheet,
  Switch,
  View,
  Text,
  TouchableOpacity,
  ScrollView,
  Alert,
  Image,
  Linking,
  AppState,
  Platform,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import Constants from 'expo-constants';
import * as Clipboard from 'expo-clipboard';
import { router, useFocusEffect, useNavigation } from 'expo-router';

import WebViewService, { type UserPreferences } from '../services/WebViewService';
import BiometricService from '../services/BiometricService';
import SeedStorageService from '../services/SeedStorageService';
import ScreenSecurityService from '../services/ScreenSecurityService';
import NativeBridge, { type NativeSecurityContext } from '../services/NativeBridge';
import { createBackgroundLock } from '../services/BackgroundLock';
import {
  isApprovalPinRequired,
  flushApprovalPinSave,
  setApprovalPinRequired,
  subscribeApprovalPin,
} from '../services/ApprovalPin';
import {
  getLockDelayChoice,
  getLockDelayMs,
  lockDelayChoices,
  setLockDelay,
  subscribeLockDelay,
  type LockDelayChoice,
} from '../services/LockDelay';
import { waitForForegroundAuthorization } from '../services/ForegroundAuthorization';
import { ChangePinOverlay } from '../components/ChangePinOverlay';
import { PinEntryModal } from '../components/PinEntryModal';
import DAppConnectionStore from '../services/DAppConnectionStore';
import Logger from '../services/Logger';
import Diagnostics from '../services/Diagnostics';
import { authorizeWalletRemoval } from '../services/WalletRemoval';
import { resolveWebSource } from '../services/WebSource';
import { envString } from '../services/guards';
import { EMBEDDED_WALLET_BUILD_INFO } from '../services/EmbeddedWalletDocument';
import type { NativePalette } from '../constants/Theme';
import { createThemed, createThemedStyles, useAppTheme, useLogoSource } from '../theme/useAppTheme';
import { themePreferences, type ThemePreference } from '../theme/themes';
import { savedThemePreference } from '../theme/preference';

// Visual tokens are kept local to this screen per user scope and come from the
// theme tables (constants/Theme.ts). The tile colours are the same in both
// themes: white glyphs on a saturated tile.
function colorsFor(p: NativePalette) {
  return {
    bg: p.background,
    card: p.card,
    cardPressed: p.elevated,
    divider: p.border,
    textPrimary: p.foreground,
    textSecondary: p.mutedForeground,
    textTertiary: p.tertiary,
    chevron: p.tertiary,
    brandBlue: p.primary,
    brandBlueForeground: p.primaryForeground,
    pinBlue: p.secondary,
    blue: '#3b82f6',
    purple: '#a855f7',
    teal: '#06b6d4',
    green: p.success,
    red: p.destructive,
    gray: p.tertiary,
    github: '#6e7681',
  };
}
const useC = createThemed(colorsFor);

const LOCK_DELAY_LABEL_KEYS = {
  immediate: 'settings.lockAfterImmediate',
  '1m': 'settings.lockAfter1m',
  '5m': 'settings.lockAfter5m',
} as const satisfies Record<LockDelayChoice, string>;

const THEME_LABEL_KEYS = {
  dark: 'settings.themeDark',
  light: 'settings.themeLight',
  system: 'settings.themeSystem',
} as const;

type IoniconName = React.ComponentProps<typeof Ionicons>['name'];

interface SettingsSecurityAction {
  context: NativeSecurityContext;
  walletGeneration: number;
}

type RowProps = {
  icon: IoniconName;
  tint: string;
  /** Icon color inside the tile. Light accent tints (primary/secondary)
   * need a dark icon to clear WCAG AA non-text contrast; darker tints
   * keep the default white. */
  iconColor?: string;
  title: string;
  subtitle?: string;
  right?: React.ReactNode;
  onPress?: () => void;
  destructive?: boolean;
  /** Set on a row that opens more rows in place. */
  expanded?: boolean;
};

function Row({ icon, tint, iconColor = '#ffffff', title, subtitle, right, onPress, destructive, expanded }: RowProps) {
  const C = useC();
  const styles = useStyles();
  const content = (
    <View style={styles.row}>
      <View style={[styles.tile, { backgroundColor: tint }]}>
        <Ionicons name={icon} size={18} color={iconColor} />
      </View>
      <View style={styles.rowText}>
        <Text
          style={[styles.rowTitle, destructive && { color: C.red }]}
        >
          {title}
        </Text>
        {subtitle ? (
          <Text style={styles.rowSubtitle}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      {right !== undefined ? (
        <View style={styles.rowRight}>{right}</View>
      ) : onPress ? (
        <Ionicons name="chevron-forward" size={18} color={C.chevron} />
      ) : null}
    </View>
  );

  if (onPress) {
    return (
      <TouchableOpacity
        activeOpacity={0.6}
        onPress={onPress}
        {...(expanded === undefined ? {} : { accessibilityRole: 'button' as const, accessibilityState: { expanded } })}
      >
        {content}
      </TouchableOpacity>
    );
  }
  return content;
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  const styles = useStyles();
  const items = React.Children.toArray(children).filter(Boolean);
  if (items.length === 0) return null;
  return (
    <View style={styles.sectionWrap}>
      <Text style={styles.sectionLabel}>{title}</Text>
      <View style={styles.card}>
        {items.map((child, i) => (
          <React.Fragment key={i}>
            {i > 0 ? <View style={styles.divider} /> : null}
            {child}
          </React.Fragment>
        ))}
      </View>
    </View>
  );
}

export default function SettingsScreen() {
  useNativeLanguage();
  const C = useC();
  const styles = useStyles();
  const { theme: currentTheme } = useAppTheme();
  const logo = useLogoSource();
  const [themeListOpen, setThemeListOpen] = useState(false);
  const navigation = useNavigation();
  const [preferences, setPreferences] = useState<UserPreferences>({
    notificationsEnabled: true,
  });

  const [isDeviceLoginAvailable, setIsDeviceLoginAvailable] = useState(false);
  const [hasWallet, setHasWallet] = useState(false);
  const [deviceLoginEnabled, setDeviceLoginEnabled] = useState(false);
  const [preventScreenshots, setPreventScreenshots] = useState(false);
  const [changePinAction, setChangePinAction] = useState<SettingsSecurityAction | null>(null);
  const [deviceLoginAction, setDeviceLoginAction] = useState<SettingsSecurityAction | null>(null);
  const [approvalPinOffAction, setApprovalPinOffAction] = useState<SettingsSecurityAction | null>(null);
  const [dappConnectionCount, setDappConnectionCount] = useState(0);
  const [languageListOpen, setLanguageListOpen] = useState(false);
  const [lockListOpen, setLockListOpen] = useState(false);
  const lockChoice = useSyncExternalStore(subscribeLockDelay, getLockDelayChoice);
  const askPinAtApproval = useSyncExternalStore(subscribeApprovalPin, isApprovalPinRequired);
  const currentLanguage: Language = isLanguage(i18n.language) ? i18n.language : 'en';
  const appVersion = Constants.expoConfig?.version || '1.0.0';
  // Which wallet the app is running and, when it ships one, which frontend
  // commit it was built from. Makes a device report say what code was on it.
  const webSourceMode = resolveWebSource({
    requested: envString(process.env.EXPO_PUBLIC_WEB_SOURCE),
    isDevelopment: __DEV__,
  }).mode;
  const walletBuildLabel =
    webSourceMode === 'embedded'
      ? t('settings.bundledBuild', { commit: EMBEDDED_WALLET_BUILD_INFO.frontendCommitShort })
      : t('settings.devBuild');
  const mounted = useRef(true);
  const focused = useRef(true);
  const activeSecurityAction = useRef<SettingsSecurityAction | null>(null);

  const invalidateSecurityActions = useCallback(() => {
    activeSecurityAction.current = null;
    if (mounted.current) {
      setChangePinAction(null);
      setDeviceLoginAction(null);
      setApprovalPinOffAction(null);
    }
  }, []);

  const isSecurityActionBound = useCallback((action: SettingsSecurityAction | null): boolean => (
    action !== null &&
    activeSecurityAction.current === action &&
    mounted.current &&
    focused.current &&
    NativeBridge.isSecurityContextCurrent(action.context) &&
    SeedStorageService.isWalletGenerationCurrent(action.walletGeneration)
  ), []);

  const isSecurityActionCurrent = useCallback((action: SettingsSecurityAction | null): boolean => (
    AppState.currentState === 'active' && isSecurityActionBound(action)
  ), [isSecurityActionBound]);

  const beginSecurityAction = useCallback((): SettingsSecurityAction | null => {
    invalidateSecurityActions();
    if (!mounted.current || !focused.current || AppState.currentState !== 'active') return null;
    const action = {
      context: NativeBridge.captureSecurityContext(),
      walletGeneration: SeedStorageService.getWalletGeneration(),
    };
    activeSecurityAction.current = action;
    return isSecurityActionCurrent(action) ? action : null;
  }, [invalidateSecurityActions, isSecurityActionCurrent]);

  useEffect(() => {
    mounted.current = true;
    let previous = AppState.currentState;
    const lock = createBackgroundLock({
      isIOS: Platform.OS === 'ios',
      getCurrentState: () => AppState.currentState,
      isAuthenticating: () => BiometricService.isAuthenticationTransitionActive(),
      onLock: invalidateSecurityActions,
      getLockDelayMs,
      subscribeLockDelay,
      onLeave: invalidateSecurityActions,
    });
    const unsubscribeAuthorization = NativeBridge.onAuthorizationInvalidated(invalidateSecurityActions);
    const unsubscribePrompt = BiometricService.onAuthenticationPromptSettled(
      () => lock.onAuthenticationSettled(),
    );
    const subscription = AppState.addEventListener('change', next => {
      lock.onChange(previous, next);
      previous = next;
    });
    return () => {
      mounted.current = false;
      activeSecurityAction.current = null;
      subscription.remove();
      unsubscribeAuthorization();
      unsubscribePrompt();
      lock.dispose();
    };
  }, [invalidateSecurityActions]);

  // Hide the stack header so we can render an iOS large-title inline.
  useLayoutEffect(() => {
    navigation.setOptions({ headerShown: false });
  }, [navigation]);

  // An ON that could not be saved earlier is tried again whenever Settings opens.
  useEffect(() => {
    void flushApprovalPinSave();
  }, []);

  const loadWalletStatus = useCallback(async () => {
    const walletExists = await SeedStorageService.hasWallet();
    setHasWallet(walletExists);

    const deviceLoginReady = await BiometricService.isDeviceLoginReady();
    setDeviceLoginEnabled(deviceLoginReady);

    const count = await DAppConnectionStore.activeCount();
    setDappConnectionCount(count);
  }, []);

  useFocusEffect(
    useCallback(() => {
      focused.current = true;
      void loadWalletStatus();
      return () => {
        focused.current = false;
        invalidateSecurityActions();
      };
    }, [loadWalletStatus, invalidateSecurityActions])
  );

  useEffect(() => {
    async function loadPreferences() {
      const storedPreferences = await WebViewService.getUserPreferences();
      setPreferences(storedPreferences);

      const deviceLoginAvailable = await BiometricService.isBiometricAvailable();
      setIsDeviceLoginAvailable(deviceLoginAvailable);

      const screenshotPrevention = await ScreenSecurityService.isEnabled();
      setPreventScreenshots(screenshotPrevention);

      await loadWalletStatus();
    }

    void loadPreferences();
  }, [loadWalletStatus]);

  const updatePreference = async (key: keyof UserPreferences, value: boolean) => {
    const updatedPreferences = { ...preferences, [key]: value };
    setPreferences(updatedPreferences);
    await WebViewService.saveUserPreferences(updatedPreferences);
  };

  // Home card-visibility prefs: persist natively AND push to the WebView so the
  // web wallet's Home screen reflects the change. In-app the web Settings is
  // bypassed (it opens this native screen), so native is the source of truth.
  const handleDisplayToggle = async (
    key: 'showTokensCard' | 'showNftsCard',
    value: boolean,
  ) => {
    const updatedPreferences = { ...preferences, [key]: value };
    setPreferences(updatedPreferences);
    await WebViewService.saveUserPreferences(updatedPreferences);
    NativeBridge.sendDisplayPrefs({ [key]: value });
  };

  // A longer delay keeps the wallet open for longer, so raising it passes the
  // same device authentication as turning off Device Login. Lowering needs none.
  const handleLockChoice = async (choice: LockDelayChoice) => {
    setLockListOpen(false);
    if (choice === lockChoice) return;
    if (lockDelayChoices.indexOf(choice) < lockDelayChoices.indexOf(lockChoice)) {
      void setLockDelay(choice);
      return;
    }
    const action = beginSecurityAction();
    if (!action) return;
    const authResult = await BiometricService.authenticate(
      t('settings.lockRaisePrompt'),
      () => isSecurityActionBound(action),
    );
    if (!authResult.success) {
      if (!authResult.cancelled && mounted.current && focused.current) {
        Alert.alert(t('settings.lockNotChanged'), t('settings.authIncomplete'));
      }
      return;
    }
    if (!(await waitForForegroundAuthorization(() => isSecurityActionBound(action)))) return;
    if (!isSecurityActionCurrent(action)) return;
    invalidateSecurityActions();
    await setLockDelay(choice);
  };

  // Turning it on needs nothing and takes effect at once, also when the save
  // fails (it then says so). Turning it off needs the WALLET PIN, typed into the
  // app's own PIN entry and checked with the wallet page, because the phone's own
  // check cannot tell the owner from someone who knows the phone code. The PIN
  // is queued for that one check on the wallet screen and kept nowhere.
  const handleApprovalPinToggle = async (required: boolean) => {
    if (required) {
      const saved = await setApprovalPinRequired(true);
      if (!saved && mounted.current && focused.current) {
        Alert.alert(t('settings.approvalPinNotSaved'), t('settings.approvalPinNotSavedHint'));
      }
      return;
    }
    const action = beginSecurityAction();
    if (!action) return;
    setApprovalPinOffAction(action);
  };

  const handleApprovalPinOffSubmit = (pin: string, action: SettingsSecurityAction | null) => {
    if (!isSecurityActionCurrent(action)) return;
    invalidateSecurityActions();
    BiometricService.queueApprovalPinOff(pin);
    router.back();
  };

  const handleLanguageChoice = (language: Language) => {
    setLanguageListOpen(false);
    if (language !== currentLanguage) void NativeBridge.setLanguage(language);
  };

  const handleThemeChoice = (theme: ThemePreference) => {
    setThemeListOpen(false);
    // A choice equal to the shown one still counts when nothing is saved yet:
    // it pins the choice against a later change of the default.
    if (theme !== currentTheme || savedThemePreference() !== theme) void NativeBridge.setTheme(theme);
  };

  const handleDeviceLoginToggle = async (newValue: boolean) => {
    const action = beginSecurityAction();
    if (!action) return;
    if (newValue) {
      setDeviceLoginAction(action);
    } else {
      const authResult = await BiometricService.authenticate(
        t('settings.disablePrompt'),
        () => isSecurityActionBound(action),
      );
      if (!authResult.success) {
        if (!authResult.cancelled && mounted.current && focused.current) {
          Alert.alert(t('settings.loginStillOn'), t('settings.authIncomplete'));
        }
        return;
      }
      if (!(await waitForForegroundAuthorization(() => isSecurityActionBound(action)))) return;
      try {
        await BiometricService.disableDeviceLogin(() => isSecurityActionCurrent(action));
      } catch (error) {
        if (!isSecurityActionCurrent(action)) return;
        Logger.error('Settings', 'Failed to disable Device Login:', error);
        Alert.alert(t('common.error'), t('settings.disableFailed'));
        return;
      }
      if (!isSecurityActionCurrent(action)) return;
      invalidateSecurityActions();
      setDeviceLoginEnabled(false);
      Alert.alert(t('common.disabled'), t('settings.loginDisabled'));
    }
  };

  const handleDeviceLoginPinSubmit = (pin: string, action: SettingsSecurityAction | null) => {
    if (!isSecurityActionCurrent(action)) return;
    invalidateSecurityActions();
    BiometricService.queueDeviceLoginSetup(pin);
    router.back();
  };

  const handleDeviceLoginPinCancel = (action: SettingsSecurityAction | null) => {
    if (isSecurityActionCurrent(action)) invalidateSecurityActions();
  };

  const handleScreenshotPreventionToggle = async (newValue: boolean) => {
    if (!newValue) {
      Alert.alert(
        t('settings.securityWarning'),
        t('settings.screenshotWarning'),
        [
          { text: t('common.cancel'), style: 'cancel' },
          {
            text: t('settings.disableAnyway'),
            style: 'destructive',
            onPress: async () => {
              try {
                await ScreenSecurityService.setEnabled(false);
                setPreventScreenshots(false);
              } catch (error) {
                Logger.error('Settings', 'Failed to disable screenshot prevention:', error);
                Alert.alert(t('common.error'), t('settings.screenshotDisableFailed'));
              }
            },
          },
        ]
      );
    } else {
      try {
        await ScreenSecurityService.setEnabled(true);
        setPreventScreenshots(true);
      } catch (error) {
        Logger.error('Settings', 'Failed to enable screenshot prevention:', error);
        Alert.alert(t('common.error'), t('settings.screenshotEnableFailed'));
      }
    }
  };

  const handleChangePinPress = async () => {
    const action = beginSecurityAction();
    if (!action) return;
    const authResult = await BiometricService.authenticate(
      t('settings.changePinPrompt'),
      () => isSecurityActionBound(action),
    );
    if (!authResult.success) {
      if (authResult.cancelled) return;
      Logger.error('Settings', 'Change PIN authentication did not complete');
      if (mounted.current && focused.current) {
        Alert.alert(t('settings.pinNotChanged'), t('settings.authIncomplete'));
      }
      return;
    }
    if (!(await waitForForegroundAuthorization(() => isSecurityActionBound(action)))) {
      Logger.error('Settings', 'Change PIN stopped: the app did not return to the foreground in time');
      if (mounted.current && focused.current) {
        Alert.alert(t('settings.pinNotChanged'), t('settings.foregroundFailed'));
      }
      return;
    }
    setChangePinAction(action);
  };

  const handleChangePinSubmit = (
    currentPin: string,
    newPin: string,
    action: SettingsSecurityAction | null,
  ) => {
    if (!isSecurityActionCurrent(action)) {
      Logger.error('Settings', 'Change PIN submit rejected: the authorized action is stale');
      if (mounted.current && focused.current) {
        Alert.alert(
          t('settings.pinNotChanged'),
          t('settings.sessionChanged'),
        );
      }
      return;
    }
    invalidateSecurityActions();
    BiometricService.queuePinChange(currentPin, newPin);
    router.back();
  };

  const removeWallet = async () => {
    const action = beginSecurityAction();
    if (!action) return;
    try {
      if (!(await authorizeWalletRemoval(() => isSecurityActionBound(action)))) return;
    } catch {
      if (!isSecurityActionCurrent(action)) return;
      Alert.alert(t('settings.protectionUnknown'), t('settings.retryRemoval'));
      return;
    }
    if (!(await waitForForegroundAuthorization(() => isSecurityActionBound(action)))) return;

    Alert.alert(
      t('settings.removeAll'),
      t('settings.removeWarning'),
      [
        { text: t('common.cancel'), style: 'cancel', onPress: () => {
          if (isSecurityActionCurrent(action)) invalidateSecurityActions();
        } },
        {
          text: t('settings.removeAllAction'),
          style: 'destructive',
          onPress: () => {
            if (!isSecurityActionCurrent(action)) return;
            Alert.alert(
              t('settings.deleteAllTitle'),
              t('settings.deleteAllWarning'),
              [
                { text: t('common.cancel'), style: 'cancel', onPress: () => {
                  if (isSecurityActionCurrent(action)) invalidateSecurityActions();
                } },
                {
                  text: t('settings.deleteAllAction'),
                  style: 'destructive',
                  onPress: async () => {
                    if (!isSecurityActionCurrent(action)) return;
                    BiometricService.clearPendingSecurityOperations();
                    try {
                      await NativeBridge.clearWalletDurably(20000, () => isSecurityActionCurrent(action));

                      if (!mounted.current || !focused.current || AppState.currentState !== 'active') return;
                      setHasWallet(false);
                      setDeviceLoginEnabled(false);
                      Alert.alert(t('settings.removedTitle'), t('settings.removed'));
                    } catch (error) {
                      if (!mounted.current || !focused.current || AppState.currentState !== 'active') return;
                      Logger.error('Settings', 'Failed to remove wallet:', error);
                      Alert.alert(
                        t('settings.removalIncomplete'),
                        t('settings.removalIncompleteHint'),
                        [{ text: t('common.ok') }],
                      );
                    }
                  },
                },
              ]
            );
          },
        },
      ]
    );
  };

  // Named for what it does. It removes two native AsyncStorage keys, the
  // stored cookie blob and the last-session timestamp. It never touched a
  // WebView cache, and in embedded mode there is no web cache to clear: the
  // wallet is served from the app bundle.
  const clearSessionData = () => {
    Alert.alert(
      t('settings.resetSession'),
      t('settings.resetWarning'),
      [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('common.reset'),
          onPress: async () => {
            await WebViewService.clearSessionData();
            Alert.alert(t('settings.sessionResetTitle'), t('settings.sessionReset'));
          },
        },
      ]
    );
  };

  // User-initiated only. The lifecycle ring holds recent warnings, errors and
  // lifecycle events with PINs, seeds, keys, pairing links and payloads already
  // redacted. A second ring of at most 300 dApp connection lines follows it,
  // each built by the app from fixed lists of words, so the copied text has a
  // fixed upper size.
  const copyDiagnostics = () => {
    Alert.alert(
      t('settings.diagnostics'),
      t('settings.diagnosticsWarning'),
      [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('common.copy'),
          onPress: async () => {
            try {
              await Clipboard.setStringAsync(
                Diagnostics.export([
                  `app: ${appVersion} (${Platform.OS} ${String(Platform.Version)})`,
                  walletBuildLabel,
                ]),
              );
              Alert.alert(t('common.copied'), t('settings.diagnosticsCopied'));
            } catch (error) {
              Logger.error('Settings', 'Failed to copy diagnostics:', error);
              Alert.alert(t('common.error'), t('settings.diagnosticsFailed'));
            }
          },
        },
      ]
    );
  };

  const openLink = (url: string) => {
    Linking.openURL(url).catch((err: unknown) => Logger.error('Settings', 'Failed to open link:', err));
  };

  const switchTrack = { false: C.divider, true: `${C.brandBlue}66` };
  const switchThumb = (on: boolean) => (on ? C.brandBlue : C.textSecondary);

  return (
    <SafeAreaView style={styles.root} edges={['top', 'left', 'right']}>
      {/* Header */}
      <View style={styles.header}>
        <TouchableOpacity
          onPress={() => router.back()}
          hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
          style={styles.backButton}
        >
          <Ionicons name="chevron-back" size={28} color={C.textPrimary} />
        </TouchableOpacity>
        <Text style={styles.title}>{t('navigation.settings')}</Text>
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        {/* General */}
        <Section title={t('settings.general')}>
          <Row
            icon="notifications"
            tint={C.red}
            title={t('settings.notifications')}
            subtitle={t('settings.notificationsHint')}
            right={
              <Switch
                value={preferences.notificationsEnabled ?? true}
                onValueChange={(value) => updatePreference('notificationsEnabled', value)}
                trackColor={switchTrack}
                thumbColor={switchThumb(preferences.notificationsEnabled ?? true)}
                ios_backgroundColor={C.divider}
              />
            }
          />
          <Row
            icon="language"
            tint={C.blue}
            title={t('settings.language')}
            subtitle={t('settings.languageHint')}
            right={
              <View style={styles.rowRightInline}>
                <Text style={styles.languageValue}>{languageNames[currentLanguage]}</Text>
                <Ionicons
                  name={languageListOpen ? 'chevron-up' : 'chevron-down'}
                  size={18}
                  color={C.chevron}
                />
              </View>
            }
            onPress={() => setLanguageListOpen((open) => !open)}
            expanded={languageListOpen}
          />
          {languageListOpen ? (
            <View accessibilityRole="radiogroup">
              {supportedLanguages.map((language, index) => (
                <React.Fragment key={language}>
                  {index > 0 ? <View style={styles.divider} /> : null}
                  <TouchableOpacity
                    activeOpacity={0.6}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: language === currentLanguage }}
                    onPress={() => handleLanguageChoice(language)}
                  >
                    <View style={styles.languageOption}>
                      <Text style={styles.rowTitle}>{languageNames[language]}</Text>
                      {language === currentLanguage ? (
                        <Ionicons name="checkmark" size={20} color={C.brandBlue} />
                      ) : null}
                    </View>
                  </TouchableOpacity>
                </React.Fragment>
              ))}
            </View>
          ) : null}
        </Section>

        {/* Display */}
        <Section title={t('settings.display')}>
          <Row
            icon="contrast"
            tint={C.purple}
            title={t('settings.theme')}
            subtitle={t('settings.themeHint')}
            right={
              <View style={styles.rowRightInline}>
                <Text style={styles.languageValue}>{t(THEME_LABEL_KEYS[currentTheme])}</Text>
                <Ionicons
                  name={themeListOpen ? 'chevron-up' : 'chevron-down'}
                  size={18}
                  color={C.chevron}
                />
              </View>
            }
            onPress={() => setThemeListOpen((open) => !open)}
            expanded={themeListOpen}
          />
          {themeListOpen ? (
            <View accessibilityRole="radiogroup">
              {themePreferences.map((theme, index) => (
                <React.Fragment key={theme}>
                  {index > 0 ? <View style={styles.divider} /> : null}
                  <TouchableOpacity
                    activeOpacity={0.6}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: theme === currentTheme }}
                    onPress={() => handleThemeChoice(theme)}
                  >
                    <View style={styles.languageOption}>
                      <Text style={styles.rowTitle}>{t(THEME_LABEL_KEYS[theme])}</Text>
                      {theme === currentTheme ? (
                        <Ionicons name="checkmark" size={20} color={C.brandBlue} />
                      ) : null}
                    </View>
                  </TouchableOpacity>
                </React.Fragment>
              ))}
            </View>
          ) : null}
          <Row
            icon="pricetags"
            tint={C.green}
            title={t('settings.tokens')}
            subtitle={t('settings.tokensHint')}
            right={
              <Switch
                value={preferences.showTokensCard ?? true}
                onValueChange={(value) => handleDisplayToggle('showTokensCard', value)}
                trackColor={switchTrack}
                thumbColor={switchThumb(preferences.showTokensCard ?? true)}
                ios_backgroundColor={C.divider}
              />
            }
          />
          <Row
            icon="images"
            tint={C.teal}
            title={t('settings.nfts')}
            subtitle={t('settings.nftsHint')}
            right={
              <Switch
                value={preferences.showNftsCard ?? true}
                onValueChange={(value) => handleDisplayToggle('showNftsCard', value)}
                trackColor={switchTrack}
                thumbColor={switchThumb(preferences.showNftsCard ?? true)}
                ios_backgroundColor={C.divider}
              />
            }
          />
        </Section>

        {/* Security */}
        <Section title={t('settings.security')}>
          {!hasWallet && (
            <Row
              icon="lock-closed-outline"
              tint={C.gray}
              title={t('settings.securityOptions')}
              subtitle={t('settings.importForSecurity')}
            />
          )}
          {hasWallet && isDeviceLoginAvailable && (
            <Row
              icon="finger-print"
              tint={C.blue}
              title={t('settings.deviceLogin')}
              subtitle={Platform.select({
                ios: t('settings.unlockIOS'),
                default: t('settings.unlockAndroid'),
              })}
              right={
                <Switch
                  value={deviceLoginEnabled}
                  onValueChange={handleDeviceLoginToggle}
                  trackColor={switchTrack}
                  thumbColor={switchThumb(deviceLoginEnabled)}
                  ios_backgroundColor={C.divider}
                />
              }
            />
          )}
          {hasWallet && (
            <Row
              icon="eye-off"
              tint={C.purple}
              title={t('settings.preventScreenshots')}
              subtitle={t('settings.preventScreenshotsHint')}
              right={
                <Switch
                  value={preventScreenshots}
                  onValueChange={handleScreenshotPreventionToggle}
                  trackColor={switchTrack}
                  thumbColor={switchThumb(preventScreenshots)}
                  ios_backgroundColor={C.divider}
                />
              }
            />
          )}
          {hasWallet && (
            <Row
              icon="timer-outline"
              tint={C.teal}
              title={t('settings.lockAfter')}
              subtitle={t('settings.lockAfterHint')}
              right={
                <View style={styles.rowRightInline}>
                  <Text style={styles.languageValue}>{t(LOCK_DELAY_LABEL_KEYS[lockChoice])}</Text>
                  <Ionicons
                    name={lockListOpen ? 'chevron-up' : 'chevron-down'}
                    size={18}
                    color={C.chevron}
                  />
                </View>
              }
              onPress={() => setLockListOpen((open) => !open)}
              expanded={lockListOpen}
            />
          )}
          {hasWallet && lockListOpen ? (
            <View accessibilityRole="radiogroup">
              {lockDelayChoices.map((choice, index) => (
                <React.Fragment key={choice}>
                  {index > 0 ? <View style={styles.divider} /> : null}
                  <TouchableOpacity
                    activeOpacity={0.6}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: choice === lockChoice }}
                    onPress={() => { void handleLockChoice(choice); }}
                  >
                    <View style={styles.languageOption}>
                      <Text style={styles.rowTitle}>{t(LOCK_DELAY_LABEL_KEYS[choice])}</Text>
                      {choice === lockChoice ? (
                        <Ionicons name="checkmark" size={20} color={C.brandBlue} />
                      ) : null}
                    </View>
                  </TouchableOpacity>
                </React.Fragment>
              ))}
              <View style={styles.divider} />
              <Text style={styles.lockNote}>
                {askPinAtApproval || !deviceLoginEnabled
                  ? t('settings.lockAfterNoteAsksPin')
                  : t('settings.lockAfterNote', {
                      method: Platform.select({
                        ios: t('settings.lockMethodIOS'),
                        default: t('settings.lockMethodAndroid'),
                      }),
                    })}
              </Text>
            </View>
          ) : null}
          {hasWallet && deviceLoginEnabled && (
            <Row
              icon="key-outline"
              tint={C.teal}
              title={t('settings.approvalPin')}
              subtitle={t('settings.approvalPinHint')}
              right={
                <Switch
                  value={askPinAtApproval}
                  onValueChange={(value) => { void handleApprovalPinToggle(value); }}
                  trackColor={switchTrack}
                  thumbColor={switchThumb(askPinAtApproval)}
                  ios_backgroundColor={C.divider}
                />
              }
            />
          )}
          {hasWallet && (
            <Row
              icon="keypad"
              tint={C.pinBlue}
              iconColor={C.brandBlueForeground}
              title={t('settings.changePin')}
              subtitle={t('settings.changePinHint')}
              onPress={handleChangePinPress}
            />
          )}
        </Section>

        {/* Connections */}
        <Section title={t('settings.connections')}>
          <Row
            icon="book"
            tint={C.brandBlue}
            iconColor={C.brandBlueForeground}
            title={t('settings.addressBook')}
            subtitle={t('settings.addressBookHint')}
            onPress={() => {
              // The address book lives in the web wallet; queue the
              // navigation and return to the WebView tab (the queued
              // message processes once the WebView is foregrounded).
              NativeBridge.sendNavigate('/address-book');
              router.back();
            }}
          />
          <Row
            icon="apps"
            tint={C.teal}
            title={t('settings.dapps')}
            subtitle={t('settings.dappsHint')}
            onPress={() => router.push('/dapp-connections')}
            right={
              <View style={styles.rowRightInline}>
                {dappConnectionCount > 0 && (
                  <View style={styles.badge}>
                    <Text style={styles.badgeText}>{dappConnectionCount}</Text>
                  </View>
                )}
                <Ionicons name="chevron-forward" size={18} color={C.chevron} />
              </View>
            }
          />
        </Section>

        {/* Data */}
        <Section title={t('settings.data')}>
          <Row
            icon="refresh"
            tint={C.gray}
            title={t('settings.resetSession')}
            subtitle={t('settings.resetSessionHint')}
            onPress={clearSessionData}
          />
          <Row
            icon="document-text"
            tint={C.gray}
            title={t('settings.diagnostics')}
            subtitle={t('settings.diagnosticsHint')}
            onPress={copyDiagnostics}
          />
        </Section>

        {/* Wallet danger zone. Shown even when native storage holds no wallet:
            the wallet page can still hold wallets whose device credential is
            gone (an older install, a restore without the keychain), and its
            recovery steps send the user here. */}
        <Section title={t('settings.wallet')}>
          <Row
            icon="trash"
            tint={C.red}
            title={t('settings.removeAll')}
            subtitle={t('settings.removeAllHint')}
            onPress={removeWallet}
            destructive
          />
        </Section>

        {/* About */}
        <View style={styles.aboutHeader}>
          <Image
            source={logo}
            style={styles.logo}
            resizeMode="contain"
          />
          <Text style={styles.version}>{t('settings.version', { version: appVersion })}</Text>
          <Text style={styles.walletBuild} selectable>
            {walletBuildLabel}
          </Text>
          <Text style={styles.aboutParagraph}>
            {t('settings.aboutQrl')}
          </Text>
        </View>

        <Section title={t('settings.about')}>
          <Row
            icon="globe"
            tint={C.brandBlue}
            iconColor={C.brandBlueForeground}
            title={t('settings.website')}
            onPress={() => openLink('https://theqrl.org')}
          />
          <Row
            icon="book"
            tint={C.blue}
            title={t('settings.documentation')}
            onPress={() => openLink('https://docs.theqrl.org')}
          />
          <Row
            icon="logo-github"
            tint={C.github}
            title="GitHub"
            onPress={() => openLink('https://github.com/theqrl')}
          />
        </Section>

        <View style={styles.footer} />
      </ScrollView>

      <ChangePinOverlay
        visible={changePinAction !== null}
        onSubmit={(currentPin, newPin) => handleChangePinSubmit(currentPin, newPin, changePinAction)}
        onCancel={() => handleDeviceLoginPinCancel(changePinAction)}
      />

      {/* One PIN entry serves two requests: enabling Device Login and turning off
          "ask for my PIN at every approval". */}
      <PinEntryModal
        visible={deviceLoginAction !== null || approvalPinOffAction !== null}
        title={approvalPinOffAction !== null ? t('settings.approvalPinOffTitle') : t('settings.enableLogin')}
        message={approvalPinOffAction !== null ? t('settings.approvalPinOffPin') : t('settings.enableLoginPin')}
        onSubmit={(pin) => {
          if (approvalPinOffAction !== null) handleApprovalPinOffSubmit(pin, approvalPinOffAction);
          else handleDeviceLoginPinSubmit(pin, deviceLoginAction);
        }}
        onCancel={() => handleDeviceLoginPinCancel(approvalPinOffAction ?? deviceLoginAction)}
      />
    </SafeAreaView>
  );
}

const useStyles = createThemedStyles((p) => {
  const C = colorsFor(p);
  return {
  root: {
    flex: 1,
    backgroundColor: C.bg,
  },
  header: {
    paddingHorizontal: 16,
    paddingTop: 4,
    paddingBottom: 8,
  },
  backButton: {
    width: 36,
    height: 36,
    alignItems: 'flex-start',
    justifyContent: 'center',
    marginLeft: -6,
    marginBottom: 4,
  },
  title: {
    fontSize: 34,
    fontWeight: '700',
    color: C.textPrimary,
    letterSpacing: 0.4,
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    paddingTop: 12,
    paddingBottom: 32,
  },
  sectionWrap: {
    paddingHorizontal: 16,
    marginBottom: 24,
  },
  sectionLabel: {
    fontSize: 13,
    fontWeight: '600',
    color: C.textSecondary,
    marginBottom: 10,
    marginLeft: 4,
  },
  card: {
    backgroundColor: C.card,
    borderRadius: 14,
    overflow: 'hidden',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    paddingHorizontal: 14,
    minHeight: 60,
  },
  tile: {
    width: 32,
    height: 32,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 14,
  },
  rowText: {
    flex: 1,
    justifyContent: 'center',
  },
  rowTitle: {
    fontSize: 16,
    fontWeight: '500',
    color: C.textPrimary,
  },
  rowSubtitle: {
    fontSize: 12,
    color: C.textSecondary,
    marginTop: 2,
  },
  rowRight: {
    marginLeft: 10,
    alignItems: 'flex-end',
    justifyContent: 'center',
  },
  rowRightInline: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  lockNote: {
    fontSize: 12,
    lineHeight: 17,
    color: C.textSecondary,
    paddingVertical: 12,
    paddingLeft: 60,
    paddingRight: 14,
  },
  languageValue: {
    fontSize: 14,
    color: C.textSecondary,
  },
  languageOption: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 12,
    paddingLeft: 60,
    paddingRight: 14,
    minHeight: 48,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: C.divider,
    marginLeft: 60,
  },
  badge: {
    backgroundColor: C.brandBlue,
    borderRadius: 10,
    minWidth: 20,
    height: 20,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  badgeText: {
    color: C.brandBlueForeground,
    fontSize: 11,
    fontWeight: '700',
  },
  aboutHeader: {
    alignItems: 'center',
    paddingHorizontal: 24,
    paddingBottom: 20,
    paddingTop: 4,
  },
  logo: {
    width: 150,
    height: 40,
    marginBottom: 8,
  },
  version: {
    fontSize: 13,
    color: C.textSecondary,
    marginBottom: 4,
  },
  walletBuild: {
    fontSize: 11,
    color: C.textTertiary,
    marginBottom: 12,
  },
  aboutParagraph: {
    fontSize: 13,
    lineHeight: 18,
    color: C.textTertiary,
    textAlign: 'center',
  },
  footer: {
    height: 24,
  },
  };
});
