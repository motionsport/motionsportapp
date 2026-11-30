import type { MyPurchases } from "@/lib/api";

// A burned or ended club card / package is shown for a week after its last day, so the member sees where it went;
// then it is gone, like a used training. A newer one of the same kind hides it at once
export const LOST_SHOWN_DAYS = 7;

const plusDays = (date: string, days: number) => {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

const recent = (lastDay: string, today: string) => today <= plusDays(lastDay, LOST_SHOWN_DAYS);

// The last club card, burned (not started in time) or ended, while a week has not passed. A day pass burned with a
// missed training is never shown (gone, like a used training); a current card hides it (card is then non-null)
export function lostCard({ card, lastCard }: MyPurchases, today: string) {
  if (card || !lastCard) return null;
  if (lastCard.state === "expired") return recent(lastCard.validUntil, today) ? lastCard : null;
  if (lastCard.state === "burned" && !lastCard.forfeitedOn) return recent(lastCard.activateBy, today) ? lastCard : null;
  return null;
}

// Packages burned or ended with trainings left, while a week has not passed and no package of that type is waiting
// or active (a new one bought)
export function lostPackages({ packages }: MyPurchases, today: string) {
  const current = new Set(
    packages.filter((p) => p.state === "waiting" || p.state === "active").map((p) => p.trainingType),
  );
  return packages.filter((p) => {
    if (p.left <= 0 || current.has(p.trainingType)) return false;
    if (p.state === "expired") return recent(p.validUntil, today);
    if (p.state === "burned") return recent(p.activateBy, today);
    return false;
  });
}
