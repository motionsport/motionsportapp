import { describe, expect, it } from "vitest";
import type { MyPurchases } from "@/lib/api";
import { lostCard, lostPackages } from "./recentlyLost";

const data = (over: Partial<MyPurchases>) => ({ cards: [], lastCard: null, packages: [], ...over }) as MyPurchases;
const ended = {
  label: "Повний день · 1 місяць",
  activateBy: "2026-12-20",
  forfeitedOn: null,
  state: "expired" as const,
};
const pack = (over: Record<string, unknown>) =>
  ({
    trainingType: "personal",
    left: 3,
    total: 8,
    activateBy: "2026-11-10",
    validUntil: "2026-11-20",
    ...over,
  }) as never;

describe("lostCard (a burned / ended club card for a week)", () => {
  it("ended: shown until 7 days after its last day", () => {
    const d = data({ lastCard: { ...ended, validUntil: "2026-11-20" } });
    expect(lostCard(d, "2026-11-27")).not.toBeNull();
    expect(lostCard(d, "2026-11-28")).toBeNull();
  });

  it("burned (not started in time): counted from activate_by", () => {
    const d = data({ lastCard: { ...ended, state: "burned", activateBy: "2026-11-20", validUntil: null } });
    expect(lostCard(d, "2026-11-27")).not.toBeNull();
    expect(lostCard(d, "2026-11-28")).toBeNull();
  });

  it("a day pass burned with a missed training, or a new card bought: nothing", () => {
    const burned = { ...ended, state: "burned" as const, validUntil: null };
    expect(lostCard(data({ lastCard: { ...burned, forfeitedOn: "2026-11-27" } }), "2026-11-27")).toBeNull();
    const card = {
      id: "c",
      label: "x",
      activateBy: "2026-12-01",
      durationMonths: 1,
      state: "waiting" as const,
      validUntil: null,
    };
    expect(
      lostCard(data({ cards: [card], lastCard: { ...burned, activateBy: "2026-11-27" } }), "2026-11-27"),
    ).toBeNull();
  });
});

describe("lostPackages (burned / ended with trainings left, for a week)", () => {
  it("ended or burned: a week after its last day", () => {
    const d = data({ packages: [pack({ state: "expired" }), pack({ state: "burned", activateBy: "2026-11-25" })] });
    expect(lostPackages(d, "2026-11-27")).toHaveLength(2);
    expect(lostPackages(d, "2026-12-01")).toHaveLength(1);
  });

  it("a new package of that type bought: hidden; another type stays", () => {
    const d = data({
      packages: [
        pack({ state: "expired" }),
        pack({ state: "waiting" }),
        pack({ state: "expired", trainingType: "split" }),
      ],
    });
    expect(lostPackages(d, "2026-11-21").map((p) => p.trainingType)).toEqual(["split"]);
  });

  it("nothing left: not shown", () => {
    expect(lostPackages(data({ packages: [pack({ state: "expired", left: 0 })] }), "2026-11-21")).toEqual([]);
  });
});
