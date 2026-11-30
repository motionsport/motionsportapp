// The app's database. On Vercel PD_DATABASE_URL is the live one (motiongymapp.vercel.app) and DATABASE_URL the old
// test DB, kept for checks; locally only DATABASE_URL is set. Every connection (app, seeds, drizzle-kit) reads it here
export function databaseUrl(env: Record<string, string | undefined> = process.env): string | undefined {
  return env.PD_DATABASE_URL || env.DATABASE_URL;
}
