import { ROLES } from '../auth/roles';
import { DISCOUNT_KINDS } from '../permanent-discounts/rules';
import {
  pgTable,
  uuid,
  text,
  timestamp,
  boolean,
  integer,
  date,
  jsonb,
  uniqueIndex,
  index,
  primaryKey,
  check,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { GROUP_TYPE, ASSIGNED_TYPES, PASS_TYPES } from '../schedule/training-types';
import { PRICE_SECTIONS } from '../prices/price-list';

// Postgres doesn't index foreign keys: every frequent lookup column gets an index named <table>_<column>_idx

// CHECK for status-like text columns, so a typo fails loudly. NULL passes, so nullable columns stay optional
function oneOf(name: string, column: string, values: readonly string[]) {
  return check(name, sql.raw(`${column} IN (${values.map((v) => `'${v}'`).join(', ')})`));
}

export const members = pgTable(
  'members',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    memberCode: text('member_code').notNull().unique(),
    displayName: text('display_name').notNull(),
    pinHash: text('pin_hash').notNull(),
    recoveryHash: text('recovery_hash').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    disabledAt: timestamp('disabled_at', { withTimezone: true }),
    // Trainer-only; never returned by member-facing APIs
    trainerNote: text('trainer_note'),
    // null = unassigned, visible to every trainer
    trainerId: uuid('trainer_id').references((): AnyPgColumn => admins.id),
    // «Постійна знижка» (permanent-discounts/rules.ts): set by a trainer who saw the document; null = none
    permanentDiscount: text('permanent_discount'),
    permanentDiscountSetBy: uuid('permanent_discount_set_by').references((): AnyPgColumn => admins.id),
    permanentDiscountSetAt: timestamp('permanent_discount_set_at', { withTimezone: true }),
    // «Вимкнути» by the owner (disabled_at above): who did it; cleared on «Увімкнути»
    disabledByOwnerId: uuid('disabled_by_owner_id').references((): AnyPgColumn => owners.id),
    // Wrong PINs in a row, and the lock they set (auth/pin-lock.ts): 5 wrong = 15 minutes; a right PIN or recovery clears
    failedPinAttempts: integer('failed_pin_attempts').notNull().default(0),
    pinLockedUntil: timestamp('pin_locked_until', { withTimezone: true }),
  },
  (table) => [
    oneOf('members_permanent_discount_check', 'permanent_discount', ['ZSU', 'STUDENT', 'PENSIONER', 'FAMILY']),
    // «Клієнти»: own + unassigned (visibleTo)
    index('members_trainer_id_idx').on(table.trainerId),
    check('members_failed_pin_attempts_check', sql`failed_pin_attempts >= 0`),
  ],
);

export const admins = pgTable('admins', {
  id: uuid('id').primaryKey().defaultRandom(),
  username: text('username').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  // null = created by `npm run seed:admin`
  invitedByAdminId: uuid('invited_by_admin_id').references((): AnyPgColumn => admins.id),
  // Set = can't sign in, clients moved to another trainer
  disabledAt: timestamp('disabled_at', { withTimezone: true }),
  disabledByAdminId: uuid('disabled_by_admin_id').references((): AnyPgColumn => admins.id),
});

// The gym owner: sees every trainer's stats and is the only one who changes prices. Not a trainer
export const owners = pgTable('owners', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull().unique(), // lowercased (normalizeOwnerEmail); the login
  name: text('name').notNull(), // shown in the price change history
  passwordHash: text('password_hash').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// One-time trainer sign-up link. Only the token's SHA-256 is stored, so the link is shown once
export const trainerInvites = pgTable('trainer_invites', {
  id: uuid('id').primaryKey().defaultRandom(),
  tokenHash: text('token_hash').notNull().unique(),
  // null = made by the owner (only the owner invites since 2026-11-23); set on older invites made by a trainer
  createdByAdminId: uuid('created_by_admin_id').references((): AnyPgColumn => admins.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  usedByAdminId: uuid('used_by_admin_id').references((): AnyPgColumn => admins.id),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
});

export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    principalType: text('principal_type').notNull(),
    principalId: uuid('principal_id').notNull(),
    tokenHash: text('token_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    oneOf('sessions_principal_type_check', 'principal_type', ROLES),
    // Looked up on every request
    index('sessions_token_hash_idx').on(table.tokenHash),
  ],
);

export const trainingDays = pgTable(
  'training_days',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    localDate: date('local_date').notNull().unique(),
    status: text('status').notNull().default('SCHEDULED'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  () => [oneOf('training_days_status_check', 'status', ['SCHEDULED', 'CANCELLED'])],
);

export const trainingSlots = pgTable(
  'training_slots',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    trainingDayId: uuid('training_day_id')
      .notNull()
      .references(() => trainingDays.id),
    slotTime: text('slot_time').notNull(),
    status: text('status').notNull().default('ACTIVE'),
    trainingType: text('training_type').notNull().default(GROUP_TYPE),
    capacity: integer('capacity').notNull().default(8),
    bookedCount: integer('booked_count').notNull().default(0),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    // Each trainer sees only own slots
    trainerId: uuid('trainer_id')
      .notNull()
      .references((): AnyPgColumn => admins.id),
  },
  // Trainers work in parallel: one ACTIVE slot per time per trainer. A cancelled slot is never reused, so a new
  // training at that time is a new row and doesn't inherit old bookings or fees
  (table) => [
    uniqueIndex('training_slots_day_time_trainer_idx')
      .on(table.trainingDayId, table.slotTime, table.trainerId)
      .where(sql`status = 'ACTIVE'`),
    oneOf('training_slots_status_check', 'status', ['ACTIVE', 'CANCELLED']),
    oneOf('training_slots_training_type_check', 'training_type', [GROUP_TYPE, ...ASSIGNED_TYPES]),
    // Safety net for the seat counter
    check('training_slots_booked_count_check', sql`booked_count >= 0 AND booked_count <= capacity AND capacity > 0`),
    check('training_slots_cancelled_at_check', sql`status = 'CANCELLED' OR cancelled_at IS NULL`),
    // The unique index above covers only ACTIVE slots: a day's slots with cancelled ones (shownSlots), a trainer's
    index('training_slots_training_day_id_idx').on(table.trainingDayId),
    index('training_slots_trainer_id_idx').on(table.trainerId),
  ],
);

// Members of an assigned slot (personal: 1, split: 1-3). Group slots have no rows here
export const slotMembers = pgTable(
  'slot_members',
  {
    slotId: uuid('slot_id')
      .notNull()
      .references(() => trainingSlots.id),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.slotId, table.memberId] }),
    // The primary key starts with slot_id, so member lookups need their own index
    index('slot_members_member_id_idx').on(table.memberId),
  ],
);

export const bookings = pgTable(
  'bookings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id),
    slotId: uuid('slot_id')
      .notNull()
      .references(() => trainingSlots.id),
    status: text('status').notNull().default('ACTIVE'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    cancellationReason: text('cancellation_reason'),
    // Set on a move to another slot; null with a reason = plain cancel
    switchedToSlotId: uuid('switched_to_slot_id').references(() => trainingSlots.id),
    // Late-cancellation fee (booking/cancel-fee.ts): FULL = training spent, HALF = spent plus half refund
    // (cancel_refunds). Waivable until the money is returned
    cancelFee: text('cancel_fee'),
    feeWaivedAt: timestamp('fee_waived_at', { withTimezone: true }),
    feeWaivedBy: uuid('fee_waived_by').references((): AnyPgColumn => admins.id),
  },
  (table) => [
    // "One group booking per day" can't be an index (assigned slots don't count): BookingService checks it
    // under the member row lock
    uniqueIndex('bookings_member_slot_active_idx')
      .on(table.memberId, table.slotId)
      .where(sql`${table.status} = 'ACTIVE'`),
    oneOf('bookings_status_check', 'status', ['ACTIVE', 'CANCELLED']),
    oneOf('bookings_cancel_fee_check', 'cancel_fee', ['FULL', 'HALF']),
    index('bookings_slot_id_idx').on(table.slotId),
    index('bookings_member_id_idx').on(table.memberId),
  ],
);

export const attendance = pgTable(
  'attendance',
  {
    bookingId: uuid('booking_id')
      .primaryKey()
      .references(() => bookings.id),
    status: text('status').notNull(), // no row = not marked yet
    markedAt: timestamp('marked_at', { withTimezone: true }).notNull().defaultNow(),
    markedByAdminId: uuid('marked_by_admin_id')
      .notNull()
      .references(() => admins.id),
  },
  () => [oneOf('attendance_status_check', 'status', ['PRESENT', 'ABSENT'])],
);

// Free guest of a group booking, one per booking. Takes a seat (booked_count) and is cancelled / moved with
// the booking. Marking a guest spends nothing
export const bookingGuests = pgTable(
  'booking_guests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    bookingId: uuid('booking_id')
      .notNull()
      .references(() => bookings.id),
    name: text('name').notNull(),
    status: text('status').notNull().default('ACTIVE'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    attendance: text('attendance'), // null = not marked
    markedAt: timestamp('marked_at', { withTimezone: true }),
    markedByAdminId: uuid('marked_by_admin_id').references(() => admins.id),
  },
  (table) => [
    uniqueIndex('booking_guests_booking_active_idx')
      .on(table.bookingId)
      .where(sql`${table.status} = 'ACTIVE'`),
    oneOf('booking_guests_status_check', 'status', ['ACTIVE', 'CANCELLED']),
    oneOf('booking_guests_attendance_check', 'attendance', ['PRESENT', 'ABSENT']),
    check('booking_guests_name_check', sql`char_length(name) between 1 and 40`),
    // The unique index above covers only ACTIVE guests
    index('booking_guests_booking_id_idx').on(table.bookingId),
  ],
);

export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id),
    endpoint: text('endpoint').notNull().unique(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    disabledAt: timestamp('disabled_at', { withTimezone: true }),
  },
  (table) => [index('push_subscriptions_member_id_idx').on(table.memberId)],
);

// Separate from members' subscriptions, so member-wide pushes never reach a trainer
export const adminPushSubscriptions = pgTable(
  'admin_push_subscriptions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    adminId: uuid('admin_id')
      .notNull()
      .references(() => admins.id),
    // Pinned to the existing DB name, else db:push offers to truncate
    endpoint: text('endpoint').notNull().unique('admin_push_subscriptions_endpoint_key'),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    disabledAt: timestamp('disabled_at', { withTimezone: true }),
  },
  (table) => [index('admin_push_subscriptions_admin_id_idx').on(table.adminId)],
);

export const vacancyAlerts = pgTable(
  'vacancy_alerts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id),
    slotId: uuid('slot_id')
      .notNull()
      .references(() => trainingSlots.id),
    active: boolean('active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('vacancy_alerts_member_slot_idx').on(table.memberId, table.slotId),
    // «З'явилось місце»: who waits for this slot (the unique index above starts with member_id)
    index('vacancy_alerts_slot_id_idx').on(table.slotId),
  ],
);

export const notificationEvents = pgTable(
  'notification_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventType: text('event_type').notNull(),
    dedupeKey: text('dedupe_key').notNull().unique(),
    payload: jsonb('payload').notNull(),
    status: text('status').notNull().default('PENDING'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
  },
  () => [oneOf('notification_events_status_check', 'status', ['PENDING', 'SENT', 'FAILED'])],
);

// The trainer's own style examples for the AI announcement
export const announcementExamples = pgTable(
  'announcement_examples',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    trainerId: uuid('trainer_id')
      .notNull()
      .references(() => admins.id),
    text: text('text').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('announcement_examples_trainer_idx').on(table.trainerId)],
);

export const announcements = pgTable(
  'announcements',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    trainingDayId: uuid('training_day_id')
      .notNull()
      .references(() => trainingDays.id),
    // Each trainer's own announcement of the day; members see their trainer's
    trainerId: uuid('trainer_id')
      .notNull()
      .references(() => admins.id),
    text: text('text'),
    source: text('source'),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('announcements_day_trainer_idx').on(table.trainingDayId, table.trainerId),
    oneOf('announcements_source_check', 'source', ['ai', 'fallback', 'manual']),
  ],
);

export const aiGenerations = pgTable(
  'ai_generations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    announcementId: uuid('announcement_id')
      .notNull()
      .references(() => announcements.id),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    promptVersion: text('prompt_version').notNull(),
    latencyMs: integer('latency_ms'),
    tokenUsage: integer('token_usage'),
    status: text('status').notNull(),
    fallbackReason: text('fallback_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    oneOf('ai_generations_status_check', 'status', ['success', 'fallback']),
    index('ai_generations_announcement_id_idx').on(table.announcementId),
  ],
);

export const payments = pgTable(
  'payments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    purchaseId: uuid('purchase_id')
      .notNull()
      .references((): AnyPgColumn => purchases.id),
    // Pinned to the existing DB name, else db:push offers to truncate
    orderId: text('order_id').notNull().unique('payments_order_id_key'),
    amount: integer('amount').notNull(),
    currency: text('currency').notNull().default('UAH'),
    status: text('status').notNull().default('PENDING'),
    liqpayPaymentId: text('liqpay_payment_id'),
    rawCallback: jsonb('raw_callback'),
    // LiqPay `reversed` callback (refund), kept apart from raw_callback; not acted on yet
    refundCallback: jsonb('refund_callback'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    oneOf('payments_status_check', 'status', ['PENDING', 'PAID', 'FAILED', 'EXPIRED', 'REPLACED']),
    index('payments_purchase_id_idx').on(table.purchaseId),
    // expireStale() runs on every schedule load
    index('payments_status_created_at_idx').on(table.status, table.createdAt),
  ],
);

// One row per option, shared by all trainers. Rows come from `npm run seed:prices`; trainers change amounts only
export const priceItems = pgTable(
  'price_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // The seed upserts by it
    code: text('code').notNull().unique(),
    section: text('section').notNull(),
    title: text('title').notNull(),
    optionLabel: text('option_label'), // null for a single-option item
    amountUah: integer('amount_uah').notNull(),
    sortOrder: integer('sort_order').notNull(),
    // Months from activation (0 = that day only); packages also get trainingCount trainings of trainingType
    durationMonths: integer('duration_months'),
    trainingType: text('training_type'),
    trainingCount: integer('training_count'),
    // Both null = seeded value; trainers changed prices until 2026-11-23, now only the owner does
    updatedBy: uuid('updated_by').references(() => admins.id),
    updatedByOwnerId: uuid('updated_by_owner_id').references(() => owners.id),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  () => [
    oneOf('price_items_section_check', 'section', PRICE_SECTIONS),
    check('price_items_amount_check', sql`amount_uah > 0`),
    oneOf('price_items_training_type_check', 'training_type', PASS_TYPES),
  ],
);

// Append-only. Exactly one author: a trainer (rows until 2026-11-23) or the owner
export const priceChanges = pgTable(
  'price_changes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    priceItemId: uuid('price_item_id')
      .notNull()
      .references(() => priceItems.id),
    oldAmountUah: integer('old_amount_uah').notNull(),
    newAmountUah: integer('new_amount_uah').notNull(),
    changedBy: uuid('changed_by').references(() => admins.id),
    changedByOwnerId: uuid('changed_by_owner_id').references(() => owners.id),
    changedAt: timestamp('changed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('price_changes_author_check', sql`(changed_by IS NULL) <> (changed_by_owner_id IS NULL)`),
    index('price_changes_price_item_id_idx').on(table.priceItemId),
  ],
);

// A group pass alone, or a club card and / or a trainer service. Paid by LiqPay or in cash (trainer confirms)
export const purchases = pgTable(
  'purchases',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id),
    // The member's trainer at purchase time: confirms cash and transfers
    trainerId: uuid('trainer_id').references(() => admins.id),
    method: text('method').notNull(),
    status: text('status').notNull().default('PENDING'),
    totalUah: integer('total_uah').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decidedBy: uuid('decided_by').references(() => admins.id),
    // Group pass bought while booking: the slot to book once paid, and the booking it made
    slotId: uuid('slot_id').references(() => trainingSlots.id),
    bookingId: uuid('booking_id').references(() => bookings.id),
  },
  (table) => [
    index('purchases_member_id_idx').on(table.memberId),
    // «Підтвердьте оплату» (PENDING of own and unassigned clients), stats by payee
    index('purchases_status_idx').on(table.status),
    index('purchases_trainer_id_idx').on(table.trainerId),
    oneOf('purchases_method_check', 'method', ['LIQPAY', 'CASH', 'TRANSFER']),
    oneOf('purchases_status_check', 'status', ['PENDING', 'PAID', 'REJECTED', 'FAILED', 'EXPIRED', 'CANCELLED']),
    check('purchases_total_check', sql`total_uah > 0`),
  ],
);

// Price list values copied at purchase time, so later price changes don't apply
export const purchaseItems = pgTable(
  'purchase_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    purchaseId: uuid('purchase_id')
      .notNull()
      .references(() => purchases.id),
    priceItemId: uuid('price_item_id')
      .notNull()
      .references(() => priceItems.id),
    title: text('title').notNull(),
    optionLabel: text('option_label'),
    amountUah: integer('amount_uah').notNull(),
    discountUah: integer('discount_uah').notNull().default(0),
    // «Постійна знижка» or «Знижка іменинника» taken off this line (a club card for a period), apart from the review
    // discount in discount_uah: amount_uah = price list − discount_uah − permanent_discount_uah
    permanentDiscountUah: integer('permanent_discount_uah').notNull().default(0),
    permanentDiscountKind: text('permanent_discount_kind'),
    // «Спеціальна пропозиція»: the free single gym visit given with a new client's first single trainer service
    // (amount 0, purchases/special-offer.ts); it starts with that training's first mark
    gift: boolean('gift').notNull().default(false),
  },
  (table) => [
    oneOf('purchase_items_permanent_discount_kind_check', 'permanent_discount_kind', DISCOUNT_KINDS),
    index('purchase_items_purchase_id_idx').on(table.purchaseId),
  ],
);

const ACTIVATE_BY_DEFAULT = sql`(CURRENT_DATE + INTERVAL '3 months')::date`;

// Waits (valid_from / valid_until null) until the trainer activates it; burns after activate_by
export const clubCards = pgTable(
  'club_cards',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id),
    purchaseItemId: uuid('purchase_item_id').references(() => purchaseItems.id), // null = added by the trainer
    label: text('label').notNull(),
    validFrom: date('valid_from'),
    validUntil: date('valid_until'),
    durationMonths: integer('duration_months').notNull().default(0),
    // Code always sets it; the default only backfilled old rows
    activateBy: date('activate_by').notNull().default(ACTIVATE_BY_DEFAULT),
    // A waiting «Разове відвідування» burned with a missed single personal / split training (✗ or a cancel under
    // 2 hours) on this date; null = not. «Не списувати» clears it
    forfeitedOn: date('forfeited_on'),
    addedBy: uuid('added_by').references(() => admins.id),
    // A card added at the reception: what was paid there (price list minus the review discount, if any). The gym's
    // money, counted only in «Весь зал». Null = bought in the app (its money is in purchase_items) or added before
    // 2026-11-25, when the reception price wasn't kept
    paidUah: integer('paid_uah'),
    // A reception card's «Постійна знижка» / «Знижка іменинника» (already off paid_uah); null = none
    permanentDiscountUah: integer('permanent_discount_uah'),
    permanentDiscountKind: text('permanent_discount_kind'),
    // How it started (for the developer, no screen; since 2026-11-30, null before and while waiting): BUTTON =
    // «Активувати з сьогодні», PRESENT_MARK = the first ✓ on a personal / split training, RECEPTION = added running
    // from the reception, INVITE = brought over running by an invite. started_by = the trainer, when one pressed it
    startedVia: text('started_via'),
    startedBy: uuid('started_by').references(() => admins.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('club_cards_member_id_idx').on(table.memberId),
    index('club_cards_purchase_item_id_idx').on(table.purchaseItemId),
    oneOf('club_cards_permanent_discount_kind_check', 'permanent_discount_kind', DISCOUNT_KINDS),
    oneOf('club_cards_started_via_check', 'started_via', ['BUTTON', 'PRESENT_MARK', 'RECEPTION', 'INVITE']),
    check('club_cards_paid_uah_check', sql`paid_uah is null or paid_uah >= 0`),
  ],
);

// «Знижка іменинника»: given by a trainer who saw the document, valid only on given_on, once a calendar year.
// Held by a PENDING purchase, used by a PAID one (purchase_id) or a reception card (club_card_id)
export const birthdayDiscounts = pgTable(
  'birthday_discounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id),
    givenOn: date('given_on').notNull(),
    givenByAdminId: uuid('given_by_admin_id')
      .notNull()
      .references(() => admins.id),
    givenAt: timestamp('given_at', { withTimezone: true }).notNull().defaultNow(),
    purchaseId: uuid('purchase_id').references(() => purchases.id),
    clubCardId: uuid('club_card_id').references(() => clubCards.id),
  },
  (table) => [
    index('birthday_discounts_member_id_idx').on(table.memberId),
    index('birthday_discounts_purchase_id_idx').on(table.purchaseId),
  ],
);

// «Запросити нового клієнта»: a trainer brings over a client who already paid (club card, packages) before the app.
// One use, 7 days; only the token's SHA-256 is kept (like trainer invites). payload: MemberInvitePayload
// (member-invites/invite.store.ts). Nothing here counts as money
export const memberInvites = pgTable(
  'member_invites',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tokenHash: text('token_hash').notNull().unique(),
    createdByAdminId: uuid('created_by_admin_id')
      .notNull()
      .references(() => admins.id),
    displayName: text('display_name').notNull(),
    payload: jsonb('payload').notNull(),
    // Becomes members.trainer_note: trainer-only, so kept out of the payload the client's invite page is built from
    trainerNote: text('trainer_note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    usedByMemberId: uuid('used_by_member_id').references(() => members.id),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (table) => [index('member_invites_created_by_admin_id_idx').on(table.createdByAdminId)],
);

// One review discount per member, ever. Held by a PENDING purchase, used by a PAID one (purchase_id)
// or at the reception / bar (used_via)
export const reviewDiscounts = pgTable(
  'review_discounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    memberId: uuid('member_id')
      .notNull()
      .unique()
      .references(() => members.id),
    code: text('code').notNull().unique(),
    givenByAdminId: uuid('given_by_admin_id')
      .notNull()
      .references(() => admins.id),
    givenAt: timestamp('given_at', { withTimezone: true }).notNull().defaultNow(),
    validUntil: date('valid_until').notNull(),
    purchaseId: uuid('purchase_id').references(() => purchases.id),
    usedAt: timestamp('used_at', { withTimezone: true }),
    usedVia: text('used_via'),
    usedByAdminId: uuid('used_by_admin_id').references(() => admins.id),
    clubCardId: uuid('club_card_id').references(() => clubCards.id),
    discountUah: integer('discount_uah'),
  },
  (table) => [
    index('review_discounts_purchase_id_idx').on(table.purchaseId),
    oneOf('review_discounts_used_via_check', 'used_via', ['BAR', 'RECEPTION']),
  ],
);

// A trainer service or group pass. Left = total minus spends. The first attendance mark activates it
// (activated_on = that training's date); not activated by activate_by, it burns
export const packages = pgTable(
  'packages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id),
    // null = brought over by a trainer's invite (paid before the app: no purchase, no money in stats)
    purchaseItemId: uuid('purchase_item_id').references(() => purchaseItems.id),
    // The name of a brought-over package (a bought one takes its purchase line's title)
    label: text('label'),
    addedBy: uuid('added_by').references(() => admins.id),
    trainingType: text('training_type').notNull(),
    total: integer('total').notNull(),
    durationMonths: integer('duration_months').notNull().default(1),
    // Code always sets both; the defaults only backfilled old rows
    purchasedOn: date('purchased_on').notNull().defaultNow(),
    activateBy: date('activate_by').notNull().default(ACTIVATE_BY_DEFAULT),
    activatedOn: date('activated_on'),
    validUntil: date('valid_until'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('packages_member_id_idx').on(table.memberId),
    index('packages_purchase_item_id_idx').on(table.purchaseItemId),
    oneOf('packages_training_type_check', 'training_type', PASS_TYPES),
    check('packages_total_check', sql`total > 0`),
  ],
);

// One training spent by an attendance mark or a late cancellation. Deleting the row (unmark, waive) gives it
// back to the same package
export const packageSpends = pgTable(
  'package_spends',
  {
    bookingId: uuid('booking_id')
      .primaryKey()
      .references(() => bookings.id),
    packageId: uuid('package_id')
      .notNull()
      .references(() => packages.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // Counted every time a package's trainings left are computed
    index('package_spends_package_id_idx').on(table.packageId),
  ],
);

// 'HH:MM' on the 15-minute grid: the booking opening only (the booking-open push runs every 15 minutes)
const QUARTER_HOUR = "'^([01][0-9]|2[0-3]):(00|15|30|45)$'";
// 'HH:MM', any minute: training times
const ANY_MINUTE = "'^([01][0-9]|2[0-3]):[0-5][0-9]$'";

// Weekly group schedule. No row: an empty one, auto-creation off (`loadTrainerSchedule`)
export const trainerSchedules = pgTable(
  'trainer_schedules',
  {
    trainerId: uuid('trainer_id')
      .primaryKey()
      .references(() => admins.id),
    // Same time on every training day
    bookingOpensAt: text('booking_opens_at').notNull().default('14:00'),
    // Create group slots 3 weeks ahead
    autoCreate: boolean('auto_create').notNull().default(false),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  () => [check('trainer_schedules_booking_opens_at_check', sql.raw(`booking_opens_at ~ ${QUARTER_HOUR}`))],
);

// weekday as in Luxon: 1 = Mon ... 7 = Sun
export const trainerScheduleTimes = pgTable(
  'trainer_schedule_times',
  {
    trainerId: uuid('trainer_id')
      .notNull()
      .references(() => admins.id),
    weekday: integer('weekday').notNull(),
    slotTime: text('slot_time').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.trainerId, table.weekday, table.slotTime] }),
    check('trainer_schedule_times_weekday_check', sql`weekday between 1 and 7`),
    check('trainer_schedule_times_slot_time_check', sql.raw(`slot_time ~ ${ANY_MINUTE}`)),
  ],
);

// The trainer's weekly programme: the topic of a weekday's group trainings, for the AI announcement
export const trainerScheduleTopics = pgTable(
  'trainer_schedule_topics',
  {
    trainerId: uuid('trainer_id')
      .notNull()
      .references(() => admins.id),
    weekday: integer('weekday').notNull(),
    topic: text('topic').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.trainerId, table.weekday] }),
    check('trainer_schedule_topics_weekday_check', sql`weekday between 1 and 7`),
    check('trainer_schedule_topics_topic_check', sql`char_length(topic) between 1 and 60`),
  ],
);

// Freezes the card and all packages from started_on to ends_on (exclusive: first day back).
// - approval pushes their dates 30 days ahead at once (freeze_items), so no cron is needed to end it
// - an early unfreeze moves them back by the days left
// - "over" is computed from ends_on, not stored
export const freezes = pgTable(
  'freezes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id),
    status: text('status').notNull().default('REQUESTED'),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
    decidedBy: uuid('decided_by').references(() => admins.id),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    startedOn: date('started_on'),
    endsOn: date('ends_on'),
    unfreezeRequestedAt: timestamp('unfreeze_requested_at', { withTimezone: true }),
    unfreezeDecidedBy: uuid('unfreeze_decided_by').references(() => admins.id),
    unfreezeDecidedAt: timestamp('unfreeze_decided_at', { withTimezone: true }),
  },
  (table) => [
    index('freezes_member_id_idx').on(table.memberId),
    oneOf('freezes_status_check', 'status', ['REQUESTED', 'ACTIVE', 'REJECTED', 'CANCELLED']),
    check('freezes_dates_check', sql`status <> 'ACTIVE' or (started_on is not null and ends_on >= started_on)`),
  ],
);

// A date a freeze pushed: valid_until (active) or activate_by (waiting). An early unfreeze moves exactly these back
export const freezeItems = pgTable(
  'freeze_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    freezeId: uuid('freeze_id')
      .notNull()
      .references(() => freezes.id),
    clubCardId: uuid('club_card_id').references(() => clubCards.id),
    packageId: uuid('package_id').references(() => packages.id),
    field: text('field').notNull(),
  },
  (table) => [
    oneOf('freeze_items_field_check', 'field', ['valid_until', 'activate_by']),
    check('freeze_items_target_check', sql`(club_card_id is null) <> (package_id is null)`),
    index('freeze_items_freeze_id_idx').on(table.freezeId),
  ],
);

// Half refund for a cancel_fee HALF. Online: the training's trainer presses «Повернути», DUE → SENDING
// (compare-and-set, the one refund request), then DONE by the response, the reversed callback or «Перевірити».
// Cash: handed over, then DONE
export const cancelRefunds = pgTable(
  'cancel_refunds',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    bookingId: uuid('booking_id')
      .notNull()
      .unique()
      .references(() => bookings.id),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id),
    purchaseId: uuid('purchase_id')
      .notNull()
      .references(() => purchases.id),
    amountUah: integer('amount_uah').notNull(),
    status: text('status').notNull().default('DUE'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    doneAt: timestamp('done_at', { withTimezone: true }),
    doneBy: uuid('done_by').references(() => admins.id),
    // The owner who handed the cash over (since 2026-11-27 only the owner gives refunds back); done_by = a trainer, before
    doneByOwnerId: uuid('done_by_owner_id').references(() => owners.id),
    // The training's trainer, who refunds or waives; moves to another trainer when this one is disabled
    trainerId: uuid('trainer_id')
      .notNull()
      .references(() => admins.id),
    // The paid payment the refund was sent for, and LiqPay's refund_amount on the order once ours is in
    paymentId: uuid('payment_id').references(() => payments.id),
    expectedRefundedUah: integer('expected_refunded_uah'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    sentBy: uuid('sent_by').references(() => admins.id),
    // LIQPAY = confirmed by LiqPay, CASH = handed over, TRANSFER = sent back by the trainer, MANUAL = trainer checked
    // the LiqPay cabinet; null = before 2026-11
    doneVia: text('done_via'),
    // Error code (API_ERRORS) of the last failed attempt
    lastError: text('last_error'),
    // Safe field subset of the refund API response
    liqpayResponse: jsonb('liqpay_response'),
  },
  (table) => [
    oneOf('cancel_refunds_status_check', 'status', ['DUE', 'SENDING', 'DONE', 'CANCELLED']),
    oneOf('cancel_refunds_done_via_check', 'done_via', ['LIQPAY', 'CASH', 'TRANSFER', 'MANUAL']),
    check('cancel_refunds_amount_check', sql`amount_uah > 0`),
    index('cancel_refunds_trainer_id_idx').on(table.trainerId),
    // The owner's «Повернення»: every DUE one
    index('cancel_refunds_status_idx').on(table.status),
  ],
);

// «Книга грошей» (added 2026-11-30): every movement of money, who paid whom, how much, for what. Append-only, for
// the developer (no screen). Written in the same transaction as the action (money/money-book.ts). LiqPay isn't
// written while it is off; payments before 2026-11-30 weren't copied in. Who pays whom, by kind:
// CASH_RECEIVED = the member → the trainer who pressed «Отримано» (admin_id); TRANSFER_RECEIVED = the member → the
// gym's account, admin_id confirmed it; RECEPTION_CARD = the member → the reception (the gym's money), admin_id added
// the card; REFUND_GIVEN = the owner (owner_id) → the member, a half refund after a late cancellation
export const moneyEvents = pgTable(
  'money_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    kind: text('kind').notNull(),
    amountUah: integer('amount_uah').notNull(),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id),
    adminId: uuid('admin_id').references(() => admins.id),
    ownerId: uuid('owner_id').references(() => owners.id),
    purchaseId: uuid('purchase_id').references(() => purchases.id),
    clubCardId: uuid('club_card_id').references(() => clubCards.id),
    cancelRefundId: uuid('cancel_refund_id').references(() => cancelRefunds.id),
    // What it was for: the lines bought with their discounts, the transfer code, the training refunded
    details: jsonb('details').notNull(),
  },
  (table) => [
    index('money_events_member_id_idx').on(table.memberId),
    index('money_events_at_idx').on(table.at),
    oneOf('money_events_kind_check', 'kind', ['CASH_RECEIVED', 'TRANSFER_RECEIVED', 'RECEPTION_CARD', 'REFUND_GIVEN']),
    check('money_events_amount_uah_check', sql`amount_uah >= 0`),
  ],
);
