import AsyncStorage from '@react-native-async-storage/async-storage';
import Logger from './Logger';
import { GracePin } from './GracePin';

/**
 * The native "Lock the app" setting: how long the wallet stays unlocked after
 * the app is left. It lives in the app's own storage under its own key. The
 * wallet page has no message that reads or writes it, and no storage key is
 * ever taken from a page payload.
 *
 * Anything unknown, a failed read, or a read that has not finished yet means
 * "right away", which is the behaviour of every earlier version.
 */
export const LOCK_DELAY_STORAGE_KEY = 'native_wallet_lock_after';

export const lockDelayChoices = ['immediate', '1m', '5m'] as const;
export type LockDelayChoice = (typeof lockDelayChoices)[number];

const DELAY_MS: Record<LockDelayChoice, number> = {
  immediate: 0,
  '1m': 60_000,
  '5m': 300_000,
};

export function isLockDelayChoice(value: unknown): value is LockDelayChoice {
  return lockDelayChoices.some((choice) => choice === value);
}

type Listener = () => void;

let choice: LockDelayChoice = 'immediate';
let liveRevision = 0;
let restore: Promise<void> | undefined;
let writes = Promise.resolve();
const listeners = new Set<Listener>();

export function getLockDelayChoice(): LockDelayChoice {
  return choice;
}

/** The delay in milliseconds. 0 means "right away". */
export function getLockDelayMs(): number {
  return DELAY_MS[choice];
}

export function subscribeLockDelay(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** A change made while the stored value is still being read wins over the read. */
export function restoreLockDelay(): Promise<void> {
  if (liveRevision > 0) return Promise.resolve();
  if (restore) return restore;
  const revision = liveRevision;
  restore = (async () => {
    try {
      const stored = await AsyncStorage.getItem(LOCK_DELAY_STORAGE_KEY);
      if (revision === liveRevision && isLockDelayChoice(stored) && stored !== choice) {
        choice = stored;
        listeners.forEach((listener) => listener());
      }
    } catch {
      Logger.warn('LockDelay', 'Could not restore the lock setting');
    }
  })();
  return restore;
}

/** Takes effect at once. Going back to "right away" drops the held PIN. */
export function setLockDelay(value: unknown): Promise<void> {
  if (!isLockDelayChoice(value)) return Promise.resolve();
  liveRevision += 1;
  if (value === choice) return writes;
  choice = value;
  if (DELAY_MS[value] === 0) GracePin.clear();
  listeners.forEach((listener) => listener());
  writes = writes.then(async () => {
    try {
      await AsyncStorage.setItem(LOCK_DELAY_STORAGE_KEY, value);
    } catch {
      Logger.warn('LockDelay', 'Could not save the lock setting');
    }
  });
  return writes;
}

/** Test seam. */
export function resetLockDelayForTests(): void {
  choice = 'immediate';
  liveRevision = 0;
  restore = undefined;
  writes = Promise.resolve();
  listeners.clear();
}
