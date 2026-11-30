import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DateTime } from 'luxon';
import { CancelRefundsService } from './cancel-refunds.service';
import { KY_ZONE } from '../schedule/training-types';
import { liqpayRefund, liqpayStatus } from '../payment/liqpay.helper';
import * as store from './cancel-refund.store';

jest.mock('../payment/liqpay.helper', () => ({
  ...jest.requireActual('../payment/liqpay.helper'),
  liqpayRefund: jest.fn(),
  liqpayStatus: jest.fn(),
}));
jest.mock('./cancel-refund.store', () => ({
  ...jest.requireActual('./cancel-refund.store'),
  loadRefund: jest.fn(),
  moveRefund: jest.fn(),
  appRefundedUah: jest.fn(),
}));
const mockRefund = liqpayRefund as jest.Mock;
const mockStatus = liqpayStatus as jest.Mock;
const mockLoad = store.loadRefund as jest.Mock;
const mockMove = store.moveRefund as jest.Mock;
const mockAppRefunded = store.appRefundedUah as jest.Mock;

const NOW = DateTime.fromISO('2026-11-06T12:00:00', { zone: KY_ZONE });

const ROW = {
  id: 'r1',
  status: 'DUE',
  amountUah: 300,
  purchaseId: 'p1',
  method: 'LIQPAY',
  paymentId: 'pay1',
  orderId: 'mg-1',
  paymentAmount: 850,
  expectedRefundedUah: null as number | null,
};

// The «Книга грошей» rows written (the owner's «Віддано» runs in a transaction)
const moneyRows: unknown[] = [];
function makeService() {
  const db: any = {
    insert: jest.fn(() => ({
      values: jest.fn((v: unknown) => {
        moneyRows.push(v);
        return Promise.resolve();
      }),
    })),
  };
  db.transaction = jest.fn((fn: (tx: unknown) => unknown) => fn(db));
  return new CancelRefundsService({ db } as any, { now: () => NOW });
}

// Every move wins unless a test says otherwise; returns the moves made, as [from, set]
function moves() {
  return mockMove.mock.calls.map(([, , from, set]) => [from, set]);
}

beforeEach(() => {
  jest.resetAllMocks();
  moneyRows.length = 0;
  process.env.LIQPAY_PUBLIC_KEY = 'pub';
  process.env.LIQPAY_PRIVATE_KEY = 'priv';
  mockLoad.mockResolvedValue({ ...ROW });
  mockMove.mockResolvedValue(true);
  mockAppRefunded.mockResolvedValue(0);
  mockStatus.mockResolvedValue({ result: 'ok', status: 'success' });
});

describe('CancelRefundsService.refund', () => {
  it('sends one refund for the half; accepted by LiqPay it waits in SENDING for the money to go', async () => {
    mockRefund.mockResolvedValue({ result: 'ok', status: 'reversed', wait_amount: true, payment_id: 9 });

    await expect(makeService().refund('t1', 'r1')).resolves.toEqual({ status: 'SENDING' });

    expect(mockRefund).toHaveBeenCalledTimes(1);
    expect(mockRefund).toHaveBeenCalledWith('pub', 'priv', 'mg-1', 300);
    expect(moves()[0]).toEqual([
      'DUE',
      expect.objectContaining({ status: 'SENDING', sentBy: 't1', paymentId: 'pay1' }),
    ]);
    expect(moves()).toContainEqual(['SENDING', expect.objectContaining({ expectedRefundedUah: 300 })]);
    expect(moves()).toContainEqual([
      'SENDING',
      { liqpayResponse: { result: 'ok', status: 'reversed', wait_amount: true, payment_id: 9 } },
    ]);
    expect(moves()).not.toContainEqual(['SENDING', expect.objectContaining({ status: 'DONE' })]);
  });

  it('does not send again while SENDING', async () => {
    mockLoad.mockResolvedValue({ ...ROW, status: 'SENDING' });

    await expect(makeService().refund('t1', 'r1')).resolves.toEqual({ status: 'SENDING' });
    expect(mockRefund).not.toHaveBeenCalled();
    expect(mockMove).not.toHaveBeenCalled();
  });

  it('a lost race to SENDING answers the current state and sends nothing', async () => {
    mockMove.mockResolvedValueOnce(false);
    mockLoad.mockResolvedValueOnce({ ...ROW }).mockResolvedValueOnce({ ...ROW, status: 'SENDING' });

    await expect(makeService().refund('t1', 'r1')).resolves.toEqual({ status: 'SENDING' });
    expect(mockRefund).not.toHaveBeenCalled();
  });

  it('keeps SENDING when the response is lost', async () => {
    mockRefund.mockRejectedValue(new Error('timeout'));

    await expect(makeService().refund('t1', 'r1')).resolves.toEqual({ status: 'SENDING' });
    expect(moves()).not.toContainEqual(['SENDING', expect.objectContaining({ status: 'DUE' })]);
  });

  it('keeps SENDING on a status it does not know', async () => {
    mockRefund.mockResolvedValue({ result: 'ok', status: 'processing' });

    await expect(makeService().refund('t1', 'r1')).resolves.toEqual({ status: 'SENDING' });
    expect(moves()).not.toContainEqual(['SENDING', expect.objectContaining({ status: 'DUE' })]);
  });

  it('goes back to DUE when LiqPay declines', async () => {
    mockRefund.mockResolvedValue({ result: 'error', err_code: 'x' });

    await expect(makeService().refund('t1', 'r1')).rejects.toMatchObject({
      response: { code: 'REFUND_DECLINED' },
    });
    expect(moves()).toContainEqual([
      'SENDING',
      expect.objectContaining({ status: 'DUE', lastError: 'REFUND_DECLINED' }),
    ]);
  });

  it('refuses when the order already has a refund the app did not make', async () => {
    mockStatus.mockResolvedValue({ result: 'ok', status: 'reversed', refund_amount: 425 });

    const err = await makeService()
      .refund('t1', 'r1')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toMatchObject({ code: 'REFUNDED_ELSEWHERE' });
    expect(mockRefund).not.toHaveBeenCalled();
    expect(moves()).toContainEqual([
      'SENDING',
      expect.objectContaining({ status: 'DUE', lastError: 'REFUNDED_ELSEWHERE' }),
    ]);
  });

  it('status API down: back to DUE, nothing sent', async () => {
    mockStatus.mockRejectedValue(new Error('down'));

    await expect(makeService().refund('t1', 'r1')).rejects.toMatchObject({
      response: { code: 'PAYMENT_PROVIDER_UNREACHABLE' },
    });
    expect(mockRefund).not.toHaveBeenCalled();
    expect(moves()).toContainEqual([
      'SENDING',
      expect.objectContaining({ status: 'DUE', lastError: 'PAYMENT_PROVIDER_UNREACHABLE' }),
    ]);
  });

  it('another trainer gets 404', async () => {
    mockLoad.mockResolvedValue(null);
    await expect(makeService().refund('t2', 'r1')).rejects.toBeInstanceOf(NotFoundException);
    expect(mockLoad).toHaveBeenCalledWith(expect.anything(), 'r1', 't2');
  });

  it('a waived refund gets 404', async () => {
    mockLoad.mockResolvedValue({ ...ROW, status: 'CANCELLED' });
    await expect(makeService().refund('t1', 'r1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('cash purchase cannot be refunded online', async () => {
    mockLoad.mockResolvedValue({ ...ROW, method: 'CASH', paymentId: null, orderId: null });
    const err = await makeService()
      .refund('t1', 'r1')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getResponse()).toMatchObject({ code: 'NOT_ONLINE_PAYMENT' });
    expect(mockRefund).not.toHaveBeenCalled();
  });
});

describe('CancelRefundsService — a row that never reached LiqPay', () => {
  it('refund sends nothing when the row was taken back before the expected total was saved', async () => {
    // claim wins; saving expected loses (check() gave the row back meanwhile)
    mockMove.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    mockLoad.mockResolvedValueOnce({ ...ROW }).mockResolvedValueOnce({ ...ROW, status: 'DUE' });

    await expect(makeService().refund('t1', 'r1')).resolves.toEqual({ status: 'DUE' });
    expect(mockRefund).not.toHaveBeenCalled();
  });

  it('check gives back a SENDING row with no expected total once it is 2 minutes old: nothing was sent', async () => {
    const sentAt = NOW.minus({ minutes: 3 }).toJSDate();
    mockLoad.mockResolvedValue({ ...ROW, status: 'SENDING', expectedRefundedUah: null, sentAt });

    await expect(makeService().check('t1', 'r1')).resolves.toEqual({ status: 'DUE' });
    expect(mockStatus).not.toHaveBeenCalled();
    expect(mockMove).toHaveBeenCalledWith(
      expect.anything(),
      'r1',
      'SENDING',
      { status: 'DUE', lastError: null },
      { expectedNull: true },
    );
  });

  it('check leaves a fresh SENDING row with no expected total alone: its request may still be on the way', async () => {
    const sentAt = NOW.minus({ seconds: 30 }).toJSDate();
    mockLoad.mockResolvedValue({ ...ROW, status: 'SENDING', expectedRefundedUah: null, sentAt });

    await expect(makeService().check('t1', 'r1')).resolves.toEqual({ status: 'SENDING' });
    expect(mockMove).not.toHaveBeenCalled();
  });
});

describe('CancelRefundsService.check', () => {
  it('marks DONE once refund_amount reaches the expected total', async () => {
    mockLoad.mockResolvedValue({ ...ROW, status: 'SENDING', expectedRefundedUah: 300 });
    mockStatus.mockResolvedValue({ result: 'ok', status: 'reversed', refund_amount: 300 });

    await expect(makeService().check('t1', 'r1')).resolves.toEqual({ status: 'DONE' });
    expect(moves()).toContainEqual(['SENDING', expect.objectContaining({ status: 'DONE', doneVia: 'LIQPAY' })]);
  });

  it('never sends a refund', async () => {
    mockLoad.mockResolvedValue({ ...ROW, status: 'SENDING', expectedRefundedUah: 300 });
    mockStatus.mockResolvedValue({ result: 'ok', status: 'success', refund_amount: 0 });

    await expect(makeService().check('t1', 'r1')).resolves.toEqual({ status: 'SENDING' });
    expect(mockRefund).not.toHaveBeenCalled();
    expect(mockMove).not.toHaveBeenCalled();
  });

  it('status API down: still SENDING', async () => {
    mockLoad.mockResolvedValue({ ...ROW, status: 'SENDING', expectedRefundedUah: 300 });
    mockStatus.mockRejectedValue(new Error('down'));
    await expect(makeService().check('t1', 'r1')).resolves.toEqual({ status: 'SENDING' });
  });
});

describe('CancelRefundsService.markDone', () => {
  it.each(['CASH', 'TRANSFER'])("a %s purchase: 400, cash refunds are the owner's", async (method) => {
    mockLoad.mockResolvedValue({ ...ROW, method, paymentId: null, orderId: null });
    await expect(makeService().markDone('t1', 'r1')).rejects.toBeInstanceOf(BadRequestException);
    expect(mockMove).not.toHaveBeenCalled();
  });

  it('online SENDING → DONE by MANUAL', async () => {
    mockLoad.mockResolvedValue({ ...ROW, status: 'SENDING' });
    await makeService().markDone('t1', 'r1');
    expect(moves()).toEqual([['SENDING', expect.objectContaining({ status: 'DONE', doneVia: 'MANUAL' })]]);
  });

  it('online DUE refused as REFUNDED_ELSEWHERE → DONE by MANUAL (returned in the cabinet)', async () => {
    mockLoad.mockResolvedValue({ ...ROW, lastError: 'REFUNDED_ELSEWHERE' });
    await makeService().markDone('t1', 'r1');
    expect(moves()).toEqual([['DUE', expect.objectContaining({ status: 'DONE', doneVia: 'MANUAL' })]]);
  });

  it('online DUE → 400: the refund is sent from the app', async () => {
    await expect(makeService().markDone('t1', 'r1')).rejects.toBeInstanceOf(BadRequestException);
    expect(mockMove).not.toHaveBeenCalled();
  });

  it('already DONE → 409', async () => {
    mockLoad.mockResolvedValue({ ...ROW, status: 'DONE' });
    await expect(makeService().markDone('t1', 'r1')).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('CancelRefundsService.ownerGive («Віддано», the owner only, always cash)', () => {
  it.each(['CASH', 'TRANSFER', 'LIQPAY'])('a %s purchase: DUE → DONE by CASH, the owner recorded', async (method) => {
    mockLoad.mockResolvedValue({ ...ROW, method });
    await makeService().ownerGive('o1', 'r1');
    expect(mockLoad).toHaveBeenCalledWith(expect.anything(), 'r1');
    expect(moves()).toEqual([
      ['DUE', expect.objectContaining({ status: 'DONE', doneVia: 'CASH', doneByOwnerId: 'o1' })],
    ]);
    // «Книга грошей»: the owner → the member
    expect(moneyRows).toEqual([
      expect.objectContaining({ kind: 'REFUND_GIVEN', amountUah: ROW.amountUah, ownerId: 'o1', cancelRefundId: 'r1' }),
    ]);
  });

  it('already given → 409', async () => {
    mockLoad.mockResolvedValue({ ...ROW, status: 'DONE' });
    await expect(makeService().ownerGive('o1', 'r1')).rejects.toBeInstanceOf(ConflictException);
  });

  it('waived by the trainer meanwhile («Не списувати») → 404', async () => {
    mockLoad.mockResolvedValue({ ...ROW, status: 'CANCELLED' });
    await expect(makeService().ownerGive('o1', 'r1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('lost the compare-and-set → 409, nothing given twice', async () => {
    mockMove.mockResolvedValue(false);
    await expect(makeService().ownerGive('o1', 'r1')).rejects.toBeInstanceOf(ConflictException);
    expect(moneyRows).toEqual([]);
  });
});

describe('cancel-refund.store', () => {
  it('moveRefund with expectedNull also requires no expected total', async () => {
    const chain: any = {
      set: jest.fn(() => chain),
      where: jest.fn(() => chain),
      returning: jest.fn(() => Promise.resolve([])),
    };
    const db: any = { update: jest.fn(() => chain) };
    await jest
      .requireActual('./cancel-refund.store')
      .moveRefund(db, 'r1', 'SENDING', { status: 'DUE' }, { expectedNull: true });
    const { sql } = new PgDialect().sqlToQuery(chain.where.mock.calls[0][0]);
    expect(sql).toMatch(/"cancel_refunds"\."expected_refunded_uah" is null/);
  });

  it('moveRefund is a compare-and-set on the status it moves from', async () => {
    const chain: any = {
      set: jest.fn(() => chain),
      where: jest.fn(() => chain),
      returning: jest.fn(() => Promise.resolve([])),
    };
    const db: any = { update: jest.fn(() => chain) };

    await expect(
      jest.requireActual('./cancel-refund.store').moveRefund(db, 'r1', 'SENDING', { status: 'DONE' }),
    ).resolves.toBe(false);
    const { sql, params } = new PgDialect().sqlToQuery(chain.where.mock.calls[0][0]);
    expect(sql).toMatch(/"cancel_refunds"\."id" = \$\d+ and "cancel_refunds"\."status" = \$\d+/);
    expect(params).toEqual(['r1', 'SENDING']);
  });

  it('confirmRefundsFromCallback closes SENDING rows of the purchase whose expected total is reached', async () => {
    const chain: any = {
      set: jest.fn(() => chain),
      where: jest.fn(() => chain),
      returning: jest.fn(() => Promise.resolve([{ id: 'r1' }])),
    };
    const db: any = { update: jest.fn(() => chain) };
    const at = new Date('2026-11-06T10:00:00Z');

    await expect(
      jest.requireActual('./cancel-refund.store').confirmRefundsFromCallback(db, 'p1', 300, at),
    ).resolves.toBe(1);
    expect(chain.set).toHaveBeenCalledWith({ status: 'DONE', doneVia: 'LIQPAY', doneAt: at });
    const { sql, params } = new PgDialect().sqlToQuery(chain.where.mock.calls[0][0]);
    expect(sql).toMatch(
      /"cancel_refunds"\."purchase_id" = \$\d+ and "cancel_refunds"\."status" = \$\d+ and "cancel_refunds"\."expected_refunded_uah" <= \$\d+/,
    );
    expect(params).toEqual(['p1', 'SENDING', 300]);
  });
});
