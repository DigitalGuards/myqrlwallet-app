import { t } from '../i18n';
import { useNativeLanguage } from '../i18n/useNativeLanguage';
import { useFonts } from 'expo-font';
import { DarkTheme, DefaultTheme, Stack, ThemeProvider } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useState } from 'react';
import 'react-native-reanimated';
import { View, InteractionManager, Platform } from 'react-native';
import * as Linking from 'expo-linking';

import ScreenSecurityService from '../services/ScreenSecurityService';
import DAppConnectionStore from '../services/DAppConnectionStore';
import SeedStorageService from '../services/SeedStorageService';
import NativeBridge from '../services/NativeBridge';
import Logger from '../services/Logger';
import { SPACE_MONO_FONT } from '../constants/Assets';
import { normalizeQrlConnectDeepLink } from '../services/DAppDeepLink';
import { embeddedHashRouteForWalletUrl } from '../services/EmbeddedDeepLink';
import EmbeddedRouteIntent from '../services/EmbeddedRouteIntent';
import { restoreLanguagePreference } from '../i18n/preference';
import { restoreLockDelay } from '../services/LockDelay';
import { restoreApprovalPin } from '../services/ApprovalPin';
import { restoreThemeWithinDeadline, startThemePlatform } from '../theme/preference';
import { usePalette, useResolvedTheme } from '../theme/useAppTheme';

const HEADER_TITLE_STYLE = {
  fontWeight: 'bold' as const,
  fontSize: 16,
};

// Prevent the splash screen from auto-hiding before asset loading is complete.
void SplashScreen.preventAutoHideAsync();

// Boot resilience: the iOS 26 cold-start NSException is suppressed instead of
// crashing (see patches/react-native), but the native module that threw can
// leave its in-flight promise unsettled forever. Every awaited boot step is
// therefore raced against a timeout, and splash-hide has an independent
// failsafe, so a single wedged native call degrades boot instead of freezing
// the app on the splash screen (TestFlight feedback 2026-07-10, build 22).
const BOOT_STEP_TIMEOUT_MS = 4000;
const SPLASH_FAILSAFE_MS = 8000;

function withBootTimeout(promise: Promise<unknown>, label: string): Promise<unknown> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const timeout = new Promise<void>((resolve) => {
    timeoutId = setTimeout(() => {
      timedOut = true;
      Logger.error('RootLayout', `Boot step timed out after ${BOOT_STEP_TIMEOUT_MS}ms: ${label}`);
      resolve();
    }, BOOT_STEP_TIMEOUT_MS);
  });

  // Settle handling: clear the timer on completion so a healthy step does
  // not log a false timeout 4s later, and absorb rejections that arrive
  // after the race already moved on (would otherwise be unhandled).
  const settled = promise
    .then((value) => {
      clearTimeout(timeoutId);
      return value;
    })
    .catch((err: unknown) => {
      clearTimeout(timeoutId);
      if (timedOut) {
        Logger.warn('RootLayout', `Boot step ${label} rejected after timeout:`, err);
        return;
      }
      throw err;
    });

  return Promise.race([settled, timeout]);
}

export default function RootLayout() {
  useNativeLanguage();
  const palette = usePalette();
  const resolvedTheme = useResolvedTheme();
  const APP_BACKGROUND = palette.background;
  const APP_TEXT = palette.foreground;
  const APP_ACCENT = palette.primary;
  const [fontsLoaded, fontError] = useFonts({
    SpaceMono: SPACE_MONO_FONT,
  });
  // Font loading is a native round-trip too; if it neither resolves nor
  // rejects within the timeout, render with system fonts rather than never.
  const [fontsTimedOut, setFontsTimedOut] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setFontsTimedOut(true), BOOT_STEP_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, []);
  const bootReady = fontsLoaded || fontError != null || fontsTimedOut;

  useEffect(() => {
    if (bootReady) {
      void (async () => {
        // Initialize screen security (screenshot prevention)
        try {
          await withBootTimeout(ScreenSecurityService.initialize(), 'screen security');
        } catch (error) {
          Logger.error('RootLayout', 'Failed to initialize screen security:', error);
        }
        // Load dApp connection history (triggers 30-day cleanup). Deferred
        // past first paint: nothing needs it at boot, and its AsyncStorage
        // reads/writes were part of the concurrent first-150ms storm inside
        // the fragile TurboModule-init window (iOS 26 cold-start SIGABRT).
        InteractionManager.runAfterInteractions(() => {
          DAppConnectionStore.load().catch((err: unknown) => {
            Logger.error('RootLayout', 'Failed to load dApp connections:', err);
          });
        });
        // One-shot: mirror the legacy-install keychain PIN into the
        // AsyncStorage existence marker so hasPinStored() never needs to hit
        // the keychain again. Awaited before splash-hide so the initial
        // authCheck in WalletScreen sees a consistent marker; otherwise
        // 1.2.1 upgraders can race into the redundant Device Login setup
        // prompt even though they already have it enabled.
        await withBootTimeout(
          SeedStorageService.repairPinExistsMarker().catch((err: unknown) => {
            Logger.error('RootLayout', 'Failed pin_exists marker repair:', err);
          }),
          'pin_exists marker repair',
        );
        // The approval PIN switch is read before the splash goes, so a Device Login
        // right after start already knows it. Until it is known it counts as on.
        try {
          await withBootTimeout(restoreApprovalPin(), 'approval PIN setting');
        } catch (error) {
          Logger.error('RootLayout', 'Failed to restore the approval PIN setting:', error);
        }
        // The theme code makes its first native calls here, with the other boot steps and
        // never while the bundle evaluates or during the first render.
        try {
          startThemePlatform();
        } catch (error) {
          Logger.error('RootLayout', 'Failed to start the theme platform:', error);
        }
        // The stored Theme is read before the splash goes, so the first frame the
        // user sees is already in their theme. The wallet document waits for the same
        // read under the same deadline. The splash itself follows the OS appearance
        // (native config, painted before any JavaScript can read the choice), and the
        // start above has already read the OS value, so a device that never chose is in
        // the phone's appearance while the read is pending.
        await restoreThemeWithinDeadline();
        // Hide splash only after security is initialized
        await SplashScreen.hideAsync();
      })();
    }
  }, [bootReady]);

  // Keep preference I/O independent of security initialization and splash release.
  // Views start in the device language and subscribe to the restored preference.
  useEffect(() => {
    if (bootReady) {
      void restoreLanguagePreference();
      void restoreLockDelay();
    }
  }, [bootReady]);

  // Last-resort splash release, independent of the boot chain above.
  // hideAsync is idempotent, so this is a no-op on healthy boots.
  useEffect(() => {
    const timer = setTimeout(() => {
      SplashScreen.hideAsync().catch(() => {});
    }, SPLASH_FAILSAFE_MS);
    return () => clearTimeout(timer);
  }, []);

  // Listen for qrlconnect:// deep links and forward to WebView
  useEffect(() => {
    let disposed = false;
    let receivedLiveUrl = false;
    const handleDeepLink = (event: { url: string }) => {
      if (disposed) return;
      receivedLiveUrl = true;
      const { url } = event;
      const normalizedUrl = normalizeQrlConnectDeepLink(url);
      if (normalizedUrl) {
        NativeBridge.queueDAppURI(normalizedUrl);
        return;
      }
      // Any other qrlwallet.com link. With the wallet served from the app
      // bundle its paths cannot be loaded as documents, so a known path is
      // turned into a route inside the running wallet and applied once the
      // app is unlocked. Unknown paths are ignored.
      const route = embeddedHashRouteForWalletUrl(url);
      if (route) {
        EmbeddedRouteIntent.queue(route);
      }
    };

    // Registered synchronously so no 'url' event emitted during the boot
    // window can be missed; registration itself is a main-queue call and not
    // part of the fragile background-queue init window.
    const subscription = Linking.addEventListener('url', handleDeepLink);

    // The initial-URL retrieval IS deferred past first paint: a URL-launched
    // cold start otherwise piles its forwarding chain onto the boot storage
    // storm inside the fragile TurboModule-init window (intermittent iOS 26
    // cold-start SIGABRT; see patches/react-native for the companion fix).
    // The bridge retains the bounded intent through initial readiness and unlock.
    const task = InteractionManager.runAfterInteractions(() => {
      Linking.getInitialURL()
        .then((url) => {
          if (url && !receivedLiveUrl && !disposed) handleDeepLink({ url });
        })
        .catch((err: unknown) => {
          Logger.error('RootLayout', 'Failed to get initial URL:', err);
        });
    });

    return () => {
      disposed = true;
      NativeBridge.cancelPendingDAppIntent();
      task.cancel();
      subscription.remove();
    };
  }, []);

  if (!bootReady) {
    return null;
  }

  // Navigation theme built from the native palette of the resolved theme.
  const baseTheme = resolvedTheme === 'light' ? DefaultTheme : DarkTheme;
  const appTheme = {
    ...baseTheme,
    colors: {
      ...baseTheme.colors,
      primary: APP_ACCENT,
      background: APP_BACKGROUND,
      card: APP_BACKGROUND,
      text: APP_TEXT,
      border: APP_BACKGROUND,
    },
  };

  return (
    <ThemeProvider value={appTheme}>
      <View style={{ flex: 1, backgroundColor: APP_BACKGROUND }}>
        <StatusBar style={resolvedTheme === 'light' ? 'dark' : 'light'} />
        <Stack screenOptions={{
          headerShown: false,
          contentStyle: {
            backgroundColor: APP_BACKGROUND
          }
        }}>
          <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
          <Stack.Screen
            name="settings"
            options={{
              headerShown: true,
              title: t('navigation.settings'),
              headerStyle: {
                backgroundColor: APP_BACKGROUND,
              },
              headerTintColor: APP_TEXT,
              headerTitleStyle: HEADER_TITLE_STYLE,
              headerTitleAlign: 'center',
              headerShadowVisible: false,
              gestureEnabled: true,
            }}
          />
          <Stack.Screen
            name="dapp-connections"
            options={{
              headerShown: true,
              title: t('navigation.connections'),
              // Android takes a screen that is fully covered off the window. The
              // wallet page's messages to the app then wait until it is back, and
              // after a minute the whole page stands still: this list would not
              // follow it, and no dApp could reach the wallet. Under a screen that
              // may be transparent it stays. This one has a background of its own.
              presentation: Platform.OS === 'android' ? 'transparentModal' : 'card',
              headerStyle: {
                backgroundColor: APP_BACKGROUND,
              },
              headerTintColor: APP_TEXT,
              headerTitleStyle: HEADER_TITLE_STYLE,
              headerTitleAlign: 'center',
              headerShadowVisible: false,
              gestureEnabled: true,
            }}
          />
          <Stack.Screen name="+not-found" />
        </Stack>
      </View>
    </ThemeProvider>
  );
}
