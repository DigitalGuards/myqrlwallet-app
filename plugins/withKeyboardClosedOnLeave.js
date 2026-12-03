/**
 * Close the soft keyboard when the app is left.
 *
 * With a keyboard open, leaving the app and coming back could make Android
 * show the keyboard again by itself. The window keeps its "keyboard was
 * requested" mark across the leave, because on Home the keyboard is closed for
 * the launcher's window. On return Android copies that mark when the web view
 * still reports a focused text field. An explicit hide made while the app is
 * being left reports "keyboard no longer requested" for the wallet's own
 * window and clears the mark.
 *
 * This covers the activity's own window, where the web view lives. A dialog is
 * a window of its own and keeps Android's default.
 *
 * android/ is generated, so this is a config plugin that adds an onPause
 * override to MainActivity.
 */
const MARKER = 'hideSoftInputFromWindow(window.decorView.windowToken, 0)';
const CLASS_PATTERN = /\bclass\s+MainActivity\b/;
const ON_PAUSE_PATTERN = /\boverride\s+fun\s+onPause\s*\(/;

const METHOD = `  /**
   * The keyboard is closed when the app is left, so Android has no keyboard
   * request to bring back on return. A tap on a field opens it again.
   * This covers the activity's own window, where the web view lives. A dialog
   * is a window of its own and keeps Android's default.
   */
  override fun onPause() {
    val inputMethodManager =
      getSystemService(android.content.Context.INPUT_METHOD_SERVICE) as? android.view.inputmethod.InputMethodManager
    inputMethodManager?.${MARKER}
    super.onPause()
  }`;

/** The index of the brace that closes the block opening at `openIndex`. */
function findBlockClose(contents, openIndex) {
  let depth = 0;
  for (let index = openIndex; index < contents.length; index += 1) {
    const character = contents[index];
    if (character === '{') depth += 1;
    else if (character === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/**
 * Add the onPause override to MainActivity.
 *
 * Throws when the class is not there or when another onPause override is. A
 * template that changed shape must fail the prebuild, because a silent skip
 * would ship an app without the fix.
 */
function transformMainActivity(contents) {
  if (typeof contents !== 'string' || contents.length === 0) {
    throw new Error('withKeyboardClosedOnLeave: MainActivity source is empty');
  }

  if (ON_PAUSE_PATTERN.test(contents)) {
    if (contents.includes(MARKER)) {
      // Already applied. Prebuild can run more than once over the same tree.
      return contents;
    }
    throw new Error(
      'withKeyboardClosedOnLeave: MainActivity already has an onPause override. ' +
        'The Expo template changed, so the keyboard would stay open when the app ' +
        'is left. Update this plugin.',
    );
  }

  const classMatch = CLASS_PATTERN.exec(contents);
  if (!classMatch) {
    throw new Error(
      'withKeyboardClosedOnLeave: class MainActivity is not in MainActivity. ' +
        'The Expo template changed. Update this plugin.',
    );
  }
  const openIndex = contents.indexOf('{', classMatch.index);
  if (openIndex === -1) throw new Error('withKeyboardClosedOnLeave: class has no body');
  const closeIndex = findBlockClose(contents, openIndex);
  if (closeIndex === -1) throw new Error('withKeyboardClosedOnLeave: class body is unbalanced');

  const before = contents.slice(0, closeIndex).replace(/\s+$/, '');
  return `${before}\n\n${METHOD}\n${contents.slice(closeIndex)}`;
}

const withKeyboardClosedOnLeave = (config) => {
  // Required here so the pure transform above can be loaded, and tested,
  // without pulling in the config-plugin runtime.
  const { withMainActivity } = require('expo/config-plugins');
  return withMainActivity(config, (mainActivityConfig) => {
    if (mainActivityConfig.modResults.language !== 'kt') {
      throw new Error(
        'withKeyboardClosedOnLeave: MainActivity is not Kotlin, which this plugin expects',
      );
    }
    mainActivityConfig.modResults.contents = transformMainActivity(
      mainActivityConfig.modResults.contents,
    );
    return mainActivityConfig;
  });
};

module.exports = withKeyboardClosedOnLeave;
module.exports.transformMainActivity = transformMainActivity;
