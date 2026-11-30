import type { AssignedType, MyPurchases } from "@/lib/api";

const SERVICE_TYPES: AssignedType[] = ["personal", "split"];

// The trainer service types that can be bought now: the backend decides per type (buy-ahead.ts: the next one once
// the current package has 2 or fewer left; singles several at a time)
export function buyableServiceTypes(canBuy: MyPurchases["canBuy"]): AssignedType[] {
  return SERVICE_TYPES.filter((type) => canBuy[type]);
}
