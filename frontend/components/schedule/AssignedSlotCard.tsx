"use client";
import { useState } from "react";
import Link from "next/link";
import { api, AssignedSlotView } from "@/lib/api";
import { trainingsCount } from "@/lib/plural";
import { CancellationReasonModal } from "./CancellationReasonModal";
import { ddmm, longDay } from "@/lib/dates";
import { TYPE_LABEL } from "@/lib/trainingTypes";
import { packageEndingWarning } from "@/lib/endingPackages";
import { WarnNote } from "@/components/ui/WarnNote";

interface AssignedSlotCardProps {
  slot: AssignedSlotView;
  onMutate: (fn: () => Promise<unknown>) => void;
}

// Assigned = already booked; paid from a package on the attendance mark. No package left: «Оплатити» to buy one
export function AssignedSlotCard({ slot, onMutate }: AssignedSlotCardProps) {
  const [cancelOpen, setCancelOpen] = useState(false);
  // «Сьогодні останній день пакета» / «Пакет діє до 27.11»: the package ends within 10 days
  const ending = packageEndingWarning(slot.packageEnding);

  return (
    <>
      <div
        className={`rounded-xl border-2 p-5 ${slot.isMyBooking ? "bg-teal/5 border-teal" : "bg-surface border-line"}`}
      >
        <div className="flex items-start justify-between mb-4">
          <div>
            <span className="font-geologica font-semibold text-title text-heading">{slot.slotTime}</span>
            <p className="text-muted text-xs capitalize mt-1">{longDay(slot.localDate)}</p>
          </div>
          <div className="text-right">
            <span className="text-sm text-body">{TYPE_LABEL[slot.trainingType]}</span>
            {slot.trainingType === "split" && (
              <p className="text-muted text-xs mt-1">
                {slot.bookedCount}/{slot.capacity} місць
              </p>
            )}
          </div>
        </div>

        {!slot.isMyBooking ? (
          <p className="text-muted text-sm">Ви скасували це тренування</p>
        ) : (
          <div className="flex flex-col space-y-2">
            {slot.spent ? (
              <p className="text-sm text-body">оплачено</p>
            ) : slot.packageLeft > 0 ? (
              <>
                {!ending?.lastDay && <p className="text-sm text-body">Залишилось {trainingsCount(slot.packageLeft)}</p>}
                {ending && <WarnNote title={ending.title}>{ending.details}</WarnNote>}
                {/* The package pays for the training, the gym needs a club card for that day too */}
                {!slot.hasCard && !slot.started && (
                  <WarnNote title="На цей день у вас немає абонемента в зал">
                    {slot.cardEndsOn && slot.cardBuyFrom
                      ? `Абонемент діє до ${ddmm(slot.cardEndsOn)}. Новий можна купити з ${ddmm(slot.cardBuyFrom)}.`
                      : null}
                  </WarnNote>
                )}
                {!slot.hasCard && !slot.started && !slot.cardEndsOn && (
                  <Link
                    href="/purchases?buy=card"
                    className="btn-primary w-full py-3 rounded-lg text-sm text-center transition-colors"
                  >
                    Купити абонемент
                  </Link>
                )}
              </>
            ) : slot.started ? null : (
              // Nothing to pay for once it has started: the trainer settles it in the hall
              <Link
                href={`/purchases?type=${encodeURIComponent(slot.trainingType)}`}
                className="btn-primary w-full py-3 rounded-lg text-sm text-center transition-colors"
              >
                Оплатити
              </Link>
            )}
            {slot.started ? (
              <p className="text-muted text-sm text-center">Тренування вже почалося</p>
            ) : (
              <button
                type="button"
                onClick={() => setCancelOpen(true)}
                className="btn-danger w-full py-3 rounded-lg text-sm transition-colors"
              >
                Скасувати
              </button>
            )}
          </div>
        )}
      </div>

      {cancelOpen && (
        <CancellationReasonModal
          action="cancel"
          slotId={slot.id}
          assigned
          onDismiss={() => setCancelOpen(false)}
          onConfirm={async (reason) => {
            setCancelOpen(false);
            await onMutate(() => api.cancelBooking(slot.id, reason));
          }}
        />
      )}
    </>
  );
}
