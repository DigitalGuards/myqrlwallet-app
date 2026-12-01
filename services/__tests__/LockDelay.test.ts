import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  LOCK_DELAY_STORAGE_KEY,
  getLockDelayChoice,
  getLockDelayMs,
  resetLockDelayForTests,
  restoreLockDelay,
  setLockDelay,
  subscribeLockDelay,
} from '../LockDelay';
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

describe('LockDelay setting', () => {
  beforeEach(async () => {
    resetLockDelayForTests();
    GracePin.clear();
    await AsyncStorage.clear();
  });

  it('means right away for an installation with no stored value', async () => {
    expect(getLockDelayMs()).toBe(0);
    await restoreLockDelay();
    expect(getLockDelayChoice()).toBe('immediate');
    expect(getLockDelayMs()).toBe(0);
  });

  it.each(['', '2m', 'null', '0', 'IMMEDIATE'])('means right away for the stored value %p', async (value) => {
    await AsyncStorage.setItem(LOCK_DELAY_STORAGE_KEY, value);
    await restoreLockDelay();
    expect(getLockDelayMs()).toBe(0);
  });

  it('means right away when the read fails', async () => {
    jest.mocked(AsyncStorage.getItem).mockRejectedValueOnce(new Error('read failed'));
    await restoreLockDelay();
    expect(getLockDelayMs()).toBe(0);
  });

  it('restores a stored choice', async () => {
    await AsyncStorage.setItem(LOCK_DELAY_STORAGE_KEY, '5m');
    await restoreLockDelay();
    expect(getLockDelayMs()).toBe(300_000);
  });

  it('saves a choice and takes it at once', async () => {
    const listener = jest.fn();
    subscribeLockDelay(listener);
    await setLockDelay('1m');
    expect(getLockDelayMs()).toBe(60_000);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(await AsyncStorage.getItem(LOCK_DELAY_STORAGE_KEY)).toBe('1m');
  });

  it('ignores a value that is not a choice', async () => {
    await setLockDelay('1m');
    await setLockDelay('forever');
    await setLockDelay({ toString: () => '5m' });
    expect(getLockDelayChoice()).toBe('1m');
  });

  it('lets a live change win over a read that started earlier', async () => {
    await AsyncStorage.setItem(LOCK_DELAY_STORAGE_KEY, '5m');
    const restoring = restoreLockDelay();
    await setLockDelay('1m');
    await restoring;
    expect(getLockDelayChoice()).toBe('1m');
  });

  it('drops the held PIN when the setting goes back to right away', async () => {
    await setLockDelay('5m');
    GracePin.remember('1234', { documentGeneration: 1, documentId: 'doc' });
    await setLockDelay('1m');
    expect(GracePin.has()).toBe(true);
    await setLockDelay('immediate');
    expect(GracePin.has()).toBe(false);
  });

  it('writes the choice when the restore has not finished, even if it equals the shown one', async () => {
    await AsyncStorage.setItem(LOCK_DELAY_STORAGE_KEY, '5m');
    const restoring = restoreLockDelay();
    await setLockDelay('immediate');
    await restoring;
    expect(getLockDelayChoice()).toBe('immediate');
    expect(await AsyncStorage.getItem(LOCK_DELAY_STORAGE_KEY)).toBe('immediate');
    // The next start reads right away.
    resetLockDelayForTests();
    await restoreLockDelay();
    expect(getLockDelayMs()).toBe(0);
  });

  it('puts the earlier choice back when the save fails', async () => {
    await setLockDelay('1m');
    const listener = jest.fn();
    subscribeLockDelay(listener);
    jest.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('write failed'));
    await setLockDelay('5m');
    expect(getLockDelayChoice()).toBe('1m');
    expect(await AsyncStorage.getItem(LOCK_DELAY_STORAGE_KEY)).toBe('1m');
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
