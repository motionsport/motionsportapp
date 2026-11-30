"use client";
import { useCallback, useEffect, useState } from "react";
import { api, MemberPurchases as MemberPurchasesData, PriceListItem, Purchase } from "@/lib/api";
import { errorText } from "@/lib/apiErrors";
import { ddmm } from "@/lib/dates";
import { Badge, type BadgeTone } from "@/components/ui/Badge";
import { formatUah, lineName } from "@/lib/prices";
import { discountPreview } from "@/lib/reviewDiscount";
import { lineNote } from "@/lib/purchaseLines";
import { DISCOUNT_NAME, permanentPreview } from "@/lib/permanentDiscount";
import { PermanentDiscountBlock } from "./PermanentDiscountBlock";
import { METHOD_LABEL } from "@/lib/paymentMethods";
import { DiscountToggle } from "@/components/discount/DiscountToggle";
import { ReviewDiscountBlock } from "./ReviewDiscountBlock";

type Card = MemberPurchasesData["cards"][number];
type Pack = MemberPurchasesData["packages"][number];

// Only the current state's dates exist (a waiting card has no validFrom yet)
const cardDates = (c: Card): string => {
  switch (c.state) {
    case "waiting":
      return `Активувати до ${ddmm(c.activateBy)}, інакше згорить`;
    case "active":
      return `З ${ddmm(c.validFrom)} по ${ddmm(c.validUntil)}`;
    case "expired":
      return `Діяла до ${ddmm(c.validUntil)}`;
    case "burned":
      return c.forfeitedOn
        ? `Згоріла ${ddmm(c.forfeitedOn)} з пропущеним тренуванням`
        : `Не активована до ${ddmm(c.activateBy)}`;
  }
};

const packDates = (p: Pack): string => {
  switch (p.state) {
    case "waiting":
      return `почнеться з першого тренування, до ${ddmm(p.activateBy)}`;
    case "active":
      return `діє до ${ddmm(p.validUntil)}`;
    case "expired":
      return `закінчився ${ddmm(p.validUntil)}`;
    case "burned":
      return "не почато вчасно, згорів";
    case "used":
      return "використано";
  }
};

const sectionTitle = "text-subtle text-xs font-semibold uppercase tracking-wide mb-2";

const CARD_BADGE: Record<Card["state"], { text: string; tone: BadgeTone }> = {
  waiting: { text: "Чекає", tone: "warn" },
  active: { text: "Діє", tone: "ok" },
  expired: { text: "Закінчилась", tone: "none" },
  burned: { text: "Згоріла", tone: "danger" },
};

const STATUS: Record<Purchase["status"], string> = {
  PENDING: "очікує оплати",
  PAID: "оплачено",
  REJECTED: "відхилено",
  FAILED: "не пройшла",
  EXPIRED: "час минув",
  CANCELLED: "скасовано",
};

export function MemberPurchases({ memberId, onChanged }: { memberId: string; onChanged: () => void }) {
  const [data, setData] = useState<MemberPurchasesData | null>(null);
  const [failed, setFailed] = useState(false);
  const [cardItems, setCardItems] = useState<PriceListItem[] | null>(null);
  const [cardId, setCardId] = useState("");
  const [applyDiscount, setApplyDiscount] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(
    () =>
      api
        .getMemberPurchases(memberId)
        .then(setData)
        .catch(() => setFailed(true)),
    [memberId],
  );

  useEffect(() => {
    load();
  }, [load]);

  const openAddCard = () =>
    api
      .getPriceList()
      .then((items) => setCardItems(items.filter((i) => i.section === "club_card")))
      .catch(() => setError("Не вдалося завантажити абонементи"));

  const activate = async (id: string) => {
    setSaving(true);
    setError("");
    try {
      await api.activateClubCard(memberId, id);
      await load();
      onChanged();
    } catch (err) {
      setError(
        errorText(err, "Не вдалося активувати абонемент", {
          MEMBER_FROZEN: "Клієнт заморожений: активуйте після розморозки",
        }),
      );
    } finally {
      setSaving(false);
    }
  };

  const addCard = async (activateNow: boolean) => {
    if (!cardId) return;
    setSaving(true);
    setError("");
    try {
      const withDiscount = applyDiscount && data?.reviewDiscount?.state === "free";
      await api.addClubCard(memberId, cardId, activateNow, withDiscount || undefined);
      setCardItems(null);
      setCardId("");
      setApplyDiscount(false);
      await load();
      onChanged();
    } catch (err) {
      setError(
        errorText(err, "Не вдалося додати абонемент", {
          MEMBER_FROZEN: "Клієнт заморожений: додайте абонемент після розморозки",
        }),
      );
      // The discount may have changed meanwhile (held, used, expired): show its state
      await load();
    } finally {
      setSaving(false);
    }
  };

  if (failed)
    return (
      <p role="alert" className="text-danger text-xs">
        Не вдалося завантажити покупки
      </p>
    );
  if (!data) return <p className="text-muted text-xs">Завантаження...</p>;

  // The client's free review discount off the card picked at the reception
  const picked = cardItems?.find((i) => i.id === cardId);
  const canDiscount = data.reviewDiscount?.state === "free";
  const preview = picked ? discountPreview([picked], data.reviewDiscountPercent) : null;
  // «Постійна знижка» / «Знижка іменинника» goes on a club card for a period by itself
  const permanentUah = picked ? permanentPreview([picked], data.permanentDiscount?.percent) : 0;
  const reviewUah = canDiscount && applyDiscount && preview ? preview.discountUah : 0;

  return (
    <div className="flex flex-col">
      <section className="pb-4">
        <h3 className={sectionTitle}>Абонемент (клубна карта)</h3>
        {data.cards.length === 0 && <p className="text-subtle">Ще немає</p>}
        <div className="flex flex-col space-y-3">
          {data.cards.map((c) => (
            <div key={c.id} className="flex items-center justify-between space-x-3">
              <div className="min-w-0">
                <p className="flex flex-wrap items-center -m-1">
                  <span
                    className={`m-1 font-semibold ${c.state === "waiting" || c.state === "active" ? "text-heading" : "text-subtle"}`}
                  >
                    {c.label}
                  </span>
                  <Badge tone={CARD_BADGE[c.state].tone} size="status" className="m-1">
                    {CARD_BADGE[c.state].text}
                  </Badge>
                </p>
                <p className="text-subtle text-xs mt-1">
                  {cardDates(c)}
                  {c.source === "manual" && " · додано тренером"}
                  {c.state === "waiting" && !c.canActivate && " · у черзі, після попереднього"}
                </p>
              </div>
              {c.canActivate && (
                <button
                  type="button"
                  onClick={() => activate(c.id)}
                  disabled={saving}
                  className="btn-primary px-4 py-2.5 rounded-lg text-xs font-semibold whitespace-nowrap transition-colors disabled:opacity-40"
                >
                  Активувати з сьогодні
                </button>
              )}
            </div>
          ))}
        </div>
        {cardItems ? (
          <div className="flex flex-wrap items-center -m-1 mt-2">
            <select
              aria-label="Абонемент"
              value={cardId}
              onChange={(e) => setCardId(e.target.value)}
              className="input-field border rounded-lg px-2 py-1.5 text-xs focus:outline-none m-1"
            >
              <option value="">Виберіть абонемент</option>
              {cardItems.map((i) => (
                <option key={i.id} value={i.id}>
                  {lineName(i)}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => addCard(true)}
              disabled={!cardId || saving}
              className="btn-primary px-3 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-40 m-1"
            >
              Додати й активувати з сьогодні
            </button>
            <button
              type="button"
              onClick={() => addCard(false)}
              disabled={!cardId || saving}
              className="btn-ghost px-3 py-1.5 rounded-lg border text-xs transition-colors disabled:opacity-40 m-1"
            >
              Додати
            </button>
            <button
              type="button"
              onClick={() => {
                setCardItems(null);
                setApplyDiscount(false);
              }}
              className="text-subtle text-xs hover:text-body m-1"
            >
              Скасувати
            </button>
            {picked && permanentUah > 0 && data.permanentDiscount && (
              <div className="w-full m-1 rounded-xl border border-discount/35 bg-discount/10 px-4 py-3">
                <div className="flex items-center justify-between space-x-3 text-discount text-base">
                  <span>
                    {DISCOUNT_NAME[data.permanentDiscount.kind]} {data.permanentDiscount.percent}%
                  </span>
                  <span className="font-geologica tabular-nums whitespace-nowrap">−{formatUah(permanentUah)}</span>
                </div>
                <div className="flex items-center justify-between space-x-3 mt-1">
                  <span className="text-body text-base">Клієнт платить на рецепції</span>
                  <span className="font-geologica text-heading text-lg tabular-nums whitespace-nowrap">
                    {formatUah(picked.amountUah - permanentUah - reviewUah)}
                  </span>
                </div>
              </div>
            )}
            {canDiscount && data.reviewDiscount && picked && preview && preview.discountUah > 0 && (
              <div className="w-full m-1">
                <DiscountToggle
                  code={data.reviewDiscount.code}
                  percent={data.reviewDiscountPercent}
                  applied={applyDiscount}
                  onChange={setApplyDiscount}
                  discountUah={preview.discountUah}
                  // With a permanent discount the box above already says what the client pays
                  payUah={permanentUah > 0 ? undefined : preview.payUah}
                  payLabel="Клієнт платить на рецепції"
                />
              </div>
            )}
          </div>
        ) : (
          // As in the app: none, or the next one near the end of the current one
          data.canAddCard && (
            <button type="button" onClick={openAddCard} className="text-accent text-xs hover:underline mt-2">
              + Додати абонемент з рецепції
            </button>
          )
        )}
      </section>

      <div className="py-4 border-t border-line">
        <PermanentDiscountBlock
          memberId={memberId}
          kind={data.permanentDiscountKind}
          birthday={data.birthdayDiscount}
          percent={data.permanentDiscountPercent}
          headingClass={sectionTitle}
          onChanged={load}
        />
      </div>

      <div className="py-4 border-t border-line">
        <ReviewDiscountBlock
          memberId={memberId}
          discount={data.reviewDiscount}
          percent={data.reviewDiscountPercent}
          headingClass={sectionTitle}
          onGiven={load}
        />
      </div>

      <section className="py-4 border-t border-line">
        <h3 className={sectionTitle}>Пакети тренувань</h3>
        {data.packages.length === 0 && <p className="text-subtle">Ще немає</p>}
        <div className="flex flex-col space-y-2">
          {data.packages.map((p) => (
            <div key={p.id} className="flex justify-between space-x-3">
              <span className={p.state === "waiting" || p.state === "active" ? "text-heading" : "text-subtle"}>
                {p.trainingType === "group" ? `Групові · ${p.title}` : p.title}
                <span className="block text-subtle text-xs">{packDates(p)}</span>
              </span>
              <span className="tabular-nums text-body whitespace-nowrap">
                залишилось {p.left} з {p.total}
              </span>
            </div>
          ))}
        </div>
      </section>

      <section className="pt-4 border-t border-line">
        <h3 className={sectionTitle}>Історія покупок</h3>
        {data.purchases.length === 0 && <p className="text-subtle">Покупок ще не було</p>}
        {data.purchases.map((p) => (
          <div key={p.id} className="py-1.5 border-b border-line last:border-0">
            <div className="flex justify-between space-x-3">
              <span className="text-heading">
                {p.lines.map((l) => [lineName(l), lineNote(l)].filter(Boolean).join(", ")).join(" + ")}
              </span>
              <span className="tabular-nums text-heading font-semibold whitespace-nowrap">{formatUah(p.totalUah)}</span>
            </div>
            <p className="text-subtle text-xs">
              {new Date(p.createdAt).toLocaleDateString("uk-UA", {
                day: "numeric",
                month: "short",
                timeZone: "Europe/Kyiv",
              })}
              {" · "}
              {METHOD_LABEL[p.method]} · {STATUS[p.status]}
              {p.decidedBy && ` · ${p.decidedBy}`}
            </p>
          </div>
        ))}
      </section>
      {error && (
        <p role="alert" className="text-danger text-xs mt-2">
          {error}
        </p>
      )}
    </div>
  );
}
