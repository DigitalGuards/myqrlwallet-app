# Embedded web wallet

The app used to point its WebView at `https://qrlwallet.com` and let the server
decide what code ran. A compromise of that web server was therefore a wallet
compromise for every app user. The app now ships the whole web wallet inside
its own signed bundle.

## How it works

`assets/web/index.html` is the entire web wallet as one document: the app code,
its stylesheet, its fonts and its crypto worker all inlined. Nothing in it is
fetched from the network. It is produced by the frontend's `build:embedded`
target.

At runtime `components/QRLWebView.tsx` reads that document out of the bundle
and hands it to the WebView as a string with
`source={{ html, baseUrl: 'https://qrlwallet.com/' }}`. The document keeps the
qrlwallet.com origin, so localStorage, IndexedDB and the relay's CORS rules
behave exactly as they did before, while every executable byte comes from the
app binary.

`window.__QRL_EMBEDDED__` is set to `true` before the document's own scripts
run, which makes the wallet's router use hash routing. It is set twice:
`injectedJavaScriptBeforeContentLoaded` is the documented hook, but Android
delivers it from `onPageStarted` and can lose the race, so the flag is also
written into the document head before the string reaches the WebView.

## What the navigation guard allows

`services/EmbeddedNavigationPolicy.ts` is the whole policy:

| Navigation | Result |
|---|---|
| the injected document, once per load, top frame, type `other`, iOS only | allowed |
| a raw URL starting exactly `https://qrlwallet.com/#` | allowed |
| a base URL request on Android | blocked, always |
| navigation type `reload`, `backforward`, `formsubmit`, `formresubmit` | blocked |
| anything reporting itself as a subframe | blocked |
| any other qrlwallet.com URL, an http downgrade, an alternate port, a trailing dot | blocked, and never handed to the browser |
| any other http(s) origin | handed to the external-link policy |
| any other scheme | blocked |

The fragment rule matches the raw string on purpose. `https://qrlwallet.com/?#/x`
parses with a hash and an empty-looking query, and it is a real network
navigation that would fetch the live page.

Android loads the string with `loadDataWithBaseURL`, which a WebView does not
route through `shouldOverrideUrlLoading`, so the guard never sees the shipped
document arriving there. The one-shot base-URL allowance is therefore spent
when a document starts loading as well as when the guard admits one, and on
Android the guard never grants it at all.

Because a reload would be a refused base-URL load, recovery is explicit: a dead
content process (`onContentProcessDidTerminate` on iOS,
`onRenderProcessGone` on Android) and the retry button both hand the document
to a fresh WebView instead of calling `reload()`.

`originWhitelist` is `['*']` in embedded mode, deliberately.
react-native-webview checks that list first and hands anything outside it
straight to `Linking.openURL`, which would open `tel:`, `intent:` and the app's
own `qrlconnect:` pairing scheme. Widening it is what makes this policy the
only gate. Everything that then leaves the app goes through
`services/ExternalLinkPolicy.ts`, which allows https, `mailto:` and `tel:`, and
never the wallet's own hosts. The embedded wallet also intercepts external
links and sends them over the bridge as `OPEN_URL`, so that handler is the
second half of the same boundary: it keeps its existing scheme rules (https,
plus http on loopback for development) and also refuses the wallet's hosts.

## Android needs a request interceptor, not just a navigation guard

A WebView never consults `shouldOverrideUrlLoading` for its own `reload()`.
Measured on an Android 17 emulator with WebView 149: a `location.reload()`
inside the embedded document made the WebView fetch https://qrlwallet.com/ and
run the live production bundle in that origin, inside the app. The per-load
token kept it off the bridge, but it had the origin's localStorage and could
have imitated the wallet's own PIN prompt. The shipped document contains no
`reload()` call, so nothing walked down that path, and a path that is
fail-open only because nothing walks down it is still fail-open.

`patches/react-native-webview+13.16.1.patch` closes it in the WebView client,
where every request is visible:

- the manager records the document string and base URL it was handed, so the
  client has the shipped bytes,
- `shouldInterceptRequest` answers a main-frame GET of the base URL with those
  bytes, which makes `reload()` re-serve the shipped document,
- it leaves `/api/` and `/relay` on the wallet origin to the network: the RPC
  proxy, the history, token, NFT and IPFS services, and the dApp relay's
  socket.io polling transport,
- and it answers everything else on that origin with an empty 403, so the
  network cannot deliver a document or a script for the wallet origin.

Other origins are untouched. `services/EmbeddedRequestPolicy.ts` states the
same rules in TypeScript and is unit tested, and a test pins the Java
allowlist against it so the two cannot drift.

The same patch makes the existing Android navigation check fail closed.
Upstream lets a navigation proceed when the JavaScript policy does not answer
within 250 ms or the wait is interrupted; the patch blocks in both cases.

A second layer sits in JavaScript: a second document start inside one load is
treated as foreign and the shipped string is re-served with a fresh token,
bounded so a WebView that reported two starts per load could not loop.

That layer needs to know what a document start actually is, and upstream does
not say. Android emits its only loading-start event from
`doUpdateVisitedHistory`, which fires for same-document history updates too,
leaving JS to guess from a `loading` progress flag. React Router calls
`history.replaceState` during module init, while the page is still loading, so
that event arrives with `loading: true` and looked exactly like a page swap:
on device the app landed on its "replaced by another page" screen on every
cold start. The patch therefore tags the events at the source. `onPageStarted`
carries `newDocument: true` and is the one callback that means a document is
being replaced; `doUpdateVisitedHistory` carries `newDocument: false`. The
result no longer depends on the order of the two callbacks or on a progress
value, and an unpatched build still falls back to the old heuristic.

Every callback the WebView raises carries the epoch that rendered it, and is
dropped unless that epoch is still current. The navigation guard is included:
iOS admits the injected document once per load and the guard spends that
allowance, so a request from a view being replaced would consume the
allowance belonging to its replacement and the replacement's own
`loadHTMLString` would be refused, leaving a blank screen. A stale request is
refused without touching any state, and a view on its way out cannot open the
system browser either. A WebView keeps delivering events
while it tears down, so after a recovery remount the old view's trailing
`doUpdateVisitedHistory` used to claim the new document's first-load slot,
which made the replacement's real `onPageStarted` look like a second document.
On device that ended on the error screen about one reload in two, depending on
whether the late event arrived before or after the epoch bump. The same guard
keeps a stale load-end, progress, error or terminate from writing state for
the document that replaced it.

The recovery budget is for a burst inside one bind window, so it resets as
soon as the new document proves itself by sending a bridge message carrying
its token. Without that reset a fourth well-spaced reload over the app's
lifetime would reach the error screen.

The shipped document inlines everything, so any request that reaches the
refusal branch is one the WebView made on its own. On an Android 17 emulator
it is `/favicon.ico`, which nothing in the app displays. The refusal logs the
path, without its query.

On iOS `decidePolicyForNavigationAction` does see reloads, and navigation type
`reload` is refused by the guard. That still wants a device check once an iOS
build exists.

Measured on the same emulator, `nativeEvent.url` for the embedded document is
the base URL, so no URL rewriting is needed for the bridge origin check. If a
future WebView reported `about:blank` for a `loadDataWithBaseURL` document,
bridge messages would be dropped rather than wrongly accepted, which is the
safe direction to fail.

## The bundled wallet must be built for this network

The document comes from a separate frontend build. Without
`VITE_WALLET_PROFILE=v3-private` that build comes up on the old v2 network and
looks healthy until the first privileged bridge call: `SEED_STORED` carries
blockchain `TEST_NET` while `NativeBridge` requires `TEST_NET_V3`, the message
is refused as an invalid request, and the user sees "Native secure seed backup
failed" only after importing a seed and setting a PIN.

Three gates close that:

- `scripts/sync-embedded-web.sh` refuses to copy a document that does not carry
  the markers of the network this build is for, and records that network's
  capability profile as `walletProfile` in `BUILD_INFO.json` and `PIN.json`.
- `scripts/verify-embedded-web.js` (CI, `npm run verify:embedded-web` and the
  `eas-build-post-install` hook) re-checks the pinned document against the same
  markers and refuses a `walletProfile` other than the selected network's.
- `services/EmbeddedWalletProfile.ts` re-checks the document at load time.
  On a mismatch `QRLWebView` shows a native error naming the expected network
  and starts no wallet.

The markers are the selected network's chain id, genesis hash, storage prefix
(`qrlwallet:v3:` on the testnet) and capability profile (`v3-private` or
`v3-mainnet`). The frontend compares the pins and the profile with the
capability record at runtime and builds the prefix into every storage key, so
a minifier cannot remove them, and a build without the profile carries neither
pin. They answer "was this built for the right network", which is a build
accident. The integrity of the document comes from it being inside the signed
app binary.

The capability profile is the marker that tells the networks apart. Every v3
frontend build inlines the testnet chain id and genesis hash, and a build with
the mainnet pins configured carries those too, so the pins alone match either
network. The frontend resolves its native network's profile in its Vite config
at build time, so a document holds `v3-private` or `v3-mainnet` and never both.
The check relies on the frontend keeping it that way.

All three read the markers from `services/NativeNetworkProfiles.json`. The
scripts go through `scripts/native-network-profile.js`, and a unit test holds
that helper and the TypeScript modules to the same answers.

## Network profiles

One binary speaks one network. `services/NativeNetworkProfiles.json` lists the
networks the app can be built for, and `EXPO_PUBLIC_QRL_NETWORK_PROFILE` picks
one at build time:

| Selector | Capability `networkProfile` | Seed blockchain | Chain id and genesis hash |
|---|---|---|---|
| `testnet` (also when unset) | `v3-private` | `TEST_NET_V3` | `0x7e7e`, `0x880e...b1e7` |
| `mainnet` | `v3-mainnet` | `MAIN_NET_V3` | unset until the network launches |

Every EAS profile sets the selector to `testnet` explicitly. Version 1.5.7
moved the testnet entry to the 512-bit test network: its chain id and genesis
hash changed (from `0x301825` and a 32-byte block 0), so the capability record
the app injects changed with them. The blockchain id `TEST_NET_V3`, the storage
prefix and the seed backup keys (`seed_backup_v3_TEST_NET_V3_<address>`) stay
the same, so stored wallets carry over, and the shipped testnet document
carries all four markers. Version 1.5.9 moved the testnet entry again, to the
QRL Foundation's QRL v2.0 RC1 Testnet (chain `0x7e7e`, 32382, the wallet API
route `/api/qrl-rpc/rc1`), the same way: chain id and genesis hash changed
(from `0x301826` and the 512-bit network's block 0), and the blockchain id,
storage prefix and seed backup keys stayed. A wallet document built for an
earlier test network lacks the RC1 genesis hash, so the sync script, the
verify script and the app's own load check all refuse it. (Frontend builds
from #492 on name the RC1 chain id in their network-name code whatever chain
they are pinned to, so the genesis hash is the marker that tells them apart.)

The scripts read the selector from the process environment only. Set it in the
shell or in the `eas.json` build profile. Expo CLI also bakes `EXPO_PUBLIC_*`
values from `.env` and `.env*.local` files into the app bundle, and the sync
and verify scripts read no `.env` file, so a selector kept only there gives a
bundle for one network and a sync or verify run for another. EAS sets the
selector in every profile, and a shell value wins over `.env`.

Each network needs its own blockchain id. The v2 ids `TEST_NET` and `MAIN_NET`
are refused in the table, because seed storage reads backups under them as
legacy v2 backups.

A network runs only with both its chain id and genesis hash set, in canonical
lower-case form, and both must differ from the testnet's. Until then a build
that selects it fails closed everywhere:

- `scripts/sync-embedded-web.sh` stops before it builds anything,
- `scripts/verify-embedded-web.js` fails, so an EAS build stops at
  `eas-build-post-install` before it is signed,
- the app shows the reason and loads no wallet document in any web source
  mode, advertises null identity in its capability record, and its seed
  storage accepts no blockchain.

An unknown selector value is refused the same way. Neither case falls back to
the testnet.

Launching mainnet in the app means:

1. In the frontend, add a mainnet variant of `src/config/embeddedProfile.ts`.
   Its `build:embedded` takes the whole profile from that file and refuses any
   `VITE_*` value from the environment, so `VITE_V3_NATIVE_NETWORK=mainnet` and
   the `VITE_MAINNET_*` pins have to live there. Today the file builds the
   testnet only.
2. Give `scripts/reproduce-embedded-web.sh` a network input. It runs a plain
   `npm run build:embedded` at the pinned commit, so today it can reproduce a
   mainnet pin only if that frontend commit builds the mainnet by default.
3. Set `chainId` and `genesisHash` of the `mainnet` entry in
   `services/NativeNetworkProfiles.json`.
4. Sync the mainnet document with `EXPO_PUBLIC_QRL_NETWORK_PROFILE=mainnet`
   exported in the shell, and review the new `PIN.json` (`walletProfile`
   `v3-mainnet`).
5. Add an EAS profile that sets the selector to `mainnet`.

## Binding the bridge to the shipped document

The origin check that guards bridge authority accepts any document on
https://qrlwallet.com, so it cannot tell the shipped wallet from another
document that reached that origin. In embedded mode the app therefore mints a
256-bit token per load, writes it into the document head, and the bootstrap
there wraps `ReactNativeWebView.postMessage` so every message this document
sends carries it. Native strips and checks the token before anything else and
drops a message that does not present it. A replacement document has no
wrapper and cannot produce one.

The bootstrap is inserted at the very top of the head, above the document's
Content-Security-Policy meta. That policy now allows exactly two hashed
scripts plus `wasm-unsafe-eval`, with no `'unsafe-inline'`, so a script the
policy governed would have to be hashed at build time. A per-load token
cannot be, which is why the bootstrap sits where the policy does not reach
it, and why everything else in the document can be hashed. A meta policy governs only what follows it, so a
script above it runs outside that policy. That is deliberate: this script is
the app's own code, shipped in the app binary, and keeping it out of the
policy is what lets the document declare a policy with hashes instead of
`'unsafe-inline'`. A per-load token cannot be hashed at build time, so while
the script sits under the policy the document is forced to keep
`'unsafe-inline'` and every other inline script in the page gets the same
permission. The frontend can therefore move to
`script-src 'sha256-<app script>' 'wasm-unsafe-eval'`.

The bootstrap removes its own tag once it has run, so the token is not left in
the DOM for an error reporter, a copy of `innerHTML` or a screenshot tool to
pick up. It stays reachable only through the closure.

The token lives only in the HTML string. Injected scripts run in every
document the WebView loads, so putting it there would hand it to exactly the
documents it is meant to exclude. The document-end injected script names
`window.__qrlBindBridge`, a function the bootstrap left on the window, which
closes over the token: it re-binds the bridge if `ReactNativeWebView` only
appeared after the head script ran, and does nothing in a document that has no
such function.

A new document gets a new token, so a message held by an old one cannot be
replayed. If no message carries the token within 20 seconds of load, the app
says so rather than leaving a wallet on screen whose native features silently
do nothing.

## The Android back button

The old handler called `goBack()` for every press and returned true, so BACK
never left the app and an open modal stayed open. The wallet's hash routes
also replace their history entry, so on device one BACK from any screen landed
on the bare base entry.

The page is asked instead. Native sends a bound `NATIVE_BACK`, and the page
answers `BACK_HANDLED` when it closed a modal or moved back a route, or
`BACK_AT_ROOT` when it has nothing left. On `BACK_AT_ROOT` the app calls `BackHandler.exitApp()`, and
`plugins/withBackgroundOnBack.js` makes that background the task rather than
finish the activity. The Expo template only moves the task to the back up to
API 30; from Android 12 it finishes, which threw away the loaded document and
the unlocked session, so returning meant a cold start and another Device
Login prompt. `android/` is generated, so it is a config plugin, and it
throws if the template changes shape rather than quietly doing nothing. If the
page does not answer within 400 ms, or the bridge is not bound, the decision
falls back to what the WebView reports through `onNavigationStateChange`.
`goBack()` is never called blindly.

A deep link delivered while the app is in the foreground makes Android report
a background then active transition. The lock treats every background as
authoritative and revokes authorization immediately, so the link waits behind
an unlock prompt. That is deliberate and is not worked around: see the note
at the end of this document.

## Choosing a file

Two pages take a file: the import of a wallet file, and the Proof page, which
seals the SHA-512 of a file on the chain. A seal fits one exact file, so the
Proof page needs the file itself and never a converted copy.

- **iOS.** The page asks for `application/octet-stream`. WebKit opens the Files
  app for every type that is neither an image nor a movie, and the Files app
  hands over the exact file. Without a type WebKit offers the camera and the
  photo library first, and the library converts its pictures.
- **Android.** The page asks for any file. Upstream opens `GET_CONTENT`, which
  also lists apps that take a picture or record a sound on the spot, and adds a
  photo and a video entry of its own as soon as an app holds `CAMERA`. Such a
  file lies only in an app's own folder. Wherever upstream would offer the
  camera, the patch in `patches/` opens `OPEN_DOCUMENT` without these entries:
  the system's file picker with documents that exist already. The import of a
  wallet file asks for `.json` and keeps `GET_CONTENT`.
  `services/__tests__/WebViewFileChooser.test.ts` pins that.

The file chooser of Android is another app, so the wallet locks when it opens,
as it does for every other app. The WebView stays mounted behind the lock: the
chosen file is there after the unlock.

### Giving the exact file back on Android

Android takes the location out of a photo or video before an app reads it,
unless the app holds a permission that asks for all photos and videos. The bytes
that the page seals may then exist nowhere on the phone. So the page offers
"Save this exact file":

- The app advertises `saveFile` in its capabilities on Android 10 and newer, the
  first version that takes locations out. Without the flag the page offers no
  copy.
- The page sends `SAVE_FILE` with a `requestId` and the SHA-512 it shows. It
  sends no bytes and no file name.
- `modules/chosen-file` remembers the document that was chosen last in the web
  view, copies it into Downloads and compares the SHA-512 on the way. The copy
  stays hidden from other apps until the two are equal, and every other copy is
  deleted. This needs no permission.
- `SAVE_FILE_RESPONSE` carries the `requestId` and `saved`. Every request with a
  valid `requestId` gets one.

Reading the same chosen document again gives the same bytes, also after the
phone has indexed the file. Choosing the file a second time can give others.

## Returning the user to a dApp

After an approval the wallet used to open the dApp's URL. There is no way to
target an existing browser tab from a URL open, so Chrome made a new one every
time: on an emulator the count reached eight. The new tab hydrates the stored
session, asks the connect SDK for its cross-tab Web Lock, loses it to the
original tab and goes DISCONNECTED without emitting anything, while the
original tab is still holding the pending request promise. The user was left
looking at the tab where nothing would ever happen.

The user came from a tab, so the wallet gets out of the way instead.
`services/DAppReturnPolicy.ts` decides:

- **Android**: move the wallet's task to the back, which brings the task the
  user came from back to the front. That is `BackHandler.exitApp()`, which
  reaches `invokeDefaultOnBackPressed`, which the config plugin above makes
  `moveTaskToBack(true)`.
- **iOS**: do nothing. Opening the URL creates a Safari tab with exactly the
  same defect, and there is no public way to move the app to the back. The
  user has the system's own back-to-app breadcrumb, and telling them so
  belongs in the page, which owns the approval UI.
- **A wallet-initiated disconnect**: never bounce. The dApp hears about it
  over the relay, and the user is standing in the wallet's own session list,
  where making the app vanish would be the wrong answer.

The redirect URL is still parsed, normalized and checked against the wallet's
own hosts even though nothing opens it. A URL the wallet would have refused to
open does not get to move the app around either, and the checks stay live if a
platform ever regains a way to return without a new tab.

## Storage inherited from the hosted wallet

An upgrading install keeps the qrlwallet.com origin, which is the point: the
accounts survive. It also keeps everything the served page ever wrote,
including service workers, which outlive the page that registered them and can
answer fetches.

The pass has two halves, because they have different timing requirements.

The caches half runs natively after load: unregister every service worker,
empty the Cache Storage API, drop the WebView HTTP cache. None of that is
state the wallet's stores read at boot, so running it late is safe.

The sessions half runs inside the document, before its stores initialise. It
clears the connect SDK's session and inflight keys, both spellings of the
wallet's own pairing list, and orphaned remote-signer rows from every account
list. dApp
sessions are restored and reconnected during store initialisation, so clearing
them from outside would race: a restored pairing writes itself back at its
next checkpoint and survives. The bootstrap therefore sets
`window.__QRL_EMBEDDED_MIGRATION__` next to the embedded flag, and the page
clears its own pairing keys before anything reads them. The document the WebView is handed is built once per epoch and then left
alone: the flag and the per-load token are read from refs at that moment, so
nothing that happens during a session can rebuild the document string. An
acknowledgement that changed it would make the WebView load the document
again mid-session, reloading the wallet under whoever was typing a PIN. The
acknowledged state reaches the next document instead. The native marker is
written only when the page acknowledges over the bridge with
`EMBEDDED_MIGRATION_DONE`, so a launch where the page never acknowledged
retries instead of silently considering itself migrated. The acknowledgement
carries the document token like any other message and never reaches
NativeBridge.

Encrypted seeds, PIN material and the address book are left untouched: this
pass is not allowed to be the reason someone loses an account.

Copied seed material is marked `sensitive: true` by the page, and native then
keeps it out of the reply and clears it from the clipboard after a minute if
it is still there. Android's sensitive-content flag and an iOS expiry date
need a native module expo-clipboard does not provide.

Three parts are deliberately not done yet, because each needs the web wallet
to answer a question it has no message for: verifying the seeds the page holds
against the address and ciphertext hash native recorded at SEED_STORED time,
clearing qrlwallet.com cookies (react-native-webview exposes no cookie API,
and adding one is a native dependency this change does not need), and flagging
the address book for review.

## Supply chain

`assets/web/PIN.json` is the reviewed digest of the document: five lines a
reviewer actually reads, instead of a three megabyte blob nobody does.

- `scripts/verify-embedded-web.js` checks the committed document against it,
  and refuses a build recorded from a dirty frontend checkout or a profile
  other than v3. It runs as `npm run verify:embedded-web`, as the
  `eas-build-post-install` hook so a cloud build fails before it is signed,
  and in CI on every push.
- `scripts/reproduce-embedded-web.sh` goes further: it clones the frontend at
  the pinned commit, rebuilds and compares digests, so the pin is tied to
  public source rather than to a blob someone committed. CI runs it in its own
  job.
- `eas.json` sets `requireCommit`, so a cloud build cannot be made from an
  uncommitted tree.

The reproduce job fails closed. The pinned frontend commit is public and
fetchable by SHA, so a pin that cannot be fetched is a finding rather than a
skip. `ALLOW_UNREACHABLE_PIN` survives only as an explicit `workflow_dispatch`
input for the window where the pin names a pull-request branch whose commit a
squash merge has orphaned; nothing sets it on a push or a pull request. CI
runs with `contents: read` and pins its actions by commit, because the
reproduce job runs another repository's build and therefore its lifecycle
scripts.

The pin names either `frontendTag` or a bare `frontendCommit`. A tag is the
intended end state: it survives a squash merge and it is a name a person can
check, and the reproduce script verifies the tag resolves to the commit the
pin records.

Today the pin names a commit on the frontend pull-request branch, which a
squash merge will make unreachable, and `ALLOW_UNREACHABLE_PIN` in the CI job
exists only for that window. The plan, in order: frontend PR 327 merges to
`dev`, `dev` is promoted to `main`, `embedded-v1.0.0` is tagged on frontend
`main`, this repo re-syncs and re-pins from that tag, `ALLOW_UNREACHABLE_PIN`
is deleted, and `reproduce-embedded-wallet` becomes a required check. No store
build goes out before that sequence is finished.

## Web source modes

`EXPO_PUBLIC_WEB_SOURCE` selects where the wallet comes from:

- `embedded` (the default in a release build): the bundled document.
- `remote` (loading `https://qrlwallet.com` live) is retired. The hosted build
  no longer carries the native bridge and shows an update screen to app
  versions that still load it, so the value is refused like any unknown one.
- `dev`: the local frontend dev server at `EXPO_PUBLIC_DEV_URL`. This is the
  default when `__DEV__` is true, and a release build refuses it: an
  `EXPO_PUBLIC_` value is baked in at build time, so a stray one would
  otherwise ship a wallet pointed at someone's laptop.

Every EAS profile that ships a binary pins `EXPO_PUBLIC_WEB_SOURCE=embedded`.

Settings shows which one is in use, and in embedded mode the frontend commit
the document was built from.

## Deep links

`qrlconnect://` pairing links are unchanged: `services/DAppDeepLink.ts`
normalizes them and `NativeBridge` forwards them as the same `DAPP_URI` bridge
message, with the same authorization, document-binding and lifetime rules.

Other `https://qrlwallet.com/...` universal links can no longer be loaded as
documents. `services/EmbeddedDeepLink.ts` maps a known wallet path onto the
matching hash route, `services/EmbeddedRouteIntent.ts` holds it, and the wallet
screen applies it inside the running document once the app is unlocked.
Unknown paths are dropped.

## Refreshing the bundled wallet

```bash
# builds ../myqrlwallet-frontend at its current checkout, for the testnet
scripts/sync-embedded-web.sh

# or a specific ref, from a specific checkout
FRONTEND_DIR=/path/to/myqrlwallet-frontend scripts/sync-embedded-web.sh main
```

The script refuses to copy a document that still references an external
script, a stylesheet or preload `<link>`, or an `/assets/` path, and it refuses
a build directory that holds anything beside `index.html`. It writes
`assets/web/index.html`, `assets/web/index.html.sha256` and
`assets/web/BUILD_INFO.json` (frontend commit, build time, sha256, size).
`services/__tests__/EmbeddedWalletDocument.test.ts` re-checks the hash and the
content rules on every test run.

The built document is committed for now, because EAS cloud builds need it in
the repository. The intended replacement is an EAS build hook that downloads a
pinned frontend release asset and verifies its sha256 against a checked-in
value, which keeps the repository small and makes the wallet version an
explicit, reviewable pin.

## Build variants

`app.config.js` reads `app.json` and layers a variant on top, selected with
`APP_VARIANT`:

- unset or `production`: `app.json` unchanged.
- `embedded-dev`: name `MyQRLWallet Embedded`, bundle id and Android package
  `com.chiefdg.myqrlwallet.embedded`, URL scheme `qrlconnect-embedded`, no
  associated domains and no `qrlwallet.com` intent filter. It can be installed
  next to the production app without competing for pairing links.

The EAS profile `development-embedded` builds that variant as an internal
development client.

## Why the deep-link lock flicker is left alone

Delivering a deep link to the foreground app produces a background then
active AppState transition, and `createBackgroundLock` revokes authorization
on every background. The link therefore waits behind an unlock prompt a
second after the user was using the app.

Softening that would mean one of two things, and both hand an unauthenticated
party control of the lock:

- Delay the lock on every background transition and cancel it if a deep link
  arrives. Nothing tells the app at background time that a link is coming, so
  the delay applies to every real backgrounding, which is exactly the moment
  the lock exists for.
- Lock immediately and un-revoke when a link arrives. Any installed app or
  web page can send `qrlconnect://`, so this lets a third party reverse the
  lock by timing an intent just after the user leaves.

There is no signal in JavaScript that separates "our own intent re-focused
us" from "the user left and came back". The cost of leaving it is one
unexpected unlock prompt, and the link itself is not lost: `NativeBridge`
holds the pending pairing intent through the lock and flushes it once the
wallet is authorized again. The real fix is native, stopping the spurious
transition at the activity, which is not something to change without a device
to test it on.
