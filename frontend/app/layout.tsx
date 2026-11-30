import type { Metadata, Viewport } from "next";
import { Rubik, Inter } from "next/font/google";
import { SwRegister } from "@/components/pwa/SwRegister";
import { OfflineBanner } from "@/components/pwa/OfflineBanner";
import "./globals.css";

const rubik = Rubik({
  weight: ["700"],
  variable: "--font-geologica",
  subsets: ["latin", "cyrillic"],
});

const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin", "cyrillic"],
});

export const metadata: Metadata = {
  title: "Motion Gym",
  description: "Управління тренуваннями для тренерів і клієнтів",
  manifest: "/manifest.json",
  icons: {
    icon: "/favicon.ico",
    // The iPhone home screen icon (it ignores the manifest's): motion-gym-logo-app.png at 180px, the size iOS uses. The 1 MB
    // original loaded so slowly that a quick «Додати» saved the black «M» instead
    apple: "/apple-touch-icon.png",
  },
};

// maximumScale 1: iPhone Safari doesn't zoom into a field when it is tapped (its text is often under 16px). The
// user's choice, 2026-11-30, over 16px fields; Safari still lets people pinch to zoom, Android doesn't
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="uk" className={`${rubik.variable} ${inter.variable} h-full antialiased`}>
      <head>
        <meta name="theme-color" content="#070910" />
      </head>
      <body className="text-base sm:text-sm min-h-full flex flex-col">
        <OfflineBanner />
        <main className="flex-1 flex flex-col px-5 overflow-x-clip">
          <div className="w-full max-w-xl mx-auto flex-1 flex flex-col">{children}</div>
        </main>
        <SwRegister />
      </body>
    </html>
  );
}
