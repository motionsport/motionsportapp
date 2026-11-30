# Motion Gym

A booking and membership PWA for a small gym. Members book group trainings, buy a club card and training packages
(by bank transfer or in cash) and get push notifications. Trainers run their own schedule, clients and attendance. The
owner sees the whole gym's statistics, sets prices and manages trainers.

**Stack:** Next.js 16 (App Router) · NestJS 11 · PostgreSQL (Neon) + Drizzle ORM · Tailwind CSS v4 · Vercel

## Structure

```
frontend/   Next.js PWA, its own Vercel project; /api/* is proxied to the backend (BACKEND_URL)
backend/    NestJS API, its own Vercel project (entry backend/api/index.ts)
```

The database schema is `backend/src/database/schema.ts`.

## Roles

- **Member:** signs up with a name and a 6-digit PIN (or by a trainer's QR invite), books group trainings, brings a
  guest, buys a club card and packages, freezes them, sees the trainings the trainer assigned.
- **Trainer:** weekly group schedule, calendar (group, personal, split), attendance, clients, payment confirmations,
  statistics. Sees only their own trainings and clients.
- **Owner:** gym statistics, prices, trainers (invites the first one first), refunds, disabling clients. Created with
  `npm run seed:owner`.

## Local dev

```bash
git config core.hooksPath .githooks          # once: pre-commit checks
cp backend/.env.example backend/.env         # DATABASE_URL and FRONTEND_URL are enough to run
cp frontend/.env.example frontend/.env.local

cd backend && npm install && npm run start:dev   # http://localhost:3001
cd frontend && npm install && npm run dev        # http://localhost:3000
```

## Database

```bash
cd backend
npm run db:push        # apply schema.ts
npm run seed:prices    # the price list
OWNER_EMAIL=… OWNER_NAME=… OWNER_PASSWORD=… npm run seed:owner
```

`PD_DATABASE_URL`, when set, is used instead of `DATABASE_URL`. On Vercel it is the live database; locally only
`DATABASE_URL` (the dev database) is set. To change the live one: `PD_DATABASE_URL=… npm run db:push`.

## Tests

```bash
cd backend && npm test     # Jest
cd frontend && npm test    # Vitest
```

## Deployment

Two Vercel projects on this repository, deployed from the repository root with `vercel --prod` (a push doesn't
deploy). Backend env vars are listed in `backend/.env.example`; the frontend needs `BACKEND_URL`.
