"use client";
import { useState } from "react";
import Link from "next/link";
import { api, CatalogItem, MyPurchases, TransferDetails as Details } from "@/lib/api";
import { errorText } from "@/lib/apiErrors";
import { Modal } from "@/components/ui/Modal";
import { formatUah, lineName } from "@/lib/prices";
import { TransferDetails } from "@/components/purchases/TransferDetails";
import { DiscountToggle } from "@/components/discount/DiscountToggle";
import { discountPreview, showDiscountToggle } from "@/lib/reviewDiscount";
import { forgetGroupPassPrices, groupPassPrices, keptGroupPassPrices } from "@/lib/groupPassPrices";

// Booking without a group pass: transfer or cash, shown at once with no request (online payment is off; when it is back
// it gets its own button). The prices load only once one is picked, then are kept. The booking is made at once, the
// trainer confirms the money. A method switched off on the server answers PAYMENT_METHOD_OFF
export function GroupPassModal({
  slotId,
  slotTime,
  onDismiss,
  onBooked,
}: {
  slotId: string;
  slotTime: string;
  onDismiss: () => void;
  onBooked: () => void;
}) {
  // Prices: kept from an earlier window, else loaded when transfer or cash is picked
  const [data, setData] = useState<MyPurchases | null>(keptGroupPassPrices);
  // pick: the item for cash or a transfer (`manual`)
  const [step, setStep] = useState<"choose" | "pick" | "booked">("choose");
  const [manual, setManual] = useState<"CASH" | "TRANSFER">("CASH");
  const [transfer, setTransfer] = useState<Details | null>(null);
  const [busy, setBusy] = useState(false);
  const [discountOn, setDiscountOn] = useState(false);
  const [error, setError] = useState("");

  const passes = data?.catalog.groupPasses ?? [];
  const single = passes.find((p) => p.trainingCount === 1);
  const pass = passes.find((p) => (p.trainingCount ?? 0) > 1);
  const manualItems = [single, pass].filter((x): x is CatalogItem => !!x);
  // Review discount on the cash / transfer step only (never online); each item's button shows its own price
  const discount = data?.reviewDiscount;
  const percent = data?.reviewDiscountPercent ?? 0;
  const asGroup = (item: CatalogItem) => [{ section: "group", amountUah: item.amountUah }];
  const canDiscount = manualItems.some((item) => showDiscountToggle(discount?.state, asGroup(item), true, percent));
  const applied = canDiscount && discountOn;

  const choose = (method: "CASH" | "TRANSFER") => {
    setManual(method);
    setStep("pick");
    setError("");
    if (data) return;
    groupPassPrices()
      .then(setData)
      .catch(() => setError("Не вдалося завантажити ціни. Спробуйте ще раз."));
  };

  const buy = async (item: CatalogItem, method: "CASH" | "TRANSFER") => {
    setBusy(true);
    setError("");
    try {
      const { transfer } = await api.createPurchase([item.id], method, { slotId, applyDiscount: applied });
      // A pending purchase now, maybe a used discount: the next window loads the prices again
      forgetGroupPassPrices();
      setData(null);
      setTransfer(transfer ?? null);
      setStep("booked");
      setBusy(false);
      onBooked();
    } catch (err) {
      setError(errorText(err, "Не вдалося оформити покупку. Спробуйте ще раз."));
      setBusy(false);
    }
  };

  return (
    <Modal onDismiss={onDismiss}>
      {step === "booked" ? (
        <>
          <h2 className="font-geologica font-semibold text-lg text-heading mb-1">Записано на {slotTime}</h2>
          {transfer ? (
            <>
              <p className="text-body text-sm mb-4">
                Перекажіть {formatUah(transfer.amountUah)} на рахунок. Тренер підтвердить, коли гроші прийдуть.
                Реквізити є й на сторінці «Абонемент і пакети».
              </p>
              <div className="mb-4">
                <TransferDetails transfer={transfer} />
              </div>
            </>
          ) : (
            <p className="text-body text-sm mb-4">Віддайте гроші тренеру в залі.</p>
          )}
          <button
            type="button"
            onClick={onDismiss}
            className="btn-primary w-full py-3 rounded-lg text-sm font-medium transition-colors"
          >
            Добре
          </button>
        </>
      ) : (
        <>
          <h2 className="font-geologica font-semibold text-lg text-heading mb-1">Групове тренування {slotTime}</h2>
          <div className="mb-4" />

          <div className="flex flex-col space-y-2">
            {step === "choose" ? (
              <>
                <button
                  type="button"
                  onClick={() => choose("TRANSFER")}
                  className="btn-primary w-full py-3 rounded-lg text-sm font-medium transition-colors"
                >
                  Оплатити переказом
                </button>
                <button
                  type="button"
                  onClick={() => choose("CASH")}
                  className="btn-ghost w-full py-3 rounded-lg border text-sm transition-colors"
                >
                  Оплатити готівкою
                </button>
              </>
            ) : !data ? (
              !error && <p className="text-muted text-sm text-center">Завантаження...</p>
            ) : (
              <>
                {canDiscount && discount && (
                  <div className="mb-2">
                    <DiscountToggle code={discount.code} percent={percent} applied={applied} onChange={setDiscountOn} />
                  </div>
                )}
                {manualItems.map((item) => {
                  const { discountUah, payUah } = discountPreview(asGroup(item), percent);
                  return (
                    <button
                      type="button"
                      key={item.id}
                      onClick={() => buy(item, manual)}
                      disabled={busy}
                      className="btn-primary w-full py-3 rounded-lg text-sm font-medium transition-colors disabled:opacity-60"
                    >
                      {lineName(item)} · {formatUah(applied ? payUah : item.amountUah)}
                      {applied && discountUah > 0 && ` (−${formatUah(discountUah)})`}
                    </button>
                  );
                })}
              </>
            )}
          </div>

          {error && (
            <p role="alert" className="text-danger text-sm mt-3">
              {error}{" "}
              {error.includes("Абонемент і пакети") && (
                <Link href="/purchases" className="underline">
                  Відкрити
                </Link>
              )}
            </p>
          )}

          {/* Back a step; the first step closes with the modal's ✕ */}
          {step === "pick" && (
            <button
              type="button"
              onClick={() => setStep("choose")}
              className="btn-ghost w-full py-3 rounded-lg border text-sm transition-colors mt-2"
            >
              Назад
            </button>
          )}
        </>
      )}
    </Modal>
  );
}
