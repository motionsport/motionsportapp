import { ClubCard, MyPurchases } from "@/lib/api";
import { ddmm } from "@/lib/dates";
import { Badge } from "@/components/ui/Badge";
import { lostCard } from "./recentlyLost";

type Tone = "ok" | "warn" | "danger" | "none";

// A waiting card behind another (bought ahead, or several «Разове відвідування») starts only after it
function cardLine(card: ClubCard, queued: boolean): [Tone, string, string] {
  if (card.state === "active") return ["ok", "Діє", `До ${ddmm(card.validUntil)}`];
  if (queued) {
    return [
      "none",
      "У черзі",
      `Почне діяти після попереднього, коли прийдете в зал. Встигніть до ${ddmm(card.activateBy)}`,
    ];
  }
  return [
    "warn",
    "Чекає активації",
    `Абонемент почне діяти, коли прийдете в зал. Встигніть до ${ddmm(card.activateBy)}`,
  ];
}

function CardBox({ tone, badge, label, hint }: { tone: Tone; badge: string; label: string; hint: string }) {
  return (
    <div className="rounded-xl border border-line bg-surface p-4">
      <div className="flex items-center justify-between space-x-3">
        <span className="text-heading font-semibold max-sm:text-[16px]">Абонемент (клубна карта)</span>
        <Badge tone={tone} size="status" className="whitespace-nowrap">
          {badge}
        </Badge>
      </div>
      {label && <p className="text-body mt-2 max-sm:text-[16px]">{label}</p>}
      <p className="text-subtle text-xs max-sm:text-base mt-2">{hint}</p>
    </div>
  );
}

// The club cards in the order they start, or for a week the last one burned / ended (recentlyLost.ts); else
// nothing: the «Купити» block offers one
export function ClubCardBlock({ data, today }: { data: MyPurchases; today: string }) {
  if (data.cards.length > 0) {
    return (
      <>
        {data.cards.map((card, i) => {
          const [tone, badge, hint] = cardLine(card, i > 0);
          return <CardBox key={card.id} tone={tone} badge={badge} label={card.label} hint={hint} />;
        })}
      </>
    );
  }
  const lastCard = lostCard(data, today);
  if (!lastCard) return null;
  return lastCard.state === "expired" ? (
    <CardBox tone="danger" badge="Закінчилась" label={lastCard.label} hint={`Діяла до ${ddmm(lastCard.validUntil)}`} />
  ) : (
    <CardBox
      tone="danger"
      badge="Згоріла"
      label={lastCard.label}
      hint="Не активована вчасно. Купіть нову, щоб займатися в залі"
    />
  );
}
