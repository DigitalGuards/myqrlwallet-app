import { requireOptionalNativeModule } from 'expo';

interface ChosenFileNative {
  canSave: unknown;
  save(fingerprint: string): Promise<unknown>;
}

const native = requireOptionalNativeModule<ChosenFileNative>('ChosenFile');

/**
 * True where the app can add a file to the phone's Downloads without asking for
 * a permission: Android 10 and newer. The module does not exist on iOS.
 */
export const canSaveChosenFile = native?.canSave === true;

/**
 * Copies the file that was chosen last in the web view into Downloads. The copy
 * stays only when its SHA-512 is `fingerprint` (lower case hex).
 *
 * False when there is no such file, when it is another one by now, or when the
 * phone could not write the copy. Nothing is left behind then.
 */
export async function saveChosenFile(fingerprint: string): Promise<boolean> {
  if (!native || !canSaveChosenFile) return false;
  try {
    return (await native.save(fingerprint)) === true;
  } catch {
    return false;
  }
}
