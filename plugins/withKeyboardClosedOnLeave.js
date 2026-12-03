/**
 * Close the soft keyboard and drop the page's field focus when the app is left.
 *
 * With a keyboard open, leaving the app and coming back could make Android
 * show the keyboard again by itself. The window keeps its "keyboard was
 * requested" mark across the leave, because on Home the keyboard is closed for
 * the launcher's window. On return Android copies that mark when the web view
 * still reports a focused text field. Two calls in onPause take both parts
 * away:
 *
 * 1. An explicit hide reports "keyboard no longer requested" for the wallet's
 *    own window and clears the mark.
 * 2. One fixed line of script, run through Android's own
 *    WebView.evaluateJavascript, blurs the focused text field of the page. The
 *    wallet page does the same when the app tells it about the background, but
 *    that message travels through React Native, which holds queued view
 *    commands while the activity is paused, so it can arrive after the return.
 *    The web view keeps its Android view focus: the page restarts the dead
 *    time of its Approve button on every window focus event, so a web view
 *    that regained its focus on the first tap would swallow that tap.
 *
 * This covers the activity's own window, where the web view lives. A dialog is
 * a window of its own and keeps Android's default.
 *
 * android/ is generated, so this is a config plugin that adds an onPause
 * override and a helper to MainActivity.
 */
// Marks the generated method and its version. An onPause without this tag (a
// foreign one or one from an earlier version of this plugin) fails the prebuild.
const MARKER = '// withKeyboardClosedOnLeave v2';
const HIDE_CALL = 'hideSoftInputFromWindow(window.decorView.windowToken, 0)';
const CLASS_PATTERN = /\bclass\s+MainActivity\b/;
const ON_PAUSE_PATTERN = /\boverride\s+fun\s+onPause\s*\(/;

// Mirrors blurFocusedInput() of the web wallet. One plain Kotlin string: no
// dollar sign, backslash, double quote, backtick or line break.
const BLUR_SCRIPT =
  "(function(){try{var a=document.activeElement;if(a&&(a instanceof HTMLInputElement||a instanceof HTMLTextAreaElement||a instanceof HTMLSelectElement||a.isContentEditable===true)){a.blur();}}catch(e){}return 0;})()";

const METHOD = `  /**
   * The keyboard is closed when the app is left, so Android has no keyboard
   * request to bring back on return. A tap on a field opens it again.
   * The page's focused text field is blurred in the same step, from the
   * activity itself, so the page holds no field focus at the return even when
   * the React Native message about the background arrives late. The web view
   * keeps its Android view focus.
   * This covers the activity's own window, where the web view lives. A dialog
   * is a window of its own and keeps Android's default.
   */
  override fun onPause() {
    ${MARKER}
    val inputMethodManager =
      getSystemService(android.content.Context.INPUT_METHOD_SERVICE) as? android.view.inputmethod.InputMethodManager
    inputMethodManager?.${HIDE_CALL}
    dropFieldFocusInWebViews(window.decorView)
    super.onPause()
  }

  /**
   * Runs the fixed blur script in every web view under the given view. The
   * script holds no data from outside and the view focus stays where it is.
   * A missing child is skipped.
   */
  private fun dropFieldFocusInWebViews(view: android.view.View) {
    if (view is android.webkit.WebView) {
      view.evaluateJavascript("${BLUR_SCRIPT}", null)
      return
    }
    if (view is android.view.ViewGroup) {
      for (index in 0 until view.childCount) {
        view.getChildAt(index)?.let { dropFieldFocusInWebViews(it) }
      }
    }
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
 * Add the onPause override and its helper to MainActivity.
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
        'The Expo template changed or an earlier version of this plugin ran, so the ' +
        'keyboard would stay open when the app is left. Update this plugin.',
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
module.exports.BLUR_SCRIPT = BLUR_SCRIPT;
