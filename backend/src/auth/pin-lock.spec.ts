import { PIN_LOCK_MINUTES, pinLocked, pinLockUntil } from './pin-lock';

describe('PIN lock', () => {
  const now = new Date('2026-11-30T12:00:00Z');

  it('locks for 15 minutes from the failure that reached the limit', () => {
    expect(PIN_LOCK_MINUTES).toBe(15);
    expect(pinLockUntil(now).toISOString()).toBe('2026-11-30T12:15:00.000Z');
  });

  it('is locked until that moment, not after; never locked = no date', () => {
    const until = pinLockUntil(now);
    expect(pinLocked(until, new Date('2026-11-30T12:14:59Z'))).toBe(true);
    expect(pinLocked(until, until)).toBe(false);
    expect(pinLocked(null, now)).toBe(false);
  });
});
