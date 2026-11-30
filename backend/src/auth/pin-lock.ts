// A member's PIN is 6 digits: after PIN_ATTEMPTS wrong ones in a row the member code is locked for PIN_LOCK_MINUTES.
// While locked even the right PIN gets the same 401, so the answer never tells whether a code exists or is locked;
// the login form says the rule. Recovering the PIN (a long random code) lifts it. Trainers and the owner are not
// limited: a long password protects them
export const PIN_ATTEMPTS = 5;
export const PIN_LOCK_MINUTES = 15;

export function pinLocked(lockedUntil: Date | null, now: Date): boolean {
  return lockedUntil !== null && lockedUntil > now;
}

export function pinLockUntil(now: Date): Date {
  return new Date(now.getTime() + PIN_LOCK_MINUTES * 60_000);
}
