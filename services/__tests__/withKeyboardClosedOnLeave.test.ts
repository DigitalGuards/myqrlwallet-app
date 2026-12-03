import {
  transformMainActivity as addKeyboardClose,
  BLUR_SCRIPT,
} from '../../plugins/withKeyboardClosedOnLeave.js';
import { transformMainActivity as addBackgroundOnBack } from '../../plugins/withBackgroundOnBack.js';

/** The Expo SDK 54 template's MainActivity, as prebuild writes it. */
const TEMPLATE = `package com.chiefdg.myqrlwallet

import android.os.Build
import android.os.Bundle

import expo.modules.ReactActivityDelegateWrapper

class MainActivity : ReactActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    setTheme(R.style.AppTheme)
    super.onCreate(null)
  }

  override fun getMainComponentName(): String = "main"

  /**
    * Align the back button behavior with Android S
    * Move root activities to the background on back.
    */
  override fun invokeDefaultOnBackPressed() {
    if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.R) {
      if (!moveTaskToBack(false)) {
        super.invokeDefaultOnBackPressed()
      }
      return
    }
    super.invokeDefaultOnBackPressed()
  }
}
`;

const count = (text: string, needle: string) => text.split(needle).length - 1;
const HIDE_CALL = 'hideSoftInputFromWindow(window.decorView.windowToken, 0)';
const ON_PAUSE = 'override fun onPause()';
const HELPER = 'private fun dropFieldFocusInWebViews(';
const TAG = '// withKeyboardClosedOnLeave v2';

/** The onPause method of the previous version of this plugin, with no tag. */
const PREVIOUS_VERSION_METHOD = `  override fun onPause() {
    val inputMethodManager =
      getSystemService(android.content.Context.INPUT_METHOD_SERVICE) as? android.view.inputmethod.InputMethodManager
    inputMethodManager?.hideSoftInputFromWindow(window.decorView.windowToken, 0)
    super.onPause()
  }`;

/** The whole generated block, written out in full. Changing the Kotlin means changing it here too. */
const EXPECTED_BLOCK = `  /**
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
    // withKeyboardClosedOnLeave v2
    val inputMethodManager =
      getSystemService(android.content.Context.INPUT_METHOD_SERVICE) as? android.view.inputmethod.InputMethodManager
    inputMethodManager?.hideSoftInputFromWindow(window.decorView.windowToken, 0)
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
      view.evaluateJavascript("(function(){try{var a=document.activeElement;if(a&&(a instanceof HTMLInputElement||a instanceof HTMLTextAreaElement||a instanceof HTMLSelectElement||a.isContentEditable===true)){a.blur();}}catch(e){}return 0;})()", null)
      return
    }
    if (view is android.view.ViewGroup) {
      for (index in 0 until view.childCount) {
        view.getChildAt(index)?.let { dropFieldFocusInWebViews(it) }
      }
    }
  }`;

/** The index of the brace that closes the class MainActivity body. */
function classCloseIndex(source: string): number {
  const classOpen = source.indexOf('{', source.indexOf('class MainActivity'));
  let depth = 0;
  for (let index = classOpen; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

describe('withKeyboardClosedOnLeave config plugin', () => {
  it('adds the onPause method once', () => {
    const result = addKeyboardClose(TEMPLATE);
    expect(count(result, ON_PAUSE)).toBe(1);
    expect(count(result, HIDE_CALL)).toBe(1);
    expect(count(result, HELPER)).toBe(1);
    expect(count(result, TAG)).toBe(1);
    expect(result).toContain('super.onPause()');
    expect(result).toContain('android.view.inputmethod.InputMethodManager');
    expect(result).toContain('android.content.Context.INPUT_METHOD_SERVICE');
  });

  it('adds exactly the expected block, last in the class', () => {
    const result = addKeyboardClose(TEMPLATE);
    expect(result).toContain(EXPECTED_BLOCK);
    expect(count(result, EXPECTED_BLOCK)).toBe(1);
    expect(result.endsWith(EXPECTED_BLOCK + '\n}\n')).toBe(true);
  });

  it('hides the keyboard, then drops the field focus, then calls super', () => {
    const result = addKeyboardClose(TEMPLATE);
    const hide = result.indexOf(HIDE_CALL);
    const drop = result.indexOf('dropFieldFocusInWebViews(window.decorView)');
    const sup = result.indexOf('super.onPause()');
    expect(hide).toBeGreaterThan(-1);
    expect(hide).toBeLessThan(drop);
    expect(drop).toBeLessThan(sup);
  });

  it('puts the method and the helper inside the class', () => {
    const result = addKeyboardClose(TEMPLATE);
    const close = classCloseIndex(result);
    expect(result.indexOf(HELPER)).toBeGreaterThan(result.indexOf(ON_PAUSE));
    expect(result.indexOf(HELPER)).toBeLessThan(close);
  });

  it('keeps the web view focus: no clearFocus and no requestFocus', () => {
    const result = addKeyboardClose(TEMPLATE);
    expect(result).not.toContain('clearFocus');
    expect(result).not.toContain('requestFocus');
  });

  it('runs the fixed script in every web view under the window', () => {
    const result = addKeyboardClose(TEMPLATE);
    expect(result).toContain('view is android.webkit.WebView');
    expect(result).toContain('view is android.view.ViewGroup');
    expect(result).toContain('view.evaluateJavascript("' + BLUR_SCRIPT + '", null)');
  });

  it('holds the script in one plain Kotlin string literal', () => {
    expect(BLUR_SCRIPT).not.toMatch(/[$\\"`\n\r]/);
    for (const kind of [
      'HTMLInputElement',
      'HTMLTextAreaElement',
      'HTMLSelectElement',
      'isContentEditable',
    ]) {
      expect(BLUR_SCRIPT).toContain(kind);
    }
    expect(BLUR_SCRIPT).toContain('try{');
    expect(BLUR_SCRIPT).toContain('catch(e){}');
    const result = addKeyboardClose(TEMPLATE);
    const line = result.split('\n').find((text) => text.includes('evaluateJavascript(')) ?? '';
    // Two double quotes on the call line: one opening, one closing literal.
    expect(count(line, '"')).toBe(2);
  });

  it('carries a doc comment above the method', () => {
    const result = addKeyboardClose(TEMPLATE);
    expect(result).toMatch(/\*\/\n {2}override fun onPause\(\)/);
    expect(result).toContain('A tap on a field opens it again.');
    expect(result).toMatch(/\*\/\n {2}private fun dropFieldFocusInWebViews\(/);
  });

  it('keeps the rest of the source as it was', () => {
    const result = addKeyboardClose(TEMPLATE);
    expect(result.startsWith(TEMPLATE.slice(0, TEMPLATE.lastIndexOf('}')).trimEnd())).toBe(true);
    expect(result.endsWith('\n}\n')).toBe(true);
  });

  it('is a no-op on a second run', () => {
    const once = addKeyboardClose(TEMPLATE);
    expect(addKeyboardClose(once)).toBe(once);
  });

  it('keeps braces balanced and puts the method inside the class', () => {
    const result = addKeyboardClose(TEMPLATE);
    expect(count(result, '{')).toBe(count(result, '}'));
    const classOpen = result.indexOf('{', result.indexOf('class MainActivity'));
    const classClose = classCloseIndex(result);
    const methodAt = result.indexOf(ON_PAUSE);
    expect(methodAt).toBeGreaterThan(classOpen);
    expect(methodAt).toBeLessThan(classClose);
    expect(result.slice(classClose + 1).trim()).toBe('');
  });

  it('works together with the back-press transform in both orders', () => {
    const keyboardFirst = addBackgroundOnBack(addKeyboardClose(TEMPLATE));
    const backFirst = addKeyboardClose(addBackgroundOnBack(TEMPLATE));
    expect(keyboardFirst).toBe(backFirst);
    for (const result of [keyboardFirst, backFirst]) {
      expect(count(result, ON_PAUSE)).toBe(1);
      expect(count(result, 'override fun invokeDefaultOnBackPressed()')).toBe(1);
      expect(count(result, 'moveTaskToBack(true)')).toBe(1);
      expect(count(result, HIDE_CALL)).toBe(1);
      expect(count(result, HELPER)).toBe(1);
      expect(count(result, '{')).toBe(count(result, '}'));
    }
    // Running either transform again changes nothing.
    expect(addKeyboardClose(addBackgroundOnBack(keyboardFirst))).toBe(keyboardFirst);
    expect(addBackgroundOnBack(addKeyboardClose(backFirst))).toBe(backFirst);
  });

  it('fails the prebuild when MainActivity has a foreign onPause', () => {
    const foreign = TEMPLATE.replace(
      '  override fun getMainComponentName',
      '  override fun onPause() {\n    super.onPause()\n  }\n\n  override fun getMainComponentName',
    );
    expect(() => addKeyboardClose(foreign)).toThrow(/already has an onPause override/);
  });

  it('fails the prebuild on an onPause from the previous version of this plugin', () => {
    const previous = TEMPLATE.replace(
      '  override fun getMainComponentName',
      PREVIOUS_VERSION_METHOD + '\n\n  override fun getMainComponentName',
    );
    expect(previous).toContain(HIDE_CALL);
    expect(() => addKeyboardClose(previous)).toThrow(/already has an onPause override/);
  });

  it('fails the prebuild when the tag is kept and the helper call is gone', () => {
    const broken = addKeyboardClose(TEMPLATE).replace(
      '    dropFieldFocusInWebViews(window.decorView)\n',
      '',
    );
    expect(broken).toContain(TAG);
    expect(() => addKeyboardClose(broken)).toThrow(/already has an onPause override/);
  });

  it('fails the prebuild on a foreign onPause with the tag text in a comment elsewhere', () => {
    const foreign = TEMPLATE.replace(
      '  override fun getMainComponentName',
      '  // ' + TAG + '\n  override fun onPause() {\n    super.onPause()\n  }\n\n  override fun getMainComponentName',
    );
    expect(foreign).toContain(TAG);
    expect(() => addKeyboardClose(foreign)).toThrow(/already has an onPause override/);
  });

  it('names the --no-clean remedy in the error', () => {
    const foreign = TEMPLATE.replace(
      '  override fun getMainComponentName',
      '  override fun onPause() {\n    super.onPause()\n  }\n\n  override fun getMainComponentName',
    );
    expect(() => addKeyboardClose(foreign)).toThrow(/without `--no-clean`/);
  });

  it('fails the prebuild on empty input or a missing class', () => {
    expect(() => addKeyboardClose('')).toThrow(/source is empty/);
    expect(() => addKeyboardClose('package x\n')).toThrow(/class MainActivity is not in/);
  });
});
