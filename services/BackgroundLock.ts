import type { AppStateStatus } from 'react-native';

const IOS_INACTIVE_TIMEOUT_MS = 300;

interface BackgroundLockOptions {
  isIOS: boolean;
  getCurrentState: () => AppStateStatus;
  isAuthenticating: () => boolean;
  /** The real lock. Everything that ends the unlocked session. */
  onLock: () => void;
  /**
   * The "lock after" delay in milliseconds, read at every decision. 0 or
   * missing means "right away": the lock runs at the trigger points below,
   * exactly as in every earlier version.
   */
  getLockDelayMs?: () => number;
  /** Subscribe to changes of the delay. The pending timer is re-armed on a change. */
  subscribeLockDelay?: (listener: () => void) => () => void;
  /**
   * True when nothing needs the lock at once: the wallet is unlocked and no
   * authentication, PIN check or security operation is in progress. With a
   * delay, a session that is not quiet is locked at the trigger point as usual.
   */
  isQuiet?: () => boolean;
  /**
   * Runs at the trigger point when the lock is held back by the delay. It ends
   * everything that must never wait: prompts, PIN checks, pending security
   * operations, held PINs, the QR scanner.
   */
  onLeave?: () => void;
  /**
   * Runs on return inside the delay. Returning false means the unlocked state
   * cannot be resumed (for example the PIN cannot be handed to the page), and
   * the lock runs.
   */
  onResume?: () => boolean;
  /** Wall clock in milliseconds. */
  now?: () => number;
  /** Monotonic clock in milliseconds, or null when the platform has none. */
  monotonicNow?: () => number | null;
}

interface Departure {
  wall: number;
  mono: number | null;
}

function defaultMonotonic(): number | null {
  try {
    return typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : null;
  } catch {
    return null;
  }
}

/**
 * Owns the short iOS inactivity grace period, the authoritative background
 * lock and the optional "lock after" delay.
 *
 * Trigger points are the same as without a delay: the app reaches
 * `background`, or on iOS it stays `inactive` for 300 ms outside an
 * authentication prompt. With a delay, a quiet session does not lock at a
 * trigger point. It runs `onLeave`, waits, and decides on return from the wall
 * clock and the monotonic clock. A timer may lock earlier while JavaScript
 * still runs, but the check on return is what the decision rests on.
 */
export function createBackgroundLock(options: BackgroundLockOptions) {
  const getDelay = options.getLockDelayMs ?? (() => 0);
  const now = options.now ?? (() => Date.now());
  const mono = options.monotonicNow ?? defaultMonotonic;

  let inactiveTimer: ReturnType<typeof setTimeout> | null = null;
  let delayTimer: ReturnType<typeof setTimeout> | null = null;
  let departure: Departure | null = null;
  // True from the trigger point that was held back until the app is active again.
  let pending = false;

  const clearInactiveTimer = () => {
    if (inactiveTimer !== null) {
      clearTimeout(inactiveTimer);
      inactiveTimer = null;
    }
  };

  const clearDelayTimer = () => {
    if (delayTimer !== null) {
      clearTimeout(delayTimer);
      delayTimer = null;
    }
  };

  const stamp = (): Departure => ({ wall: now(), mono: mono() });

  /** Time away reached the delay, or a clock is not trustworthy. */
  const isExpired = (since: Departure, delayMs: number): boolean => {
    const wallAway = now() - since.wall;
    if (wallAway < 0 || wallAway >= delayMs) return true;
    const monoNow = mono();
    if (monoNow !== null && since.mono !== null) {
      const monoAway = monoNow - since.mono;
      if (monoAway < 0 || monoAway >= delayMs) return true;
    }
    return false;
  };

  const lockNow = () => {
    pending = false;
    departure = null;
    clearDelayTimer();
    options.onLock();
  };

  const remainingMs = (since: Departure, delayMs: number): number => {
    const wallLeft = delayMs - (now() - since.wall);
    const monoNow = mono();
    const monoLeft =
      monoNow !== null && since.mono !== null ? delayMs - (monoNow - since.mono) : wallLeft;
    return Math.max(0, Math.min(wallLeft, monoLeft));
  };

  const armDelayTimer = () => {
    clearDelayTimer();
    const since = departure;
    const delayMs = getDelay();
    if (!pending || since === null || delayMs <= 0) return;
    delayTimer = setTimeout(() => {
      delayTimer = null;
      if (!pending || departure === null) return;
      if (options.getCurrentState() === 'active') return;
      const liveDelay = getDelay();
      if (liveDelay <= 0 || isExpired(departure, liveDelay)) {
        lockNow();
      } else {
        armDelayTimer();
      }
    }, Math.max(1, remainingMs(since, delayMs)));
  };

  const trigger = () => {
    const delayMs = getDelay();
    const since = departure;
    if (
      delayMs <= 0 ||
      since === null ||
      options.isAuthenticating() ||
      !(options.isQuiet ?? (() => true))()
    ) {
      lockNow();
      return;
    }
    options.onLeave?.();
    pending = true;
    armDelayTimer();
  };

  const scheduleInactiveLock = () => {
    clearInactiveTimer();
    inactiveTimer = setTimeout(() => {
      inactiveTimer = null;
      if (options.getCurrentState() !== 'active' && !options.isAuthenticating()) {
        trigger();
      }
    }, IOS_INACTIVE_TIMEOUT_MS);
  };

  const unsubscribeDelay = options.subscribeLockDelay?.(() => {
    if (pending) armDelayTimer();
  });

  return {
    onChange(previous: AppStateStatus, next: AppStateStatus): void {
      if (previous === next) return;
      clearInactiveTimer();

      if (pending) {
        if (next === 'active') {
          const since = departure;
          const delayMs = getDelay();
          pending = false;
          departure = null;
          clearDelayTimer();
          if (delayMs <= 0 || since === null || isExpired(since, delayMs)) {
            options.onLock();
          } else if (options.onResume && !options.onResume()) {
            options.onLock();
          }
          return;
        }
        // Still away. Switching to "right away" locks at this state change.
        if (getDelay() <= 0) lockNow();
        return;
      }

      if (next === 'active') {
        departure = null;
        return;
      }
      if (previous === 'active') departure = stamp();

      // Background always revokes authorization, including an interrupted
      // biometric prompt. Its eventual result is invalidated by the lock.
      if (next === 'background') {
        trigger();
        return;
      }

      if (
        options.isIOS &&
        previous === 'active' &&
        next === 'inactive' &&
        !options.isAuthenticating()
      ) {
        scheduleInactiveLock();
      }
    },
    onAuthenticationSettled(): void {
      // iOS may settle the prompt before reporting active. Recheck after the
      // normal grace so a cancelled prompt cannot leave an inactive app open.
      if (!pending && options.isIOS && options.getCurrentState() === 'inactive') {
        scheduleInactiveLock();
      }
    },
    dispose(): void {
      clearInactiveTimer();
      clearDelayTimer();
      unsubscribeDelay?.();
    },
  };
}
