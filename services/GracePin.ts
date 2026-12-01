/**
 * The wallet PIN held in memory while the "lock after" delay keeps the wallet
 * unlocked. It exists only so the app can hand it to the same wallet page again
 * on return, because the page drops its copy when the app goes to the
 * background. Never written to storage, never logged.
 *
 * Cleared by: a real lock, the delay running out, the setting going back to
 * "right away", a PIN change, Device Login being turned off, wallet removal,
 * and a reload of the wallet page.
 */
export interface GraceBinding {
  documentGeneration: number;
  documentId: string;
}

interface HeldPin extends GraceBinding {
  pin: string;
}

let held: HeldPin | null = null;

export const GracePin = {
  remember(pin: string, binding: GraceBinding | null): void {
    held = binding ? { pin, ...binding } : null;
  },
  peek(): Readonly<HeldPin> | null {
    return held;
  },
  has(): boolean {
    return held !== null;
  },
  clear(): void {
    held = null;
  },
};
