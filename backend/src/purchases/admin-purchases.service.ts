import { Injectable, ConflictException, NotFoundException } from '@nestjs/common';
import { and, asc, desc, eq, inArray, isNull, or } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import { ClockService } from '../clock/clock.service';
import {
  admins,
  attendance,
  bookings,
  trainingDays,
  clubCards,
  members,
  packageSpends,
  purchaseItems,
  purchases,
  trainingSlots,
} from '../database/schema';
import { EntitlementsService, nextCardOn } from './entitlements.service';
import { NotificationService } from '../notifications/notification.service';
import { cancelGuests, freeSeats, lockMember } from '../booking/group-booking';
import { cardState } from './validity';
import { canBuyCard } from './buy-ahead';
import { memberFrozenOn } from '../freezes/freeze.store';
import { requireVisibleMember } from '../schedule/default-trainer';
import { purchaseViews } from './purchase-views';
import { apiError } from '../common/api-error';
import { REVIEW_DISCOUNT_PERCENT } from '../review-discounts/rules';
import { loadDiscount, useDiscountAtReception } from '../review-discounts/discount.store';
import { MANUAL_METHODS, transferCode } from '../payment/payment-methods';
import { recordMoney } from '../money/money-book';
import { PERMANENT_DISCOUNT_PERCENT } from '../permanent-discounts/rules';
import {
  discountKindNow,
  loadBirthday,
  permanentDiscountNow,
  permanentKindOf,
  useBirthdayAtReception,
} from '../permanent-discounts/discount.store';

const MEMBER_PURCHASES_LIMIT = 20;

// Cash and transfer requests a trainer decides: their clients', and those of members without a trainer (any trainer)
const cashFor = (trainerId: string) => or(eq(purchases.trainerId, trainerId), isNull(purchases.trainerId));

type Db = DatabaseService['db'];
type Q = Db | Parameters<Parameters<Db['transaction']>[0]>[0];

@Injectable()
export class AdminPurchasesService {
  constructor(
    private readonly database: DatabaseService,
    private readonly clock: ClockService,
    private readonly entitlements: EntitlementsService,
    private readonly notifications: NotificationService,
  ) {}

  async pendingCash(trainerId: string) {
    const rows = await this.database.db
      .select({ id: purchases.id, memberId: purchases.memberId, displayName: members.displayName })
      .from(purchases)
      .innerJoin(members, eq(members.id, purchases.memberId))
      .where(and(cashFor(trainerId), inArray(purchases.method, MANUAL_METHODS), eq(purchases.status, 'PENDING')))
      .orderBy(asc(purchases.createdAt));
    const views = await purchaseViews(
      this.database.db,
      rows.map((r) => r.id),
    );
    return views.map((v) => {
      const row = rows.find((r) => r.id === v.id)!;
      // The code the member puts in the transfer purpose
      return { ...v, memberId: row.memberId, displayName: row.displayName, code: transferCode(v.id) };
    });
  }

  async confirmCash(trainerId: string, purchaseId: string) {
    await this.database.db.transaction(async (tx) => {
      const paid = await this.decideCash(tx, trainerId, purchaseId, 'PAID');
      await this.entitlements.activate(tx, purchaseId);
      // «Книга грошей»: cash into this trainer's hands, or a transfer on the gym's account this trainer saw
      const transfer = paid.method === 'TRANSFER';
      await recordMoney(tx, {
        kind: transfer ? 'TRANSFER_RECEIVED' : 'CASH_RECEIVED',
        amountUah: paid.totalUah,
        memberId: paid.memberId,
        adminId: trainerId,
        purchaseId,
        details: {
          lines: await tx
            .select({
              title: purchaseItems.title,
              optionLabel: purchaseItems.optionLabel,
              amountUah: purchaseItems.amountUah,
              discountUah: purchaseItems.discountUah,
              permanentDiscountUah: purchaseItems.permanentDiscountUah,
              permanentDiscountKind: purchaseItems.permanentDiscountKind,
              gift: purchaseItems.gift,
            })
            .from(purchaseItems)
            .where(eq(purchaseItems.purchaseId, purchaseId)),
          ...(transfer ? { code: transferCode(purchaseId) } : {}),
        },
      });
    });
    return { ok: true };
  }

  // A cash or transfer group pass booked its slot at once: cancel that booking and its mark (system cancellation)
  async rejectCash(trainerId: string, purchaseId: string) {
    const freed = await this.database.db.transaction(async (tx) => {
      const { bookingId } = await this.decideCash(tx, trainerId, purchaseId, 'REJECTED');
      if (!bookingId) return null;
      const [cancelled] = await tx
        .update(bookings)
        .set({ status: 'CANCELLED', cancelledAt: this.clock.now().toJSDate() })
        .where(and(eq(bookings.id, bookingId), eq(bookings.status, 'ACTIVE')))
        .returning({ slotId: bookings.slotId, memberId: bookings.memberId });
      // Already cancelled by the member: a late-cancellation fee keeps its spend
      if (!cancelled) return null;
      await tx.delete(packageSpends).where(eq(packageSpends.bookingId, bookingId));
      await tx.delete(attendance).where(eq(attendance.bookingId, bookingId));
      const seats = 1 + (await cancelGuests(tx, [bookingId], this.clock.now().toJSDate())).size;
      return (await freeSeats(tx, cancelled.slotId, seats)) ? { bookingId, ...cancelled } : null;
    });

    // Freed a seat in a full group training: vacancy alert, as on a member cancel
    if (freed) {
      const [slot] = await this.database.db
        .select({ slotTime: trainingSlots.slotTime, localDate: trainingDays.localDate })
        .from(trainingSlots)
        .innerJoin(trainingDays, eq(trainingDays.id, trainingSlots.trainingDayId))
        .where(eq(trainingSlots.id, freed.slotId))
        .limit(1);
      if (slot) {
        await this.notifications.enqueueAndProcess('VACANCY', `vacancy:${freed.slotId}:${freed.bookingId}`, {
          slotId: freed.slotId,
          slotTime: slot.slotTime,
          localDate: slot.localDate,
          excludeMemberId: freed.memberId,
        });
      }
    }
    return { ok: true };
  }

  // Compare-and-set: a double tap, or two trainers on a no-trainer request, can't decide twice.
  // Another trainer's or a LiqPay purchase: 404
  private async decideCash(tx: Q, trainerId: string, purchaseId: string, status: 'PAID' | 'REJECTED') {
    const mine = and(eq(purchases.id, purchaseId), cashFor(trainerId), inArray(purchases.method, MANUAL_METHODS));
    const [decided] = await tx
      .update(purchases)
      .set({ status, decidedBy: trainerId, decidedAt: this.clock.now().toJSDate() })
      .where(and(mine, eq(purchases.status, 'PENDING')))
      .returning({
        id: purchases.id,
        bookingId: purchases.bookingId,
        memberId: purchases.memberId,
        method: purchases.method,
        totalUah: purchases.totalUah,
      });
    if (decided) return decided;
    const [exists] = await tx.select({ status: purchases.status }).from(purchases).where(mine).limit(1);
    if (!exists) throw new NotFoundException('Purchase not found');
    throw new ConflictException(apiError('PURCHASE_DECIDED'));
  }

  async memberPurchases(trainerId: string, memberId: string) {
    await requireVisibleMember(this.database.db, trainerId, memberId);
    const cards = await this.database.db
      .select({
        id: clubCards.id,
        label: clubCards.label,
        validFrom: clubCards.validFrom,
        validUntil: clubCards.validUntil,
        activateBy: clubCards.activateBy,
        forfeitedOn: clubCards.forfeitedOn,
        purchaseItemId: clubCards.purchaseItemId,
      })
      .from(clubCards)
      .where(eq(clubCards.memberId, memberId))
      .orderBy(desc(clubCards.createdAt));
    const history = await this.database.db
      .select({ id: purchases.id, decidedBy: admins.username })
      .from(purchases)
      .leftJoin(admins, eq(admins.id, purchases.decidedBy))
      .where(eq(purchases.memberId, memberId))
      .orderBy(desc(purchases.createdAt))
      .limit(MEMBER_PURCHASES_LIMIT);
    const views = await purchaseViews(
      this.database.db,
      history.map((h) => h.id),
    );

    const today = this.clock.now().toISODate()!;
    // «Активувати з сьогодні» only on the card next in the queue, none while another is running
    const next = await nextCardOn(this.database.db, memberId, today);
    return {
      // «+ Додати абонемент з рецепції»: the same rule as buying in the app (buy-ahead.ts)
      canAddCard: canBuyCard(await this.entitlements.cardsOf(memberId), today),
      cards: cards.map(({ purchaseItemId, ...c }) => ({
        ...c,
        state: cardState(c, today),
        source: purchaseItemId ? 'purchase' : 'manual',
        canActivate: c.id === next?.id,
      })),
      packages: await this.entitlements.packagesOf(memberId),
      purchases: views.map((v) => ({ ...v, decidedBy: history.find((h) => h.id === v.id)?.decidedBy ?? null })),
      reviewDiscountPercent: REVIEW_DISCOUNT_PERCENT,
      reviewDiscount: await loadDiscount(this.database.db, memberId, this.clock.now().toISODate()!),
      // The mark and this year's birthday discount (the client page's block), and what a reception card gets today
      permanentDiscountPercent: PERMANENT_DISCOUNT_PERCENT,
      permanentDiscountKind: await permanentKindOf(this.database.db, memberId),
      birthdayDiscount: await loadBirthday(this.database.db, memberId, this.clock.now().toISODate()!),
      permanentDiscount: await permanentDiscountNow(this.database.db, memberId, this.clock.now().toISODate()!),
    };
  }

  // «+ Додати абонемент з рецепції»
  async addCard(trainerId: string, memberId: string, priceItemId: string, activate: boolean, applyDiscount = false) {
    await requireVisibleMember(this.database.db, trainerId, memberId);
    await this.database.db.transaction(async (tx) => {
      // Serialises with a concurrent add (finds this card) and a freeze approval
      await lockMember(tx, memberId);
      await this.rejectFrozen(tx, memberId);
      const today = this.clock.now().toISODate()!;
      if (!canBuyCard(await this.entitlements.cardsOf(memberId, tx), today)) {
        throw new ConflictException(apiError('CLUB_CARD_EXISTS'));
      }
      // «Постійна знижка» / «Знижка іменинника» go on by themselves, like in the app
      const permanentKind = await discountKindNow(tx, memberId, today);
      const card = await this.entitlements.addManualCard(tx, memberId, trainerId, priceItemId, {
        activateNow: activate,
        applyDiscount,
        permanentKind,
      });
      if (card.permanentDiscountKind === 'BIRTHDAY') await useBirthdayAtReception(tx, memberId, card.id, today);
      // «Книга грошей»: paid at the reception, the gym's money; this trainer added the card
      await recordMoney(tx, {
        kind: 'RECEPTION_CARD',
        amountUah: card.paidUah,
        memberId,
        adminId: trainerId,
        clubCardId: card.id,
        details: {
          label: card.label,
          priceUah: card.priceUah,
          discountUah: card.discountUah,
          permanentDiscountUah: card.permanentDiscountUah,
          permanentDiscountKind: card.permanentDiscountKind,
        },
      });
      if (applyDiscount) {
        // A refusal throws and rolls the card back
        const now = this.clock.now();
        await useDiscountAtReception(
          tx,
          memberId,
          trainerId,
          card.id,
          card.discountUah,
          now.toISODate()!,
          now.toJSDate(),
        );
      }
    });
    return { ok: true };
  }

  async activateCard(trainerId: string, memberId: string, cardId: string) {
    await requireVisibleMember(this.database.db, trainerId, memberId);
    await this.database.db.transaction(async (tx) => {
      // Serialises with freeze approval: started first (then pushed by the freeze) or refused as frozen
      await lockMember(tx, memberId);
      await this.rejectFrozen(tx, memberId);
      await this.entitlements.activateCard(tx, memberId, cardId, trainerId);
    });
    return { ok: true };
  }

  // A card added or started mid-freeze would miss the pushed dates
  private async rejectFrozen(db: Q, memberId: string) {
    if (await memberFrozenOn(db, memberId, this.clock.now().toISODate()!)) {
      throw new ConflictException(apiError('MEMBER_FROZEN'));
    }
  }
}
