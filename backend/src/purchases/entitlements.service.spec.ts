import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { DateTime } from 'luxon';
import { EntitlementsService } from './entitlements.service';
import { clubCards, freezeItems, packages, packageSpends, purchases } from '../database/schema';
import { KY_ZONE } from '../schedule/training-types';
import { tryBookGroup } from '../booking/group-booking';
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

jest.mock('../booking/group-booking', () => ({ tryBookGroup: jest.fn() }));
const mockTryBook = tryBookGroup as jest.Mock;
beforeEach(() => mockTryBook.mockReset());

const NOW = DateTime.fromISO('2026-10-23T12:00:00', { zone: KY_ZONE });

// Drizzle chain mock: each awaited query takes the next result; inserts and deletes are recorded
function makeDb(results: unknown[][]) {
  const queue = [...results];
  const inserts: { table: unknown; values: unknown }[] = [];
  const deletes: unknown[] = [];
  const updates: { table: unknown; set: unknown }[] = [];
  let selects = 0;
  function link(onValues?: (v: unknown) => void): any {
    const chain: any = {
      then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
        Promise.resolve(queue.shift() ?? []).then(resolve, reject),
    };
    for (const m of [
      'from',
      'where',
      'orderBy',
      'limit',
      'innerJoin',
      'leftJoin',
      'for',
      'groupBy',
      'onConflictDoNothing',
      'returning',
    ]) {
      chain[m] = jest.fn(() => chain);
    }
    chain.values = jest.fn((v: unknown) => {
      onValues?.(v);
      return chain;
    });
    return chain;
  }
  const db: any = {
    select: jest.fn(() => {
      selects++;
      return link();
    }),
    insert: jest.fn((table: unknown) => link((values) => inserts.push({ table, values }))),
    delete: jest.fn((table: unknown) => {
      deletes.push(table);
      return link();
    }),
    update: jest.fn((table: unknown) => {
      const chain = link();
      chain.set = jest.fn((set: unknown) => {
        updates.push({ table, set });
        return chain;
      });
      return chain;
    }),
  };
  return { db, inserts, deletes, updates, selects: () => selects };
}

function makeService(db: any) {
  return new EntitlementsService({ db } as any, { now: () => NOW });
}

const line = (over: Record<string, unknown>) => ({
  id: 'line-1',
  memberId: 'm1',
  title: 'Повний день',
  optionLabel: '3 місяці',
  section: 'club_card',
  durationMonths: 3,
  trainingType: null,
  trainingCount: null,
  ...over,
});

const BOUGHT = new Date('2026-10-23T09:00:00Z');

describe('Entitlements — buying', () => {
  it('a paid club card waits for activation: no dates, 3 months from the purchase day to activate it', async () => {
    const { db, inserts } = makeDb([[line({ createdAt: BOUGHT })]]);
    await makeService(db).activate(db, 'p1');
    expect(inserts).toEqual([
      {
        table: clubCards,
        values: {
          memberId: 'm1',
          purchaseItemId: 'line-1',
          label: 'Повний день · 3 місяці',
          validFrom: null,
          validUntil: null,
          durationMonths: 3,
          activateBy: '2027-01-23',
        },
      },
    ]);
  });

  it('a trainer service becomes a package that is not activated yet', async () => {
    const { db, inserts } = makeDb([
      [
        line({
          id: 'line-2',
          title: 'Персональне',
          optionLabel: '8 тренувань',
          section: 'assigned',
          durationMonths: 1,
          trainingType: 'personal',
          trainingCount: 8,
          createdAt: BOUGHT,
        }),
      ],
    ]);
    await makeService(db).activate(db, 'p1');
    expect(inserts).toEqual([
      {
        table: packages,
        values: {
          memberId: 'm1',
          purchaseItemId: 'line-2',
          trainingType: 'personal',
          total: 8,
          durationMonths: 1,
          purchasedOn: '2026-10-23',
          activateBy: '2027-01-23',
        },
      },
    ]);
  });

  it('a group pass is a package of type group', async () => {
    const { db, inserts } = makeDb([
      [
        line({
          section: 'group',
          title: 'Абонемент',
          optionLabel: '10 занять',
          durationMonths: 1,
          trainingType: 'group',
          trainingCount: 10,
          createdAt: BOUGHT,
        }),
      ],
    ]);
    await makeService(db).activate(db, 'p1');
    expect(inserts[0]).toMatchObject({
      table: packages,
      values: { trainingType: 'group', total: 10, purchasedOn: '2026-10-23', activateBy: '2027-01-23' },
    });
  });
});

describe('Entitlements — group pass bought from «Записатися»', () => {
  const groupLine = line({
    section: 'group',
    title: 'Разове відвідування',
    optionLabel: null,
    durationMonths: 1,
    trainingType: 'group',
    trainingCount: 1,
    createdAt: BOUGHT,
  });

  // Reads: lines, the package insert (mock writes take a result too), the purchase
  it('once paid, books the remembered slot and keeps the booking on the purchase', async () => {
    mockTryBook.mockResolvedValueOnce({ ok: true, bookingId: 'b1' });
    const { db, updates } = makeDb([[groupLine], [], [{ memberId: 'm1', slotId: 'slot-1', bookingId: null }]]);
    const svc = makeService(db);
    const spend = jest.spyOn(svc, 'syncSpend').mockResolvedValue(undefined);
    await svc.activate(db, 'p1');
    expect(mockTryBook).toHaveBeenCalledWith(db, NOW, 'm1', 'slot-1');
    expect(updates).toEqual([{ table: purchases, set: { bookingId: 'b1' } }]);
    expect(spend).toHaveBeenCalledWith(db, 'b1');
  });

  it('cannot book any more (window closed, slot full): the pass stays, nothing throws', async () => {
    mockTryBook.mockResolvedValueOnce({ ok: false, reason: 'WINDOW' });
    const { db, inserts, updates } = makeDb([[groupLine], [], [{ memberId: 'm1', slotId: 'slot-1', bookingId: null }]]);
    const svc = makeService(db);
    const spend = jest.spyOn(svc, 'syncSpend').mockResolvedValue(undefined);
    await expect(svc.activate(db, 'p1')).resolves.toBeUndefined();
    expect(inserts).toHaveLength(1);
    expect(updates).toEqual([]);
    expect(spend).not.toHaveBeenCalled();
  });

  it('cash confirmed after the mark: the training is spent from this pass right away', async () => {
    const { db } = makeDb([[groupLine], [], [{ memberId: 'm1', slotId: 'slot-1', bookingId: 'b1' }]]);
    const svc = makeService(db);
    const spend = jest.spyOn(svc, 'syncSpend').mockResolvedValue(undefined);
    await svc.activate(db, 'p1');
    expect(mockTryBook).not.toHaveBeenCalled();
    expect(spend).toHaveBeenCalledWith(db, 'b1');
  });
});

describe('Entitlements — spends', () => {
  const booking = (over: Record<string, unknown>) => ({
    memberId: 'm1',
    trainingType: 'personal',
    localDate: '2026-10-25',
    marked: 'b1',
    spentFrom: null,
    ...over,
  });
  const pack = (over: Record<string, unknown>) => ({
    id: 'p',
    total: 8,
    durationMonths: 1,
    purchasedOn: '2026-10-23',
    activateBy: '2026-11-23',
    activatedOn: null,
    validUntil: null,
    forBooking: false,
    ...over,
  });

  // Reads: booking, locked packages (no count: stale snapshot), then spends counted in a fresh statement
  it('a mark spends from the oldest usable package that has trainings left', async () => {
    const { db, inserts } = makeDb([
      [booking({})],
      [pack({ id: 'old', total: 1, activatedOn: '2026-10-23', validUntil: '2026-11-23' }), pack({ id: 'new' })],
      [{ packageId: 'old', used: 1 }],
    ]);
    await makeService(db).syncSpend(db, 'b1');
    expect(inserts).toEqual([{ table: packageSpends, values: { bookingId: 'b1', packageId: 'new' } }]);
  });

  it('the first mark activates the package from the training date', async () => {
    const { db, updates } = makeDb([[booking({})], [pack({})], []]);
    await makeService(db).syncSpend(db, 'b1');
    expect(updates).toEqual([{ table: packages, set: { activatedOn: '2026-10-25', validUntil: '2026-11-25' } }]);
  });

  it('✓ on a personal / split training starts the club card next in the queue that day (a gift one too)', async () => {
    // Reads: booking, no card running that day, the next one; the card update takes a result of its own
    const { db, updates } = makeDb([
      [booking({ presence: 'PRESENT' })],
      [],
      [{ id: 'c1', durationMonths: 1 }],
      [],
      [pack({})],
      [],
    ]);
    await makeService(db).syncSpend(db, 'b1');
    expect(updates[0]).toMatchObject({ table: clubCards, set: { validFrom: '2026-10-25' } });
    expect(updates[1]).toEqual({ table: packages, set: { activatedOn: '2026-10-25', validUntil: '2026-11-25' } });
  });

  it('✓ while a club card is running that day: the next one keeps waiting its turn', async () => {
    const { db, updates } = makeDb([[booking({ presence: 'PRESENT' })], [{ id: 'running' }], [pack({})], []]);
    await makeService(db).syncSpend(db, 'b1');
    expect(updates.some((u) => u.table === clubCards)).toBe(false);
  });

  it('✗ on a single personal / split training burns the «Разове відвідування» next in the queue', async () => {
    // Reads: booking, packages, spends, the spend insert, no card running, the next card
    const { db, updates } = makeDb([
      [booking({ presence: 'ABSENT' })],
      [pack({ total: 1, purchaseId: 'pu1' })],
      [],
      [],
      [],
      [{ id: 'd1', durationMonths: 0 }],
    ]);
    await makeService(db).syncSpend(db, 'b1');
    const card = updates.find((u) => u.table === clubCards);
    expect(card).toEqual({ table: clubCards, set: { forfeitedOn: '2026-10-25' } });
  });

  it('✗ on a single training while a month card is next in the queue: nothing burns', async () => {
    const { db, updates } = makeDb([
      [booking({ presence: 'ABSENT' })],
      [pack({ total: 1, purchaseId: 'pu1' })],
      [],
      [],
      [],
      [{ id: 'c1', durationMonths: 1 }],
    ]);
    await makeService(db).syncSpend(db, 'b1');
    expect(updates.some((u) => u.table === clubCards)).toBe(false);
  });

  it('✗ on the last training of a package brought over by an invite: the day pass stays', async () => {
    const { db, updates } = makeDb([[booking({ presence: 'ABSENT' })], [pack({ total: 1, purchaseId: null })], []]);
    await makeService(db).syncSpend(db, 'b1');
    expect(updates.some((u) => u.table === clubCards)).toBe(false);
  });

  it('✗ from a package or a group training: the club card keeps waiting', async () => {
    for (const over of [{ presence: 'ABSENT' }, { presence: 'PRESENT', trainingType: 'group' }]) {
      const { db, updates } = makeDb([[booking(over)], [pack({})], []]);
      await makeService(db).syncSpend(db, 'b1');
      expect(updates.some((u) => u.table === clubCards)).toBe(false);
    }
  });

  it('nothing is spent on a frozen day', async () => {
    (loadFreezes as jest.Mock).mockResolvedValue([
      { id: 'f1', status: 'ACTIVE', startedOn: '2026-10-20', endsOn: '2026-11-19' },
    ]);
    const { db, inserts, updates } = makeDb([[booking({})], [pack({})], []]);
    await makeService(db).syncSpend(db, 'b1');
    expect(inserts).toEqual([]);
    expect(updates).toEqual([]);
  });

  // Mark edited on a training before the freeze: validity also skips the frozen days
  it('activated from a date before a freeze: the month also skips the frozen days', async () => {
    (loadFreezes as jest.Mock).mockResolvedValue([
      { id: 'f1', status: 'ACTIVE', startedOn: '2026-10-26', endsOn: '2026-11-25' },
    ]);
    const { db, inserts, updates } = makeDb([[booking({})], [pack({})], []]);
    await makeService(db).syncSpend(db, 'b1');
    expect(inserts).toContainEqual({
      table: freezeItems,
      values: { freezeId: 'f1', packageId: 'p', field: 'valid_until' },
    });
    expect(updates).toEqual([{ table: packages, set: { activatedOn: '2026-10-25', validUntil: '2026-12-25' } }]);
  });

  it('a package already activated is not activated again', async () => {
    const { db, inserts, updates } = makeDb([
      [booking({})],
      [pack({ activatedOn: '2026-10-24', validUntil: '2026-11-24' })],
      [{ packageId: 'p', used: 1 }],
    ]);
    await makeService(db).syncSpend(db, 'b1');
    expect(inserts).toHaveLength(1);
    expect(updates).toEqual([]);
  });

  it('a training dated before the purchase is not paid by that package', async () => {
    const { db, inserts } = makeDb([[booking({ localDate: '2026-10-20' })], [pack({})], []]);
    await makeService(db).syncSpend(db, 'b1');
    expect(inserts).toEqual([]);
  });

  it('a burned package pays nothing', async () => {
    const { db, inserts } = makeDb([[booking({ localDate: '2026-11-24' })], [pack({})], []]);
    await makeService(db).syncSpend(db, 'b1');
    expect(inserts).toEqual([]);
  });

  it('an expired package pays nothing', async () => {
    const { db, inserts } = makeDb([
      [booking({ localDate: '2026-12-02' })],
      [pack({ activatedOn: '2026-11-01', validUntil: '2026-12-01' })],
      [],
    ]);
    await makeService(db).syncSpend(db, 'b1');
    expect(inserts).toEqual([]);
  });

  it('a group training spends from a group pass', async () => {
    const { db, inserts } = makeDb([[booking({ trainingType: 'group' })], [pack({ total: 10 })], []]);
    await makeService(db).syncSpend(db, 'b1');
    expect(inserts).toEqual([{ table: packageSpends, values: { bookingId: 'b1', packageId: 'p' } }]);
  });

  it('the pass bought for this booking pays first, even when an older one has trainings left', async () => {
    const { db, inserts } = makeDb([
      [booking({ trainingType: 'group' })],
      [pack({ id: 'older', total: 10 }), pack({ id: 'bought-for-it', total: 1, forBooking: true })],
      [],
    ]);
    await makeService(db).syncSpend(db, 'b1');
    expect(inserts).toEqual([{ table: packageSpends, values: { bookingId: 'b1', packageId: 'bought-for-it' } }]);
  });

  it('counts spends only after the lock, in its own statement (two marks at once cannot both take the last one)', async () => {
    const { db, inserts, selects } = makeDb([[booking({})], [pack({ total: 1 })], [{ packageId: 'p', used: 1 }]]);
    await makeService(db).syncSpend(db, 'b1');
    expect(selects()).toBe(3);
    expect(inserts).toEqual([]);
  });

  it('changing ✓ to ✗ keeps the single spend', async () => {
    const { db, inserts, deletes } = makeDb([[booking({ spentFrom: 'p' })]]);
    await makeService(db).syncSpend(db, 'b1');
    expect(inserts).toEqual([]);
    expect(deletes).toEqual([]);
  });

  it('«—» gives the training back and keeps the activation', async () => {
    const { db, deletes, updates } = makeDb([[booking({ marked: null, spentFrom: 'p' })]]);
    await makeService(db).syncSpend(db, 'b1');
    expect(deletes).toEqual([packageSpends]);
    expect(updates).toEqual([]);
  });

  it('no package left: the mark stays, nothing is spent', async () => {
    const { db, inserts } = makeDb([[booking({})], [pack({ total: 1 })], [{ packageId: 'p', used: 1 }]]);
    await expect(makeService(db).syncSpend(db, 'b1')).resolves.toBeUndefined();
    expect(inserts).toEqual([]);
  });
});

describe('Entitlements — «Не списувати» on the late cancellation that started a package', () => {
  // Reads: the spend (before syncSpend drops it), the package locked, other spends, freeze moves
  const spent = [{ packageId: 'p', localDate: '2026-10-20' }];
  const started = (over: Record<string, unknown> = {}) => [
    { activatedOn: '2026-10-20', activateBy: '2026-12-01', ...over },
  ];

  async function waive(results: unknown[][]) {
    const { db, updates } = makeDb(results);
    const service = makeService(db);
    const sync = jest.spyOn(service, 'syncSpend').mockResolvedValue(undefined);
    await service.waiveSpend(db, 'b1');
    expect(sync).toHaveBeenCalledWith(db, 'b1');
    return updates;
  }

  it('nothing else spent from it: the package waits for its first training again', async () => {
    const updates = await waive([spent, started(), [], []]);
    expect(updates).toEqual([{ table: packages, set: { activatedOn: null, validUntil: null } }]);
  });

  it('another training already spent from it: stays active', async () => {
    expect(await waive([spent, started(), [{ bookingId: 'b2' }]])).toEqual([]);
  });

  it('started earlier, by another training: stays active', async () => {
    expect(await waive([spent, started({ activatedOn: '2026-10-18' })])).toEqual([]);
  });

  it('waiting again would burn it (past activate_by): stays active', async () => {
    expect(await waive([spent, started({ activateBy: '2026-10-22' })])).toEqual([]);
  });

  it('a freeze moved its end: stays active', async () => {
    expect(await waive([spent, started(), [], [{ id: 'fi' }]])).toEqual([]);
  });

  it('a late cancellation that burned the day pass: it waits again', async () => {
    // the package was started earlier, so only the day pass is looked at
    const updates = await waive([spent, started({ activatedOn: '2026-10-18' }), [{ memberId: 'm1' }], []]);
    expect(updates).toEqual([{ table: clubCards, set: { forfeitedOn: null } }]);
  });

  it('another training that day has a mark: it stays burned', async () => {
    const updates = await waive([spent, started({ activatedOn: '2026-10-18' }), [{ memberId: 'm1' }], [{ id: 'b2' }]]);
    expect(updates).toEqual([]);
  });

  it('nothing was spent: only syncSpend', async () => {
    expect(await waive([[]])).toEqual([]);
  });
});

describe('Entitlements — club card activation', () => {
  // Reads: no card running today, the next one in the queue
  it('the trainer activates the card next in the queue from today for its months', async () => {
    const { db, updates } = makeDb([[], [{ id: 'c1', durationMonths: 1 }], [{ id: 'c1' }]]);
    await makeService(db).activateCard(db, 'm1', 'c1', 't1');
    expect(updates).toHaveLength(1);
    expect(updates[0].table).toBe(clubCards);
    expect(updates[0].set).toMatchObject({ validFrom: '2026-10-23' });
  });

  it('409 for a card that is burned, already active, not next in the queue, or while another is running', async () => {
    for (const queue of [
      [[], [], [{ id: 'c1' }]],
      [[], [{ id: 'c0', durationMonths: 0 }], [{ id: 'c1' }]],
      [[{ id: 'running' }], [{ id: 'c1' }]],
    ]) {
      const { db, updates } = makeDb(queue);
      await expect(makeService(db).activateCard(db, 'm1', 'c1', 't1')).rejects.toThrow(ConflictException);
      expect(updates).toEqual([]);
    }
  });

  it("404 for a card that isn't the member's", async () => {
    const { db } = makeDb([[], [], []]);
    await expect(makeService(db).activateCard(db, 'm1', 'c1', 't1')).rejects.toThrow(NotFoundException);
  });
});

describe('Entitlements — what the member has', () => {
  const card = (over: Record<string, unknown>) => ({
    id: 'c',
    label: 'Денний · 1 місяць',
    activateBy: '2026-11-01',
    validFrom: null,
    validUntil: null,
    ...over,
  });

  it('a waiting card counts as a card', async () => {
    const { db } = makeDb([[card({})]]);
    expect(await makeService(db).usableCard('m1')).toMatchObject({ id: 'c', state: 'waiting' });
  });

  it('a burned or expired card does not', async () => {
    const { db } = makeDb([
      [card({ activateBy: '2026-10-22' }), card({ validFrom: '2026-09-01', validUntil: '2026-10-01' })],
    ]);
    expect(await makeService(db).usableCard('m1')).toBeNull();
  });

  it('an active card wins over a waiting one', async () => {
    const { db } = makeDb([[card({ id: 'w' }), card({ id: 'a', validFrom: '2026-10-01', validUntil: '2026-11-01' })]]);
    expect(await makeService(db).usableCard('m1')).toMatchObject({
      id: 'a',
      state: 'active',
      validUntil: '2026-11-01',
    });
  });

  it('group trainings left for a date: only passes usable on it', async () => {
    const { db } = makeDb([
      [
        {
          total: 10,
          used: 3,
          purchasedOn: '2026-10-23',
          activateBy: '2026-11-23',
          activatedOn: null,
          validUntil: null,
        },
        { total: 1, used: 0, purchasedOn: '2026-09-01', activateBy: '2026-10-01', activatedOn: null, validUntil: null },
      ],
    ]);
    expect(await makeService(db).groupPassLeft('m1', '2026-10-24')).toBe(7);
  });
});

describe('Entitlements — manual club card', () => {
  it('only a club card item can be added by hand', async () => {
    const { db } = makeDb([[{ section: 'assigned', title: 'Персональне', optionLabel: '1 тренування' }]]);
    await expect(
      makeService(db).addManualCard(db, 'm1', 't1', 'price-1', { activateNow: false, applyDiscount: false }),
    ).rejects.toThrow(BadRequestException);
  });

  it('added by hand, it waits for activation, signed by the trainer, with its reception price', async () => {
    const { db, inserts } = makeDb([
      [{ section: 'club_card', title: 'Денний', optionLabel: '1 місяць', durationMonths: 1, amountUah: 1400 }],
      [{ id: 'card-1' }],
    ]);
    const added = await makeService(db).addManualCard(db, 'm1', 't1', 'price-1', {
      activateNow: false,
      applyDiscount: false,
    });
    expect(added).toEqual({
      id: 'card-1',
      label: 'Денний · 1 місяць',
      priceUah: 1400,
      paidUah: 1400,
      discountUah: 0,
      permanentDiscountUah: 0,
      permanentDiscountKind: null,
    });
    expect(inserts[0]).toEqual({
      table: clubCards,
      values: {
        memberId: 'm1',
        purchaseItemId: null,
        label: 'Денний · 1 місяць',
        validFrom: null,
        validUntil: null,
        durationMonths: 1,
        activateBy: '2027-01-23',
        addedBy: 't1',
        startedVia: null,
        startedBy: null,
        paidUah: 1400,
        permanentDiscountUah: null,
        permanentDiscountKind: null,
      },
    });
  });

  it('with the review discount: paid the price minus 5% (rounded), the discount returned', async () => {
    const { db, inserts } = makeDb([
      [{ section: 'club_card', title: 'Денний', optionLabel: '1 місяць', durationMonths: 1, amountUah: 1250 }],
      [{ id: 'card-1' }],
    ]);
    const added = await makeService(db).addManualCard(db, 'm1', 't1', 'price-1', {
      activateNow: false,
      applyDiscount: true,
    });
    expect(added).toMatchObject({ id: 'card-1', paidUah: 1187, discountUah: 63, permanentDiscountKind: null });
    expect(inserts[0].values).toMatchObject({ paidUah: 1187 });
  });

  it('a permanent mark: 10% more off the price list, with the review discount 15%', async () => {
    const { db, inserts } = makeDb([
      [{ section: 'club_card', title: 'Денний', optionLabel: '1 місяць', durationMonths: 1, amountUah: 1400 }],
      [{ id: 'card-1' }],
    ]);
    const added = await makeService(db).addManualCard(db, 'm1', 't1', 'price-1', {
      activateNow: false,
      applyDiscount: true,
      permanentKind: 'ZSU',
    });
    expect(added).toMatchObject({ id: 'card-1', paidUah: 1190, discountUah: 70, permanentDiscountKind: 'ZSU' });
    expect(inserts[0].values).toMatchObject({ paidUah: 1190, permanentDiscountUah: 140, permanentDiscountKind: 'ZSU' });
  });

  it('«Разове відвідування» (0 months): no permanent discount', async () => {
    const { db, inserts } = makeDb([
      [{ section: 'club_card', title: 'Разове відвідування', optionLabel: null, durationMonths: 0, amountUah: 250 }],
      [{ id: 'card-1' }],
    ]);
    const added = await makeService(db).addManualCard(db, 'm1', 't1', 'price-1', {
      activateNow: false,
      applyDiscount: false,
      permanentKind: 'BIRTHDAY',
    });
    expect(added.permanentDiscountKind).toBeNull();
    expect(inserts[0].values).toMatchObject({ paidUah: 250, permanentDiscountUah: null });
  });

  it('«Додати й активувати з сьогодні» gives it dates from today', async () => {
    const { db, inserts } = makeDb([
      [{ section: 'club_card', title: 'Денний', optionLabel: '1 місяць', durationMonths: 1, amountUah: 1400 }],
      [{ id: 'card-1' }],
    ]);
    await makeService(db).addManualCard(db, 'm1', 't1', 'price-1', { activateNow: true, applyDiscount: false });
    expect(inserts[0].values).toMatchObject({ validFrom: '2026-10-23', validUntil: '2026-11-23' });
  });
});

describe('newerPackageBought («—» / «Не списувати» must not revive an old package)', () => {
  const spent = { memberId: 'm1', trainingType: 'personal', createdAt: new Date('2026-10-01') };

  it('nothing spent: nothing goes back, so no question', async () => {
    const { db, selects } = makeDb([[]]);
    expect(await makeService(db).newerPackageBought(db, 'b1')).toBe(false);
    expect(selects()).toBe(1);
  });

  it('a newer package of that type, already started: true', async () => {
    const { db } = makeDb([[spent], [{ id: 'p2' }]]);
    expect(await makeService(db).newerPackageBought(db, 'b1')).toBe(true);
  });

  it('no newer one started (none, or bought ahead and waiting): false', async () => {
    const { db } = makeDb([[spent], []]);
    expect(await makeService(db).newerPackageBought(db, 'b1')).toBe(false);
  });
});
