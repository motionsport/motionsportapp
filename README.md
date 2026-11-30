# Motion Gym

A booking and membership PWA for a small gym. Members book group trainings, buy a club card and training packages
(by bank transfer or in cash) and get push notifications. Trainers run their own schedule, clients and attendance. The
owner sees the whole gym's statistics, sets prices and manages trainers.

**Stack:** Next.js 16 (App Router) · NestJS 11 · PostgreSQL (Neon) + Drizzle ORM · Tailwind CSS v4 · Vercel

## Structure

```
frontend/   Next.js PWA, its own Vercel project; /api/* is proxied to the backend
backend/    NestJS API, its own Vercel project (entry backend/api/index.ts)
```

The database schema is `backend/src/database/schema.ts`.

## Roles

- **Member:** signs up with a name and a 6-digit PIN (or by a trainer's QR invite), books group trainings, brings a
  guest, buys a club card and packages, freezes them, sees the trainings the trainer assigned.
- **Trainer:** weekly group schedule, calendar (group, personal, split), attendance, clients, payment confirmations,
  statistics. Sees only their own trainings and clients.
- **Owner:** gym statistics, prices, trainers, refunds, disabling clients.

## Local dev

```bash
git config core.hooksPath .githooks          # once: pre-commit checks
cp backend/.env.example backend/.env         # fill in as the comments there say
cp frontend/.env.example frontend/.env.local

cd backend && npm install && npm run start:dev   # http://localhost:3001
cd frontend && npm install && npm run dev        # http://localhost:3000
```

## Database

```bash
cd backend
npm run db:push        # apply schema.ts to the local database
npm run seed:prices    # the price list
npm run seed:owner     # the gym owner (what it needs: backend/scripts/seed-owner.ts)
```

## Tests

```bash
cd backend && npm test     # Jest
cd frontend && npm test    # Vitest
```

## Deployment

Two Vercel projects on this repository, one for `frontend/` and one for `backend/`. Their environment variables are
listed in the `.env.example` files.
