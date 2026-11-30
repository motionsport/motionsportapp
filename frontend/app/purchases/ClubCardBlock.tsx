import { MyPurchases } from "@/lib/api";
import { ddmm } from "@/lib/dates";
import { Badge } from "@/components/ui/Badge";
import { lostCard } from "./recentlyLost";

// The current club card, or for a week the last one burned / ended (recentlyLost.ts); else nothing: the «Купити»
// block offers one
export function ClubCardBlock({ data, today }: { data: MyPurchases; today: string }) {
  const { card } = data;
  const lastCard = lostCard(data, today);
  if (!card && !lastCard) return null;
  const [badge, badgeText, label, hint] = card
    ? card.state === "active"
      ? ["ok" as const, "Діє", card.label, `До ${ddmm(card.validUntil)}`]
      : [
          "warn" as const,
          "Чекає активації",
          card.label,
          `Абонемент почне діяти, коли прийдете в зал. Встигніть до ${ddmm(card.activateBy)}`,
        ]
    : lastCard?.state === "expired"
      ? ["danger" as const, "Закінчилась", lastCard.label, `Діяла до ${ddmm(lastCard.validUntil)}`]
      : ["danger" as const, "Згоріла", lastCard!.label, "Не активована вчасно. Купіть нову, щоб займатися в залі"];

  return (
    <div className="rounded-xl border border-line bg-surface p-4">
      <div className="flex items-center justify-between space-x-3">
        <span className="text-heading font-semibold max-sm:text-[16px]">Абонемент (клубна карта)</span>
        <Badge tone={badge} size="status" className="whitespace-nowrap">
          {badgeText}
        </Badge>
      </div>
      {label && <p className="text-body mt-2 max-sm:text-[16px]">{label}</p>}
      <p className="text-subtle text-xs max-sm:text-base mt-2">{hint}</p>
    </div>
  );
}
