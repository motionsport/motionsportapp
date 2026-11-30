import { Injectable, BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import { ClockService } from '../clock/clock.service';
import { clubCards, members, payments, priceItems, purchaseItems, purchases, trainingSlots } from '../database/schema';
import { EntitlementsService } from './entitlements.service';
import { PaymentService } from '../payment/payment.service';
import { NotificationService } from '../notifications/notification.service';
import type { CreatePurchaseDto } from './dto/create-purchase.dto';
import { lockMember, tryBookGroup, type GroupBookingResult } from '../booking/group-booking';
import { cardState } from './validity';
import { GROUP_TYPE } from '../schedule/training-types';
import { canBuyCard, canBuyType } from './buy-ahead';
import { openFreeze } from '../freezes/freeze.store';
import { purchaseViews } from './purchase-views';
import { apiError } from '../common/api-error';
import {
  enabledMethods,
  methodEnabled,
  transferAccount,
  transferCode,
  transferPurpose,
} from '../payment/payment-methods';
import { nbuBankLinks } from '../payment/nbu-qr';
import { discountable, discountUahFor, REVIEW_DISCOUNT_PERCENT } from '../review-discounts/rules';
import { holdDiscountForPurchase, loadDiscount } from '../review-discounts/discount.store';
import { isNewClient, offerItems, specialOfferFor } from './special-offer';
import { getDefaultTrainerId } from '../schedule/default-trainer';
import { permanentApplies, permanentDiscountUahFor, type DiscountKind } from '../permanent-discounts/rules';
import {
  discountKindNow,
  holdBirthdayForPurchase,
  permanentDiscountNow,
  permanentKindOf,
} from '../permanent-discounts/discount.store';

// Same errors as BookingService.book
function bookingError(reason: Extract<GroupBookingResult, { ok: false }>['reason']) {
  switch (reason) {
    case 'NOT_FOUND':
      return new NotFoundException(apiError('SLOT_NOT_FOUND'));
    case 'CANCELLED':
      return new ConflictException(apiError('SLOT_CANCELLED'));
    case 'NOT_SCHEDULED':
      return new ConflictException(apiError('DAY_NOT_SCHEDULED'));
    case 'WINDOW':
      return new BadRequestException(apiError('BOOKING_CLOSED'));
    case 'FULL':
      return new ConflictException(apiError('SLOT_FULL'));
    case 'ALREADY_BOOKED':
      return new ConflictException(apiError('ALREADY_BOOKED_TODAY'));
    case 'FROZEN':
      return new ConflictException(apiError('MEMBERSHIP_FROZEN'));
    case 'LATE_CANCELLED':
      return new ConflictException(apiError('CANCELLED_LATE'));
  }
}

// Member side; the trainer side is AdminPurchasesService
@Injectable()
export class PurchasesService {
  constructor(
    private readonly database: DatabaseService,
    private readonly clock: ClockService,
    private readonly entitlements: EntitlementsService,
    private readonly payments: PaymentService,
    private readonly notifications: NotificationService,
  ) {}

  // «Абонемент і пакети»
  async getForMember(memberId: string) {
    const catalog = await this.database.db
      .select({
        id: priceItems.id,
        section: priceItems.section,
        title: priceItems.title,
        optionLabel: priceItems.optionLabel,
        amountUah: priceItems.amountUah,
        durationMonths: priceItems.durationMonths,
        trainingType: priceItems.trainingType,
        trainingCount: priceItems.trainingCount,
      })
      .from(priceItems)
      .where(inArray(priceItems.section, ['club_card', 'assigned', 'group']))
      .orderBy(asc(priceItems.sortOrder));

    const [member] = await this.database.db
      .select({ trainerId: members.trainerId })
      .from(members)
      .where(eq(members.id, memberId))
      .limit(1);
    const [pending] = await this.database.db
      .select({ id: purchases.id })
      .from(purchases)
      .where(and(eq(purchases.memberId, memberId), eq(purchases.status, 'PENDING')))
      .limit(1);
    // So a member whose card burned or ended sees why there is none
    const [latest] = await this.database.db
      .select({
        label: clubCards.label,
        activateBy: clubCards.activateBy,
        validFrom: clubCards.validFrom,
        validUntil: clubCards.validUntil,
        forfeitedOn: clubCards.forfeitedOn,
      })
      .from(clubCards)
      .where(eq(clubCards.memberId, memberId))
      .orderBy(desc(clubCards.createdAt))
      .limit(1);

    const methods = enabledMethods();
    const today = this.clock.now().toISODate()!;
    const cards = await this.entitlements.cardsOf(memberId);
    const packs = await this.entitlements.packagesOf(memberId);
    const pendingView = pending ? (await purchaseViews(this.database.db, [pending.id]))[0] : null;
    return {
      catalog: {
        clubCards: catalog.filter((c) => c.section === 'club_card'),
        services: catalog.filter((c) => c.section === 'assigned'),
        groupPasses: catalog.filter((c) => c.section === 'group'),
      },
      // In the order they start: the running one, then the ones waiting their turn
      cards,
      lastCard: latest
        ? {
            label: latest.label,
            state: cardState(latest, today),
            activateBy: latest.activateBy,
            validUntil: latest.validUntil,
            forfeitedOn: latest.forfeitedOn,
          }
        : null,
      packages: packs,
      // What can be bought now (buy-ahead.ts): the next one only near the end of the current one
      canBuy: {
        clubCard: canBuyCard(cards, today),
        group: canBuyType(packs, 'group'),
        personal: canBuyType(packs, 'personal'),
        split: canBuyType(packs, 'split'),
      },
      reviewDiscountPercent: REVIEW_DISCOUNT_PERCENT,
      reviewDiscount: await loadDiscount(this.database.db, memberId, this.clock.now().toISODate()!),
      specialOffer: await specialOfferFor(this.database.db, memberId),
      // «Постійна знижка» / «Знижка іменинника» on a club card for a period, applied by the server itself
      permanentDiscount: await permanentDiscountNow(this.database.db, memberId, this.clock.now().toISODate()!),
      pending: pendingView && { ...pendingView, transfer: transferDetails(pendingView) },
      // Cash goes to the member's trainer, or without one to any trainer in the gym (the screens say so)
      hasTrainer: !!member?.trainerId,
      // Switched on (PAYMENT_METHODS)
      methods: {
        liqpay: methods.includes('LIQPAY'),
        cash: methods.includes('CASH'),
        transfer: methods.includes('TRANSFER') && !!transferAccount(),
      },
    };
  }

  async create(memberId: string, dto: CreatePurchaseDto) {
    if (!methodEnabled(dto.method) || (dto.method === 'TRANSFER' && !transferAccount())) {
      throw new BadRequestException(apiError('PAYMENT_METHOD_OFF'));
    }
    // Before any read or write: the discount is for cash or transfer only
    if (dto.applyDiscount && dto.method === 'LIQPAY') {
      throw new BadRequestException(apiError('DISCOUNT_NOT_APPLICABLE'));
    }
    const items = await this.priceItemsOf(dto.priceItemIds);
    // «Спеціальна пропозиція» adds its free gym visit line
    const gift = dto.specialOffer ? await this.offerGift(memberId, dto, items) : [];
    if (!dto.specialOffer) await this.checkCanBuy(memberId, dto, items);
    const ordered = [
      ...gift,
      ...sectionOf(items, 'club_card'),
      ...sectionOf(items, 'assigned'),
      ...sectionOf(items, 'group'),
    ];
    // amountUah = what is paid: the price list minus the review discount (first club card / group pass) and the
    // permanent / birthday one (first club card for a period), both off the price list
    const discounted = dto.applyDiscount ? ordered.findIndex((l) => discountable(l.section)) : -1;
    if (dto.applyDiscount && discounted < 0) throw new BadRequestException(apiError('DISCOUNT_NOT_APPLICABLE'));
    const kind = await discountKindNow(this.database.db, memberId, this.clock.now().toISODate()!);
    const permanent = kind ? ordered.findIndex((l) => permanentApplies(l.section, l.durationMonths)) : -1;
    const lines: PurchaseLine[] = ordered.map((l, i) => {
      const discountUah = i === discounted ? discountUahFor(l.amountUah) : 0;
      const permanentDiscountUah = i === permanent ? permanentDiscountUahFor(l.amountUah) : 0;
      return {
        ...l,
        amountUah: l.amountUah - discountUah - permanentDiscountUah,
        discountUah,
        permanentDiscountUah,
        permanentDiscountKind: i === permanent ? kind : null,
        gift: l.gift ?? false,
      };
    });
    const totalUah = lines.reduce((sum, l) => sum + l.amountUah, 0);
    const { purchaseId, trainerId, displayName } = await this.insertPurchase(memberId, dto, lines, totalUah);

    if (dto.method === 'LIQPAY') {
      return { purchaseId, checkout: await this.payments.checkoutPurchase(purchaseId, memberId) };
    }
    // Cash or transfer: the trainer confirms when the money is there. Without a trainer every trainer sees the request
    // on «Клієнти» and whoever got the money confirms it (it goes to their stats); the push goes to the first trainer
    const notify = trainerId ?? (await getDefaultTrainerId(this.database.db));
    if (notify) {
      await this.notifications.enqueueAndProcess('CASH_REQUESTED', `cash-requested:${purchaseId}`, {
        trainerId: notify,
        displayName,
        totalUah,
        method: dto.method,
      });
    }
    return { purchaseId, transfer: transferDetails({ id: purchaseId, method: dto.method, totalUah }) };
  }

  // Current amounts from the price list; the client never sends a price
  private async priceItemsOf(priceItemIds: string[]) {
    const ids = [...new Set(priceItemIds)];
    const items = await this.database.db
      .select({
        id: priceItems.id,
        section: priceItems.section,
        title: priceItems.title,
        optionLabel: priceItems.optionLabel,
        amountUah: priceItems.amountUah,
        trainingType: priceItems.trainingType,
        trainingCount: priceItems.trainingCount,
        durationMonths: priceItems.durationMonths,
      })
      .from(priceItems)
      .where(inArray(priceItems.id, ids));
    if (items.length !== ids.length) throw new NotFoundException('Price not found');
    return items;
  }

  // «Спеціальна пропозиція»: one single personal or split training for a new client, nothing else (no discount:
  // it is for club cards and group passes, and the card here is free). Returns the free single gym visit line
  private async offerGift(
    memberId: string,
    dto: CreatePurchaseDto,
    items: PriceLine[],
  ): Promise<(PriceLine & { gift: true })[]> {
    const { gift, services } = await offerItems(this.database.db);
    const single = items.length === 1 && services.some((s) => s.id === items[0].id);
    if (!gift || !single || dto.slotId) throw new BadRequestException('Not a valid set of items');
    if (dto.applyDiscount) throw new BadRequestException(apiError('DISCOUNT_NOT_APPLICABLE'));
    if (!(await isNewClient(this.database.db, memberId))) throw new ConflictException(apiError('SPECIAL_OFFER_USED'));
    return [
      {
        id: gift.id,
        section: gift.section,
        title: gift.title,
        optionLabel: gift.optionLabel,
        amountUah: 0,
        trainingType: null,
        trainingCount: null,
        durationMonths: 0,
        gift: true,
      },
    ];
  }

  private async checkCanBuy(memberId: string, dto: CreatePurchaseDto, items: PriceLine[]) {
    // Allowed: a group pass alone; or a club card, a trainer service, or both
    const groups = sectionOf(items, 'group');
    const services = sectionOf(items, 'assigned');
    const cards = sectionOf(items, 'club_card');
    const groupAlone = groups.length === 1 && items.length === 1;
    const cardAndService = groups.length === 0 && cards.length <= 1 && services.length <= 1;
    if (!groupAlone && !cardAndService) throw new BadRequestException('Not a valid set of items');
    if (dto.slotId && !groupAlone) throw new BadRequestException('A slot goes only with a group pass');
    if (dto.slotId) {
      // Before any write: an unknown id would fail the insert on the foreign key (500)
      const [slot] = await this.database.db
        .select({ trainingType: trainingSlots.trainingType })
        .from(trainingSlots)
        .where(eq(trainingSlots.id, dto.slotId))
        .limit(1);
      if (slot?.trainingType !== GROUP_TYPE) throw new NotFoundException(apiError('SLOT_NOT_FOUND'));
    }
    if (cards.length || services.length) {
      const own = await this.entitlements.cardsOf(memberId);
      if (cards.length && !canBuyCard(own, this.clock.now().toISODate()!)) {
        throw new ConflictException(apiError('CLUB_CARD_EXISTS'));
      }
      if (services.length && !cards.length && !own.length) {
        throw new BadRequestException(apiError('CLUB_CARD_REQUIRED'));
      }
    }

    // The next one of a type only near the end of the current package (buy-ahead.ts)
    const passType = (groups[0] ?? services[0])?.trainingType;
    if (passType && !canBuyType(await this.entitlements.packagesOf(memberId), passType)) {
      throw new ConflictException(apiError('TRAININGS_LEFT'));
    }
  }

  private async insertPurchase(memberId: string, dto: CreatePurchaseDto, lines: PurchaseLine[], totalUah: number) {
    return this.database.db.transaction(async (tx) => {
      const member = await lockMember(tx, memberId);
      if (!member) throw new NotFoundException('Member not found');

      const [open] = await tx
        .select({ id: purchases.id })
        .from(purchases)
        .where(and(eq(purchases.memberId, memberId), eq(purchases.status, 'PENDING')))
        .limit(1);
      if (open) throw new ConflictException(apiError('UNPAID_PURCHASE'));
      // Freeze approval pushes the dates of what exists; a new purchase would miss that
      if (await openFreeze(tx, memberId, this.clock.now().toISODate()!)) {
        throw new ConflictException(apiError('MEMBERSHIP_FROZEN'));
      }
      // Again under the member lock: a card added at the reception meanwhile makes the client not new
      if (dto.specialOffer && !(await isNewClient(tx, memberId))) {
        throw new ConflictException(apiError('SPECIAL_OFFER_USED'));
      }

      const [created] = await tx
        .insert(purchases)
        .values({
          memberId,
          trainerId: member.trainerId,
          method: dto.method,
          status: 'PENDING',
          totalUah,
          slotId: dto.slotId ?? null,
        })
        .returning({ id: purchases.id });
      await tx.insert(purchaseItems).values(
        lines.map((l) => ({
          purchaseId: created.id,
          priceItemId: l.id,
          title: l.title,
          optionLabel: l.optionLabel,
          amountUah: l.amountUah,
          discountUah: l.discountUah,
          permanentDiscountUah: l.permanentDiscountUah,
          permanentDiscountKind: l.permanentDiscountKind,
          gift: l.gift,
        })),
      );
      // Same transaction: a discount already held or used fails the whole purchase
      if (dto.applyDiscount) {
        await holdDiscountForPurchase(tx, memberId, created.id, this.clock.now().toISODate()!);
      }
      // The birthday discount is held like the review one; a mark taken off meanwhile fails the purchase
      const permanentKind = lines.find((l) => l.permanentDiscountKind)?.permanentDiscountKind;
      if (permanentKind === 'BIRTHDAY') {
        await holdBirthdayForPurchase(tx, memberId, created.id, this.clock.now().toISODate()!);
      } else if (permanentKind && (await permanentKindOf(tx, memberId)) !== permanentKind) {
        throw new ConflictException(apiError('DISCOUNT_CHANGED'));
      }
      // Cash or transfer group pass: book now, the trainer confirms the money. Can't book: the throw rolls back
      if (dto.method !== 'LIQPAY' && dto.slotId) {
        const booked = await tryBookGroup(tx, this.clock.now(), memberId, dto.slotId);
        if (!booked.ok) throw bookingError(booked.reason);
        await tx.update(purchases).set({ bookingId: booked.bookingId }).where(eq(purchases.id, created.id));
      }
      return { purchaseId: created.id, trainerId: member.trainerId, displayName: member.displayName };
    });
  }

  async cancel(memberId: string, purchaseId: string) {
    const now = this.clock.now().toJSDate();
    await this.database.db.transaction(async (tx) => {
      // Payments before purchase: same lock order as the LiqPay paths, so no deadlock with a callback.
      // The throw below rolls this back if the purchase can't be cancelled
      await tx
        .update(payments)
        .set({ status: 'REPLACED', updatedAt: now })
        .where(and(eq(payments.purchaseId, purchaseId), eq(payments.status, 'PENDING')));
      const [cancelled] = await tx
        .update(purchases)
        .set({ status: 'CANCELLED', decidedAt: now })
        .where(and(eq(purchases.id, purchaseId), eq(purchases.memberId, memberId), eq(purchases.status, 'PENDING')))
        .returning({ id: purchases.id });
      if (!cancelled) {
        const [own] = await tx
          .select({ status: purchases.status })
          .from(purchases)
          .where(and(eq(purchases.id, purchaseId), eq(purchases.memberId, memberId)))
          .limit(1);
        if (!own) throw new NotFoundException('Purchase not found');
        throw new ConflictException('Purchase is no longer awaiting payment');
      }
    });
    return { ok: true };
  }
}

type PriceLine = {
  id: string;
  section: string;
  title: string;
  optionLabel: string | null;
  amountUah: number;
  trainingType: string | null;
  trainingCount: number | null;
  durationMonths: number | null;
  gift?: boolean;
};

type PurchaseLine = PriceLine & {
  discountUah: number;
  permanentDiscountUah: number;
  permanentDiscountKind: DiscountKind | null;
  gift: boolean;
};

// What a member needs to send a transfer; null for other methods or when transfers are switched off
function transferDetails(p: { id: string; method: string; totalUah: number }) {
  const account = transferAccount();
  if (p.method !== 'TRANSFER' || !account) return null;
  const code = transferCode(p.id);
  const purpose = transferPurpose(p.id);
  return {
    ...account,
    amountUah: p.totalUah,
    code,
    purpose,
    bankLinks: nbuBankLinks({ ...account, amountUah: p.totalUah, reference: code, purpose }),
  };
}

const sectionOf = (items: PriceLine[], section: string) => items.filter((i) => i.section === section);
