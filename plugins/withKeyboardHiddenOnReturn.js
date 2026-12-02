/**
 * Android never brings the soft keyboard up by itself when the app's window
 * gets focus.
 *
 * The wallet page blurs its fields when the app goes to the background, on
 * purpose. If the keyboard was open when the user left, Android restores it on
 * return, and the page has no focused field by then. The result is a full
 * keyboard with no editor behind it: typed characters go nowhere and the
 * keyboard covers the PIN field and the approval buttons.
 *
 * The state part of android:windowSoftInputMode on the main activity decides
 * this. stateAlwaysHidden stops both the restore and the automatic show on
 * window focus. A tap on a field still opens the keyboard. The adjust part
 * (Expo writes adjustResize) is kept as it is.
 *
 * android/ is generated, so this is a config plugin rather than an edit.
 */
const STATE_TOKEN = 'stateAlwaysHidden';

/**
 * The attribute value with its state token set to stateAlwaysHidden.
 *
 * Every state... token is replaced by a single stateAlwaysHidden, every
 * adjust... token and every unknown token is kept in order. A missing or empty
 * value gives just the state token.
 */
function withAlwaysHiddenState(current) {
  const tokens =
    typeof current === 'string'
      ? current
          .split('|')
          .map((token) => token.trim())
          .filter((token) => token.length > 0)
      : [];
  const kept = tokens.filter((token) => !token.startsWith('state'));
  return [STATE_TOKEN, ...kept].join('|');
}

/**
 * Set the soft input mode on the activity that carries the MAIN action.
 *
 * Throws when the manifest has no such activity. A template that changed shape
 * must fail the prebuild rather than quietly ship an app that restores a dead
 * keyboard on return.
 */
function applyToManifest(manifest) {
  const application = manifest && manifest.manifest && manifest.manifest.application;
  const activities = Array.isArray(application) ? (application[0] && application[0].activity) || [] : [];
  const main = activities.find((activity) => {
    const filters = Array.isArray(activity['intent-filter']) ? activity['intent-filter'] : [];
    return filters.some((filter) =>
      (Array.isArray(filter.action) ? filter.action : []).some(
        (action) => action.$ && action.$['android:name'] === 'android.intent.action.MAIN',
      ),
    );
  });
  if (!main || !main.$) {
    throw new Error(
      'withKeyboardHiddenOnReturn: the main activity is not in the manifest. ' +
        'The Expo template changed, so the keyboard could come back without an editor. ' +
        'Update this plugin.',
    );
  }
  main.$['android:windowSoftInputMode'] = withAlwaysHiddenState(
    main.$['android:windowSoftInputMode'],
  );
  return manifest;
}

const withKeyboardHiddenOnReturn = (config) => {
  // Required here so the pure functions above can be loaded, and tested,
  // without pulling in the config-plugin runtime.
  const { withAndroidManifest } = require('expo/config-plugins');
  return withAndroidManifest(config, (manifestConfig) => {
    applyToManifest(manifestConfig.modResults);
    return manifestConfig;
  });
};

module.exports = withKeyboardHiddenOnReturn;
module.exports.withAlwaysHiddenState = withAlwaysHiddenState;
module.exports.applyToManifest = applyToManifest;
