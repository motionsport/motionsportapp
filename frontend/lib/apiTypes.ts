// Request / response types of lib/api.ts

export type TrainingType = "group" | "personal" | "split";

export interface AdminMember {
  id: string;
  memberCode: string;
  displayName: string;
  trainerNote: string | null;
  trainerId: string | null; // null = unassigned, visible to every trainer
  createdAt: string;
  recentCancellations: number; // own cancellations, last 30 days, moves excluded
  // active: valid until `until`; waiting: must be activated by `until` or it burns
  clubCard: { state: "waiting" | "active"; until: string } | null;
  packagesLeft: { trainingType: TrainingType; left: number }[]; // usable packages only
  frozenUntil: string | null; // last frozen day, if frozen today
}

export interface MemberVisit {
  bookingId: string;
  localDate: string;
  slotTime: string;
  trainingType: TrainingType;
  attendance: AttendanceStatus;
}

export interface Trainer {
  id: string;
  username: string;
  createdAt: string;
  disabledAt: string | null;
}

// An unused invite link (only the owner invites)
export interface TrainerInvite {
  id: string;
  createdAt: string;
  expiresAt: string;
}

// One price list for all trainers; purchases copy the amounts
export type PriceSection = "club_card" | "assigned" | "group";

export interface PriceItem {
  id: string;
  section: PriceSection;
  title: string;
  optionLabel: string | null; // null for a single-option item
  amountUah: number;
  updatedBy: string | null; // trainer username; null = never changed since the seed
  updatedAt: string | null;
}

// «Розклад групових»: weekday 1 = Mon … 7 = Sun; autoCreate adds the trainings 3 weeks ahead
export interface TrainerSchedule {
  bookingOpensAt: string; // "HH:MM"
  autoCreate: boolean;
  times: { weekday: number; slotTime: string }[];
  // The weekly programme: a weekday's topic for the AI announcement
  topics: { weekday: number; topic: string }[];
}

// A schedule training not added on save
export interface SkippedTraining {
  date: string; // "YYYY-MM-DD"
  slotTime: string;
  reason: "cancelled" | "taken";
}

// Member-facing: no trainer names
// durationMonths: from activation, 0 = that day only («Разове відвідування»); null for items without one
export type PriceListItem = Omit<PriceItem, "updatedBy" | "updatedAt"> & {
  durationMonths?: number | null;
  trainingCount?: number | null; // a package's size; null for a club card
  trainingType?: TrainingType | null; // a package's type; null for a club card
};

export interface PriceChange {
  id: string;
  title: string;
  optionLabel: string | null;
  oldAmountUah: number;
  newAmountUah: number;
  changedBy: string;
  changedAt: string;
}

// Purchases. Nothing starts on payment: a card waits for the trainer to activate it, a package for its first
// attendance mark. Not activated within a month, it burns.

export type PurchaseMethod = "LIQPAY" | "CASH" | "TRANSFER";

// The gym's account and what to put in the transfer; bankLinks open that bank's app with the details filled in
export interface TransferDetails {
  recipient: string;
  iban: string;
  taxId: string;
  amountUah: number;
  code: string; // «MG-1A2B3C4D», the trainer finds the money by it
  purpose: string;
  bankLinks: { privat24: string; monobank: string };
}
export type AssignedType = Exclude<TrainingType, "group">;

export interface LiqPayCheckout {
  data: string;
  signature: string;
}

export interface CatalogItem {
  id: string;
  title: string;
  optionLabel: string | null;
  amountUah: number;
  durationMonths: number | null; // months from activation (0 = that day only)
  trainingType: TrainingType | null; // trainer service or group pass
  trainingCount: number | null;
}

export type CardState = "waiting" | "active" | "expired" | "burned";
export type PassState = CardState | "used";

// Dates (YYYY-MM-DD) exist only once activated; narrowing on `state` proves it (backend: purchases/validity.ts)
type NotActivated = { validFrom: null; validUntil: null };
type Activated = { validFrom: string; validUntil: string };

// A card waiting or active; activateBy = last day to activate a waiting one; durationMonths 0 = «Разове відвідування»
export type ClubCard = { id: string; label: string; activateBy: string; durationMonths: number } & (
  { state: "waiting"; validUntil: null } | { state: "active"; validUntil: string }
);

// forfeitedOn: a «Разове відвідування» burned with a missed single training on that date (state burned)
export type AdminClubCard = {
  id: string;
  label: string;
  activateBy: string;
  forfeitedOn: string | null;
  source: "purchase" | "manual";
  canActivate: boolean; // «Активувати з сьогодні»: next in the queue, no other card running today
} & (({ state: "waiting" | "burned" } & NotActivated) | ({ state: "active" | "expired" } & Activated));

// The first attendance mark activates a package, so a used one is always activated
export type TrainingPackage = {
  id: string;
  trainingType: TrainingType;
  title: string;
  total: number;
  left: number;
  purchasedOn: string;
  activateBy: string;
  endsInDays: number | null; // «Пакет скоро закінчиться»: days left counting today, 10 or fewer
  createdAt: string;
} & (
  | { state: "waiting" | "burned"; activatedOn: null; validUntil: null }
  | { state: "active" | "expired" | "used"; activatedOn: string; validUntil: string }
);

export interface PurchaseLine {
  section?: PriceSection;
  title: string;
  optionLabel: string | null;
  amountUah: number; // what is paid, the review discount already taken off
  discountUah?: number; // the review discount on this line (0 = none)
  permanentDiscountUah?: number; // «Постійна знижка» / «Знижка іменинника» on this line (0 = none)
  permanentDiscountKind?: DiscountKind | null;
  gift?: boolean; // «Спеціальна пропозиція»: the free single gym visit (0 ₴)
}

export interface Purchase {
  id: string;
  method: PurchaseMethod;
  status: "PENDING" | "PAID" | "REJECTED" | "FAILED" | "EXPIRED" | "CANCELLED";
  totalUah: number;
  createdAt: string;
  lines: PurchaseLine[];
}

// Cash or transfer the trainer confirms
export interface CashRequest extends Purchase {
  memberId: string;
  displayName: string;
  code: string; // in the transfer purpose
}

export interface MemberPurchases {
  canAddCard: boolean; // «+ Додати абонемент з рецепції»: the same rule as buying in the app
  cards: AdminClubCard[];
  packages: TrainingPackage[];
  purchases: (Purchase & { decidedBy: string | null })[];
  reviewDiscount: DiscountView | null;
  reviewDiscountPercent: number;
  permanentDiscountPercent: number;
  permanentDiscountKind: PermanentKind | null; // the client's mark
  birthdayDiscount: BirthdayDiscount | null; // this calendar year's
  permanentDiscount: PermanentDiscountNow | null; // what a reception card gets today
}

// «Постійна знижка» (backend permanent-discounts/rules.ts): a trainer's mark on the client
// «Запросити нового клієнта»: what the trainer fills in (clubCard.validUntil null = waits for activation)
export interface MemberInviteForm {
  displayName: string;
  clubCard: { priceItemId: string; validUntil: string | null } | null;
  packages: { priceItemId: string; left: number; validUntil: string }[];
  permanentDiscount: PermanentKind | null;
  trainerNote: string | null; // becomes the client's «Примітка»: trainer-only, the client never sees it
}
// The link's token is shown only here (create, or «QR» on a waiting invite, which replaces the link)
export interface MemberInviteLink {
  id: string;
  token: string;
  displayName: string;
  expiresAt: string;
}
export interface MemberInviteRow {
  id: string;
  displayName: string;
  expiresAt: string;
}
// The client's page before the PIN
export interface MemberInvitePreview {
  displayName: string;
  clubCard: { label: string; validUntil: string | null } | null;
  packages: { trainingType: TrainingType; label: string; left: number; validUntil: string }[];
}

// The owner's «Клієнти» row; disabledAt set = «вимкнено» (can't sign in, trainers don't see them)
export interface OwnerMember {
  id: string;
  displayName: string;
  memberCode: string;
  trainer: string | null; // the trainer's username
  createdAt: string;
  disabledAt: string | null;
}

export type PermanentKind = "ZSU" | "STUDENT" | "PENSIONER" | "FAMILY";
export type DiscountKind = PermanentKind | "BIRTHDAY";
// «Знижка іменинника»: valid only on givenOn, once a calendar year
export type BirthdayDiscount = { givenOn: string; state: "free" | "held" | "used" | "expired" };
// The 10% a club card for a period gets today (the mark, else a free birthday one); the percent comes from the backend
export type PermanentDiscountNow = { kind: DiscountKind; percent: number };
// PUT /admin/members/:id/permanent-discount and POST …/birthday-discount answer with this
export type PermanentDiscountState = { percent: number; kind: PermanentKind | null; birthday: BirthdayDiscount | null };

export interface MyPurchases {
  catalog: { clubCards: CatalogItem[]; services: CatalogItem[]; groupPasses: CatalogItem[] };
  // Waiting or active, in the order they start: the running one, then the ones waiting their turn
  cards: ClubCard[];
  // What can be bought now: the next one only near the end of the current one (backend buy-ahead.ts)
  canBuy: { clubCard: boolean; group: boolean; personal: boolean; split: boolean };
  // Latest card in any state, to say it burned / expired when there is no current one
  lastCard:
    | ({ label: string; activateBy: string; forfeitedOn: string | null } & (
        { state: "waiting" | "burned"; validUntil: null } | { state: "active" | "expired"; validUntil: string }
      ))
    | null;
  packages: TrainingPackage[];
  pending: (Purchase & { transfer: TransferDetails | null }) | null;
  hasTrainer: boolean; // cash goes to the member's trainer, or without one to any trainer in the gym
  methods: { liqpay: boolean; cash: boolean; transfer: boolean }; // switched on
  reviewDiscount: DiscountView | null;
  reviewDiscountPercent: number;
  // «Спеціальна пропозиція» for a new client (never had a club card or package): the single trainer services it is
  // for; null = not offered
  specialOffer: { serviceIds: string[] } | null;
  permanentDiscount: PermanentDiscountNow | null; // goes on a club card for a period by itself
}

// Review discount (5% for a Google review), one per member. held = a PENDING purchase has it
export type DiscountState = "free" | "held" | "used" | "expired";

export interface DiscountView {
  code: string; // «MG5K7Q2»
  validUntil: string; // YYYY-MM-DD, the last day
  givenAt: string;
  givenBy: string;
  state: DiscountState;
  usedAt: string | null;
  usedVia: "BAR" | "RECEPTION" | "PURCHASE" | null;
  usedOn: { title: string; discountUah: number } | null;
}

// until = last frozen day; null until the trainer approves
export interface MyFreeze {
  freeze:
    | ({ id: string } & (
        | { state: "requested"; startedOn: null; until: null }
        | { state: "active" | "unfreeze_requested"; startedOn: string; until: string }
      ))
    | null;
  canFreeze: boolean; // a card or trainings to freeze, and no open freeze
}

// until: last frozen day (for a pending freeze: if approved today)
export interface FreezeRequest {
  id: string;
  memberId: string;
  displayName: string;
  kind: "freeze" | "unfreeze";
  requestedAt: string;
  startedOn: string | null;
  until: string;
}

export interface MemberFreeze {
  id: string;
  status: "REQUESTED" | "ACTIVE" | "ENDED" | "REJECTED" | "CANCELLED";
  requestedAt: string;
  startedOn: string | null;
  until: string | null; // last frozen day
  unfreezeRequested: boolean;
  decidedBy: string | null;
}

// Revenue of the trainer's paid purchases, by month paid
export interface Revenue {
  clubCards: number;
  personal: number;
  split: number;
  group: number;
  total: number; // money the gym actually has: received (every discount already off) minus the refunds handed back
  discount: number; // what the review discounts knocked off
  discounted: number; // purchase lines with a review discount
  permanentDiscount: number; // what «Постійні знижки» and «Знижка іменинника» knocked off
  gifts: number; // «Спеціальна пропозиція»: single gym visits given free
  refunds: number; // half refunds after a late cancellation handed back, in the month given back
}

export type RevenueByMonth = { allTime: Revenue; months: (Revenue & { month: string })[] }; // months: "2026-10", newest first

// The owner's «Статистика залу»: every trainer (disabled ones too) and money no trainer is credited with
export interface GymStats {
  trainers: {
    id: string;
    username: string;
    disabledAt: string | null;
    revenue: RevenueByMonth;
    present: { allTime: number; months: { month: string; present: number }[] }; // people ✓, guests too
  }[];
  unassigned: { revenue: RevenueByMonth };
  // Club cards added at the reception (the gym's money, no trainer's), by the month added: only in «Весь зал»
  reception: { revenue: RevenueByMonth };
  // Given by given_at, used by the day used; a purchase counts once paid
  reviewDiscounts: { allTime: DiscountSummary; months: ({ month: string } & DiscountSummary)[] };
}

export interface DiscountSummary {
  given: number;
  bar: number;
  reception: number;
  receptionUah: number;
  purchases: number;
  purchasesUah: number;
}

export interface TrainerStats {
  revenue: RevenueByMonth;
  // Club cards this trainer added at the reception, by the month added: the gym's money, shown apart
  reception: RevenueByMonth;
  // «Відвідувань»: ✓ marks on the trainer's trainings (guests too), days before today, by month
  present: { allTime: number; months: { month: string; present: number }[] };
  busiestDays: { localDate: string; present: number }[];
  weekdays: { weekday: number; days: number; avgPresent: number }[]; // weekday 1 = Mon … 7 = Sun
}

// The member's own cancellation or move, with their reason
export interface Cancellation {
  bookingId: string;
  displayName: string;
  reason: string;
  cancelledAt: string | null;
  switchedToTime: string | null; // null = cancelled, otherwise moved to that time
  // Late-cancellation fee: FULL = spent; HALF = spent, half a single training refunded
  fee: {
    kind: "FULL" | "HALF";
    waived: boolean;
    refundUah: number | null;
    refundDone: boolean;
    refundSending: boolean;
  } | null;
}

// Fee if cancelled now (null = free); single = a single training rather than a pass
export interface CancelFeePreview {
  fee: "FULL" | "HALF" | null;
  single: boolean;
  // A single personal / split training under 2 hours: the waiting «Разове відвідування» goes with it
  dayPass?: boolean;
  refundUah: number | null;
  // From the 3rd own cancellation in 30 days of a training a package pays for: «Скасувань за місяць: 3»
  cancelNumber: number | null;
  // That package's end, once started
  packUntil: string | null;
}

// The owner's «Повернення»: half refund of a late-cancelled single assigned training, still to hand over in cash
export interface OwnerRefund {
  id: string;
  memberId: string;
  displayName: string;
  trainer: string; // the training's trainer (username)
  amountUah: number;
  createdAt: string;
  localDate: string;
  slotTime: string;
  trainingType: TrainingType;
}

export interface MemberCancellation extends Cancellation {
  localDate: string;
  slotTime: string;
}

export type PaymentStatus = "PENDING" | "PAID" | "FAILED" | "EXPIRED" | "REPLACED";

// Who a session belongs to (backend auth/roles.ts ROLES)
export type Role = "member" | "admin" | "owner";

export interface MeResponse {
  type: Role;
  id: string;
  memberCode?: string;
  displayName?: string;
  username?: string;
  email?: string; // owner
  name?: string; // owner
}

export interface SlotView {
  id: string;
  slotTime: string;
  status: "ACTIVE" | "CANCELLED";
  trainingType: TrainingType;
  capacity: number;
  norm: number; // counters show bookedCount / norm («9/8»); a group books past it up to capacity
  bookedCount: number;
  isMyBooking: boolean;
  isMyVacancyAlert?: boolean;
  started?: boolean; // no booking, cancelling or switching after the start
  // Member schedule only: booking for this training opens here (a morning one: the day before) and is open now
  bookingOpenAt?: string;
  bookingOpen?: boolean;
  myGuest?: { name: string } | null;
  lateCancelled?: boolean; // cancelled late: can't book it again
}

// Personal / split slot the trainer assigned this member to
export interface AssignedSlotView {
  id: string;
  localDate: string;
  slotTime: string;
  trainingType: AssignedType;
  capacity: number;
  bookedCount: number;
  isMyBooking: boolean;
  spent: boolean; // paid from a package (attendance marked)
  packageLeft: number; // trainings left in usable packages of this type
  // The package that pays for it ends within 10 days (endsInDays 1 = today), else null
  packageEnding: { validUntil: string; endsInDays: number } | null;
  started: boolean;
  hasCard: boolean; // a club card lets the member into the gym that day (active over it, or waiting)
  cardEndsOn: string | null; // the card active today ends before the training, a new one can't be bought yet
  cardBuyFrom: string | null; // from that day a new one can be bought (2 days before cardEndsOn)
}

export interface EndingPackage {
  trainingType: TrainingType;
  left: number;
  validUntil: string;
  endsInDays: number;
}

export interface BookingReminder {
  from: string; // shown from here (3 hours before the first group training)
  softDeadline: string; // the countdown ends here (an hour before it), then «Запис ще відкритий, встигніть!»
  firstStart: string; // gone once it starts
}

// The next day's morning group trainings: they open with this day's evening (the day before), shown as «Завтра зранку»
export interface NextMorning {
  localDate: string;
  bookingWindowOpen: boolean;
  bookingOpenAt: string;
  bookingCloseAt: string;
  slots: SlotView[];
  groupPassLeft: number;
  frozen: boolean;
}

// localDate null: no group training ahead (assigned ones may still be listed)
export interface ScheduleNext {
  localDate: string | null;
  status: string | null;
  bookingWindowOpen: boolean;
  bookingOpenAt: string | null;
  bookingCloseAt: string | null;
  slots: SlotView[]; // group slots of that day
  assignedSlots?: AssignedSlotView[];
  groupPassLeft: number; // 0 = booking offers to buy a group pass
  frozenUntil: string | null; // last frozen day; no booking while frozen
  endingPackages: EndingPackage[]; // «Пакет скоро закінчиться»; none while frozen
  // «Сьогодні тренування» banner: today, not booked, a group package left (moments, ISO)
  bookingReminder: BookingReminder | null;
  nextMorning?: NextMorning | null;
  serverTime: string;
  announcement?: string | null;
}

export interface AnnouncementExample {
  id: string;
  text: string;
  createdAt: string;
}

export interface Announcement {
  id: string;
  trainingDayId: string;
  text: string | null;
  source: string | null;
  publishedAt: string | null;
  updatedAt: string;
}

export interface RegisterResponse {
  memberCode: string;
  recoveryCode: string;
}

export interface LoginResponse {
  memberCode: string;
  displayName: string;
}

export type AttendanceStatus = "PRESENT" | "ABSENT" | "UNMARKED";

export interface AdminParticipant {
  bookingId: string;
  displayName: string;
  attendanceStatus: AttendanceStatus;
  switchedFromTime: string | null; // moved here from that time
  guestOf: string | null; // guest: the member's name; bookingId is then the guest's id
  noGymCard: boolean; // personal / split: no club card lets them into the gym that day («немає абонемента»)
}

export interface AdminSlotView {
  id: string;
  slotTime: string;
  status: "ACTIVE" | "CANCELLED";
  trainingType: TrainingType;
  capacity: number;
  norm: number; // counters show bookedCount / norm («9/8»); a group books past it up to capacity
  bookedCount: number;
  participants: AdminParticipant[];
  cancellations: Cancellation[];
  // Today page, group trainings only: when booking opens (a morning one: the day before), for the booking badge
  bookingOpenAt?: string;
  started?: boolean;
}

export interface AdminSchedule {
  localDate: string;
  status: string;
  bookingWindowOpen: boolean;
  bookingOpenAt: string;
  bookingCloseAt: string;
  slots: AdminSlotView[];
  serverTime: string;
}

export interface HistoryDay {
  localDate: string;
  status: "SCHEDULED" | "CANCELLED";
  slots: AdminSlotView[];
}

export interface CalendarSlot {
  localDate: string;
  slotId: string;
  slotTime: string;
  // A cancelled group training is shown as members see it («Скасовано»), unless its time was added again
  status: "ACTIVE" | "CANCELLED";
  trainingType: TrainingType;
  bookedCount: number;
  capacity: number;
  norm: number; // counters show bookedCount / norm («9/8»); a group books past it up to capacity
  // Assigned slots only. booked false = cancelled; spent = paid from a package
  // noGymCard: no club card lets them into the gym that day («немає абонемента»)
  members: {
    id: string;
    displayName: string;
    booked: boolean;
    spent: boolean;
    packageLeft: number;
    noGymCard: boolean;
  }[];
}
