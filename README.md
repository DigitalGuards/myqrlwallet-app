# MyQRLWallet Mobile App

A React Native/Expo mobile application that wraps [MyQRLWallet](https://qrlwallet.com) with native enhancements. Provides a seamless mobile experience with biometric authentication, QR scanning, secure seed storage, and more.

## Features

### Current
- **WebView Integration** - Renders qrlwallet.com in a native container with optimized scrolling
- **Device Login** - Face ID, Touch ID, fingerprint, PIN, or pattern authentication
- **Auto-Lock** - App locks when backgrounded, requires re-auth on return (like banking apps)
- **PIN Verification** - Verifies PIN can decrypt wallet before storing for Device Login
- **Screenshot Prevention** - Block screenshots and screen recording (FLAG_SECURE on Android, secure text field on iOS)
- **QR Code Scanner** - Native camera for scanning wallet addresses
- **Haptic Feedback** - Native device vibration for UI feedback
- **Secure Seed Storage** - PIN-encrypted backups plus a device-only Keychain/Keystore factor
- **Native Bridge** - Two-way communication between web app and native features
- **Clipboard & Share** - Native clipboard and share sheet integration
- **Dark Theme** - QRL-branded dark theme with quantum loading screen

### Coming Soon
- **Paste Button** - Quick paste next to QR scan in transfer field
- **Address Book** - Save and manage frequently used addresses
- **Cloud Backup** - Encrypted wallet backup to iCloud/Google Drive
- **Push Notifications** - Alerts for incoming transactions
- **Offline Mode** - Cached balances and transaction history

## Architecture

The app uses a **WebView wrapper pattern** with a JavaScript bridge for native features:

```
┌─────────────────────────────────────────────────────────────┐
│                 Native App (Expo/React Native)              │
│  ┌──────────────┬────────────────┬───────────────────────┐  │
│  │ BiometricSvc │ ScreenSecurity │ NativeBridge          │  │
│  │ - Device auth│ - Screenshot   │ - QR Scanner          │  │
│  │ - Auto-lock  │   prevention   │ - Clipboard           │  │
│  │              │ - FLAG_SECURE  │ - Share               │  │
│  └──────────────┴────────────────┴───────────────────────┘  │
│                           │                                  │
│              postMessage / onMessage                         │
│                           │                                  │
│  ┌────────────────────────▼─────────────────────────────┐   │
│  │              WebView (qrlwallet.com)                 │   │
│  │  - Detects app via User-Agent ("MyQRLWallet")        │   │
│  │  - Shows app-specific UI when detected               │   │
│  │  - Communicates via window.ReactNativeWebView        │   │
│  └──────────────────────────────────────────────────────┘   │
└─────────────────────────────────────────────────────────────┘
```

The web app detects when it's running inside the native app and conditionally shows native features (like QR scan buttons) that communicate via the bridge.

## Getting Started

### Prerequisites

- Node.js v18+
- npm or yarn
- Expo CLI (`npm install -g expo-cli`)
- For iOS: macOS with Xcode
- For Android: Android Studio with SDK

### Installation

```bash
# Clone the repository
git clone https://github.com/DigitalGuards/myqrlwallet-app.git
cd myqrlwallet-app

# Install dependencies
npm install

# Start development server
npm start
```

CI runs `node scripts/audit-gate.mjs` immediately after `npm ci` to check production dependencies for high and critical advisories. Exceptions in `audit-allowlist.json` require a reachability reason and an expiry within 90 days of review.

### Running the App

```bash
# Start Expo dev server
npm start

# Then press:
# 'a' - Open on Android device/emulator
# 'i' - Open on iOS simulator
# 'w' - Open in web browser

# Or run directly:
npm run android    # Android
npm run ios        # iOS (macOS only)
```

## Project Structure

```
myqrlwallet-app/
├── app/                        # Expo Router screens
│   ├── (tabs)/
│   │   ├── index.tsx           # Main WebView screen
│   │   ├── settings.tsx        # App settings
│   │   └── _layout.tsx         # Tab layout (hidden)
│   ├── _layout.tsx             # Root layout
│   └── +not-found.tsx          # 404 page
│
├── components/
│   ├── QRLWebView.tsx          # Core WebView with bridge integration
│   ├── Themed.tsx              # Theme-aware base components
│   ├── ThemedText.tsx          # Themed text component
│   └── ThemedView.tsx          # Themed view component
│
├── services/
│   ├── NativeBridge.ts         # Web↔Native message routing
│   ├── BiometricService.ts     # Device authentication
│   ├── SeedStorageService.ts   # Encrypted seed persistence
│   ├── ScreenSecurityService.ts # Screenshot/recording prevention
│   └── WebViewService.ts       # Session/cookie management
│
├── constants/
│   └── Colors.ts               # Theme colors
│
├── hooks/
│   ├── useColorScheme.ts       # System theme detection
│   └── useThemeColor.ts        # Theme color helper
│
├── assets/                     # Images, fonts, icons
├── CLAUDE.md                   # AI assistant documentation
└── README.md                   # This file
```

## Bridge Protocol

### Web → Native Messages

| Message | Payload | Description |
|---------|---------|-------------|
| `WEB_APP_READY` | - | Web app initialized, ready for data |
| `LANGUAGE_CHANGED` | `{ language }` | On each language change, and in answer to `REQUEST_LANGUAGE`, synchronize native UI and persist the exact code: `en`, `de`, `es`, `ru`, or `zh-CN`. Uses the current `documentId` envelope; invalid values are ignored. |
| `THEME_CHANGED` | `{ theme }` | The user picked a theme with the wallet's own Theme row (`dark`, `light` or `system`). The shell validates it, saves it, repaints the native screens and answers with `SET_THEME`. A value equal to the current choice is not saved again, and the shell still answers with `SET_THEME` so a wallet with a stale copy gets the resolved value; the wallet never replies to `SET_THEME`, so this cannot loop. Allowed while locked, like `LANGUAGE_CHANGED`. |
| `SCAN_QR` | - | Request native QR scanner |
| `COPY_TO_CLIPBOARD` | `{ text }` | Copy text to clipboard |
| `SHARE` | `{ title?, text?, url? }` | Open native share sheet |
| `TX_CONFIRMED` | `{ txHash, type }` | Notify of confirmed transaction |
| `SEED_STORED` | `{ requestId, address, encryptedSeed, blockchain, revision, ciphertextHash }` | Backup one exact encrypted-seed revision to native |
| `DEVICE_CREDENTIAL_REQUEST` | `{ requestId, createIfMissing, candidate? }` | Get or durably escrow the v5 device factor |
| `REQUEST_BIOMETRIC_UNLOCK` | - | Request Device Login unlock |
| `WALLET_CLEARED` | - | Confirm wallet data cleared |
| `PIN_VERIFIED` | `{ success, error? }` | PIN verification result |
| `OPEN_NATIVE_SETTINGS` | - | Open native settings tab |
| `OPEN_NATIVE_DAPPS` | - | Open the native list of connected dApps. Sent only when the app advertises `dappsScreen`; dropped while the wallet is locked |
| `DAPP_PAIRINGS` | `{ pairings: [{ channelId, awaySince }] }` | Every dApp pairing the wallet holds: `awaySince` is null while the dApp is here, otherwise the time it was last here. The native list follows it: a dApp that left stays active for another 90 seconds and is remembered after that, and a listed connection that is missing here has ended. Sent after each unlock and on every change, only when the app advertises `dappPairings`. Allowed while locked; an invalid entry drops the whole message |
| `LOG` | `{ message }` | Debug logging |

### Native → Web Messages

| Message | Payload | Description |
|---------|---------|-------------|
| `QR_RESULT` | `{ address }` | Scanned QR code data |
| `UNLOCK_WITH_PIN` | `{ pin }` | PIN after Device Login success |
| `RESTORE_SEED` | `{ address, encryptedSeed, blockchain, revision, ciphertextHash? }` | Merge a missing or newer seed backup into web storage |
| `SEED_STORED_RESPONSE` | `{ requestId, success, revision?, ciphertextHash?, error? }` | Acknowledge native hash verification and storage read-back |
| `CLEAR_WALLET` | - | Request web to clear wallet data |
| `VERIFY_PIN` | `{ pin }` | Verify PIN can decrypt seed |
| `DEVICE_CREDENTIAL_RESPONSE` | `{ requestId, credential?, error? }` | Return confirmed Keychain/Keystore factor state |
| `BIOMETRIC_SUCCESS` | `{ authenticated }` | Auth result |
| `APP_STATE` | `{ state }` | App foregrounded/backgrounded |
| `SET_LANGUAGE` | `{ language }` | The language chosen in Settings, or the saved one when a document activates |
| `REQUEST_LANGUAGE` | - | Nothing saved: the wallet answers with `LANGUAGE_CHANGED` |
| `SET_THEME` | `{ theme, resolved }` | The shell's Theme choice and what it resolves to (`dark` or `light`; `system` follows the OS appearance). Sent after each document start and on every change of the choice or of the OS appearance. The wallet applies `resolved` as given. The same pair is written as `window.__QRL_SHELL_THEME__` into the document head before the wallet's scripts run. |
| `CLIPBOARD_SUCCESS` | - | Clipboard operation succeeded |
| `SHARE_SUCCESS` | - | Share completed |
| `ERROR` | `{ message }` | Error occurred |

Native screens support English, German, Spanish, Russian and Simplified Chinese. The device's primary locale selects the initial language. Settings, General, Language chooses one, and a saved language takes priority on later launches and leads the web wallet's. With nothing saved, the app follows the language the web wallet reports, including while the native wallet is locked. All catalogs are bundled for offline use, with English fallback per key. See [native translation guidance](docs/I18N.md).

## Building for Production

### EAS Build (Recommended)

```bash
# Install EAS CLI
npm install -g eas-cli

# Login to Expo
eas login

# Build APK for testing
eas build --platform android --profile preview

# Build AAB for Play Store
eas build --platform android --profile production

# Build for App Store
eas build --platform ios --profile production
```

### Local Build

```bash
# Android
npx expo prebuild --platform android
cd android && ./gradlew assembleDebug
# APK at: android/app/build/outputs/apk/debug/app-debug.apk

# iOS (macOS only)
npx expo prebuild --platform ios
cd ios && xcodebuild -workspace myqrlwallet.xcworkspace -scheme myqrlwallet
```

## Roadmap

### Phase 1: Bridge Foundation ✅
- [x] NativeBridge service for message routing
- [x] QRLWebView with bridge integration
- [x] Clipboard and Share functionality
- [x] Web app detection via User-Agent

### Phase 2: Seed Persistence & Device Login ✅
- [x] SeedStorageService for encrypted seed storage
- [x] PIN-based encryption/decryption
- [x] Device Login toggle in settings (Face ID/Touch ID/PIN/pattern)
- [x] Settings screen with wallet management
- [x] Web app Settings redirects to native settings tab
- [x] Auto-lock when app goes to background
- [x] First-reopen prompt for Device Login setup
- [x] PIN verification before storing (ensures correct PIN)
- [x] Device auth required to disable Device Login
- [x] Web app integration to trigger STORE_SEED on import

### Phase 3: QR Scanner ✅
- [x] Add expo-camera dependency
- [x] Create QRScannerModal component
- [x] Wire up SCAN_QR message handling
- [x] Haptic feedback support

### Phase 4: Screenshot Prevention ✅
- [x] Add expo-screen-capture dependency
- [x] Create ScreenSecurityService
- [x] FLAG_SECURE on Android, secure text field on iOS
- [x] Toggle in settings (disabled by default, requires wallet)
- [x] Device auth required to remove wallet when Device Login enabled

### Phase 5: UX Enhancements
- [ ] Add paste button next to QR scan in transfer "To" field
- [ ] Quick clipboard paste via native bridge
- [ ] Visual feedback on paste action

### Phase 6: Address Book
- [ ] Create AddressBookService for persistent storage
- [ ] Store contacts alongside wallet data in SecureStore
- [ ] Add/edit/delete address entries with labels
- [ ] Address picker in transfer screen
- [ ] Import addresses from transaction history

### Phase 7: Cloud Backup
- [ ] iCloud backup integration (iOS)
- [ ] Google Cloud/Drive backup integration (Android)
- [ ] Encrypted wallet export to cloud storage
- [ ] Restore from cloud backup on new device
- [ ] Backup status indicator in settings

### Phase 8: Push Notifications
- [ ] Add expo-notifications dependency
- [ ] Create NotificationService
- [ ] Background polling for new transactions
- [ ] Local notification on incoming tx

### Phase 9: Offline Support
- [ ] Cache account balances in AsyncStorage
- [ ] Cache recent transaction history
- [ ] Offline indicator in web app
- [ ] Sync on reconnect

### Phase 10: App Store Release
- [ ] App Store screenshots and metadata
- [ ] Play Store listing
- [ ] Privacy policy and terms
- [ ] Beta testing via TestFlight/Internal Testing

## Security

- **Wallet Shipped In The App**: A release build serves the web wallet from `assets/web/index.html` inside the signed bundle, under the `https://qrlwallet.com/` base URL, so a compromise of the web server cannot push wallet code to app users. See [docs/EMBEDDED_WEB_WALLET.md](docs/EMBEDDED_WEB_WALLET.md)
- **Domain Restriction**: Production WebView navigation and bridge messages accept only the exact `https://qrlwallet.com` and `https://www.qrlwallet.com` origins on the default port
- **HTTPS Only**: Production mixed-content loading is disabled
- **Two-Factor Seed Storage**: PIN-encrypted seed backups live in AsyncStorage; their independent random v5 factor is device-only in Keychain/Keystore
- **Device Login**: Optional Face ID / Touch ID / PIN / pattern protection
- **Auto-Lock**: App locks when backgrounded, requires re-auth on return
- **PIN Verification**: PIN verified with web app before storing (ensures correct PIN)

### Residual WebView Trust Boundary

The wallet document still receives raw PIN, device-factor, and decrypted-seed material while it performs signing. Exact-origin bridge checks prevent another origin from directly exercising that bridge, but they do not contain same-origin XSS or a compromised dependency that was built into the document. Such code can access wallet material in the JavaScript runtime and use the trusted bridge.

Shipping the document in the app bundle removes one of these sources: the served bundle is no longer chosen by the web server at load time, so it can only change through a reviewed app release. A dependency compromise that reaches the frontend build still reaches the app.

The long-term mitigation is to move key custody, decryption, and signing into an isolated native signer and expose only narrowly typed signing requests to the hosted document. That architectural redesign is intentionally outside this hardening pass.

PIN rotation uses revision checks, storage read-back acknowledgements, and compensating rollback. It still spans WebView localStorage, native AsyncStorage, and SecureStore without a shared atomic transaction. An abrupt process or device loss in the narrow interval between those commits can require recovery with the old or new PIN. A durable native two-phase rotation journal would close that remaining crash-consistency gap.
- **Screenshot Prevention**: Optional blocking of screenshots and screen recording (disabled by default)
- **Wallet Removal Protection**: Device authentication required to remove wallet when Device Login is enabled
- **Secure Bridge**: Messages validated before processing

## Tech Stack

| Category | Technology |
|----------|------------|
| Framework | React Native + Expo SDK 57 |
| Navigation | Expo Router |
| WebView | react-native-webview |
| Storage | @react-native-async-storage/async-storage |
| Biometrics | expo-local-authentication |
| Camera | expo-camera |
| Haptics | expo-haptics |
| Screen Security | expo-screen-capture |
| Notifications | expo-notifications (planned) |

## Configuration

### EAS Build Profiles (`eas.json`)

- **development**: Debug build with dev client
- **preview**: APK for testing (Android)
- **production**: AAB/IPA for store submission

Each profile sets `EXPO_PUBLIC_QRL_NETWORK_PROFILE=testnet`. A binary speaks one network, picked from `services/NativeNetworkProfiles.json`; the mainnet entry stays dormant until its chain ID and genesis hash are set. See [Network profiles](docs/EMBEDDED_WEB_WALLET.md#network-profiles).

### App Configuration (`app.json`)

- Bundle ID: `com.chiefdg.myqrlwallet`
- Scheme: `myqrlwallet`

## Related Projects

- [myqrlwallet-frontend](https://github.com/DigitalGuards/myqrlwallet-frontend) - React web wallet
- [myqrlwallet-backend](https://github.com/DigitalGuards/myqrlwallet-backend) - API server
- [QuantaPool](https://github.com/DigitalGuards/QuantaPool) - Liquid staking protocol

## Contributing

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/amazing-feature`)
3. Commit changes (`git commit -m 'Add amazing feature'`)
4. Push to branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

## License

This project is licensed under the MIT License - see the LICENSE file for details.

## Acknowledgments

- [QRL Project](https://www.theqrl.org/) for the quantum-resistant blockchain
- [QRL Wallet](https://qrlwallet.com) for the web wallet interface
- [Expo](https://expo.dev) for the excellent React Native tooling

## Disclaimer

This application is an independent mobile wrapper for the QRL web wallet. It is not officially affiliated with or endorsed by the QRL Foundation.
