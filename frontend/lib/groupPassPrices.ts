import { api, type MyPurchases } from "./api";

// The group pass window's prices (and the review discount), loaded only when the member picks transfer or cash, then
// kept for the session. A purchase changes them (a pending purchase, a used discount), so buying forgets them
let kept: MyPurchases | null = null;

export async function groupPassPrices(): Promise<MyPurchases> {
  kept ??= await api.getPurchases();
  return kept;
}

export function keptGroupPassPrices(): MyPurchases | null {
  return kept;
}

export function forgetGroupPassPrices() {
  kept = null;
}
