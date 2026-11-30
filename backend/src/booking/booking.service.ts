import { Injectable, Logger, ConflictException, NotFoundException, BadRequestException } from '@nestjs/common';
import { eq, and, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import {
  attendance,
  bookingGuests,
  bookings,
  cancelRefunds,
  members,
  packageSpends,
  packages,
  purchaseItems,
  trainingDays,
  trainingSlots,
} from '../database/schema';
import { NotificationService } from '../notifications/notification.service';
import { VacancyAlertsService } from '../notifications/vacancy-alerts.service';
import { ClockService } from '../clock/clock.service';
import { GROUP_TYPE, isAssignedType, slotStartsAt } from '../schedule/training-types';
import { getMemberTrainerId } from '../schedule/default-trainer';
import { boughtSingle, EntitlementsService, hasWaitingDayPass, useDayPass } from '../purchases/entitlements.service';
import {
  cancelGuests,
  freeSeats,
  findGroupBooking,
  groupBookingWindow,
  groupSeatsLeft,
  lateCancelledSlotIds,
  lockMember,
  takeSeats,
} from './group-booking';
import { loadTrainerSchedule } from '../trainer-schedule/trainer-schedule.store';
import { memberFrozenOn } from '../freezes/freeze.store';
import { cancelFee, frequentCancel, halfBack, type CancelFee } from './cancel-fee';
import { CANCELLATION_STATS_DAYS, memberCancellationsSince } from './recent-cancellations';
import { apiError } from '../common/api-error';

type Db = DatabaseService['db'];
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

// A unique violation on bookings_member_slot_active_idx = a race the per-day check missed
async function oneBookingPerDay<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err: unknown) {
    if ((err as { code?: string })?.code === '23505') {
      throw new ConflictException(apiError('ALREADY_BOOKED_TODAY'));
    }
    throw err;
  }
}

@Injectable()
export class BookingService {
  private readonly logger = new Logger(BookingService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly notifications: NotificationService,
    private readonly clock: ClockService,
    private readonly vacancyAlerts: VacancyAlertsService,
    private readonly entitlements: EntitlementsService,
  ) {}

  async book(memberId: string, slotId: string) {
    const [slot] = await this.database.db
      .select({
        status: trainingSlots.status,
        trainingType: trainingSlots.trainingType,
        trainerId: trainingSlots.trainerId,
        slotTime: trainingSlots.slotTime,
        localDate: trainingDays.localDate,
        dayStatus: trainingDays.status,
      })
      .from(trainingSlots)
      .innerJoin(trainingDays, eq(trainingDays.id, trainingSlots.trainingDayId))
      .where(eq(trainingSlots.id, slotId))
      .limit(1);

    if (!slot) throw new NotFoundException(apiError('SLOT_NOT_FOUND'));
    if (slot.status !== 'ACTIVE') throw new ConflictException(apiError('SLOT_CANCELLED'));
    // Assigned slots are booked by the trainer assigning members, never by the member
    if (slot.trainingType !== GROUP_TYPE) throw new BadRequestException('This slot requires payment');
    // Another trainer's slot answers 404, like a missing one
    if (slot.trainerId !== (await getMemberTrainerId(this.database.db, memberId)))
      throw new NotFoundException(apiError('SLOT_NOT_FOUND'));

    if (slot.dayStatus !== 'SCHEDULED') throw new ConflictException(apiError('DAY_NOT_SCHEDULED'));

    await this.validateBookingWindow(slot.localDate, slot.slotTime, slot.trainerId);
    if (await memberFrozenOn(this.database.db, memberId, slot.localDate)) {
      throw new ConflictException(apiError('MEMBERSHIP_FROZEN'));
    }
    if ((await this.entitlements.groupPassLeft(memberId, slot.localDate)) === 0) {
      throw new ConflictException(apiError('GROUP_PASS_REQUIRED'));
    }

    await oneBookingPerDay(() =>
      this.database.db.transaction(async (tx) => {
        await lockMember(tx, memberId);
        // Recheck under the lock: freeze approval cancels bookings under the same lock
        if (await memberFrozenOn(tx, memberId, slot.localDate))
          throw new ConflictException(apiError('MEMBERSHIP_FROZEN'));
        // A late-cancelled slot would be spent twice
        if ((await lateCancelledSlotIds(tx, memberId, [slotId])).size > 0) {
          throw new ConflictException(apiError('CANCELLED_LATE'));
        }

        const locked = await this.lockSlot(tx, slotId);
        if (!locked || locked.status !== 'ACTIVE')
          throw new ConflictException(apiError('SLOT_NOT_FOUND', 'Slot is no longer available'));
        if (locked.bookedCount >= locked.capacity) throw new ConflictException(apiError('SLOT_FULL'));

        if (await findGroupBooking(tx, memberId, locked.trainingDayId)) {
          throw new ConflictException(apiError('ALREADY_BOOKED_TODAY'));
        }

        await tx.insert(bookings).values({ memberId, slotId, status: 'ACTIVE' });
        await takeSeats(tx, slotId, 1);
      }),
    );

    // No vacancy push about a slot they now hold
    await this.vacancyAlerts.unsubscribe(memberId, slotId);

    return { ok: true };
  }

  // By slot, not booking: a member can hold a group booking and several assigned ones a day
  async cancel(memberId: string, slotId: string, reason: string) {
    const booking = await this.bookingOnSlot(memberId, slotId);
    // After the start a booked no-show loses the training
    this.validateBeforeStart(booking.localDate, booking.slotTime);
    // The trainer already said the member came (or didn't): the trainer takes the mark off first
    if (booking.marked) throw new ConflictException(apiError('ALREADY_MARKED'));

    const { wasFull, refundUah, groupLeft } = await this.database.db.transaction(async (tx) => {
      // One member's actions run one at a time (booking, purchases, a freeze approval cancelling bookings)
      await lockMember(tx, memberId);
      const now = this.clock.now().toJSDate();
      const [cancelled] = await tx
        .update(bookings)
        .set({ status: 'CANCELLED', cancelledAt: now, cancellationReason: reason })
        .where(and(eq(bookings.id, booking.id), eq(bookings.status, 'ACTIVE')))
        .returning({ id: bookings.id });
      // Cancelled meanwhile (a double tap, a freeze): its seat was freed then, so nothing more here
      if (!cancelled) throw new NotFoundException(apiError('NO_ACTIVE_BOOKING'));
      const refundUah = await this.chargeLateCancel(
        tx,
        booking.id,
        memberId,
        booking.trainingType,
        booking.localDate,
        booking.slotTime,
        booking.trainerId,
      );
      // The guest goes with the booking
      const seats = 1 + (await cancelGuests(tx, [booking.id], now)).size;
      const wasFull = await freeSeats(tx, slotId, seats);
      return { wasFull, refundUah, groupLeft: await groupSeatsLeft(tx, slotId) };
    });

    if (wasFull) {
      await this.notifyVacancy(
        slotId,
        `vacancy:${slotId}:${booking.id}`,
        booking.slotTime,
        booking.localDate,
        memberId,
      );
    }
    await this.notifyTrainer(
      booking.id,
      memberId,
      booking.trainerId,
      booking.slotTime,
      booking.localDate,
      reason,
      null,
      refundUah,
      groupLeft,
    );
    return { ok: true };
  }

  // Moves the member's group booking to another group slot the same day
  async switchSlot(memberId: string, newSlotId: string, reason: string) {
    const [target] = await this.database.db
      .select({
        trainingDayId: trainingSlots.trainingDayId,
        trainingType: trainingSlots.trainingType,
        slotTime: trainingSlots.slotTime,
        trainerId: trainingSlots.trainerId,
        localDate: trainingDays.localDate,
      })
      .from(trainingSlots)
      .innerJoin(trainingDays, eq(trainingDays.id, trainingSlots.trainingDayId))
      .where(eq(trainingSlots.id, newSlotId))
      .limit(1);

    if (!target) throw new NotFoundException(apiError('SLOT_NOT_FOUND'));
    if (target.trainingType !== GROUP_TYPE) throw new BadRequestException('Only group trainings can be switched');
    if (target.trainerId !== (await getMemberTrainerId(this.database.db, memberId)))
      throw new NotFoundException(apiError('SLOT_NOT_FOUND'));

    const current = await findGroupBooking(this.database.db, memberId, target.trainingDayId);

    if (!current) throw new NotFoundException(apiError('NO_ACTIVE_BOOKING', 'No active booking to switch from'));
    if (current.slotId === newSlotId) throw new BadRequestException(apiError('ALREADY_ON_SLOT'));

    // Same day: findGroupBooking looked in the target's day
    const localDate = target.localDate;
    const oldSlotId = current.slotId;

    // Neither the target nor the slot being left may have started
    await this.validateBookingWindow(localDate, target.slotTime, target.trainerId);
    this.validateBeforeStart(localDate, current.slotTime);

    const [firstId, secondId] = [oldSlotId, newSlotId].sort();

    const { wasFull, groupLeft } = await oneBookingPerDay(() =>
      this.database.db.transaction(async (tx) => {
        await lockMember(tx, memberId);
        const slot1 = await this.lockSlot(tx, firstId);
        const slot2 = await this.lockSlot(tx, secondId);

        if (!slot1 || !slot2) throw new NotFoundException(apiError('SLOT_NOT_FOUND'));
        if ((await lateCancelledSlotIds(tx, memberId, [newSlotId])).size > 0) {
          throw new ConflictException(apiError('CANCELLED_LATE'));
        }

        const newSlot = slot1.id === newSlotId ? slot1 : slot2;
        // The guest moves too and needs a seat
        const guest = await this.activeGuest(tx, current.id);
        const seats = guest ? 2 : 1;

        if (newSlot.status !== 'ACTIVE')
          throw new ConflictException(apiError('SLOT_CANCELLED', 'Target slot is cancelled'));
        if (newSlot.bookedCount + seats > newSlot.capacity)
          throw new ConflictException(apiError('SLOT_FULL', 'Target slot is full'));

        const [moved] = await tx
          .update(bookings)
          .set({
            status: 'CANCELLED',
            cancelledAt: this.clock.now().toJSDate(),
            cancellationReason: reason,
            switchedToSlotId: newSlotId,
          })
          .where(and(eq(bookings.id, current.id), eq(bookings.status, 'ACTIVE')))
          .returning({ id: bookings.id });
        if (!moved) throw new ConflictException(apiError('BOOKING_CHANGED'));

        const [created] = await tx
          .insert(bookings)
          .values({ memberId, slotId: newSlotId, status: 'ACTIVE' })
          .returning({ id: bookings.id });
        if (guest) await tx.update(bookingGuests).set({ bookingId: created.id }).where(eq(bookingGuests.id, guest.id));

        await takeSeats(tx, newSlotId, seats);
        const wasFull = await freeSeats(tx, oldSlotId, seats);
        return { wasFull, groupLeft: await groupSeatsLeft(tx, oldSlotId) };
      }),
    );

    await this.vacancyAlerts.unsubscribe(memberId, newSlotId);

    if (wasFull) {
      await this.notifyVacancy(oldSlotId, `vacancy:${oldSlotId}:${current.id}`, current.slotTime, localDate, memberId);
    }
    await this.notifyTrainer(
      current.id,
      memberId,
      current.trainerId,
      current.slotTime,
      localDate,
      reason,
      target.slotTime,
      null,
      groupLeft,
    );

    return { ok: true };
  }

  // Warning before cancelling; cancel() decides again from what it actually spends
  async cancelFeePreview(
    memberId: string,
    slotId: string,
  ): Promise<{
    fee: CancelFee | null;
    single: boolean;
    dayPass: boolean;
    refundUah: number | null;
    cancelNumber: number | null;
    packUntil: string | null;
  }> {
    const row = await this.bookingOnSlot(memberId, slotId);
    const payer = await this.entitlements.payerFor(
      this.database.db,
      { memberId, trainingType: row.trainingType, localDate: row.localDate },
      row.id,
    );
    const msBefore = slotStartsAt(row.localDate, row.slotTime).toMillis() - this.clock.now().toMillis();
    const fee = cancelFee(row.trainingType, msBefore, payer?.total ?? null, payer?.amountUah != null);
    return {
      fee,
      // A single training burns; a pass loses one
      single: payer?.total === 1,
      // Under 2 hours a single personal / split training takes the waiting «Разове відвідування» with it
      dayPass:
        fee === 'FULL' &&
        boughtSingle(payer) &&
        isAssignedType(row.trainingType) &&
        (await hasWaitingDayPass(this.database.db, memberId, row.localDate)),
      refundUah: fee === 'HALF' && payer?.amountUah != null ? halfBack(payer.amountUah) : null,
      // «Скасувань за місяць: 3»: counted like the trainer's «Клієнти»
      ...frequentCancel(payer, await this.recentCancellations(memberId)),
    };
  }

  private async recentCancellations(memberId: string) {
    const since = this.clock.now().minus({ days: CANCELLATION_STATS_DAYS }).toJSDate();
    const [r] = await this.database.db
      .select({ n: memberCancellationsSince(sql`${memberId}`, since) })
      .from(members)
      .where(eq(members.id, memberId));
    return r?.n ?? 0;
  }

  // Spends the training like a mark; HALF also records a refund (returned: its amount, for the trainer push). The final fee is decided from what was actually
  // spent, so a race with another spend can't charge for something nothing paid for
  private async chargeLateCancel(
    tx: Tx,
    bookingId: string,
    memberId: string,
    trainingType: string,
    localDate: string,
    slotTime: string,
    trainerId: string,
  ): Promise<number | null> {
    const msBefore = slotStartsAt(localDate, slotTime).toMillis() - this.clock.now().toMillis();
    const payer = await this.entitlements.payerFor(tx, { memberId, trainingType, localDate }, bookingId);
    if (!cancelFee(trainingType, msBefore, payer?.total ?? null, payer?.amountUah != null)) return null;

    await tx.update(bookings).set({ cancelFee: 'FULL' }).where(eq(bookings.id, bookingId));
    await this.entitlements.syncSpend(tx, bookingId);
    const [spent] = await tx
      .select({ total: packages.total, amountUah: purchaseItems.amountUah, purchaseId: purchaseItems.purchaseId })
      .from(packageSpends)
      .innerJoin(packages, eq(packages.id, packageSpends.packageId))
      // A package brought over by an invite has no purchase: no money, so no half back
      .leftJoin(purchaseItems, eq(purchaseItems.id, packages.purchaseItemId))
      .where(eq(packageSpends.bookingId, bookingId))
      .limit(1);
    const fee = cancelFee(trainingType, msBefore, spent?.total ?? null, spent?.amountUah != null);
    if (fee !== 'FULL') await tx.update(bookings).set({ cancelFee: fee }).where(eq(bookings.id, bookingId));
    if (fee === 'FULL' && boughtSingle(spent) && isAssignedType(trainingType))
      await useDayPass(tx, memberId, localDate);
    if (fee === 'HALF' && spent.amountUah != null && spent.purchaseId && halfBack(spent.amountUah) > 0) {
      await tx.insert(cancelRefunds).values({
        bookingId,
        memberId,
        purchaseId: spent.purchaseId,
        amountUah: halfBack(spent.amountUah),
        trainerId,
      });
      return halfBack(spent.amountUah);
    }
    return null;
  }

  // One free guest per group booking; takes a seat. Only while booking is open for that slot
  async addGuest(memberId: string, slotId: string, name: string) {
    const guestName = name.trim();
    if (!guestName) throw new BadRequestException('Guest name required');
    const slot = await this.groupSlotOf(slotId);
    await this.validateBookingWindow(slot.localDate, slot.slotTime, slot.trainerId);

    await this.database.db.transaction(async (tx) => {
      await lockMember(tx, memberId);
      const locked = await this.lockSlot(tx, slotId);
      if (!locked || locked.status !== 'ACTIVE') throw new ConflictException(apiError('SLOT_CANCELLED'));
      const booking = await this.activeBooking(tx, memberId, slotId);
      if (!booking) throw new NotFoundException(apiError('NO_ACTIVE_BOOKING'));
      if (await this.activeGuest(tx, booking.id)) throw new ConflictException(apiError('GUEST_EXISTS'));
      if (locked.bookedCount >= locked.capacity) throw new ConflictException(apiError('SLOT_FULL'));

      await tx.insert(bookingGuests).values({ bookingId: booking.id, name: guestName });
      await takeSeats(tx, slotId, 1);
    });
    return { ok: true };
  }

  async removeGuest(memberId: string, slotId: string) {
    const slot = await this.groupSlotOf(slotId);
    this.validateBeforeStart(slot.localDate, slot.slotTime);

    const wasFull = await this.database.db.transaction(async (tx) => {
      const locked = await this.lockSlot(tx, slotId);
      const booking = await this.activeBooking(tx, memberId, slotId);
      if (!locked || !booking) throw new NotFoundException(apiError('NO_ACTIVE_BOOKING'));
      if ((await cancelGuests(tx, [booking.id], this.clock.now().toJSDate())).size === 0)
        throw new NotFoundException('No guest');
      return freeSeats(tx, slotId, 1);
    });

    if (wasFull) {
      const key = `vacancy:${slotId}:guest:${this.clock.now().toMillis()}`;
      await this.notifyVacancy(slotId, key, slot.slotTime, slot.localDate, memberId);
    }
    return { ok: true };
  }

  // Guests come only to group slots
  private async groupSlotOf(slotId: string) {
    const [slot] = await this.database.db
      .select({
        slotTime: trainingSlots.slotTime,
        trainingType: trainingSlots.trainingType,
        trainerId: trainingSlots.trainerId,
        localDate: trainingDays.localDate,
      })
      .from(trainingSlots)
      .innerJoin(trainingDays, eq(trainingDays.id, trainingSlots.trainingDayId))
      .where(eq(trainingSlots.id, slotId))
      .limit(1);
    if (!slot || slot.trainingType !== GROUP_TYPE) throw new NotFoundException(apiError('SLOT_NOT_FOUND'));
    return slot;
  }

  private async activeBooking(tx: Tx, memberId: string, slotId: string) {
    const [booking] = await tx
      .select({ id: bookings.id })
      .from(bookings)
      .where(and(eq(bookings.memberId, memberId), eq(bookings.slotId, slotId), eq(bookings.status, 'ACTIVE')))
      .limit(1);
    return booking ?? null;
  }

  private async bookingOnSlot(memberId: string, slotId: string) {
    const [row] = await this.database.db
      .select({
        id: bookings.id,
        slotTime: trainingSlots.slotTime,
        trainingType: trainingSlots.trainingType,
        trainerId: trainingSlots.trainerId,
        localDate: trainingDays.localDate,
        // ✓ or ✗ already set by the trainer; null = not marked
        marked: attendance.status,
      })
      .from(bookings)
      .innerJoin(trainingSlots, eq(trainingSlots.id, bookings.slotId))
      .innerJoin(trainingDays, eq(trainingDays.id, trainingSlots.trainingDayId))
      .leftJoin(attendance, eq(attendance.bookingId, bookings.id))
      .where(and(eq(bookings.memberId, memberId), eq(bookings.slotId, slotId), eq(bookings.status, 'ACTIVE')))
      .limit(1);
    if (!row) throw new NotFoundException(apiError('NO_ACTIVE_BOOKING'));
    return row;
  }

  private async activeGuest(tx: Tx, bookingId: string) {
    const [guest] = await tx
      .select({ id: bookingGuests.id })
      .from(bookingGuests)
      .where(and(eq(bookingGuests.bookingId, bookingId), eq(bookingGuests.status, 'ACTIVE')))
      .limit(1);
    return guest ?? null;
  }

  // Seats are counted and taken under this row lock
  private async lockSlot(tx: Tx, slotId: string) {
    const [slot] = await tx.select().from(trainingSlots).where(eq(trainingSlots.id, slotId)).for('update').limit(1);
    return slot ?? null;
  }

  // Skips the member who freed the seat
  private async notifyVacancy(
    slotId: string,
    dedupeKey: string,
    slotTime: string,
    localDate: string,
    excludeMemberId: string,
  ) {
    await this.notifications.enqueueAndProcess('VACANCY', dedupeKey, { slotId, slotTime, localDate, excludeMemberId });
  }

  // A failed push must not fail the member's action
  private async notifyTrainer(
    bookingId: string,
    memberId: string,
    trainerId: string,
    slotTime: string,
    localDate: string,
    reason: string,
    switchedToTime: string | null,
    refundUah: number | null,
    // Seats still taken on the training left (group only), so the trainer sees a small group
    groupLeft: { count: number; capacity: number } | null,
  ) {
    try {
      const [member] = await this.database.db
        .select({ displayName: members.displayName })
        .from(members)
        .where(eq(members.id, memberId))
        .limit(1);
      await this.notifications.enqueueAndProcess('MEMBER_CANCELLED', `member-cancelled:${bookingId}`, {
        displayName: member?.displayName ?? '',
        trainerId,
        slotTime,
        localDate,
        reason,
        switchedToTime,
        refundUah,
        groupLeft,
      });
    } catch (err) {
      this.logger.error(`Trainer push for booking ${bookingId} failed`, err);
    }
  }

  private validateBeforeStart(localDate: string, slotTime: string) {
    const now = this.clock.now();
    if (now >= slotStartsAt(localDate, slotTime)) throw new BadRequestException(apiError('TRAINING_STARTED'));
  }

  private async validateBookingWindow(localDate: string, slotTime: string, trainerId: string) {
    const now = this.clock.now();
    const { bookingOpensAt: opensAt } = await loadTrainerSchedule(this.database.db, trainerId);
    const { openAt, closeAt } = groupBookingWindow(localDate, slotTime, opensAt);
    if (now < openAt) throw new BadRequestException(apiError('BOOKING_NOT_OPEN'));
    if (now >= closeAt) throw new BadRequestException(apiError('BOOKING_CLOSED'));
  }
}
