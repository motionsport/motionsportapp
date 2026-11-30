import { DateTime } from 'luxon';
import { KY_ZONE } from '../schedule/training-types';
import type { CardState, PassState } from './validity';

// Buying the next one before the current one is over (added 2026-11-30, the trainer's rule). What is bought ahead
// waits its turn: packages are spent oldest first, club cards start one after another (cardQueue)

// A package of a type: a new one of that type (a package or a single) once this many trainings or fewer are left
export const AHEAD_TRAININGS = 2;
// A club card for a period: a new one from this many days before its last day
export const AHEAD_DAYS = 2;

type QueuedCard = { state: CardState; durationMonths: number; validUntil: string | null };

// A day after which a new card can be bought: the last day minus AHEAD_DAYS
export const cardBuyFrom = (validUntil: string) =>
  DateTime.fromISO(validUntil, { zone: KY_ZONE }).minus({ days: AHEAD_DAYS }).toISODate()!;

// A club card can be bought unless a card for a period is waiting, or running with more than AHEAD_DAYS to go.
// «Разове відвідування» (0 months) never stops a purchase: several can be bought, a month card after them too
export function canBuyCard(cards: QueuedCard[], today: string) {
  return !cards.some(
    (c) =>
      c.durationMonths > 0 && (c.state === 'waiting' || (c.state === 'active' && today < cardBuyFrom(c.validUntil!))),
  );
}

type QueuedPackage = { trainingType: string; total: number; left: number; state: PassState };

// Per type: blocked only by a package (not a single) waiting or running with more than AHEAD_TRAININGS left.
// Singles never block: several can be bought
export function canBuyType(packages: QueuedPackage[], trainingType: string) {
  return !packages.some(
    (p) =>
      p.trainingType === trainingType &&
      p.total > 1 &&
      p.left > AHEAD_TRAININGS &&
      (p.state === 'waiting' || p.state === 'active'),
  );
}
