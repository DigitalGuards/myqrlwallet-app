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
// The stored value has been read or written, so an equal choice needs no write.
let stored = false;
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
      const value = await AsyncStorage.getItem(LOCK_DELAY_STORAGE_KEY);
      if (revision === liveRevision) {
        if (isLockDelayChoice(value) && value !== choice) {
          choice = value;
          listeners.forEach((listener) => listener());
        }
        stored = true;
      }
    } catch {
      Logger.warn('LockDelay', 'Could not restore the lock setting');
    }
  })();
  return restore;
}

/**
 * Takes effect at once. Going back to "right away" drops the held PIN. While
 * the stored value is not known yet, the choice is always written. When the
 * save fails the earlier choice comes back, so the screen shows what is stored.
 */
export function setLockDelay(value: unknown): Promise<void> {
  if (!isLockDelayChoice(value)) return Promise.resolve();
  liveRevision += 1;
  if (value === choice && stored) return writes;
  const previous = choice;
  choice = value;
  if (DELAY_MS[value] === 0) GracePin.clear();
  if (previous !== value) listeners.forEach((listener) => listener());
  writes = writes.then(async () => {
    try {
      await AsyncStorage.setItem(LOCK_DELAY_STORAGE_KEY, value);
      stored = true;
    } catch {
      Logger.warn('LockDelay', 'Could not save the lock setting');
      if (choice === value && previous !== value) {
        choice = previous;
        listeners.forEach((listener) => listener());
      }
    }
  });
  return writes;
}

/** Test seam. */
export function resetLockDelayForTests(): void {
  choice = 'immediate';
  liveRevision = 0;
  restore = undefined;
  stored = false;
  writes = Promise.resolve();
  listeners.clear();
}
