import { describe, expect, it } from "vitest";
import { buyableServiceTypes } from "./buyable";

const canBuy = (personal: boolean, split: boolean) => ({ clubCard: true, group: true, personal, split });

describe("buyableServiceTypes", () => {
  it("the types the backend allows, in a fixed order", () => {
    expect(buyableServiceTypes(canBuy(true, true))).toEqual(["personal", "split"]);
    expect(buyableServiceTypes(canBuy(false, true))).toEqual(["split"]);
    expect(buyableServiceTypes(canBuy(true, false))).toEqual(["personal"]);
    expect(buyableServiceTypes(canBuy(false, false))).toEqual([]);
  });
});
