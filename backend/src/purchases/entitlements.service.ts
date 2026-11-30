import { Injectable, BadRequestException, ConflictException, NotFoundException, Logger } from '@nestjs/common';
import { and, asc, eq, gt, gte, inArray, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import { DateTime } from 'luxon';
import { DatabaseService } from '../database/database.service';
import { ClockService } from '../clock/clock.service';
import {
  attendance,
  bookings,
  clubCards,
  freezeItems,
  packages,
  packageSpends,
  priceItems,
  purchaseItems,
  purchases,
  trainingDays,
  trainingSlots,
} from '../database/schema';
import { GROUP_TYPE, isAssignedType, KY_ZONE, PASS_TYPES } from '../schedule/training-types';
import { tryBookGroup } from '../booking/group-booking';
import { activateByFor, cardState, endsInDays, passState, PassState, passUsableOn, validUntilFor } from './validity';
import { loadFreezes } from '../freezes/freeze.store';
import { daysBetween, frozenOn, plusDays } from '../freezes/rules';
import { discountUahFor } from '../review-discounts/rules';
import { permanentApplies, permanentDiscountUahFor, type DiscountKind } from '../permanent-discounts/rules';

type Db = DatabaseService['db'];
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type Q = Db | Tx;

// A club card waiting on that date: not started, not burned by a missed training, bought by then, not past activate_by
const waitingOn = (memberId: string, date: string) =>
  and(
    eq(clubCards.memberId, memberId),
    isNull(clubCards.validFrom),
    isNull(clubCards.forfeitedOn),
    gte(clubCards.activateBy, date),
    sql`(${clubCards.createdAt} at time zone 'Europe/Kyiv')::date <= ${date}::date`,
  );

// Club cards go one after another, in the order bought (several «Разове відвідування», a card bought ahead):
// the one that starts on that date is the oldest waiting, and none while a card is running over that date
export async function nextCardOn(q: Q, memberId: string, date: string) {
  const [running] = await q
    .select({ id: clubCards.id })
    .from(clubCards)
    .where(
      and(
        eq(clubCards.memberId, memberId),
        isNull(clubCards.forfeitedOn),
        isNotNull(clubCards.validFrom),
        lte(clubCards.validFrom, date),
        gte(clubCards.validUntil, date),
      ),
    )
    .limit(1);
  if (running) return null;
  const [next] = await q
    .select({ id: clubCards.id, durationMonths: clubCards.durationMonths })
    .from(clubCards)
    .where(waitingOn(memberId, date))
    .orderBy(asc(clubCards.createdAt))
    .limit(1);
  return next ?? null;
}

// The next waiting club card (bought in the app, a gift or from the reception; not burned, bought by that day) starts
// on the day of the member's first ✓ on a personal / split training, so the trainer doesn't press «Активувати з
// сьогодні». A card already started (by hand too) is left alone; clearing the mark keeps it, like a package's activation
export async function startWaitingCard(tx: Tx, memberId: string, date: string) {
  const next = await nextCardOn(tx, memberId, date);
  if (!next) return;
  await tx
    .update(clubCards)
    .set({
      validFrom: date,
      // Matches validity.ts and activateCard
      validUntil: sql`(${date}::date + make_interval(months => ${clubCards.durationMonths}))::date`,
      startedVia: 'PRESENT_MARK',
    })
    .where(and(eq(clubCards.id, next.id), isNull(clubCards.validFrom)));
}

// A single personal / split training missed (✗, or cancelled under 2 hours: fee FULL) burns, and so does the
// «Разове відвідування» next in the queue for it (nextCardOn) (the special offer's gift too): «Згоріла». A month card is not touched by
// a miss. Half refund (2-12 hours): the day pass stays. «Не списувати» gives it back (restoreDayPass)
// A single training bought in the app (or at the reception through a purchase): only that one takes the day pass.
// A package brought over by an invite (no purchase) with one training left is not a single, so it doesn't
export const boughtSingle = (p: { total: number; purchaseId: string | null } | null | undefined) =>
  p?.total === 1 && p.purchaseId != null;

export async function useDayPass(tx: Tx, memberId: string, date: string) {
  const next = await nextCardOn(tx, memberId, date);
  if (next?.durationMonths !== 0) return;
  await tx
    .update(clubCards)
    .set({ forfeitedOn: date })
    .where(and(eq(clubCards.id, next.id), isNull(clubCards.validFrom)));
}

// The cancel warning: would useDayPass burn a «Разове відвідування» on that date
export async function hasWaitingDayPass(q: Q, memberId: string, date: string) {
  return (await nextCardOn(q, memberId, date))?.durationMonths === 0;
}

// Batch marks lock members' packages (syncSpend); a fixed order stops two batches deadlocking
export function inLockOrder<T extends { id: string; memberId: string }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => a.memberId.localeCompare(b.memberId) || a.id.localeCompare(b.id));
}

export type PackageView = {
  id: string;
  trainingType: 'group' | 'personal' | 'split';
  title: string;
  total: number;
  left: number;
  state: PassState;
  purchasedOn: string;
  activateBy: string;
  activatedOn: string | null;
  validUntil: string | null;
  // «Пакет скоро закінчиться»: days left, counting today (validity.ts), else null
  endsInDays: number | null;
  createdAt: string;
};

export type GymCard = {
  purchasedOn: string;
  activateBy: string;
  validFrom: string | null;
  validUntil: string | null;
  forfeitedOn: string | null;
};

export type UsableCard = {
  id: string;
  label: string;
  state: 'waiting' | 'active';
  validUntil: string | null;
  activateBy: string;
  durationMonths: number;
};

// Fully qualified: drizzle drops table names in single-table selects
export const USED = sql<number>`(select count(*)::int from package_spends ps where ps.package_id = "packages"."id")`;

const cardLabel = (title: string, optionLabel: string | null) => (optionLabel ? `${title} · ${optionLabel}` : title);

// The queue of club cards: the running one, then the waiting ones in the order bought (they start in that order,
// nextCardOn); burned / expired left out
export function cardQueue<
  T extends {
    activateBy: string;
    validFrom: string | null;
    validUntil: string | null;
    forfeitedOn: string | null;
    createdAt: Date;
  },
>(cards: T[], today: string): (T & { state: 'waiting' | 'active' })[] {
  const withState = cards.map((c) => ({ ...c, state: cardState(c, today) }));
  const active = withState
    .filter((c) => c.state === 'active')
    .sort((a, b) => a.validUntil!.localeCompare(b.validUntil!));
  const waiting = withState
    .filter((c) => c.state === 'waiting')
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  return [...active, ...waiting] as (T & { state: 'waiting' | 'active' })[];
}

const pickCard = <T extends Parameters<typeof cardQueue>[0][number]>(cards: T[], today: string) =>
  cardQueue(cards, today)[0] ?? null;

const CARD_COLUMNS = {
  id: clubCards.id,
  label: clubCards.label,
  activateBy: clubCards.activateBy,
  validFrom: clubCards.validFrom,
  validUntil: clubCards.validUntil,
  forfeitedOn: clubCards.forfeitedOn,
  durationMonths: clubCards.durationMonths,
  createdAt: clubCards.createdAt,
};

const PASS_DATES = {
  purchasedOn: packages.purchasedOn,
  activateBy: packages.activateBy,
  activatedOn: packages.activatedOn,
  validUntil: packages.validUntil,
};

// Club cards and packages. Nothing starts on payment: a card waits for trainer activation, a package
// for its first attendance mark; not activated within a month, it burns (validity.ts)
@Injectable()
export class EntitlementsService {
  private readonly logger = new Logger(EntitlementsService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly clock: ClockService,
  ) {}

  private today() {
    return this.clock.now().toISODate()!;
  }

  // Runs in the transaction that marks the purchase PAID. A group pass bought for a slot also books it
  async activate(tx: Tx, purchaseId: string) {
    const lines = await tx
      .select({
        id: purchaseItems.id,
        memberId: purchases.memberId,
        createdAt: purchases.createdAt,
        title: purchaseItems.title,
        optionLabel: purchaseItems.optionLabel,
        section: priceItems.section,
        durationMonths: priceItems.durationMonths,
        trainingType: priceItems.trainingType,
        trainingCount: priceItems.trainingCount,
      })
      .from(purchaseItems)
      .innerJoin(purchases, eq(purchases.id, purchaseItems.purchaseId))
      .innerJoin(priceItems, eq(priceItems.id, purchaseItems.priceItemId))
      .where(eq(purchaseItems.purchaseId, purchaseId));

    for (const line of lines) {
      // Day of purchase, not of payment confirmation
      const purchasedOn = DateTime.fromJSDate(line.createdAt, { zone: KY_ZONE }).toISODate()!;
      if (line.section === 'club_card') {
        await tx.insert(clubCards).values({
          memberId: line.memberId,
          purchaseItemId: line.id,
          label: cardLabel(line.title, line.optionLabel),
          validFrom: null,
          validUntil: null,
          durationMonths: line.durationMonths ?? 0,
          activateBy: activateByFor(purchasedOn),
        });
      } else if (line.trainingType && line.trainingCount) {
        await tx.insert(packages).values({
          memberId: line.memberId,
          purchaseItemId: line.id,
          trainingType: line.trainingType,
          total: line.trainingCount,
          durationMonths: line.durationMonths ?? 1,
          purchasedOn,
          activateBy: activateByFor(purchasedOn),
        });
      }
    }

    const [purchase] = await tx
      .select({ memberId: purchases.memberId, slotId: purchases.slotId, bookingId: purchases.bookingId })
      .from(purchases)
      .where(eq(purchases.id, purchaseId))
      .limit(1);
    if (!purchase?.slotId) return;
    let bookingId = purchase.bookingId;
    if (!bookingId) {
      // LiqPay: book now. If that fails the pass stays; never fail the payment
      const booked = await tryBookGroup(tx, this.clock.now(), purchase.memberId, purchase.slotId);
      if (!booked.ok) {
        this.logger.log(`Purchase ${purchaseId}: paid, not booked (${booked.reason})`);
        return;
      }
      bookingId = booked.bookingId;
      await tx.update(purchases).set({ bookingId }).where(eq(purchases.id, purchaseId));
    }
    // Cash confirmed after the training was already marked
    await this.syncSpend(tx, bookingId);
  }

  // The member's club cards waiting or active, in the order they start (cardQueue)
  async cardsOf(memberId: string, db: Q = this.database.db): Promise<UsableCard[]> {
    const cards = await db.select(CARD_COLUMNS).from(clubCards).where(eq(clubCards.memberId, memberId));
    return cardQueue(cards, this.today()).map((c) => ({
      id: c.id,
      label: c.label,
      state: c.state,
      validUntil: c.validUntil,
      activateBy: c.activateBy,
      durationMonths: c.durationMonths,
    }));
  }

  // The first of them; a waiting card is enough to buy a trainer service
  async usableCard(memberId: string, db: Q = this.database.db): Promise<UsableCard | null> {
    return (await this.cardsOf(memberId, db))[0] ?? null;
  }

  // Members' club cards with their purchase day, for «is there a gym card on that training day» (cardUsableOn)
  async gymCardsOf(memberIds: string[], db: Q = this.database.db) {
    const byMember = new Map<string, GymCard[]>();
    if (memberIds.length === 0) return byMember;
    const rows = await db
      .select({
        memberId: clubCards.memberId,
        createdAt: clubCards.createdAt,
        activateBy: clubCards.activateBy,
        validFrom: clubCards.validFrom,
        validUntil: clubCards.validUntil,
        forfeitedOn: clubCards.forfeitedOn,
      })
      .from(clubCards)
      .where(inArray(clubCards.memberId, memberIds));
    for (const { memberId, createdAt, ...c } of rows) {
      const card = { ...c, purchasedOn: DateTime.fromJSDate(createdAt, { zone: KY_ZONE }).toISODate()! };
      byMember.set(memberId, [...(byMember.get(memberId) ?? []), card]);
    }
    return byMember;
  }

  // Oldest first: spend order
  async packagesOf(memberId: string, db: Q = this.database.db): Promise<PackageView[]> {
    const rows = await db
      .select({
        id: packages.id,
        trainingType: packages.trainingType,
        // A brought-over package (no purchase) has its own label
        title: sql<string>`coalesce(${purchaseItems.title}, ${packages.label}, '')`,
        total: packages.total,
        used: USED,
        ...PASS_DATES,
        createdAt: packages.createdAt,
      })
      .from(packages)
      .leftJoin(purchaseItems, eq(purchaseItems.id, packages.purchaseItemId))
      .where(eq(packages.memberId, memberId))
      .orderBy(asc(packages.createdAt));
    const today = this.today();
    return rows.map(({ used, ...r }) => {
      const state = passState({ ...r, left: r.total - used }, today);
      return {
        ...r,
        trainingType: r.trainingType as PackageView['trainingType'],
        left: r.total - used,
        state,
        endsInDays: endsInDays({ ...r, state }, today),
        createdAt: r.createdAt.toISOString(),
      };
    });
  }

  async summaries(memberIds: string[], db: Q = this.database.db) {
    const result = new Map<
      string,
      {
        clubCard: { state: 'waiting' | 'active'; until: string } | null;
        packagesLeft: { trainingType: string; left: number }[];
      }
    >();
    if (memberIds.length === 0) return result;
    const cards = await db
      .select({ memberId: clubCards.memberId, ...CARD_COLUMNS })
      .from(clubCards)
      .where(inArray(clubCards.memberId, memberIds));
    const packs = await db
      .select({
        memberId: packages.memberId,
        trainingType: packages.trainingType,
        total: packages.total,
        used: USED,
        ...PASS_DATES,
      })
      .from(packages)
      .where(inArray(packages.memberId, memberIds));

    const today = this.today();
    for (const id of memberIds) {
      const card = pickCard(
        cards.filter((c) => c.memberId === id),
        today,
      );
      const left = new Map<string, number>();
      for (const p of packs.filter((p) => p.memberId === id)) {
        const state = passState({ ...p, left: p.total - p.used }, today);
        if (state === 'waiting' || state === 'active') {
          left.set(p.trainingType, (left.get(p.trainingType) ?? 0) + p.total - p.used);
        }
      }
      result.set(id, {
        clubCard: card
          ? { state: card.state, until: card.state === 'active' ? card.validUntil! : card.activateBy }
          : null,
        packagesLeft: [...left].map(([trainingType, n]) => ({ trainingType, left: n })),
      });
    }
    return result;
  }

  async groupPassLeft(memberId: string, date: string, db: Q = this.database.db) {
    const rows = await db
      .select({ total: packages.total, used: USED, ...PASS_DATES })
      .from(packages)
      .where(and(eq(packages.memberId, memberId), eq(packages.trainingType, GROUP_TYPE)));
    return rows.filter((p) => passUsableOn(p, date)).reduce((sum, p) => sum + Math.max(p.total - p.used, 0), 0);
  }

  // Trainings left in group packages (not a single visit) usable on the date, per member; only members with some
  async groupPackageLeft(memberIds: string[], date: string, db: Q = this.database.db) {
    const left = new Map<string, number>();
    if (memberIds.length === 0) return left;
    const rows = await db
      .select({ memberId: packages.memberId, total: packages.total, used: USED, ...PASS_DATES })
      .from(packages)
      .where(and(inArray(packages.memberId, memberIds), eq(packages.trainingType, GROUP_TYPE)));
    for (const p of rows) {
      if (p.total <= 1 || !passUsableOn(p, date) || p.used >= p.total) continue;
      left.set(p.memberId, (left.get(p.memberId) ?? 0) + p.total - p.used);
    }
    return left;
  }

  // Any mark (present or absent) spends one training (see payerFor); the first spend activates the package.
  // Clearing the mark returns it to the same package, activation stays. No package left: no spend, no debt
  async syncSpend(tx: Tx, bookingId: string) {
    const [booking] = await tx
      .select({
        memberId: bookings.memberId,
        trainingType: trainingSlots.trainingType,
        localDate: trainingDays.localDate,
        marked: attendance.bookingId,
        presence: attendance.status,
        spentFrom: packageSpends.packageId,
        status: bookings.status,
        cancelFee: bookings.cancelFee,
        feeWaivedAt: bookings.feeWaivedAt,
      })
      .from(bookings)
      .innerJoin(trainingSlots, eq(trainingSlots.id, bookings.slotId))
      .innerJoin(trainingDays, eq(trainingDays.id, trainingSlots.trainingDayId))
      .leftJoin(attendance, eq(attendance.bookingId, bookings.id))
      .leftJoin(packageSpends, eq(packageSpends.bookingId, bookings.id))
      .where(eq(bookings.id, bookingId))
      .limit(1);
    if (!booking || !PASS_TYPES.includes(booking.trainingType)) return;
    // ✓ on a personal / split training: the member is in the gym, so a waiting club card starts that day
    if (booking.presence === 'PRESENT' && isAssignedType(booking.trainingType)) {
      await startWaitingCard(tx, booking.memberId, booking.localDate);
    }

    // A late-cancellation fee spends too, unless waived (booking/cancel-fee.ts)
    const lateCancel = booking.status === 'CANCELLED' && !!booking.cancelFee && !booking.feeWaivedAt;
    if (!booking.marked && !lateCancel) {
      if (booking.spentFrom) await tx.delete(packageSpends).where(eq(packageSpends.bookingId, bookingId));
      return;
    }
    if (booking.spentFrom) return;
    // Freeze cancels those bookings; this catches any left over
    const memberFreezes = await loadFreezes(tx, [booking.memberId]);
    if (memberFreezes.some((f) => frozenOn(f, booking.localDate))) return;

    const from = await this.payerFor(tx, booking, bookingId, true);
    if (!from) return;

    await tx.insert(packageSpends).values({ bookingId, packageId: from.id }).onConflictDoNothing();
    if (booking.presence === 'ABSENT' && isAssignedType(booking.trainingType) && boughtSingle(from)) {
      await useDayPass(tx, booking.memberId, booking.localDate);
    }
    if (!from.activatedOn) {
      // Mark dated before a freeze (edited in history): the package was waiting then, so its validity also
      // skips the frozen days and is recorded for an early unfreeze
      let validUntil = validUntilFor(booking.localDate, from.durationMonths);
      const later = memberFreezes.filter((f) => f.status === 'ACTIVE' && f.startedOn! >= booking.localDate);
      for (const f of later) {
        if (f.startedOn! > validUntil) continue;
        validUntil = plusDays(validUntil, daysBetween(f.startedOn!, f.endsOn!));
        await tx.insert(freezeItems).values({ freezeId: f.id, packageId: from.id, field: 'valid_until' });
      }
      await tx
        .update(packages)
        .set({ activatedOn: booking.localDate, validUntil })
        .where(and(eq(packages.id, from.id), isNull(packages.activatedOn)));
    }
  }

  // The package this booking was spent from has a newer one of the same type (bought after it) already started:
  // giving the training back («—», «Не списувати») would revive the old package next to it, so the trainer is
  // refused. One bought ahead and still waiting is fine: the old package is simply spent first again
  async newerPackageBought(db: Tx | Db, bookingId: string): Promise<boolean> {
    const [spent] = await db
      .select({ memberId: packages.memberId, trainingType: packages.trainingType, createdAt: packages.createdAt })
      .from(packageSpends)
      .innerJoin(packages, eq(packages.id, packageSpends.packageId))
      .where(eq(packageSpends.bookingId, bookingId))
      .limit(1);
    if (!spent) return false;
    const [newer] = await db
      .select({ id: packages.id })
      .from(packages)
      .where(
        and(
          eq(packages.memberId, spent.memberId),
          eq(packages.trainingType, spent.trainingType),
          gt(packages.createdAt, spent.createdAt),
          isNotNull(packages.activatedOn),
        ),
      )
      .limit(1);
    return !!newer;
  }

  // «Не списувати»: gives the training back (syncSpend after the fee is waived). When that late cancellation is what
  // started the package (activated on its date, nothing else spent from it), the package waits again for its first
  // training. Kept active when waiting again would burn it (past activate_by) or a freeze moved its end (an early
  // unfreeze must still find that date)
  async waiveSpend(tx: Tx, bookingId: string) {
    const [spent] = await tx
      .select({ packageId: packageSpends.packageId, localDate: trainingDays.localDate })
      .from(packageSpends)
      .innerJoin(bookings, eq(bookings.id, packageSpends.bookingId))
      .innerJoin(trainingSlots, eq(trainingSlots.id, bookings.slotId))
      .innerJoin(trainingDays, eq(trainingDays.id, trainingSlots.trainingDayId))
      .where(eq(packageSpends.bookingId, bookingId))
      .limit(1);
    await this.syncSpend(tx, bookingId);
    if (!spent) return;
    await this.unstartPackage(tx, spent);
    await this.restoreDayPass(tx, bookingId, spent.localDate);
  }

  private async unstartPackage(tx: Tx, spent: { packageId: string; localDate: string }) {
    // Locked, so a mark at the same moment either spends after this or is already counted below
    const [pack] = await tx
      .select({ activatedOn: packages.activatedOn, activateBy: packages.activateBy })
      .from(packages)
      .where(eq(packages.id, spent.packageId))
      .for('update');
    if (!pack || pack.activatedOn !== spent.localDate || pack.activateBy < this.today()) return;
    const [otherSpend] = await tx
      .select({ bookingId: packageSpends.bookingId })
      .from(packageSpends)
      .where(eq(packageSpends.packageId, spent.packageId))
      .limit(1);
    if (otherSpend) return;
    const [movedByFreeze] = await tx
      .select({ id: freezeItems.id })
      .from(freezeItems)
      .where(and(eq(freezeItems.packageId, spent.packageId), eq(freezeItems.field, 'valid_until')))
      .limit(1);
    if (movedByFreeze) return;
    await tx.update(packages).set({ activatedOn: null, validUntil: null }).where(eq(packages.id, spent.packageId));
  }

  // «Не списувати» on a late cancellation that burned the day pass (useDayPass): it waits again, unless another
  // personal / split training that day has a mark or a late cancellation (it may be what burned it)
  private async restoreDayPass(tx: Tx, bookingId: string, date: string) {
    const [b] = await tx
      .select({ memberId: bookings.memberId })
      .from(bookings)
      .where(eq(bookings.id, bookingId))
      .limit(1);
    if (!b) return;
    const [otherUse] = await tx
      .select({ id: bookings.id })
      .from(bookings)
      .innerJoin(trainingSlots, eq(trainingSlots.id, bookings.slotId))
      .innerJoin(trainingDays, eq(trainingDays.id, trainingSlots.trainingDayId))
      .leftJoin(attendance, eq(attendance.bookingId, bookings.id))
      .where(
        and(
          eq(bookings.memberId, b.memberId),
          eq(trainingDays.localDate, date),
          sql`${bookings.id} <> ${bookingId}`,
          sql`${trainingSlots.trainingType} <> ${GROUP_TYPE}`,
          sql`(${attendance.bookingId} is not null or (${bookings.cancelFee} is not null and ${bookings.feeWaivedAt} is null))`,
        ),
      )
      .limit(1);
    if (otherUse) return;
    await tx
      .update(clubCards)
      .set({ forfeitedOn: null })
      .where(and(eq(clubCards.memberId, b.memberId), eq(clubCards.forfeitedOn, date)));
  }

  // The package bought for this booking, else the oldest usable one with trainings left; null if none.
  // lock: lock first, count in a second statement (fresh READ COMMITTED snapshot), else two marks can both
  // take the last training. Lock packages only: payments lock purchase then packages, the reverse deadlocks
  async payerFor(
    q: Q,
    booking: { memberId: string; trainingType: string; localDate: string },
    bookingId: string,
    lock = false,
  ) {
    const query = q
      .select({
        id: packages.id,
        total: packages.total,
        durationMonths: packages.durationMonths,
        ...PASS_DATES,
        forBooking: sql<boolean>`coalesce(${purchases.bookingId} = ${bookingId}, false)`,
        // For the half refund on a late-cancelled single training
        amountUah: purchaseItems.amountUah,
        purchaseId: purchases.id,
      })
      .from(packages)
      // A brought-over package has no purchase: amountUah / purchaseId null
      .leftJoin(purchaseItems, eq(purchaseItems.id, packages.purchaseItemId))
      .leftJoin(purchases, eq(purchases.id, purchaseItems.purchaseId))
      .where(and(eq(packages.memberId, booking.memberId), eq(packages.trainingType, booking.trainingType)))
      .orderBy(asc(packages.createdAt));
    const own = lock ? await query.for('update', { of: packages }) : await query;
    if (own.length === 0) return null;
    const spent = await q
      .select({ packageId: packageSpends.packageId, used: sql<number>`count(*)::int` })
      .from(packageSpends)
      .where(
        inArray(
          packageSpends.packageId,
          own.map((p) => p.id),
        ),
      )
      .groupBy(packageSpends.packageId);
    const usable = own.filter(
      (p) => passUsableOn(p, booking.localDate) && (spent.find((x) => x.packageId === p.id)?.used ?? 0) < p.total,
    );
    return usable.find((p) => p.forBooking) ?? usable[0] ?? null;
  }

  // «Активувати з сьогодні»: only the card next in the queue, none while another is running (nextCardOn).
  // Compare-and-set: burned or active cards are left alone
  async activateCard(db: Q, memberId: string, cardId: string, trainerId: string) {
    const today = this.today();
    const mine = and(eq(clubCards.id, cardId), eq(clubCards.memberId, memberId));
    const next = await nextCardOn(db, memberId, today);
    const [done] =
      next?.id === cardId
        ? await db
            .update(clubCards)
            .set({
              validFrom: today,
              // Matches validity.ts: Postgres also clamps to the month's last day
              validUntil: sql`(${today}::date + make_interval(months => ${clubCards.durationMonths}))::date`,
              startedVia: 'BUTTON',
              startedBy: trainerId,
            })
            .where(and(mine, isNull(clubCards.validFrom)))
            .returning({ id: clubCards.id })
        : [];
    if (done) return;
    const [exists] = await db.select({ id: clubCards.id }).from(clubCards).where(mine).limit(1);
    if (!exists) throw new NotFoundException('Card not found');
    throw new ConflictException('Card cannot be activated');
  }

  // Card bought at the reception, added by the trainer, with what was paid there (the price list minus the
  // review discount when one is applied). Returns the discount for the caller to mark the review discount used
  async addManualCard(
    db: Q,
    memberId: string,
    trainerId: string,
    priceItemId: string,
    {
      activateNow,
      applyDiscount,
      permanentKind = null,
    }: { activateNow: boolean; applyDiscount: boolean; permanentKind?: DiscountKind | null },
  ) {
    const [item] = await db
      .select({
        section: priceItems.section,
        title: priceItems.title,
        optionLabel: priceItems.optionLabel,
        durationMonths: priceItems.durationMonths,
        amountUah: priceItems.amountUah,
      })
      .from(priceItems)
      .where(eq(priceItems.id, priceItemId))
      .limit(1);
    if (!item) throw new NotFoundException('Price not found');
    if (item.section !== 'club_card') throw new BadRequestException('Not a club card');

    const today = this.today();
    const months = item.durationMonths ?? 0;
    const discountUah = applyDiscount ? discountUahFor(item.amountUah) : 0;
    // A club card for a period only; off the price list like the review discount
    const permanentDiscountKind = permanentKind && permanentApplies(item.section, months) ? permanentKind : null;
    const permanentDiscountUah = permanentDiscountKind ? permanentDiscountUahFor(item.amountUah) : 0;
    const [card] = await db
      .insert(clubCards)
      .values({
        memberId,
        purchaseItemId: null,
        label: cardLabel(item.title, item.optionLabel),
        validFrom: activateNow ? today : null,
        validUntil: activateNow ? validUntilFor(today, months) : null,
        durationMonths: months,
        activateBy: activateByFor(today),
        addedBy: trainerId,
        startedVia: activateNow ? 'RECEPTION' : null,
        startedBy: activateNow ? trainerId : null,
        paidUah: item.amountUah - discountUah - permanentDiscountUah,
        permanentDiscountUah: permanentDiscountKind ? permanentDiscountUah : null,
        permanentDiscountKind,
      })
      .returning({ id: clubCards.id });
    return {
      id: card.id,
      label: cardLabel(item.title, item.optionLabel),
      priceUah: item.amountUah,
      paidUah: item.amountUah - discountUah - permanentDiscountUah,
      discountUah,
      permanentDiscountUah,
      permanentDiscountKind,
    };
  }
}
