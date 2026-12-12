import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { malformed } from '../../test-utils/malformed';

import {
  EMBEDDED_MARKER_NAMES,
  detectEmbeddedWalletProfile,
  embeddedMarkersFor,
  embeddedProfileErrorMessage,
} from '../EmbeddedWalletProfile';
import {
  NATIVE_NETWORK,
  NATIVE_NETWORK_TABLE,
  parseNativeNetworkTable,
  selectNativeNetwork,
  type NativeNetworkSelection,
  type PinnedNativeNetwork,
} from '../NativeWalletProfile';
import { isRecord } from '../guards';

const projectRoot = resolve(__dirname, '../..');

function pinned(selection: NativeNetworkSelection): PinnedNativeNetwork {
  if (!selection.ok) throw new Error(selection.error);
  return selection.network;
}

const TESTNET = pinned(selectNativeNetwork('testnet', NATIVE_NETWORK_TABLE));
const UNPINNED_MAINNET = selectNativeNetwork('mainnet', NATIVE_NETWORK_TABLE);

// A mainnet as it will look once its identity is published. The values are
// stand-ins and appear only in this variant table. The markers match as
// substrings, so the stand-in genesis must not contain the testnet chain id
// (0x7e7e since 1.5.9).
function committedTable(): Record<string, unknown> {
  const raw: unknown = JSON.parse(
    readFileSync(resolve(projectRoot, 'services/NativeNetworkProfiles.json'), 'utf8'),
  );
  if (!isRecord(raw) || !isRecord(raw.profiles) || !isRecord(raw.profiles.mainnet)) {
    throw new TypeError('Expected the committed network table');
  }
  return raw;
}
function withMainnetPins(raw: Record<string, unknown>): Record<string, unknown> {
  if (!isRecord(raw.profiles) || !isRecord(raw.profiles.mainnet)) {
    throw new TypeError('Expected a network table');
  }
  return {
    ...raw,
    profiles: {
      ...raw.profiles,
      mainnet: { ...raw.profiles.mainnet, chainId: '0xabc123', genesisHash: `0x${'5a'.repeat(64)}` },
    },
  };
}
const PINNED_TABLE = parseNativeNetworkTable(withMainnetPins(committedTable()));
const PINNED_MAINNET_SELECTION = selectNativeNetwork('mainnet', PINNED_TABLE);
const PINNED_MAINNET = pinned(PINNED_MAINNET_SELECTION);

const documentFor = (network: PinnedNativeNetwork) =>
  `<!doctype html><html><head><script>
     var n={chainId:"${network.chainId}",genesisHash:"${network.genesisHash}",networkProfile:"${network.networkProfile}"};
     var k="${network.storagePrefix}"+key;
   </script></head><body></body></html>`;

// What a real v3 frontend build looks like once the mainnet pins are
// configured: the deployment block inlines both identities whichever network
// is native, and only the native capability record names the profile.
const dualIdentityDocumentFor = (native: PinnedNativeNetwork) =>
  `<!doctype html><html><head><script>
     var d={VITE_V3_CHAIN_ID:"${TESTNET.chainId}",VITE_V3_GENESIS_HASH:"${TESTNET.genesisHash}",` +
  `VITE_MAINNET_CHAIN_ID:"${PINNED_MAINNET.chainId}",VITE_MAINNET_GENESIS_HASH:"${PINNED_MAINNET.genesisHash}"};
     var n={chainId:"${native.chainId}",genesisHash:"${native.genesisHash}",networkProfile:"${native.networkProfile}"};
     var k="${native.storagePrefix}"+key;
   </script></head><body></body></html>`;

// The test networks earlier releases were built for: the 512-bit network
// (1.5.7 and 1.5.8) and the first v3 network (up to 1.5.6). Same profile and
// storage prefix as RC1, other chain id and genesis hash.
const EARLIER_TESTNETS: readonly (readonly [string, string, string])[] = [
  [
    'the 512-bit test network',
    '0x301826',
    '0xf0866f8b77f56b0cc5e179300fd361a97e066df706f131a57dbb062f6f8a05ad3ccb7c4b3373565e75a8e5efff0d7d3fe06c6f3484058945d885e18b71089d10',
  ],
  [
    'the first v3 test network',
    '0x301825',
    '0xd15407991193e6c23b733dc6bf9c628deaff8f9b6e252aa0d60030952b3e3ea4',
  ],
];

// A build made without VITE_WALLET_PROFILE=v3-private: the network constant is
// null and every storage key keeps its bare name.
const v2Document = () =>
  '<!doctype html><html><head><script>var n=null;var k=key;</script></head><body></body></html>';

describe('bundled wallet network profile', () => {
  it('runs the testnet in a default build', () => {
    expect(NATIVE_NETWORK).toEqual({ ok: true, network: TESTNET });
  });

  it('accepts a document built for the network this app speaks', () => {
    expect(detectEmbeddedWalletProfile(documentFor(TESTNET))).toEqual({
      profile: 'v3-private',
      missing: [],
    });
    expect(embeddedProfileErrorMessage(detectEmbeddedWalletProfile(documentFor(TESTNET)))).toBeNull();
  });

  it('rejects a document built without the v3 deployment profile', () => {
    const verdict = detectEmbeddedWalletProfile(v2Document());
    expect(verdict.profile).toBe('unknown');
    expect(verdict.missing).toEqual(['chain id', 'genesis hash', 'v3 storage prefix', 'network profile']);
    // The testnet message earlier releases showed, with the network profile
    // marker added to the missing list.
    expect(embeddedProfileErrorMessage(verdict)).toBe(
      'This app build ships a wallet for the wrong network. It needs TEST_NET_V3 and the ' +
        'bundled wallet does not declare it (missing: chain id, genesis hash, v3 storage ' +
        'prefix, network profile). Install a build whose wallet was synced with ' +
        'scripts/sync-embedded-web.sh from a v3 frontend build.',
    );
  });

  it('checks the testnet against the markers it always used and its capability profile', () => {
    expect(embeddedMarkersFor(TESTNET)).toEqual([
      { name: 'chain id', literal: '0x7e7e' },
      {
        name: 'genesis hash',
        literal: '0x880e3f8219e3973925460db9301c8a7c5a749ba112bf53d2cf147753d9a95aab5b9daea6da1e87e9d55ec622db2e98bf71b6728e1b8a65585d7a59b93785b1e7',
      },
      { name: 'v3 storage prefix', literal: 'qrlwallet:v3:' },
      { name: 'network profile', literal: 'v3-private' },
    ]);
    expect(embeddedMarkersFor(TESTNET).map((marker) => marker.name)).toEqual(EMBEDDED_MARKER_NAMES);
  });

  it('names exactly the markers that are missing', () => {
    for (const marker of embeddedMarkersFor(TESTNET)) {
      const partial = documentFor(TESTNET).split(marker.literal).join('REMOVED');
      expect(detectEmbeddedWalletProfile(partial).missing).toEqual([marker.name]);
    }
  });

  it.each(EARLIER_TESTNETS)('refuses a document built for %s', (_label, chainId, genesisHash) => {
    const verdict = detectEmbeddedWalletProfile(documentFor({ ...TESTNET, chainId, genesisHash }));
    expect(verdict).toEqual({ profile: 'unknown', missing: ['chain id', 'genesis hash'] });
    expect(embeddedProfileErrorMessage(verdict)).toContain('wrong network');
  });

  it('ships a document pinned to RC1 and to no earlier test network', () => {
    const html = readFileSync(resolve(projectRoot, 'assets/web/index.html'), 'utf8');
    expect(TESTNET.chainId).toBe('0x7e7e');
    expect(html).toContain(TESTNET.genesisHash);
    for (const [, , genesisHash] of EARLIER_TESTNETS) expect(html).not.toContain(genesisHash);
    expect(html).toContain('https://qrlwallet.com/api/qrl-rpc/rc1');
    expect(html).not.toContain('qrl-rpc/testnet512');
  });

  it('rejects an empty or missing document', () => {
    expect(detectEmbeddedWalletProfile('').profile).toBe('unknown');
    expect(detectEmbeddedWalletProfile(malformed(undefined)).profile).toBe('unknown');
  });

  it('agrees with the profile recorded for the document in the bundle', () => {
    const html = readFileSync(resolve(projectRoot, 'assets/web/index.html'), 'utf8');
    const buildInfo: unknown = JSON.parse(
      readFileSync(resolve(projectRoot, 'assets/web/BUILD_INFO.json'), 'utf8'),
    );
    if (!isRecord(buildInfo)) throw new TypeError('Expected build info object');
    expect(detectEmbeddedWalletProfile(html).profile).toBe(buildInfo.walletProfile);
    // The shipped testnet document names its own profile and never the other.
    expect(html).toContain('v3-private');
    expect(html).not.toContain('v3-mainnet');
  });
});

describe('bundled wallet check on a mainnet build', () => {
  it('refuses every document while the mainnet identity is unset', () => {
    expect(UNPINNED_MAINNET.ok).toBe(false);
    if (UNPINNED_MAINNET.ok) return;
    const shipped = readFileSync(resolve(projectRoot, 'assets/web/index.html'), 'utf8');
    for (const html of [shipped, documentFor(TESTNET), documentFor(PINNED_MAINNET), v2Document()]) {
      const verdict = detectEmbeddedWalletProfile(html, UNPINNED_MAINNET);
      expect(verdict.profile).toBe('unknown');
      expect(embeddedProfileErrorMessage(verdict, UNPINNED_MAINNET)).toBe(UNPINNED_MAINNET.error);
    }
    expect(UNPINNED_MAINNET.error).toContain('chain ID and genesis hash are not set');
  });

  it('accepts a document built for the mainnet once both pins are set', () => {
    const verdict = detectEmbeddedWalletProfile(documentFor(PINNED_MAINNET), PINNED_MAINNET_SELECTION);
    expect(verdict).toEqual({ profile: 'v3-mainnet', missing: [] });
    expect(embeddedProfileErrorMessage(verdict, PINNED_MAINNET_SELECTION)).toBeNull();
  });

  it('refuses the testnet document on a pinned mainnet build and names MAIN_NET_V3', () => {
    const shipped = readFileSync(resolve(projectRoot, 'assets/web/index.html'), 'utf8');
    for (const html of [shipped, documentFor(TESTNET)]) {
      const verdict = detectEmbeddedWalletProfile(html, PINNED_MAINNET_SELECTION);
      expect(verdict).toEqual({
        profile: 'unknown',
        missing: ['chain id', 'genesis hash', 'network profile'],
      });
      const message = embeddedProfileErrorMessage(verdict, PINNED_MAINNET_SELECTION);
      expect(message).toContain('wrong network');
      expect(message).toContain('MAIN_NET_V3');
    }
  });

  it('refuses a mainnet document on the testnet build', () => {
    const verdict = detectEmbeddedWalletProfile(documentFor(PINNED_MAINNET));
    expect(verdict).toEqual({
      profile: 'unknown',
      missing: ['chain id', 'genesis hash', 'network profile'],
    });
    expect(embeddedProfileErrorMessage(verdict)).toContain('TEST_NET_V3');
  });
});

describe('bundled wallet check on a document carrying both identities', () => {
  it('passes a testnet-native document on the testnet build only', () => {
    const html = dualIdentityDocumentFor(TESTNET);
    expect(detectEmbeddedWalletProfile(html)).toEqual({ profile: 'v3-private', missing: [] });
    const verdict = detectEmbeddedWalletProfile(html, PINNED_MAINNET_SELECTION);
    expect(verdict).toEqual({ profile: 'unknown', missing: ['network profile'] });
    expect(embeddedProfileErrorMessage(verdict, PINNED_MAINNET_SELECTION)).toContain('MAIN_NET_V3');
  });

  it('passes a mainnet-native document on the pinned mainnet build only', () => {
    const html = dualIdentityDocumentFor(PINNED_MAINNET);
    expect(detectEmbeddedWalletProfile(html, PINNED_MAINNET_SELECTION)).toEqual({
      profile: 'v3-mainnet',
      missing: [],
    });
    const verdict = detectEmbeddedWalletProfile(html);
    expect(verdict).toEqual({ profile: 'unknown', missing: ['network profile'] });
    expect(embeddedProfileErrorMessage(verdict)).toContain('TEST_NET_V3');
  });
});
