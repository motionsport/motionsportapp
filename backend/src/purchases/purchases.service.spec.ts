import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { DateTime } from 'luxon';
import { PurchasesService } from './purchases.service';
import { purchaseViews } from './purchase-views';
import { PurchasesController } from './purchases.controller';
import { CreatePurchaseDto } from './dto/create-purchase.dto';
import { MemberGuard } from '../common/guards/member.guard';
import { payments, purchases, purchaseItems } from '../database/schema';
import { KY_ZONE } from '../schedule/training-types';
import { tryBookGroup } from '../booking/group-booking';
import { holdDiscountForPurchase, loadDiscount } from '../review-discounts/discount.store';
import { loadFreezes, memberFrozenOn, openFreeze } from '../freezes/freeze.store';

// No member is frozen unless a test says so
jest.mock('../freezes/freeze.store', () => ({
  loadFreezes: jest.fn(),
  memberFrozenOn: jest.fn(),
  openFreeze: jest.fn(),
}));
beforeEach(() => {
  (loadFreezes as jest.Mock).mockResolvedValue([]);
  (memberFrozenOn as jest.Mock).mockResolvedValue(false);
  (openFreeze as jest.Mock).mockResolvedValue(null);
});

// The discount store is tested in review-discounts; here only what the purchase asks of it
jest.mock('../review-discounts/discount.store', () => ({
  loadDiscount: jest.fn(),
  holdDiscountForPurchase: jest.fn(),
}));
beforeEach(() => {
  (loadDiscount as jest.Mock).mockReset().mockResolvedValue(null);
  (holdDiscountForPurchase as jest.Mock).mockReset().mockResolvedValue(undefined);
});

// Permanent / birthday discounts are tested in permanent-discounts; here none unless a test says so
jest.mock('../permanent-discounts/discount.store', () => ({
  discountKindNow: jest.fn(),
  permanentKindOf: jest.fn(),
  permanentDiscountNow: jest.fn(),
  loadBirthday: jest.fn(),
  holdBirthdayForPurchase: jest.fn(),
  useBirthdayAtReception: jest.fn(),
}));
beforeEach(() => {
  const store = jest.requireMock('../permanent-discounts/discount.store');
  store.discountKindNow.mockReset().mockResolvedValue(null);
  store.permanentKindOf.mockReset().mockResolvedValue(null);
  store.permanentDiscountNow.mockReset().mockResolvedValue(null);
  store.loadBirthday.mockReset().mockResolvedValue(null);
  store.holdBirthdayForPurchase.mockReset().mockResolvedValue(undefined);
  store.useBirthdayAtReception.mockReset().mockResolvedValue(undefined);
});

// Booking is tested in group-booking.spec; lockMember stays real and reads the next result
jest.mock('../booking/group-booking', () => ({
  ...jest.requireActual('../booking/group-booking'),
  tryBookGroup: jest.fn(),
}));
const mockTryBook = tryBookGroup as jest.Mock;
beforeEach(() => mockTryBook.mockReset());

// Every method on, the gym's account set; a test switches one off
const TRANSFER_ENV = {
  PAYMENT_METHODS: 'LIQPAY,CASH,TRANSFER',
  TRANSFER_RECIPIENT: 'ФОП Тренер',
  TRANSFER_IBAN: 'UA213223130000026007233566001',
  TRANSFER_TAX_ID: '1234567890',
};
const savedEnv = { ...process.env };
beforeEach(() => Object.assign(process.env, TRANSFER_ENV));
afterEach(() => {
  process.env = { ...savedEnv };
});

const NOW = DateTime.fromISO('2026-10-23T12:00:00', { zone: KY_ZONE });

// Drizzle chain mock: each awaited read takes the next result; inserts return `[{ id: 'purchase-1' }]`
function makeDb(results: unknown[][]) {
  const queue = [...results];
  const inserts: { table: unknown; values: unknown }[] = [];
  const sets: Record<string, unknown>[] = [];
  const updated: unknown[] = [];
  function link(result?: () => unknown): any {
    const chain: any = {
      then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
        Promise.resolve(result ? result() : (queue.shift() ?? [])).then(resolve, reject),
    };
    for (const m of ['from', 'where', 'orderBy', 'limit', 'innerJoin', 'leftJoin', 'for', 'returning']) {
      chain[m] = jest.fn(() => chain);
    }
    chain.set = jest.fn((v: Record<string, unknown>) => {
      sets.push(v);
      return chain;
    });
    return chain;
  }
  const db: any = {
    select: jest.fn(() => link()),
    update: jest.fn((table: unknown) => {
      updated.push(table);
      return link();
    }),
    insert: jest.fn((table: unknown) => {
      const chain = link(() => [{ id: 'purchase-1' }]);
      chain.values = jest.fn((values: unknown) => {
        inserts.push({ table, values });
        return chain;
      });
      return chain;
    }),
  };
  db.transaction = jest.fn((fn: (tx: unknown) => unknown) => fn(db));
  return { db, inserts, sets, updated };
}

const CARD = { id: 'price-card', section: 'club_card', title: 'Повний день', optionLabel: '1 місяць', amountUah: 1400 };
const PERSONAL = {
  id: 'price-p8',
  section: 'assigned',
  title: 'Персональне',
  optionLabel: '8 тренувань',
  amountUah: 3600,
};
const SPLIT = { id: 'price-s1', section: 'assigned', title: 'Спліт', optionLabel: '1 тренування', amountUah: 400 };
const GROUP = { id: 'price-g', section: 'group', title: 'Абонемент', optionLabel: '10 занять', amountUah: 2200 };
const MEMBER = [{ trainerId: 'trainer-1', displayName: 'Катя' }];
const GROUP_SLOT = [{ trainingType: 'group' }];

function makeService(db: any, opts: { card?: unknown; packages?: unknown[] } = {}) {
  const entitlements = {
    // A card with no state given is a month card running for a while: no new one yet
    cardsOf: jest
      .fn()
      .mockResolvedValue(
        opts.card ? [{ durationMonths: 1, state: 'active', validUntil: '2027-06-01', ...opts.card }] : [],
      ),
    packagesOf: jest.fn().mockResolvedValue(opts.packages ?? []),
  };
  const payments = { checkoutPurchase: jest.fn().mockResolvedValue({ data: 'd', signature: 's' }) };
  const notifications = { enqueueAndProcess: jest.fn().mockResolvedValue(undefined) };
  const svc = new PurchasesService(
    { db } as any,
    { now: () => NOW },
    entitlements as any,
    payments as any,
    notifications as any,
  );
  return { svc, entitlements, payments, notifications };
}

describe('Purchases — «Спеціальна пропозиція»', () => {
  const GIFT = {
    id: 'price-single',
    code: 'club_single',
    section: 'club_card',
    title: 'Разове відвідування',
    optionLabel: null,
    trainingCount: null,
  };
  const P1 = {
    id: 'price-p1',
    section: 'assigned',
    title: 'Персональне',
    optionLabel: '1 тренування',
    amountUah: 400,
    trainingType: 'personal',
    trainingCount: 1,
  };
  const OFFER_ROWS = [GIFT, { ...P1, code: 'personal_1' }, { ...PERSONAL, code: 'personal_8', trainingCount: 8 }];
  const offer = (over: Partial<CreatePurchaseDto> = {}) =>
    ({ priceItemIds: ['price-p1'], method: 'CASH', specialOffer: true, ...over }) as CreatePurchaseDto;

  it('a new client: the single training plus the gift gym visit for 0 ₴, no club card needed', async () => {
    // price items, offer items, new client (no card, no package), member lock, no pending, still new under the lock
    const { db, inserts } = makeDb([[P1], OFFER_ROWS, [], [], MEMBER, [], [], []]);
    const { svc, notifications } = makeService(db);
    await expect(svc.create('m1', offer())).resolves.toEqual({ purchaseId: 'purchase-1', transfer: null });
    expect(inserts[0]).toMatchObject({ table: purchases, values: { totalUah: 400 } });
    expect(inserts[1]).toEqual({
      table: purchaseItems,
      values: [
        expect.objectContaining({
          priceItemId: 'price-single',
          title: 'Разове відвідування',
          amountUah: 0,
          gift: true,
        }),
        expect.objectContaining({ priceItemId: 'price-p1', amountUah: 400, discountUah: 0, gift: false }),
      ],
    });
    expect(notifications.enqueueAndProcess).toHaveBeenCalledWith(
      'CASH_REQUESTED',
      'cash-requested:purchase-1',
      expect.objectContaining({ totalUah: 400 }),
    );
  });

  it('409 once the client had a club card or a package: the offer works once', async () => {
    const { db, inserts } = makeDb([[P1], OFFER_ROWS, [{ id: 'card' }]]);
    await expect(makeService(db).svc.create('m1', offer())).rejects.toThrow(
      'Special offer is for the first purchase only',
    );
    expect(inserts).toEqual([]);
  });

  it('409 when a card was added at the reception meanwhile (checked again under the member lock)', async () => {
    const { db, inserts } = makeDb([[P1], OFFER_ROWS, [], [], MEMBER, [], [{ id: 'card' }]]);
    await expect(makeService(db).svc.create('m1', offer())).rejects.toThrow(ConflictException);
    expect(inserts).toEqual([]);
  });

  it('400 for a package: the offer is for one training only', async () => {
    const { db } = makeDb([[{ ...PERSONAL, trainingCount: 8 }], OFFER_ROWS]);
    await expect(makeService(db).svc.create('m1', offer({ priceItemIds: ['price-p8'] }))).rejects.toThrow(
      BadRequestException,
    );
  });

  it('400 with the review discount', async () => {
    const { db } = makeDb([[P1], OFFER_ROWS]);
    await expect(makeService(db).svc.create('m1', offer({ applyDiscount: true }))).rejects.toThrow(
      'Discount does not apply here',
    );
  });
});

describe('Purchases — permanent and birthday discounts', () => {
  const MONTH = { ...CARD, durationMonths: 1 };
  const SINGLE = {
    id: 'price-single',
    section: 'club_card',
    title: 'Разове відвідування',
    optionLabel: null,
    amountUah: 250,
    durationMonths: 0,
  };
  const store = () => jest.requireMock('../permanent-discounts/discount.store');

  it('a mark takes 10% off a club card for a period, stacking with the review discount (15% of the price list)', async () => {
    store().discountKindNow.mockResolvedValue('ZSU');
    store().permanentKindOf.mockResolvedValue('ZSU');
    const { db, inserts } = makeDb([[MONTH], MEMBER, []]);
    await makeService(db).svc.create('m1', { priceItemIds: ['price-card'], method: 'CASH', applyDiscount: true });
    expect(inserts[0]).toMatchObject({ table: purchases, values: { totalUah: 1190 } });
    expect(inserts[1].values).toEqual([
      expect.objectContaining({
        amountUah: 1190,
        discountUah: 70,
        permanentDiscountUah: 140,
        permanentDiscountKind: 'ZSU',
      }),
    ]);
  });

  it('not on «Разове відвідування»', async () => {
    store().discountKindNow.mockResolvedValue('STUDENT');
    const { db, inserts } = makeDb([[SINGLE], MEMBER, []]);
    await makeService(db).svc.create('m1', { priceItemIds: ['price-single'], method: 'CASH' });
    expect(inserts[1].values).toEqual([expect.objectContaining({ amountUah: 250, permanentDiscountUah: 0 })]);
  });

  it('not on a trainer service bought with the card', async () => {
    store().discountKindNow.mockResolvedValue('PENSIONER');
    store().permanentKindOf.mockResolvedValue('PENSIONER');
    const { db, inserts } = makeDb([[MONTH, PERSONAL], MEMBER, []]);
    await makeService(db).svc.create('m1', { priceItemIds: ['price-card', 'price-p8'], method: 'CASH' });
    expect(inserts[1].values).toEqual([
      expect.objectContaining({ priceItemId: 'price-card', amountUah: 1260, permanentDiscountUah: 140 }),
      expect.objectContaining({ priceItemId: 'price-p8', amountUah: 3600, permanentDiscountUah: 0 }),
    ]);
  });

  it('the birthday discount is held by the purchase', async () => {
    store().discountKindNow.mockResolvedValue('BIRTHDAY');
    const { db } = makeDb([[MONTH], MEMBER, []]);
    await makeService(db).svc.create('m1', { priceItemIds: ['price-card'], method: 'TRANSFER' });
    expect(store().holdBirthdayForPurchase).toHaveBeenCalledWith(db, 'm1', 'purchase-1', '2026-10-23');
  });

  it('409 when the mark was taken off meanwhile (checked again under the member lock)', async () => {
    store().discountKindNow.mockResolvedValue('FAMILY');
    store().permanentKindOf.mockResolvedValue(null);
    const { db } = makeDb([[MONTH], MEMBER, []]);
    await expect(makeService(db).svc.create('m1', { priceItemIds: ['price-card'], method: 'CASH' })).rejects.toThrow(
      'The discount changed meanwhile',
    );
  });
});

describe('Purchases — create', () => {
  it('404 for an unknown price item', async () => {
    const { db } = makeDb([[PERSONAL]]);
    await expect(
      makeService(db).svc.create('m1', { priceItemIds: ['price-p8', 'price-x'], method: 'LIQPAY' }),
    ).rejects.toThrow(NotFoundException);
  });

  it('a club card alone can be bought', async () => {
    const { db, inserts } = makeDb([[CARD], MEMBER, []]);
    const { svc, payments } = makeService(db);
    await svc.create('m1', { priceItemIds: ['price-card'], method: 'LIQPAY' });
    expect(inserts.find((i) => i.table === purchaseItems)?.values).toEqual([
      expect.objectContaining({ priceItemId: 'price-card', amountUah: 1400 }),
    ]);
    expect(payments.checkoutPurchase).toHaveBeenCalledWith('purchase-1', 'm1');
  });

  it('409 for a club card while the member already has one (active or waiting)', async () => {
    const { db, inserts } = makeDb([[CARD]]);
    await expect(
      makeService(db, { card: { id: 'c', state: 'waiting' } }).svc.create('m1', {
        priceItemIds: ['price-card'],
        method: 'LIQPAY',
      }),
    ).rejects.toThrow(ConflictException);
    expect(inserts).toEqual([]);
  });

  it('409 for more personal trainings while a package has more than 2 left', async () => {
    const { db, inserts } = makeDb([[{ ...PERSONAL, trainingType: 'personal' }]]);
    const packages = [{ trainingType: 'personal', state: 'active', total: 8, left: 3 }];
    await expect(
      makeService(db, { card: { id: 'c' }, packages }).svc.create('m1', {
        priceItemIds: ['price-p8'],
        method: 'LIQPAY',
      }),
    ).rejects.toThrow(ConflictException);
    expect(inserts).toEqual([]);
  });

  it('a used-up, burned or expired package does not stop a new purchase; another type does not either', async () => {
    const { db } = makeDb([[{ ...PERSONAL, trainingType: 'personal' }], MEMBER, []]);
    const packages = [
      { trainingType: 'personal', state: 'used', left: 0 },
      { trainingType: 'personal', state: 'burned', left: 3 },
      { trainingType: 'split', state: 'active', left: 4 },
    ];
    await expect(
      makeService(db, { card: { id: 'c' }, packages }).svc.create('m1', {
        priceItemIds: ['price-p8'],
        method: 'LIQPAY',
      }),
    ).resolves.toEqual(expect.objectContaining({ purchaseId: 'purchase-1' }));
  });

  it('buying ahead: a package with 2 left, or singles not used yet, let the next one be bought', async () => {
    for (const packages of [
      [{ trainingType: 'personal', state: 'active', total: 8, left: 2 }],
      [
        { trainingType: 'personal', state: 'waiting', total: 1, left: 1 },
        { trainingType: 'personal', state: 'waiting', total: 1, left: 1 },
      ],
    ]) {
      const { db } = makeDb([[{ ...PERSONAL, trainingType: 'personal' }], MEMBER, []]);
      await expect(
        makeService(db, { card: { id: 'c' }, packages }).svc.create('m1', {
          priceItemIds: ['price-p8'],
          method: 'LIQPAY',
        }),
      ).resolves.toEqual(expect.objectContaining({ purchaseId: 'purchase-1' }));
    }
  });

  it('a club card ahead: from 2 days before the running one ends; «Разове відвідування» any time', async () => {
    const running = { id: 'c', state: 'active', validUntil: '2026-10-25' };
    const { db } = makeDb([[CARD], MEMBER, []]);
    await expect(
      makeService(db, { card: running }).svc.create('m1', { priceItemIds: ['price-card'], method: 'LIQPAY' }),
    ).resolves.toEqual(expect.objectContaining({ purchaseId: 'purchase-1' }));
    const dayPass = { id: 'd', state: 'waiting', durationMonths: 0, validUntil: null };
    const b = makeDb([[CARD], MEMBER, []]);
    await expect(
      makeService(b.db, { card: dayPass }).svc.create('m1', { priceItemIds: ['price-card'], method: 'LIQPAY' }),
    ).resolves.toEqual(expect.objectContaining({ purchaseId: 'purchase-1' }));
  });

  it('409 for a group pass while a group package bought ahead is waiting', async () => {
    const { db } = makeDb([[{ ...GROUP, trainingType: 'group' }]]);
    const packages = [{ trainingType: 'group', state: 'waiting', total: 10, left: 10 }];
    await expect(
      makeService(db, { packages }).svc.create('m1', { priceItemIds: ['price-g'], method: 'LIQPAY' }),
    ).rejects.toThrow(ConflictException);
  });

  it('a group pass is bought alone: with a card or a trainer service → 400', async () => {
    const a = makeDb([[GROUP, CARD]]);
    await expect(
      makeService(a.db).svc.create('m1', { priceItemIds: ['price-g', 'price-card'], method: 'LIQPAY' }),
    ).rejects.toThrow(BadRequestException);
    const b = makeDb([[GROUP, PERSONAL]]);
    await expect(
      makeService(b.db, { card: { id: 'c' } }).svc.create('m1', {
        priceItemIds: ['price-g', 'price-p8'],
        method: 'LIQPAY',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('a slot goes only with a group pass → 400 otherwise', async () => {
    const { db } = makeDb([[CARD]]);
    await expect(
      makeService(db).svc.create('m1', { priceItemIds: ['price-card'], method: 'LIQPAY', slotId: 'slot-1' }),
    ).rejects.toThrow(BadRequestException);
  });

  // Checked before any write: an unknown slot id would fail the insert on the foreign key (500)
  it('a slot that does not exist → 404, nothing bought', async () => {
    const { db, inserts } = makeDb([[GROUP], []]);
    await expect(
      makeService(db).svc.create('m1', { priceItemIds: ['price-g'], method: 'LIQPAY', slotId: 'slot-x' }),
    ).rejects.toThrow(NotFoundException);
    expect(inserts).toHaveLength(0);
  });

  it('a slot that is not a group training → 404', async () => {
    const { db, inserts } = makeDb([[GROUP], [{ trainingType: 'personal' }]]);
    await expect(
      makeService(db).svc.create('m1', { priceItemIds: ['price-g'], method: 'LIQPAY', slotId: 'slot-p' }),
    ).rejects.toThrow(NotFoundException);
    expect(inserts).toHaveLength(0);
  });

  it('LiqPay group pass from «Записатися»: remembers the slot, books nothing yet', async () => {
    const { db, inserts } = makeDb([[GROUP], GROUP_SLOT, MEMBER, []]);
    await makeService(db).svc.create('m1', { priceItemIds: ['price-g'], method: 'LIQPAY', slotId: 'slot-1' });
    expect(inserts.find((i) => i.table === purchases)?.values).toMatchObject({ slotId: 'slot-1', method: 'LIQPAY' });
    expect(mockTryBook).not.toHaveBeenCalled();
  });

  it('cash for a group pass books the slot at once and remembers the booking', async () => {
    mockTryBook.mockResolvedValueOnce({ ok: true, bookingId: 'b1' });
    const { db, sets } = makeDb([[GROUP], GROUP_SLOT, MEMBER, []]);
    const { svc, notifications } = makeService(db);
    await svc.create('m1', { priceItemIds: ['price-g'], method: 'CASH', slotId: 'slot-1' });
    expect(mockTryBook).toHaveBeenCalledWith(db, NOW, 'm1', 'slot-1');
    expect(sets).toContainEqual({ bookingId: 'b1' });
    expect(notifications.enqueueAndProcess).toHaveBeenCalledWith(
      'CASH_REQUESTED',
      expect.any(String),
      expect.anything(),
    );
  });

  it('cash for a group pass on a full slot: 409 and the purchase is rolled back (the error leaves the transaction)', async () => {
    mockTryBook.mockResolvedValueOnce({ ok: false, reason: 'FULL' });
    const { db } = makeDb([[GROUP], GROUP_SLOT, MEMBER, []]);
    const { svc, notifications } = makeService(db);
    await expect(svc.create('m1', { priceItemIds: ['price-g'], method: 'CASH', slotId: 'slot-1' })).rejects.toThrow(
      'Slot is full',
    );
    expect(notifications.enqueueAndProcess).not.toHaveBeenCalled();
  });

  it('400 for two trainer services', async () => {
    const { db } = makeDb([[PERSONAL, SPLIT]]);
    await expect(
      makeService(db, { card: { id: 'c' } }).svc.create('m1', {
        priceItemIds: ['price-p8', 'price-s1'],
        method: 'LIQPAY',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('400 Club card required when the member has no valid card and did not add one', async () => {
    const { db } = makeDb([[PERSONAL]]);
    await expect(makeService(db).svc.create('m1', { priceItemIds: ['price-p8'], method: 'LIQPAY' })).rejects.toThrow(
      'Club card required',
    );
  });

  it('409 while another purchase awaits payment', async () => {
    const { db } = makeDb([[CARD, PERSONAL], MEMBER, [{ id: 'old' }]]);
    await expect(
      makeService(db).svc.create('m1', { priceItemIds: ['price-card', 'price-p8'], method: 'LIQPAY' }),
    ).rejects.toThrow(ConflictException);
  });

  it('cash for a trainer service without a trainer: allowed, the first trainer is told', async () => {
    const { db, inserts } = makeDb([
      [CARD, PERSONAL],
      [{ trainerId: null, displayName: 'Катя' }],
      [],
      [{ id: 'trainer-first' }],
    ]);
    const { svc, notifications } = makeService(db);
    await expect(svc.create('m1', { priceItemIds: ['price-card', 'price-p8'], method: 'CASH' })).resolves.toEqual({
      purchaseId: 'purchase-1',
      transfer: null,
    });
    expect(inserts[0]).toMatchObject({ table: purchases, values: { trainerId: null, method: 'CASH' } });
    expect(notifications.enqueueAndProcess).toHaveBeenCalledWith('CASH_REQUESTED', 'cash-requested:purchase-1', {
      trainerId: 'trainer-first',
      displayName: 'Катя',
      totalUah: 5000,
      method: 'CASH',
    });
  });

  it('cash for a club card alone without a trainer: allowed, the first trainer is told', async () => {
    const { db, inserts } = makeDb([[CARD], [{ trainerId: null, displayName: 'Катя' }], [], [{ id: 'trainer-first' }]]);
    const { svc, notifications } = makeService(db);
    await expect(svc.create('m1', { priceItemIds: ['price-card'], method: 'CASH' })).resolves.toEqual({
      purchaseId: 'purchase-1',
      transfer: null,
    });
    expect(inserts[0]).toMatchObject({ table: purchases, values: { trainerId: null, method: 'CASH' } });
    expect(notifications.enqueueAndProcess).toHaveBeenCalledWith(
      'CASH_REQUESTED',
      'cash-requested:purchase-1',
      expect.objectContaining({ trainerId: 'trainer-first', method: 'CASH' }),
    );
  });

  it('copies the price list amounts into the purchase and starts a LiqPay checkout', async () => {
    const { db, inserts } = makeDb([[CARD, PERSONAL], MEMBER, []]);
    const { svc, payments } = makeService(db);
    await expect(svc.create('m1', { priceItemIds: ['price-card', 'price-p8'], method: 'LIQPAY' })).resolves.toEqual({
      purchaseId: 'purchase-1',
      checkout: { data: 'd', signature: 's' },
    });
    expect(inserts[0]).toEqual({
      table: purchases,
      values: {
        memberId: 'm1',
        trainerId: 'trainer-1',
        method: 'LIQPAY',
        status: 'PENDING',
        totalUah: 5000,
        slotId: null,
      },
    });
    expect(inserts[1]).toEqual({
      table: purchaseItems,
      values: [
        {
          purchaseId: 'purchase-1',
          priceItemId: 'price-card',
          title: 'Повний день',
          optionLabel: '1 місяць',
          amountUah: 1400,
          discountUah: 0,
          permanentDiscountUah: 0,
          permanentDiscountKind: null,
          gift: false,
        },
        {
          purchaseId: 'purchase-1',
          priceItemId: 'price-p8',
          title: 'Персональне',
          optionLabel: '8 тренувань',
          amountUah: 3600,
          discountUah: 0,
          permanentDiscountUah: 0,
          permanentDiscountKind: null,
          gift: false,
        },
      ],
    });
    expect(payments.checkoutPurchase).toHaveBeenCalledWith('purchase-1', 'm1');
  });

  it('with a valid card the service alone is enough', async () => {
    const { db } = makeDb([[SPLIT], MEMBER, []]);
    await expect(
      makeService(db, { card: { id: 'c', label: 'Денний', validUntil: '2026-11-01' } }).svc.create('m1', {
        priceItemIds: ['price-s1'],
        method: 'LIQPAY',
      }),
    ).resolves.toHaveProperty('purchaseId', 'purchase-1');
  });

  it('cash: tells the trainer, no LiqPay', async () => {
    const { db } = makeDb([[CARD, PERSONAL], MEMBER, []]);
    const { svc, payments, notifications } = makeService(db);
    await expect(svc.create('m1', { priceItemIds: ['price-card', 'price-p8'], method: 'CASH' })).resolves.toEqual({
      purchaseId: 'purchase-1',
      transfer: null,
    });
    expect(payments.checkoutPurchase).not.toHaveBeenCalled();
    expect(notifications.enqueueAndProcess).toHaveBeenCalledWith('CASH_REQUESTED', 'cash-requested:purchase-1', {
      trainerId: 'trainer-1',
      displayName: 'Катя',
      totalUah: 5000,
      method: 'CASH',
    });
  });

  it('transfer: any item without a trainer, the first trainer is told, the member gets the details', async () => {
    const { db, inserts } = makeDb([
      [CARD, PERSONAL],
      [{ trainerId: null, displayName: 'Катя' }],
      [],
      [{ id: 'trainer-first' }],
    ]);
    const { svc, payments, notifications } = makeService(db);
    const result = await svc.create('m1', { priceItemIds: ['price-card', 'price-p8'], method: 'TRANSFER' });
    expect(inserts[0]).toMatchObject({ table: purchases, values: { trainerId: null, method: 'TRANSFER' } });
    expect(payments.checkoutPurchase).not.toHaveBeenCalled();
    expect(notifications.enqueueAndProcess).toHaveBeenCalledWith('CASH_REQUESTED', 'cash-requested:purchase-1', {
      trainerId: 'trainer-first',
      displayName: 'Катя',
      totalUah: 5000,
      method: 'TRANSFER',
    });
    expect(result.transfer).toEqual({
      recipient: 'ФОП Тренер',
      iban: 'UA213223130000026007233566001',
      taxId: '1234567890',
      amountUah: 5000,
      code: 'MG-PURCHASE',
      purpose: 'Оплата послуг, MG-PURCHASE',
      bankLinks: {
        privat24: expect.stringMatching(/^https:\/\/www\.privat24\.ua\/rd\/send_qr\/nbu\/[A-Za-z0-9_-]+$/),
        monobank: expect.stringMatching(/^https:\/\/mbnk\.app\/qr\/[A-Za-z0-9_-]+$/),
      },
    });
  });

  it('transfer for a group pass books the slot at once, like cash', async () => {
    mockTryBook.mockResolvedValueOnce({ ok: true, bookingId: 'b1' });
    const { db, sets } = makeDb([[GROUP], GROUP_SLOT, MEMBER, []]);
    await makeService(db).svc.create('m1', { priceItemIds: ['price-g'], method: 'TRANSFER', slotId: 'slot-1' });
    expect(mockTryBook).toHaveBeenCalledWith(db, NOW, 'm1', 'slot-1');
    expect(sets).toContainEqual({ bookingId: 'b1' });
  });

  it.each([
    ['LIQPAY', { PAYMENT_METHODS: 'CASH,TRANSFER' }],
    ['CASH', { PAYMENT_METHODS: 'LIQPAY' }],
    ['TRANSFER', { PAYMENT_METHODS: 'LIQPAY,CASH' }],
    ['TRANSFER', { TRANSFER_IBAN: '' }],
  ] as const)('%s switched off (%j): 400 PAYMENT_METHOD_OFF, nothing read or created', async (method, env) => {
    Object.assign(process.env, env);
    const { db, inserts } = makeDb([[CARD], MEMBER, []]);
    const err = await makeService(db)
      .svc.create('m1', { priceItemIds: ['price-card'], method })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getResponse()).toMatchObject({ code: 'PAYMENT_METHOD_OFF' });
    expect(db.select).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
  });
});

describe('Purchases — review discount', () => {
  it('cash: 5% off the club card only, items and total carry it, the discount is held', async () => {
    const { db, inserts } = makeDb([[CARD, PERSONAL], MEMBER, []]);
    const { svc, notifications } = makeService(db);
    await svc.create('m1', { priceItemIds: ['price-card', 'price-p8'], method: 'CASH', applyDiscount: true });
    expect(inserts[0]).toMatchObject({ table: purchases, values: { totalUah: 4930 } });
    expect(inserts[1].values).toEqual([
      expect.objectContaining({ priceItemId: 'price-card', amountUah: 1330, discountUah: 70 }),
      expect.objectContaining({ priceItemId: 'price-p8', amountUah: 3600, discountUah: 0 }),
    ]);
    expect(holdDiscountForPurchase).toHaveBeenCalledWith(expect.anything(), 'm1', 'purchase-1', '2026-10-23');
    expect(notifications.enqueueAndProcess).toHaveBeenCalledWith(
      'CASH_REQUESTED',
      'cash-requested:purchase-1',
      expect.objectContaining({ totalUah: 4930 }),
    );
  });

  it('transfer: the details carry the discounted amount', async () => {
    const { db } = makeDb([[GROUP], MEMBER, []]);
    const res = await makeService(db).svc.create('m1', {
      priceItemIds: ['price-g'],
      method: 'TRANSFER',
      applyDiscount: true,
    });
    expect(res.transfer?.amountUah).toBe(2090);
  });

  it('LiqPay with the discount: 400 before anything is read', async () => {
    const { db } = makeDb([]);
    await expect(
      makeService(db).svc.create('m1', { priceItemIds: ['price-card'], method: 'LIQPAY', applyDiscount: true }),
    ).rejects.toMatchObject({ response: { code: 'DISCOUNT_NOT_APPLICABLE' } });
    expect(db.select).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('only a trainer service with the discount: 400, nothing bought', async () => {
    const { db, inserts } = makeDb([[PERSONAL], [{ id: 'card' }], MEMBER, []]);
    await expect(
      makeService(db, { card: { id: 'card' } }).svc.create('m1', {
        priceItemIds: ['price-p8'],
        method: 'CASH',
        applyDiscount: true,
      }),
    ).rejects.toMatchObject({ response: { code: 'DISCOUNT_NOT_APPLICABLE' } });
    expect(inserts).toEqual([]);
  });

  it('another purchase waits for payment: 409 before the discount is touched', async () => {
    const { db } = makeDb([[CARD], MEMBER, [{ id: 'old' }]]);
    await expect(
      makeService(db).svc.create('m1', { priceItemIds: ['price-card'], method: 'CASH', applyDiscount: true }),
    ).rejects.toThrow(ConflictException);
    expect(holdDiscountForPurchase).not.toHaveBeenCalled();
  });

  it('a discount held or used elsewhere fails the purchase', async () => {
    (holdDiscountForPurchase as jest.Mock).mockRejectedValue(new ConflictException('x'));
    const { db } = makeDb([[CARD], MEMBER, []]);
    await expect(
      makeService(db).svc.create('m1', { priceItemIds: ['price-card'], method: 'CASH', applyDiscount: true }),
    ).rejects.toThrow(ConflictException);
  });

  it('without applyDiscount the amounts are as before and the discount is not touched', async () => {
    const { db, inserts } = makeDb([[CARD], MEMBER, []]);
    await makeService(db).svc.create('m1', { priceItemIds: ['price-card'], method: 'CASH' });
    expect(inserts[1].values).toEqual([expect.objectContaining({ amountUah: 1400, discountUah: 0 })]);
    expect(holdDiscountForPurchase).not.toHaveBeenCalled();
  });

  it('GET /purchases carries the member discount', async () => {
    (loadDiscount as jest.Mock).mockResolvedValue({ code: 'MG5ABCD', state: 'free' });
    const { db } = makeDb([[], MEMBER, [], []]);
    const result = await makeService(db).svc.getForMember('m1');
    expect(result.reviewDiscount).toMatchObject({ code: 'MG5ABCD' });
    expect(result.reviewDiscountPercent).toBe(5);
  });
});

describe('Purchases — what the member sees', () => {
  // Reads: the catalog, the member, the pending purchase, the latest card
  it('a card never activated in time is shown as burned, not just missing', async () => {
    const { db } = makeDb([
      [],
      MEMBER,
      [],
      [{ label: 'Денний · 1 місяць', activateBy: '2026-10-22', validFrom: null, validUntil: null }],
    ]);
    const result = await makeService(db).svc.getForMember('m1');
    expect(result.cards).toEqual([]);
    expect(result.lastCard).toEqual({
      label: 'Денний · 1 місяць',
      state: 'burned',
      activateBy: '2026-10-22',
      validUntil: null,
    });
  });
});

describe('Purchases — payment methods the member sees', () => {
  // Reads: the catalog, the member, the pending purchase, the latest card, then the pending purchase's view
  const pendingTransfer = () =>
    makeDb([
      [],
      MEMBER,
      [{ id: 'p1' }],
      [],
      [{ id: 'p1', method: 'TRANSFER', status: 'PENDING', totalUah: 2200, createdAt: new Date() }],
      [],
    ]);

  it('says which methods are on; a pending transfer carries the details', async () => {
    const result = await makeService(pendingTransfer().db).svc.getForMember('m1');
    expect(result.methods).toEqual({ liqpay: true, cash: true, transfer: true });
    expect(result.pending?.transfer).toMatchObject({
      amountUah: 2200,
      code: 'MG-P1',
      iban: TRANSFER_ENV.TRANSFER_IBAN,
    });
  });

  it('transfers switched off: no new ones, but a pending one keeps its details (the trainer still confirms it)', async () => {
    process.env.PAYMENT_METHODS = 'CASH';
    const result = await makeService(pendingTransfer().db).svc.getForMember('m1');
    expect(result.methods).toEqual({ liqpay: false, cash: true, transfer: false });
    expect(result.pending?.transfer).toMatchObject({ code: 'MG-P1' });
  });
});

describe('Purchases — views', () => {
  it('each line says its price list section, so a club card line can be labelled «Клубна карта»', async () => {
    const created = new Date('2026-10-23T09:00:00Z');
    const { db } = makeDb([
      [{ id: 'p1', method: 'CASH', status: 'PENDING', totalUah: 1600, createdAt: created }],
      [
        { purchaseId: 'p1', section: 'club_card', title: 'Денний', optionLabel: '1 місяць', amountUah: 1200 },
        { purchaseId: 'p1', section: 'assigned', title: 'Спліт', optionLabel: '1 тренування', amountUah: 400 },
      ],
    ]);
    const [view] = await purchaseViews(db, ['p1']);
    expect(view.lines.map((l) => l.section)).toEqual(['club_card', 'assigned']);
  });
});

describe('Purchases — cancel', () => {
  it('cancels own pending purchase and its open LiqPay attempts', async () => {
    const { db, sets } = makeDb([[], [{ id: 'purchase-1' }]]);
    await makeService(db).svc.cancel('m1', 'purchase-1');
    expect(sets).toContainEqual(expect.objectContaining({ status: 'CANCELLED', decidedAt: NOW.toJSDate() }));
    expect(sets).toContainEqual(expect.objectContaining({ status: 'REPLACED', updatedAt: NOW.toJSDate() }));
  });

  // Same lock order as the LiqPay paths (payment, then purchase): no deadlock with a callback
  it('touches the payments before the purchase', async () => {
    const { db, updated } = makeDb([[], [{ id: 'purchase-1' }]]);
    await makeService(db).svc.cancel('m1', 'purchase-1');
    expect(updated).toEqual([payments, purchases]);
  });

  it("404 for someone else's purchase", async () => {
    const { db } = makeDb([[], [], []]);
    await expect(makeService(db).svc.cancel('m2', 'purchase-1')).rejects.toThrow(NotFoundException);
  });

  it('409 when it was already paid or decided', async () => {
    const { db } = makeDb([[], [], [{ status: 'PAID' }]]);
    await expect(makeService(db).svc.cancel('m1', 'purchase-1')).rejects.toThrow(ConflictException);
  });
});

describe('Purchases — request shape', () => {
  it.each([
    [{ priceItemIds: [], method: 'CASH' }],
    [{ priceItemIds: ['not-a-uuid'], method: 'CASH' }],
    [{ priceItemIds: ['5f0c3a52-0b7e-4a3c-9a4e-1f2b3c4d5e6f'], method: 'CARD' }],
  ])('rejects %j', async (body) => {
    expect((await validate(plainToInstance(CreatePurchaseDto, body))).length).toBeGreaterThan(0);
  });

  it('purchase endpoints are member-only (MemberGuard on the controller)', () => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, PurchasesController) as unknown[];
    expect(guards).toContain(MemberGuard);
  });
});
