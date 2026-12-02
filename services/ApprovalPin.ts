import AsyncStorage from '@react-native-async-storage/async-storage';
import Logger from './Logger';
import Diagnostics from './Diagnostics';
import { GracePin } from './GracePin';

/**
 * "Ask for my PIN at every approval". While it is on, the app never hands the
 * wallet PIN to the wallet page and keeps no PIN for the page, so the page
 * shows its PIN field and cannot sign a dApp approval without it.
 *
 * Own AsyncStorage key, own values, no bridge message reads or writes it.
 * Fail closed: the setting counts as ON until the stored value is known, when
 * the stored value cannot be read, and when it holds anything but the two
 * known words. Only a read that finds nothing (never set) or the word `off`
 * means OFF.
 */
export const APPROVAL_PIN_STORAGE_KEY = 'native_wallet_ask_pin_each_approval';

type State = 'unknown' | 'on' | 'off';
type Listener = () => void;

let state: State = 'unknown';
let liveRevision = 0;
let restore: Promise<void> | undefined;
let writes = Promise.resolve();
// The stored value is known, so an equal choice needs no write.
let stored = false;
const listeners = new Set<Listener>();

/** True unless the setting is known to be off. */
export function isApprovalPinRequired(): boolean {
  return state !== 'off';
}

export function subscribeApprovalPin(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function notify() {
  listeners.forEach((listener) => listener());
}

function set(next: State) {
  const before = isApprovalPinRequired();
  state = next;
  if (isApprovalPinRequired()) GracePin.clear();
  if (before !== isApprovalPinRequired()) notify();
}

/** A change made while the stored value is still being read wins over the read. */
export function restoreApprovalPin(): Promise<void> {
  if (liveRevision > 0) return Promise.resolve();
  if (restore) return restore;
  const revision = liveRevision;
  restore = (async () => {
    let next: State = 'on';
    try {
      const value = await AsyncStorage.getItem(APPROVAL_PIN_STORAGE_KEY);
      if (value === null || value === 'off') next = 'off';
      else next = 'on';
      if (revision === liveRevision) stored = true;
    } catch {
      Logger.warn('ApprovalPin', 'Could not read the approval PIN setting, treating it as on');
    }
    if (revision === liveRevision) set(next);
  })();
  return restore;
}

async function save(value: 'on' | 'off'): Promise<void> {
  try {
    await AsyncStorage.setItem(APPROVAL_PIN_STORAGE_KEY, value);
    stored = true;
  } catch {
    // One retry: a lost write of "on" would read as the default after a restart.
    try {
      await AsyncStorage.setItem(APPROVAL_PIN_STORAGE_KEY, value);
      stored = true;
    } catch {
      Logger.warn('ApprovalPin', 'Could not save the approval PIN setting');
      throw new Error('save failed');
    }
  }
}

/**
 * Turning it ON takes effect at once: the held PIN is dropped and the
 * listeners (the bridge) drop the page's copy. Turning it OFF is the caller's
 * business to authenticate first. A failed save of OFF puts ON back.
 */
export function setApprovalPinRequired(required: boolean): Promise<void> {
  liveRevision += 1;
  const value = required ? 'on' : 'off';
  if (required === isApprovalPinRequired() && state !== 'unknown' && stored) return writes;
  set(value);
  Diagnostics.event('Settings', `approval PIN switch ${value}`);
  writes = writes.then(async () => {
    try {
      await save(value);
    } catch {
      if (!required && state === 'off') set('on');
    }
  });
  return writes;
}

/** Test seam. */
export function resetApprovalPinForTests(): void {
  state = 'unknown';
  liveRevision = 0;
  restore = undefined;
  stored = false;
  writes = Promise.resolve();
  listeners.clear();
}
