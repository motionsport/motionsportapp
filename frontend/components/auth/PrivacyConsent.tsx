import Link from "next/link";

// Above the sign-up button (/register, /invite): the button stays off until it is ticked.
// The link opens in a new tab, so the form keeps what was typed
export function PrivacyConsent({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label className="flex items-start space-x-3 text-body text-xs">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="w-4 h-4 mt-0.5 shrink-0 accent-accent"
      />
      <span>
        Погоджуюся з{" "}
        <Link href="/privacy" target="_blank" rel="noopener noreferrer" className="text-accent underline">
          Політикою конфіденційності
        </Link>
      </span>
    </label>
  );
}
