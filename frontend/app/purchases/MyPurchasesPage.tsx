"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { reloadTo } from "@/lib/loginRedirect";
import { api, AssignedType, MyFreeze, MyPurchases, statusOf } from "@/lib/api";
import { PageLayout } from "@/components/ui/PageLayout";
import { PurchaseFlow, PurchaseMode } from "./PurchaseFlow";
import { FreezeBlock } from "./FreezeBlock";
import { ddmm, kyivToday } from "@/lib/dates";
import { ClubCardBlock } from "./ClubCardBlock";
import { lostCard, lostPackages } from "./recentlyLost";
import { PackageCard, packageTitle } from "./PackageCard";
import { PendingPurchase } from "./PendingPurchase";
import { BuyBlock } from "./BuyBlock";
import { PermanentDiscountCard } from "./PermanentDiscountCard";
import { ReviewDiscountCard } from "@/components/discount/ReviewDiscountCard";

const sectionTitle = "font-geologica font-semibold text-heading uppercase text-xs tracking-wide";

export function MyPurchasesPage({ startType, startCard }: { startType?: AssignedType; startCard?: boolean }) {
  const [data, setData] = useState<MyPurchases | null>(null);
  const [freeze, setFreeze] = useState<MyFreeze | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [buying, setBuying] = useState<PurchaseMode | null>(startType ? "service" : startCard ? "card" : null);

  const load = useCallback(
    () =>
      Promise.all([api.getPurchases(), api.getMyFreeze()])
        .then(([purchases, myFreeze]) => {
          setData(purchases);
          setFreeze(myFreeze);
        })
        .catch((err: unknown) => {
          const status = statusOf(err);
          // Another role never gets here (proxy.ts); 401 = the session ended
          if (status === 401) reloadTo("/login");
          else setLoadError(true);
        }),
    [],
  );

  useEffect(() => {
    load();
  }, [load]);

  const action = (
    <Link href="/" className="text-muted text-sm hover:text-body transition-colors">
      До розкладу
    </Link>
  );

  if (data && buying) {
    return (
      <PageLayout variant="top" action={action}>
        <PurchaseFlow
          data={data}
          mode={buying}
          startType={startType}
          onClose={() => setBuying(null)}
          onCashSent={() => load()}
        />
      </PageLayout>
    );
  }

  const pending = data?.pending;
  // No buying while a freeze is open: it moves the dates of what the member has
  const frozen = !!freeze?.freeze;
  const current = data?.packages.filter((p) => p.state === "waiting" || p.state === "active") ?? [];
  const today = kyivToday();
  const lost = data ? lostPackages(data, today) : [];
  // A new client has nothing yet: no «Що у вас є», straight to «Купити»
  const hasItems =
    !!data &&
    (data.cards.length > 0 ||
      !!lostCard(data, today) ||
      current.length > 0 ||
      lost.length > 0 ||
      !!data.permanentDiscount ||
      !!data.reviewDiscount ||
      !!pending);
  return (
    <PageLayout variant="top" loading={!data && !loadError} action={action}>
      <h1 className="font-geologica font-semibold text-title sm:text-display text-heading uppercase mb-6">
        Абонемент і пакети
      </h1>

      {loadError && (
        <p role="alert" className="text-danger text-base">
          Не вдалося завантажити покупки.
        </p>
      )}

      {data && (
        <div className="flex flex-col space-y-3">
          {hasItems && <h2 className={sectionTitle}>Що у вас є</h2>}
          <ClubCardBlock data={data} today={today} />

          {/* Oldest first: one of a type after an older one waits its turn */}
          {current.map((p, i) => (
            <PackageCard key={p.id} p={p} queued={current.slice(0, i).some((o) => o.trainingType === p.trainingType)} />
          ))}

          {lost.map((p) => (
            <p key={p.id} className="text-subtle text-xs px-1">
              {packageTitle(p)}: {p.left} з {p.total}{" "}
              {p.state === "expired" ? `згоріли, строк до ${ddmm(p.validUntil)}` : "згоріли (не почато вчасно)"}
            </p>
          ))}

          {data.permanentDiscount && <PermanentDiscountCard discount={data.permanentDiscount} />}

          {data.reviewDiscount && (
            <ReviewDiscountCard discount={data.reviewDiscount} percent={data.reviewDiscountPercent} />
          )}

          {pending && <PendingPurchase pending={pending} onChanged={load} />}

          {freeze && (frozen || !pending) && <FreezeBlock data={freeze} onChanged={load} />}

          {!pending && !frozen && <BuyBlock data={data} titleClass={sectionTitle} onBuy={setBuying} />}

          <div className="self-center flex space-x-6 pt-3">
            <Link href="/prices" className="text-muted text-sm hover:text-body transition-colors">
              Усі ціни
            </Link>
            <Link href="/contacts" className="text-muted text-sm hover:text-body transition-colors">
              Графік і адреса
            </Link>
          </div>
        </div>
      )}
    </PageLayout>
  );
}
