import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const LIBRARY = 'node_modules/react-native-webview/android/src/main/java/com/reactnativecommunity/webview';

/** The source Gradle compiles, after the postinstall step has patched it. */
function fileChooser(): string {
  const source = readFileSync(
    resolve(__dirname, '../..', LIBRARY, 'RNCWebViewModuleImpl.java'),
    'utf8',
  );
  const start = source.indexOf('public boolean startPhotoPickerIntent(final String[] acceptTypes');
  const end = source.indexOf('public void setDownloadRequest', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe("Android's file chooser for the wallet document", () => {
  it('opens files and offers no camera, whose pictures would stay in the app', () => {
    const chooser = fileChooser();
    expect(chooser).toContain('getFileChooserIntent(acceptTypes, allowMultiple)');
    expect(chooser).toContain('MyQRLWallet patch');
    expect(chooser).not.toMatch(/getPhotoIntent|getVideoIntent|EXTRA_INITIAL_INTENTS/);
  });

  it('offers only documents that exist already wherever upstream would have offered the camera', () => {
    // GET_CONTENT also lists apps that take a picture or record a sound on the spot.
    expect(fileChooser()).toMatch(
      /if \(acceptsImages\(acceptTypes\) \|\| acceptsVideo\(acceptTypes\)\) \{\s+fileIntent\.setAction\(Intent\.ACTION_OPEN_DOCUMENT\);\s+\}/,
    );
  });

  it('opens files for an input that asks for a capture too, so the page always gets an answer', () => {
    expect(fileChooser()).not.toMatch(/if \(isCaptureEnabled/);
  });
});
