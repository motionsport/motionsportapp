import { TrainingPackage } from "@/lib/api";
import { ddmm } from "@/lib/dates";
import { endingHint } from "@/lib/endingPackages";

// A trainer service's title already names its type
export const packageTitle = (p: TrainingPackage) => (p.trainingType === "group" ? `Групові · ${p.title}` : p.title);

// One circle per training; wraps onto a second row for 10-12
function TrainingDots({ done, total }: { done: number; total: number }) {
  return (
    <div className="flex flex-wrap -m-1 mt-3" role="img" aria-label={`Пройдено ${done} з ${total}`}>
      {Array.from({ length: total }, (_, i) => (
        <span
          key={i}
          className={`m-1 w-7 h-7 rounded-full flex items-center justify-center ${
            i < done ? "bg-teal" : i === done ? "border-2 border-teal" : "border-2 border-muted/50"
          }`}
        >
          {i < done && (
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="3"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="text-on-teal"
              aria-hidden
            >
              <path d="M5 12l5 5 9-10" />
            </svg>
          )}
        </span>
      ))}
    </div>
  );
}

// queued: bought ahead, an older one of that type is spent first
export function PackageCard({ p, queued = false }: { p: TrainingPackage; queued?: boolean }) {
  return (
    <div className="rounded-xl border border-line bg-surface p-4">
      <div className="flex items-baseline justify-between space-x-3">
        <span className="text-heading font-semibold max-sm:text-[16px]">{packageTitle(p)}</span>
        {/* Ending soon: the date turns warn, with a hint under the dots */}
        <span
          className={`text-xs max-sm:text-base whitespace-nowrap ${p.endsInDays ? "text-warn font-semibold" : "text-subtle"}`}
        >
          {p.state === "active" ? `діє до ${ddmm(p.validUntil)}` : `почніть до ${ddmm(p.activateBy)}`}
        </span>
      </div>
      <TrainingDots done={p.total - p.left} total={p.total} />
      <p className="text-body text-xs max-sm:text-base mt-3">
        {p.total - p.left > 0 ? (
          <>
            Пройдено <span className="text-accent font-semibold">{p.total - p.left}</span> з {p.total} · ще {p.left}{" "}
            попереду
          </>
        ) : p.state === "active" ? (
          // Already running with nothing marked yet (brought over by an invite): nothing left to start
          `Ще ${p.left} попереду`
        ) : queued ? (
          // The dots already show how many: no «N попереду»
          "Почнеться після попереднього"
        ) : (
          `Почнеться з першого тренування · ${p.total} попереду`
        )}
      </p>
      {p.endsInDays && <p className="text-warn text-xs max-sm:text-base mt-2">{endingHint(p.endsInDays, p.left)}</p>}
    </div>
  );
}
