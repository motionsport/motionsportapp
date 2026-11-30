"use client";
import { useRouter } from "next/navigation";

// The policy opens in a new tab from the sign-up forms (so what was typed stays): there «back» has nowhere to go,
// so close the tab and the form is there again. Opened in the same tab: go back. Neither works: home
export function BackButton() {
  const router = useRouter();

  const back = () => {
    if (window.history.length > 1) return router.back();
    window.close();
    // Still here: the browser did not let the page close itself
    setTimeout(() => router.push("/"), 300);
  };

  return (
    <button type="button" onClick={back} className="text-muted text-sm hover:text-body transition-colors">
      ← Назад
    </button>
  );
}
