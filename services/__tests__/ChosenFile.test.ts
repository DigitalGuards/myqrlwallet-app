import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

let mockModule: { canSave: unknown; save: jest.Mock<Promise<unknown>, [string]> } | null = null;
jest.mock('expo', () => ({ requireOptionalNativeModule: () => mockModule }));

const FINGERPRINT = 'ab'.repeat(64);

function load() {
  let loaded: typeof import('../../modules/chosen-file') | undefined;
  jest.isolateModules(() => {
    loaded = jest.requireActual('../../modules/chosen-file');
  });
  if (!loaded) throw new Error('Module did not load');
  return loaded;
}

describe('a copy of the chosen file in Downloads', () => {
  const save = jest.fn<Promise<unknown>, [string]>();

  beforeEach(() => {
    save.mockReset().mockResolvedValue(true);
    mockModule = { canSave: true, save };
  });

  it('is there when the native side says so', async () => {
    const { canSaveChosenFile, saveChosenFile } = load();
    expect(canSaveChosenFile).toBe(true);
    await expect(saveChosenFile(FINGERPRINT)).resolves.toBe(true);
    expect(save.mock.calls).toEqual([[FINGERPRINT]]);
  });

  it.each([false, undefined, null, 'true'])('is not there for the answer %p', async (answer) => {
    save.mockResolvedValue(answer);
    await expect(load().saveChosenFile(FINGERPRINT)).resolves.toBe(false);
  });

  it('is not there when the native side fails', async () => {
    save.mockRejectedValue(new Error('No entry in Downloads'));
    await expect(load().saveChosenFile(FINGERPRINT)).resolves.toBe(false);
  });

  it('is not asked for on a phone that cannot save one', async () => {
    mockModule = { canSave: false, save };
    const old = load();
    expect(old.canSaveChosenFile).toBe(false);
    await expect(old.saveChosenFile(FINGERPRINT)).resolves.toBe(false);
    expect(save).not.toHaveBeenCalled();

    mockModule = null;
    const iphone = load();
    expect(iphone.canSaveChosenFile).toBe(false);
    await expect(iphone.saveChosenFile(FINGERPRINT)).resolves.toBe(false);
  });
});

describe('what the page hears about it', () => {
  function capabilities(canSave: boolean): Record<string, unknown> {
    jest.resetModules();
    jest.doMock('../../modules/chosen-file', () => ({ canSaveChosenFile: canSave }));
    const { NATIVE_WEBVIEW_INJECTED_OBJECT: injected } =
      jest.requireActual<typeof import('../NativeWalletProfile')>('../NativeWalletProfile');
    return { ...injected.qrlWalletCapabilities };
  }

  it('is a flag, and only where the app can save', () => {
    const without = capabilities(false);
    expect(without).toMatchObject({ dappsScreen: true });
    expect(without).not.toHaveProperty('saveFile');
    expect(capabilities(true)).toEqual({ ...without, saveFile: true });
  });
});

describe('the native side of it', () => {
  const read = (path: string) => readFileSync(resolve(__dirname, '../..', path), 'utf8');
  const kotlin = read('modules/chosen-file/android/src/main/java/expo/modules/chosenfile/ChosenFileModule.kt');

  it("listens for the web view's own file chooser", () => {
    const webView = read(
      'node_modules/react-native-webview/android/src/main/java/com/reactnativecommunity/webview/RNCWebViewModuleImpl.java',
    );
    const code = /static final int PICKER = (\d+);/.exec(webView)?.[1];
    expect(code).toBeDefined();
    expect(kotlin).toContain(`private const val WEB_VIEW_PICKER = ${String(code)}\n`);
  });

  it('shows the copy only after its fingerprint was compared, and removes every other one', () => {
    const steps = [
      'put(MediaStore.MediaColumns.IS_PENDING, 1)',
      'if (copyWithSha512(resolver, source, copy) == fingerprint) {',
      'put(MediaStore.MediaColumns.IS_PENDING, 0)',
      'if (!kept) resolver.delete(copy, null, null)',
    ].map((step) => kotlin.indexOf(step));
    expect(steps).not.toContain(-1);
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
  });
});
