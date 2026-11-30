import { ApiError } from "./api";

// Code → Ukrainian text; codes come from backend/src/common/api-error.ts (a test keeps the lists in step)
export const ERROR_TEXT: Record<string, string> = {
  // Booking, cancelling, moving, guests
  SLOT_FULL: "Місць вже немає, хтось встиг раніше",
  SLOT_CANCELLED: "Цей час скасовано тренером",
  SLOT_NOT_FOUND: "Цього тренування вже немає в розкладі",
  DAY_NOT_SCHEDULED: "Цього дня тренувань немає",
  BOOKING_NOT_OPEN: "Запис ще не відкрився",
  BOOKING_CLOSED: "Час запису вже минув",
  TRAINING_STARTED: "Тренування вже почалося",
  ALREADY_BOOKED_TODAY: "Ви вже записані на цей день",
  ALREADY_ON_SLOT: "Ви вже записані на це тренування",
  CANCELLED_LATE: "Ви скасували це тренування пізно, записатися знову не можна",
  GROUP_PASS_REQUIRED: "Потрібно купити групові тренування: натисніть «Записатись» ще раз",
  GUEST_EXISTS: "Гостя вже додано",
  MEMBERSHIP_FROZEN: "Заморожено: записатися не можна",
  BOOKING_CHANGED: "Запис змінився. Оновіть сторінку й спробуйте ще раз.",
  NO_ACTIVE_BOOKING: "Запису вже немає. Оновіть сторінку.",
  ALREADY_MARKED:
    "Тренер уже відмітив це тренування, скасувати не можна. Якщо це помилка, попросіть тренера зняти відмітку.",
  // Purchases and freezes
  UNPAID_PURCHASE: "У вас уже є покупка, що очікує оплати. Оплатіть або скасуйте її на сторінці «Абонемент і пакети».",
  PURCHASE_PENDING: "Спершу завершіть або скасуйте покупку, що очікує оплати.",
  TRAININGS_LEFT: "Новий пакет можна купити, коли в поточному лишиться 2 тренування або менше.",
  CLUB_CARD_EXISTS: "Новий абонемент можна купити за 2 дні до кінця поточного.",
  CLUB_CARD_REQUIRED: "Спершу потрібен абонемент (клубна карта).",
  PAYMENT_METHOD_OFF: "Цей спосіб оплати зараз вимкнено. Оновіть сторінку й оберіть інший.",
  PURCHASE_DECIDED: "Цю оплату вже підтвердили або відхилили. Оновіть сторінку.",
  NOTHING_TO_FREEZE: "Немає чого заморожувати: абонемента чи тренувань.",
  FREEZE_REQUESTED: "Запит уже надіслано.",
  DISCOUNT_NONE: "Знижки немає",
  DISCOUNT_GIVEN: "Знижку вже видано",
  DISCOUNT_USED: "Знижку вже використано",
  DISCOUNT_HELD: "Знижку застосовано до покупки, що чекає оплати",
  DISCOUNT_EXPIRED: "Знижка згоріла",
  DISCOUNT_NOT_APPLICABLE: "Знижка тут не діє",
  BIRTHDAY_DISCOUNT_GIVEN: "Знижку іменинника цього року вже видано",
  BIRTHDAY_DISCOUNT_NOT_FREE: "Знижка іменинника вже використана або не діє сьогодні",
  DISCOUNT_CHANGED: "Знижка щойно змінилась. Оновіть сторінку і спробуйте ще раз.",
  INVITE_INVALID: "Запрошення недійсне. Попросіть тренера нове.",
  INVITE_FORM_INVALID: "Перевірте дані: дата не може бути в минулому.",
  SPECIAL_OFFER_USED: "Спеціальна пропозиція діє лише для першої покупки",
  // Trainer: calendar, schedule, marks, refunds
  TIME_TAKEN: "На цей час уже є тренування",
  GROUP_HOURS: "Групові можна ставити з 06:00 до 21:00",
  GROUP_GAP: "Між груповими має бути щонайменше година",
  TIME_GRID: "Запис може відкриватися лише о :00, :15, :30 або :45 хвилин",
  TIME_INVALID: "Вкажіть час, наприклад 18:20",
  TIME_PAST: "Цей час уже минув",
  TRAINING_CLOSED: "Тренування закрите: відмітки можна змінювати лише 3 дні після нього",
  NEWER_PACKAGE: "Клієнт уже почав новий пакет, тож повернути тренування в старий не можна",
  ATTENDANCE_MARKED: "Цій людині вже поставили відмітку, її не можна прибрати",
  MEMBER_FROZEN: "Клієнта заморожено на цей день",
  MONEY_RETURNED: "Гроші вже повернено, списання не скасувати.",
  REFUND_IN_PROGRESS: "Повернення вже відправлено.",
  REFUNDED_ELSEWHERE: "З цієї оплати вже повертали гроші. Перевірте в кабінеті оплат.",
  REFUND_DECLINED: "Повернення не прийняли. Спробуйте пізніше або «Не списувати».",
  PAYMENT_PROVIDER_UNREACHABLE: "Не вдалося зв'язатися з оплатою. Спробуйте ще раз.",
  NOT_ONLINE_PAYMENT: "Ця покупка оплачена не онлайн.",
};

export const DEFAULT_ERROR = "Помилка. Спробуйте ще раз.";

// Never shows the backend's English: no code, an unknown one or a network failure gives `fallback`.
// `own` overrides the wording for one place.
export function errorText(err: unknown, fallback = DEFAULT_ERROR, own: Record<string, string> = {}): string {
  const code = err instanceof ApiError ? err.body.code : undefined;
  if (typeof code !== "string") return fallback;
  if (has(own, code)) return own[code];
  return has(ERROR_TEXT, code) ? ERROR_TEXT[code] : fallback;
}

// Own keys only (not "constructor"); Object.hasOwn is missing on iOS before 15.4
const has = (table: Record<string, string>, key: string) => Object.prototype.hasOwnProperty.call(table, key);
