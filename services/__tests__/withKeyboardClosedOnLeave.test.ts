import { transformMainActivity as addKeyboardClose } from '../../plugins/withKeyboardClosedOnLeave.js';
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

describe('withKeyboardClosedOnLeave config plugin', () => {
  it('adds the onPause method once', () => {
    const result = addKeyboardClose(TEMPLATE);
    expect(count(result, ON_PAUSE)).toBe(1);
    expect(count(result, HIDE_CALL)).toBe(1);
    expect(result).toContain('super.onPause()');
    expect(result).toContain('android.view.inputmethod.InputMethodManager');
    expect(result).toContain('android.content.Context.INPUT_METHOD_SERVICE');
  });

  it('hides the keyboard before calling super', () => {
    const result = addKeyboardClose(TEMPLATE);
    expect(result.indexOf(HIDE_CALL)).toBeLessThan(result.indexOf('super.onPause()'));
  });

  it('carries a doc comment above the method', () => {
    const result = addKeyboardClose(TEMPLATE);
    expect(result).toMatch(/\*\/\n {2}override fun onPause\(\)/);
    expect(result).toContain('A tap on a field opens it again.');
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
    let depth = 0;
    let classClose = -1;
    for (let index = classOpen; index < result.length; index += 1) {
      if (result[index] === '{') depth += 1;
      else if (result[index] === '}') {
        depth -= 1;
        if (depth === 0) {
          classClose = index;
          break;
        }
      }
    }
    const methodAt = result.indexOf(ON_PAUSE);
    expect(methodAt).toBeGreaterThan(classOpen);
    expect(methodAt).toBeLessThan(classClose);
    expect(result.slice(classClose + 1).trim()).toBe('');
  });

  it('works together with the back-press transform in both orders', () => {
    const keyboardFirst = addBackgroundOnBack(addKeyboardClose(TEMPLATE));
    const backFirst = addKeyboardClose(addBackgroundOnBack(TEMPLATE));
    for (const result of [keyboardFirst, backFirst]) {
      expect(count(result, ON_PAUSE)).toBe(1);
      expect(count(result, 'override fun invokeDefaultOnBackPressed()')).toBe(1);
      expect(count(result, 'moveTaskToBack(true)')).toBe(1);
      expect(count(result, HIDE_CALL)).toBe(1);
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

  it('fails the prebuild on empty input or a missing class', () => {
    expect(() => addKeyboardClose('')).toThrow(/source is empty/);
    expect(() => addKeyboardClose('package x\n')).toThrow(/class MainActivity is not in/);
  });
});
