import { requireOptionalNativeModule } from 'expo';

interface SleepClockNative {
  elapsedMs(): number;
}

const native = requireOptionalNativeModule<SleepClockNative>('SleepClock');

/**
 * Milliseconds since boot from a clock that keeps counting while the device
 * sleeps and does not change when the wall clock is set. Android reads
 * SystemClock.elapsedRealtime(). iOS reads mach_continuous_time().
 *
 * Null when the module is missing, throws, or returns a value that is not a
 * finite non-negative number.
 */
export function sleepClockMs(): number | null {
  if (!native) return null;
  try {
    const value = native.elapsedMs();
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}
