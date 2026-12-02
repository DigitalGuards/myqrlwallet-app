import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  APPROVAL_PIN_STORAGE_KEY,
  isApprovalPinRequired,
  resetApprovalPinForTests,
  flushApprovalPinSave,
  restoreApprovalPin,
  setApprovalPinRequired,
  subscribeApprovalPin,
} from '../ApprovalPin';
import { GracePin } from '../GracePin';

const mockStore = new Map<string, string>();
jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn((key: string) => Promise.resolve(mockStore.get(key) ?? null)),
    setItem: jest.fn((key: string, value: string) => {
      mockStore.set(key, value);
      return Promise.resolve();
    }),
    clear: jest.fn(() => {
      mockStore.clear();
      return Promise.resolve();
    }),
  },
}));
jest.mock('../Logger', () => ({ debug: jest.fn(), warn: jest.fn(), error: jest.fn() }));

describe('ApprovalPin setting', () => {
  beforeEach(async () => {
    resetApprovalPinForTests();
    GracePin.clear();
    await AsyncStorage.clear();
    jest.mocked(AsyncStorage.getItem).mockClear();
    jest.mocked(AsyncStorage.setItem).mockClear();
  });

  it('counts as on until the stored value is known', () => {
    expect(isApprovalPinRequired()).toBe(true);
  });

  it('is off by default: a read that finds nothing means off', async () => {
    await restoreApprovalPin();
    expect(isApprovalPinRequired()).toBe(false);
  });

  it('restores off and on', async () => {
    await AsyncStorage.setItem(APPROVAL_PIN_STORAGE_KEY, 'off');
    await restoreApprovalPin();
    expect(isApprovalPinRequired()).toBe(false);
    resetApprovalPinForTests();
    await AsyncStorage.setItem(APPROVAL_PIN_STORAGE_KEY, 'on');
    await restoreApprovalPin();
    expect(isApprovalPinRequired()).toBe(true);
  });

  it.each(['', 'OFF', 'false', '0', 'no', 'off '])('counts a stored value of %p as on', async (value) => {
    await AsyncStorage.setItem(APPROVAL_PIN_STORAGE_KEY, value);
    await restoreApprovalPin();
    expect(isApprovalPinRequired()).toBe(true);
  });

  it('counts an unreadable value as on', async () => {
    jest.mocked(AsyncStorage.getItem).mockRejectedValueOnce(new Error('read failed'));
    await restoreApprovalPin();
    expect(isApprovalPinRequired()).toBe(true);
  });

  it('turning it on takes effect at once, clears the held PIN and tells the listeners', async () => {
    await restoreApprovalPin();
    GracePin.remember('1234', { documentGeneration: 1, documentId: 'doc' });
    const listener = jest.fn();
    const unsubscribe = subscribeApprovalPin(listener);
    const saving = setApprovalPinRequired(true);
    expect(isApprovalPinRequired()).toBe(true);
    expect(GracePin.has()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);
    await expect(saving).resolves.toBe(true);
    expect(await AsyncStorage.getItem(APPROVAL_PIN_STORAGE_KEY)).toBe('on');
    unsubscribe();
  });

  it('turning it off stores off', async () => {
    await setApprovalPinRequired(false);
    expect(isApprovalPinRequired()).toBe(false);
    expect(await AsyncStorage.getItem(APPROVAL_PIN_STORAGE_KEY)).toBe('off');
  });

  it('writes the choice while the stored value is still unknown', async () => {
    await AsyncStorage.setItem(APPROVAL_PIN_STORAGE_KEY, 'off');
    const restoring = restoreApprovalPin();
    await setApprovalPinRequired(true);
    await restoring;
    expect(isApprovalPinRequired()).toBe(true);
    expect(await AsyncStorage.getItem(APPROVAL_PIN_STORAGE_KEY)).toBe('on');
  });

  it('puts it back on when saving off fails twice', async () => {
    await setApprovalPinRequired(true);
    jest.mocked(AsyncStorage.setItem)
      .mockRejectedValueOnce(new Error('write failed'))
      .mockRejectedValueOnce(new Error('write failed'));
    await setApprovalPinRequired(false);
    expect(isApprovalPinRequired()).toBe(true);
  });

  it('retries a failed write once', async () => {
    jest.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('write failed'));
    await setApprovalPinRequired(true);
    expect(await AsyncStorage.getItem(APPROVAL_PIN_STORAGE_KEY)).toBe('on');
  });

  it('a failed save of on resolves false, stays on, and is retried later', async () => {
    await restoreApprovalPin();
    jest.mocked(AsyncStorage.setItem)
      .mockRejectedValueOnce(new Error('disk full'))
      .mockRejectedValueOnce(new Error('disk full'));
    await expect(setApprovalPinRequired(true)).resolves.toBe(false);
    expect(isApprovalPinRequired()).toBe(true);
    expect(mockStore.get(APPROVAL_PIN_STORAGE_KEY)).toBeUndefined();
    // Opening Settings again retries the save.
    await expect(flushApprovalPinSave()).resolves.toBe(true);
    expect(mockStore.get(APPROVAL_PIN_STORAGE_KEY)).toBe('on');
    jest.mocked(AsyncStorage.setItem).mockClear();
    await expect(flushApprovalPinSave()).resolves.toBe(true);
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
  });

  it('a failed save of off resolves false and puts on back', async () => {
    await setApprovalPinRequired(true);
    jest.mocked(AsyncStorage.setItem)
      .mockRejectedValueOnce(new Error('disk full'))
      .mockRejectedValueOnce(new Error('disk full'));
    await expect(setApprovalPinRequired(false)).resolves.toBe(false);
    expect(isApprovalPinRequired()).toBe(true);
  });

  it('keeps the bridge listener across the test reset', async () => {
    const listener = jest.fn();
    const unsubscribe = subscribeApprovalPin(listener);
    resetApprovalPinForTests();
    await restoreApprovalPin();
    await setApprovalPinRequired(true);
    expect(listener).toHaveBeenCalled();
    unsubscribe();
  });
});
