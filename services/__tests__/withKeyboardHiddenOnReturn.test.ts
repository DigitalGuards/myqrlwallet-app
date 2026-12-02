import {
  applyToManifest,
  withAlwaysHiddenState,
  type ManifestLike,
} from '../../plugins/withKeyboardHiddenOnReturn.js';

/** A manifest shaped like the one prebuild parses, with the given mode. */
function manifestWith(mode?: string): ManifestLike {
  const attributes: Record<string, string> = { 'android:name': '.MainActivity' };
  if (mode !== undefined) attributes['android:windowSoftInputMode'] = mode;
  return {
    manifest: {
      application: [
        {
          activity: [
            {
              $: { 'android:name': '.OtherActivity', 'android:windowSoftInputMode': 'stateVisible' },
            },
            {
              $: attributes,
              'intent-filter': [
                {
                  action: [{ $: { 'android:name': 'android.intent.action.MAIN' } }],
                  category: [{ $: { 'android:name': 'android.intent.category.LAUNCHER' } }],
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

const activityMode = (manifest: ManifestLike, index: number) =>
  manifest.manifest?.application?.[0]?.activity?.[index]?.$?.['android:windowSoftInputMode'];
const modeOf = (manifest: ManifestLike) => activityMode(manifest, 1);

describe('withKeyboardHiddenOnReturn config plugin', () => {
  describe('withAlwaysHiddenState', () => {
    it.each([
      [undefined, 'stateAlwaysHidden'],
      ['', 'stateAlwaysHidden'],
      ['adjustResize', 'stateAlwaysHidden|adjustResize'],
      ['stateUnspecified|adjustResize', 'stateAlwaysHidden|adjustResize'],
      ['stateHidden|adjustPan', 'stateAlwaysHidden|adjustPan'],
      ['stateAlwaysHidden|adjustResize', 'stateAlwaysHidden|adjustResize'],
      ['adjustResize|stateVisible', 'stateAlwaysHidden|adjustResize'],
    ])('turns %p into %p', (input, expected) => {
      expect(withAlwaysHiddenState(input)).toBe(expected);
    });

    it('keeps tokens it does not know', () => {
      expect(withAlwaysHiddenState('stateHidden|adjustResize|futureFlag')).toBe(
        'stateAlwaysHidden|adjustResize|futureFlag',
      );
    });

    it('collapses several state tokens into one', () => {
      expect(withAlwaysHiddenState('stateHidden|stateVisible|adjustResize')).toBe(
        'stateAlwaysHidden|adjustResize',
      );
    });

    it('is idempotent', () => {
      const once = withAlwaysHiddenState('stateUnspecified|adjustResize');
      expect(withAlwaysHiddenState(once)).toBe(once);
    });
  });

  describe('applyToManifest', () => {
    it.each([
      [undefined, 'stateAlwaysHidden'],
      ['adjustResize', 'stateAlwaysHidden|adjustResize'],
      ['stateUnspecified|adjustResize', 'stateAlwaysHidden|adjustResize'],
      ['stateHidden|adjustPan', 'stateAlwaysHidden|adjustPan'],
      ['stateAlwaysHidden|adjustResize', 'stateAlwaysHidden|adjustResize'],
    ])('sets the main activity from %p to %p', (input, expected) => {
      expect(modeOf(applyToManifest(manifestWith(input)))).toBe(expected);
    });

    it('leaves other activities alone', () => {
      const result = applyToManifest(manifestWith('adjustResize'));
      expect(activityMode(result, 0)).toBe('stateVisible');
    });

    it('skips an earlier activity that has a MAIN action without the LAUNCHER category', () => {
      const manifest = manifestWith('adjustResize');
      manifest.manifest?.application?.[0]?.activity?.unshift({
        $: { 'android:name': '.Decoy' },
        'intent-filter': [{ action: [{ $: { 'android:name': 'android.intent.action.MAIN' } }] }],
      });
      const result = applyToManifest(manifest);
      expect(activityMode(result, 0)).toBeUndefined();
      expect(activityMode(result, 2)).toBe('stateAlwaysHidden|adjustResize');
    });

    it('fails the prebuild when there is no main activity', () => {
      expect(() => applyToManifest({ manifest: { application: [{ activity: [] }] } })).toThrow(
        /main activity is not in the manifest/,
      );
      expect(() => applyToManifest({})).toThrow(/main activity is not in the manifest/);
    });
  });
});
