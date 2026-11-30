import { canBuyCard, canBuyType, cardBuyFrom } from './buy-ahead';

describe('Buying ahead — club card', () => {
  const month = (state: 'waiting' | 'active', validUntil: string | null = null) => ({
    state,
    durationMonths: 1,
    validUntil,
  });
  const dayPass = { state: 'waiting' as const, durationMonths: 0, validUntil: null };

  it('none: yes', () => {
    expect(canBuyCard([], '2026-11-30')).toBe(true);
  });

  it('a running month card: from 2 days before its last day', () => {
    expect(cardBuyFrom('2026-12-10')).toBe('2026-12-08');
    expect(canBuyCard([month('active', '2026-12-10')], '2026-12-07')).toBe(false);
    expect(canBuyCard([month('active', '2026-12-10')], '2026-12-08')).toBe(true);
    expect(canBuyCard([month('active', '2026-12-10')], '2026-12-10')).toBe(true);
  });

  it('a month card waiting (bought ahead or not started): no', () => {
    expect(canBuyCard([month('active', '2026-12-10'), month('waiting')], '2026-12-09')).toBe(false);
  });

  it('day passes never stop it: several, a month card after them', () => {
    expect(canBuyCard([dayPass, dayPass], '2026-11-30')).toBe(true);
  });

  it('burned or ended cards count as none', () => {
    expect(canBuyCard([{ ...month('waiting'), state: 'burned' }], '2026-11-30')).toBe(true);
  });
});

describe('Buying ahead — packages, per type', () => {
  const pack = (left: number, extra: object = {}) => ({
    trainingType: 'personal',
    total: 10,
    left,
    state: 'active' as const,
    ...extra,
  });

  it('a package with 2 or fewer left: yes; 3: no', () => {
    expect(canBuyType([pack(2)], 'personal')).toBe(true);
    expect(canBuyType([pack(3)], 'personal')).toBe(false);
  });

  it('a package bought ahead and waiting blocks the next one', () => {
    expect(canBuyType([pack(2), pack(10, { state: 'waiting' })], 'personal')).toBe(false);
  });

  it('singles never block: several can be bought', () => {
    expect(canBuyType([pack(1, { total: 1, state: 'waiting' }), pack(1, { total: 1 })], 'personal')).toBe(true);
  });

  it('another type, a burned or ended package: not counted', () => {
    expect(canBuyType([pack(8)], 'split')).toBe(true);
    expect(canBuyType([pack(8, { state: 'burned' })], 'personal')).toBe(true);
    expect(canBuyType([pack(8, { state: 'expired' })], 'personal')).toBe(true);
  });
});
