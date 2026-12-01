import type { AppStateStatus } from 'react-native';
import { createBackgroundLock } from '../BackgroundLock';

const MIN = 60_000;

function setup(
  overrides: {
    isIOS?: boolean;
    delay?: number;
    quiet?: boolean;
    resume?: boolean;
    clock?: boolean;
  } = {},
) {
  let state: AppStateStatus = 'active';
  // The sleep-aware clock. Tests move it by hand, as the device would while asleep.
  let sleepClock: number | null = 5_000;
  let delay = overrides.delay ?? MIN;
  let quiet = overrides.quiet ?? true;
  let authenticating = false;
  const delayListeners = new Set<() => void>();
  const calls: string[] = [];
  const lock = createBackgroundLock({
    isIOS: overrides.isIOS ?? true,
    getCurrentState: () => state,
    isAuthenticating: () => authenticating,
    onLock: () => calls.push('lock'),
    onLeave: () => calls.push('leave'),
    onResume: () => {
      calls.push('resume');
      return overrides.resume ?? true;
    },
    isQuiet: () => quiet,
    getLockDelayMs: () => delay,
    subscribeLockDelay: (listener) => {
      delayListeners.add(listener);
      return () => delayListeners.delete(listener);
    },
    clockMs: () => (overrides.clock === false ? null : sleepClock),
  });
  const go = (next: AppStateStatus) => {
    const previous = state;
    state = next;
    lock.onChange(previous, next);
  };
  return {
    lock,
    calls,
    go,
    advance(ms: number) {
      if (sleepClock !== null) sleepClock += ms;
      jest.advanceTimersByTime(ms);
    },
    // The device slept: the clock moved and no timer ran.
    sleep(ms: number) {
      if (sleepClock !== null) sleepClock += ms;
    },
    setClock(value: number | null) { sleepClock = value; },
    setDelay(value: number) {
      delay = value;
      for (const listener of [...delayListeners]) listener();
    },
    setQuiet(value: boolean) { quiet = value; },
    setAuthenticating(value: boolean) { authenticating = value; },
    state: () => state,
  };
}

describe('BackgroundLock with a lock delay', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('stays unlocked when the app returns inside the delay (background)', () => {
    const h = setup();
    h.go('background');
    expect(h.calls).toEqual(['leave']);
    h.advance(MIN - 1000);
    h.go('active');
    expect(h.calls).toEqual(['leave', 'resume']);
  });

  it('locks on return at the delay', () => {
    const h = setup();
    h.go('background');
    // JS was suspended: no timer fired, the clock moved to exactly the delay.
    h.sleep(MIN);
    h.go('active');
    expect(h.calls).toEqual(['leave', 'lock']);
  });

  it('locks on return after the phone slept past the delay', () => {
    const h = setup();
    h.go('background');
    h.sleep(10 * MIN);
    h.go('active');
    expect(h.calls).toEqual(['leave', 'lock']);
  });

  it('stays unlocked on return just under the delay', () => {
    const h = setup();
    h.go('background');
    h.sleep(MIN - 1);
    h.go('active');
    expect(h.calls).toEqual(['leave', 'resume']);
  });

  it('locks when the clock went backwards', () => {
    const h = setup();
    h.go('background');
    h.setClock(1_000);
    h.go('active');
    expect(h.calls).toEqual(['leave', 'lock']);
  });

  it('locks on return when the clock cannot be read any more', () => {
    const h = setup();
    h.go('background');
    h.setClock(null);
    h.go('active');
    expect(h.calls).toEqual(['leave', 'lock']);
  });

  it('locks at once, as with right away, when the clock cannot be read at leave', () => {
    const h = setup({ clock: false });
    h.go('background');
    expect(h.calls).toEqual(['lock']);
  });

  it('locks when the departure record is missing', () => {
    const h = setup();
    // The app starts away, so no departure was recorded, then goes to background.
    const calls: string[] = [];
    let state: AppStateStatus = 'inactive';
    const lock = createBackgroundLock({
      isIOS: true,
      getCurrentState: () => state,
      isAuthenticating: () => false,
      onLock: () => calls.push('lock'),
      onLeave: () => calls.push('leave'),
      getLockDelayMs: () => MIN,
    });
    state = 'background';
    lock.onChange('inactive', 'background');
    expect(calls).toEqual(['lock']);
    expect(h.calls).toEqual([]);
  });

  it('locks by timer when the delay passes while JavaScript still runs', () => {
    const h = setup();
    h.go('background');
    h.advance(MIN);
    expect(h.calls).toEqual(['leave', 'lock']);
    h.go('active');
    expect(h.calls).toEqual(['leave', 'lock']);
  });

  it('does not lock on a screenshot (iOS inactive shorter than 300 ms)', () => {
    const h = setup();
    h.go('inactive');
    h.advance(200);
    h.go('active');
    h.advance(MIN * 2);
    expect(h.calls).toEqual([]);
  });

  it('holds an iOS inactive excursion back with the delay and resumes', () => {
    const h = setup();
    h.go('inactive');
    h.advance(300);
    expect(h.calls).toEqual(['leave']);
    h.go('active');
    expect(h.calls).toEqual(['leave', 'resume']);
    h.advance(MIN * 2);
    expect(h.calls).toEqual(['leave', 'resume']);
  });

  it('locks an iOS inactive excursion that outlasts the delay', () => {
    const h = setup();
    h.go('inactive');
    h.advance(MIN + 300);
    expect(h.calls).toEqual(['leave', 'lock']);
  });

  it('counts the delay from the moment the app left active', () => {
    const h = setup();
    h.go('inactive');
    h.advance(300);
    h.go('background');
    h.advance(MIN - 400);
    expect(h.calls).toEqual(['leave']);
    h.advance(400);
    expect(h.calls).toEqual(['leave', 'lock']);
  });

  it('leaves a Face ID prompt round trip alone', () => {
    const h = setup();
    h.setAuthenticating(true);
    h.go('inactive');
    h.advance(1000);
    h.go('active');
    h.setAuthenticating(false);
    h.advance(MIN * 2);
    expect(h.calls).toEqual([]);
  });

  it('locks at once when background interrupts a prompt, even with a delay', () => {
    const h = setup();
    h.setAuthenticating(true);
    h.go('background');
    expect(h.calls).toEqual(['lock']);
  });

  it('locks at once when the session is not quiet', () => {
    const h = setup({ quiet: false });
    h.go('background');
    expect(h.calls).toEqual(['lock']);
  });

  it('never grants: a lock that happened while away stays and nothing resumes', () => {
    const h = setup();
    h.go('background');
    h.advance(MIN);
    h.go('active');
    expect(h.calls).not.toContain('resume');
  });

  it('locks on return when the unlocked state cannot be resumed', () => {
    const h = setup({ resume: false });
    h.go('background');
    h.go('active');
    expect(h.calls).toEqual(['leave', 'resume', 'lock']);
  });

  it('takes a changed delay at once: a shorter delay locks by timer', () => {
    const h = setup({ delay: 5 * MIN });
    h.go('background');
    h.advance(2 * MIN);
    h.setDelay(MIN);
    h.advance(1);
    expect(h.calls).toEqual(['leave', 'lock']);
  });

  it('takes a changed delay at once: a longer delay keeps the unlock', () => {
    const h = setup({ delay: MIN });
    h.go('background');
    h.advance(MIN - 5000);
    h.setDelay(5 * MIN);
    h.advance(60_000);
    expect(h.calls).toEqual(['leave']);
    h.go('active');
    expect(h.calls).toEqual(['leave', 'resume']);
  });

  it('switching to right away while away locks at the next state change', () => {
    const h = setup();
    h.go('background');
    h.setDelay(0);
    expect(h.calls).toEqual(['leave']);
    h.go('active');
    expect(h.calls).toEqual(['leave', 'lock']);
  });

  it('switching to right away while inactive locks at the next change', () => {
    const h = setup();
    h.go('inactive');
    h.advance(300);
    h.setDelay(0);
    h.go('background');
    expect(h.calls).toEqual(['leave', 'lock']);
  });

  it('treats a right-away setting exactly like the original lock', () => {
    const h = setup({ delay: 0 });
    h.go('background');
    expect(h.calls).toEqual(['lock']);
    h.go('active');
    h.calls.length = 0;
    h.go('inactive');
    h.advance(299);
    expect(h.calls).toEqual([]);
    h.advance(1);
    expect(h.calls).toEqual(['lock']);
  });

  it('keeps the away record across calls on one instance and not across two', () => {
    const a = setup();
    const b = setup();
    a.go('background');
    b.go('background');
    a.go('active');
    expect(a.calls).toEqual(['leave', 'resume']);
    expect(b.calls).toEqual(['leave']);
  });

  it('disposes its timers', () => {
    const h = setup();
    h.go('background');
    h.lock.dispose();
    h.advance(MIN * 2);
    expect(h.calls).toEqual(['leave']);
  });
});
