"use client";
import { useState } from "react";
import { api, SkippedTraining, TrainerSchedule } from "@/lib/api";
import { PageLayout } from "@/components/ui/PageLayout";
import { AdminMenu } from "@/components/admin/AdminMenu";
import { Badge } from "@/components/ui/Badge";
import { errorText } from "@/lib/apiErrors";
import { trainingsCount } from "@/lib/plural";
import { useAdminData } from "@/lib/useAdminData";
import { opensAtError } from "./opensAt";

// Backend numbering: 1 = Mon … 7 = Sun
const WEEKDAYS = [
  { n: 1, short: "Пн" },
  { n: 2, short: "Вт" },
  { n: 3, short: "Ср" },
  { n: 4, short: "Чт" },
  { n: 5, short: "Пт" },
  { n: 6, short: "Сб" },
  { n: 7, short: "Нд" },
];

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const TIME_FIELD = "input-field border rounded-lg px-3 py-2 text-sm focus:outline-none";

const SKIP_REASONS: Record<SkippedTraining["reason"], string> = {
  cancelled: "скасовано в календарі",
  taken: "час зайнятий іншим тренуванням",
};

// Skipped trainings: one line per date and reason. No counts from the server: nothing was added now
// (the trainings appear on the next schedule load)
function savedText(autoCreate: boolean, added?: number, skipped?: SkippedTraining[]) {
  if (!autoCreate || added === undefined || skipped === undefined)
    return { text: "Збережено", skipped: [], skippedCount: 0 };
  if (added === 0 && skipped.length === 0)
    return { text: "Збережено. Усі тренування вже в календарі", skipped: [], skippedCount: 0 };
  const lines: { key: string; date: string; times: string[]; reason: string }[] = [];
  for (const s of skipped) {
    const key = `${s.date}|${s.reason}`;
    const line = lines.find((l) => l.key === key);
    if (line) line.times.push(s.slotTime);
    else lines.push({ key, date: s.date, times: [s.slotTime], reason: SKIP_REASONS[s.reason] });
  }
  return {
    text: `Збережено. У календар додано ${trainingsCount(added)}`,
    skipped: lines.map((l) => `${shortDate(l.date)} о ${listTimes(l.times)} (${l.reason})`),
    skippedCount: skipped.length,
  };
}

// "10:00, 15:00 і 17:00"
function listTimes(times: string[]) {
  return times.length > 1 ? `${times.slice(0, -1).join(", ")} і ${times[times.length - 1]}` : times[0];
}

// "вт 27.10"
function shortDate(date: string) {
  const d = new Date(date + "T12:00:00");
  const weekday = d.toLocaleDateString("uk-UA", { weekday: "short" });
  return `${weekday} ${String(d.getDate()).padStart(2, "0")}.${String(d.getMonth() + 1).padStart(2, "0")}`;
}

export default function GroupSchedulePage() {
  const { data: schedule, setData: setSchedule, error: fetchError } = useAdminData(api.getMySchedule);
  const loadError = fetchError != null;
  // Weekday whose «+ час» field is open
  const [adding, setAdding] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  // Result of the last save; cleared on edit
  const [saved, setSaved] = useState<ReturnType<typeof savedText> | null>(null);
  // Changed since loaded or last saved: «Є незбережені зміни» over «Зберегти»
  const [dirty, setDirty] = useState(false);

  const change = (next: TrainerSchedule) => {
    setSchedule(next);
    setSaved(null);
    setError("");
    setDirty(true);
  };

  const timesOf = (weekday: number) =>
    (schedule?.times ?? [])
      .filter((t) => t.weekday === weekday)
      .map((t) => t.slotTime)
      .sort();

  const addTime = (weekday: number) => {
    if (!schedule) return;
    if (!TIME_RE.test(draft)) return setError("Вкажіть час, наприклад 18:20");
    if (!timesOf(weekday).includes(draft)) {
      change({ ...schedule, times: [...schedule.times, { weekday, slotTime: draft }] });
    }
    setAdding(null);
    setDraft("");
  };

  // The weekday's topic for the AI announcement; empty = none (the general text)
  const topicOf = (weekday: number) => schedule?.topics.find((t) => t.weekday === weekday)?.topic ?? "";
  const setTopic = (weekday: number, topic: string) => {
    if (!schedule) return;
    const others = schedule.topics.filter((t) => t.weekday !== weekday);
    change({ ...schedule, topics: topic ? [...others, { weekday, topic }] : others });
  };

  const removeTime = (weekday: number, slotTime: string) => {
    if (!schedule) return;
    change({
      ...schedule,
      times: schedule.times.filter((t) => !(t.weekday === weekday && t.slotTime === slotTime)),
    });
  };

  const save = async () => {
    if (!schedule) return;
    const opensError = opensAtError(schedule.bookingOpensAt);
    if (opensError) return setError(opensError);
    setSaving(true);
    setError("");
    try {
      // A topic only where there are trainings: a weekday emptied of times drops its topic too
      const topics = schedule.topics.filter((t) => timesOf(t.weekday).length > 0);
      const { added, skipped, ...next } = await api.saveMySchedule({ ...schedule, topics });
      setSchedule(next);
      setSaved(savedText(next.autoCreate, added, skipped));
      setDirty(false);
    } catch (err) {
      setError(errorText(err, "Не вдалося зберегти. Спробуйте ще раз."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <PageLayout variant="top" loading={!schedule && !loadError} action={<AdminMenu />}>
      <h1 className="font-geologica font-semibold text-title sm:text-display text-heading uppercase mb-2">
        Розклад групових
      </h1>
      <p className="text-muted text-sm mb-6">
        Шаблон на кожен тиждень: за ним тренування самі з&apos;являються в календарі на 3 тижні вперед. Разове
        тренування додавайте в календарі. Тема дня потрапляє в анонс, який бачать ваші клієнти.
      </p>

      {loadError && (
        <p role="alert" className="text-danger text-sm">
          Не вдалося завантажити розклад.
        </p>
      )}

      {schedule && (
        <div className="flex flex-col space-y-6">
          <div className="border-t border-line">
            {WEEKDAYS.map(({ n, short }) => {
              const times = timesOf(n);
              return (
                <div key={n} className="py-3 border-b border-line">
                  <div className="flex items-center space-x-3">
                    <span className={`w-7 shrink-0 font-semibold ${times.length ? "text-heading" : "text-subtle"}`}>
                      {short}
                    </span>
                    <div className="flex flex-wrap items-center flex-1 -m-1 min-w-0">
                      {times.length === 0 && adding !== n && <span className="m-1 text-subtle text-sm">вихідний</span>}
                      {times.map((t) => (
                        <button
                          type="button"
                          key={t}
                          onClick={() => removeTime(n, t)}
                          aria-label={`Прибрати ${short} ${t}`}
                          className="m-1 text-sm text-heading bg-surface border border-line rounded-full px-3 py-1 hover:border-danger transition-colors"
                        >
                          {t} <span className="text-subtle ml-1">✕</span>
                        </button>
                      ))}
                      {adding === n && (
                        <span className="m-1 flex items-center space-x-2">
                          <input
                            autoFocus
                            type="time"
                            aria-label={`Новий час, ${short}`}
                            value={draft}
                            onChange={(e) => setDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") addTime(n);
                              if (e.key === "Escape") setAdding(null);
                            }}
                            className={`${TIME_FIELD} w-36`}
                          />
                          <button
                            type="button"
                            onClick={() => addTime(n)}
                            className="btn-primary px-3 py-2 rounded-lg text-xs font-medium transition-colors"
                          >
                            Додати
                          </button>
                        </span>
                      )}
                    </div>
                    {adding !== n && (
                      <button
                        type="button"
                        onClick={() => {
                          setAdding(n);
                          setDraft("");
                        }}
                        className="shrink-0 text-accent text-sm border border-dashed border-line rounded-full px-3 py-1 hover:border-accent transition-colors"
                      >
                        + час
                      </button>
                    )}
                  </div>
                  {times.length > 0 && (
                    <input
                      type="text"
                      value={topicOf(n)}
                      onChange={(e) => setTopic(n, e.target.value)}
                      maxLength={60}
                      aria-label={`Тема, ${short}`}
                      placeholder="Тема для анонсу, напр. ноги"
                      className="input-field w-full border rounded-lg px-3 py-2 text-base focus:outline-none mt-2 ml-10 max-w-[calc(100%-2.5rem)]"
                    />
                  )}
                </div>
              );
            })}
          </div>

          {/* The time under the text, not beside it: on a phone the long hint squeezed the field until 15:00 was cut */}
          <div className="rounded-xl border border-line p-4">
            <label htmlFor="opens-at" className="block text-heading text-sm">
              Запис відкривається о
              <span className="block text-muted text-xs mt-1">
                для всіх ваших групових, зокрема доданих у календарі. На тренування раніше за цей час (зранку) запис
                відкривається напередодні
              </span>
            </label>
            <input
              id="opens-at"
              type="time"
              step={900}
              value={schedule.bookingOpensAt}
              onChange={(e) => change({ ...schedule, bookingOpensAt: e.target.value })}
              className={`${TIME_FIELD} w-36 mt-3`}
            />
          </div>

          <div className="flex items-center justify-between space-x-4">
            <span id="auto-create" className="text-heading text-sm">
              Автоматично додавати на 3 тижні наперед
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={schedule.autoCreate}
              aria-labelledby="auto-create"
              onClick={() => change({ ...schedule, autoCreate: !schedule.autoCreate })}
              className={`relative w-12 h-7 shrink-0 rounded-full transition-colors ${schedule.autoCreate ? "bg-accent" : "bg-line"}`}
            >
              <span
                className={`absolute top-1 w-5 h-5 rounded-full transition-all ${schedule.autoCreate ? "right-1 bg-background" : "left-1 bg-subtle"}`}
              />
            </button>
          </div>

          {/* The list can be long: it stays at the end of the page, the bar over «Зберегти» gives only the count */}
          {saved && saved.skipped.length > 0 && (
            <div className="text-sm">
              <p className="text-heading">Не додано:</p>
              <ul className="text-muted space-y-1 mt-1">
                {saved.skipped.map((line) => (
                  <li key={line}>• {line}</li>
                ))}
              </ul>
            </div>
          )}

          {/* On a phone stuck to the bottom of the screen: after «+ час» up the page, «Зберегти» was out of sight */}
          <div className="max-sm:sticky max-sm:bottom-0 max-sm:-mx-5 max-sm:px-5 max-sm:pt-3 max-sm:pb-[calc(1.5rem+env(safe-area-inset-bottom))] max-sm:bg-surface max-sm:border-t max-sm:border-line">
            {/* The result right over the button, where the trainer looks after pressing it */}
            {error ? (
              <p role="alert" className="text-danger text-sm text-center mb-2">
                {error}
              </p>
            ) : dirty ? (
              // A warn badge, so it stands out over the button
              <p role="status" className="text-center mb-2">
                <Badge tone="warn" size="status">
                  ⚠ Є незбережені зміни
                </Badge>
              </p>
            ) : (
              saved && (
                <div role="status" className="text-base text-center mb-2">
                  <p className="text-accent">{saved.text}</p>
                  {saved.skippedCount > 0 && (
                    <p className="text-subtle text-xs mt-0.5">
                      Не додано {trainingsCount(saved.skippedCount)}, список у кінці сторінки
                    </p>
                  )}
                </div>
              )
            )}
            <button
              type="button"
              onClick={save}
              disabled={saving}
              className="btn-primary w-full py-3.5 rounded-lg font-semibold transition-colors disabled:opacity-60"
            >
              {saving ? "Збереження..." : "Зберегти"}
            </button>
          </div>
        </div>
      )}
    </PageLayout>
  );
}
