# CLAUDE.md

Guidance for AI assistants working in this repository.

## What this project is

A standalone **maintenance management** product (CMMS): fault reports from QR
labels, work orders, dispatch, assets and locations, SLA clocks, and a field
app for technicians. Multi-tenant: every row belongs to a company.

It is a **copy** of the maintenance add-on of the Juthour HR system
(`montaser145/next-shadcn-admin-dashboard-main`), carried over phase by phase
so it can run on its own server with its own database. The two code bases are
independent from the moment of the copy:

- Nothing here reads the HR system's database, and nothing here may change
  the HR repository.
- There is **no HR in this product**: no attendance, leave or payroll. Where
  the original looked at those (is the technician on shift? what does an hour
  of their salary cost?), this product behaves as the original does for a
  "maintenance-only" company — it knows whether a technician is on a job, and
  labour is priced at an operational hourly rate.
- A fix made in one code base does not reach the other by itself.

## Status of the copy

| Phase | What | State |
|---|---|---|
| 0 | Skeleton: build, languages, theme, UI kit, sign-in | done |
| 1 | Database: companies, people, the `cmms_*` schema | done |
| 2 | Sign-in, tenancy, maintenance roles, API guard | not started |
| 3 | API routes and domain logic, with their tests | not started |
| 4 | Dashboard screens, sidebar, messages | not started |
| 5 | Technicians' field app and the public QR pages | not started |
| 6 | Scheduled jobs, storage, deployment guide | not started |

Keep this table current when a phase lands.

## Tech stack

- Next.js 16 (App Router, React 19, React Compiler), TypeScript strict
- Tailwind CSS v4, shadcn/ui (Radix), `lucide-react`
- Supabase (Postgres + Auth + Storage + RLS) through `@supabase/ssr`
- `next-intl` — `ar` (default, RTL) and `en`
- Biome (lint + format), Vitest. Node 22.

## Commands

```bash
npm run dev          # dev server
npm run build        # production build
npm start            # serve the build
npm run typecheck    # tsc --noEmit
npm run check        # biome, read-only
npm run check:fix    # biome --write
npm run test:run     # vitest, once
npm run test:db      # the SQL suites, on a disposable local PostgreSQL (see supabase/README.md)
```

Installing: `npm ci`. If `npm install` fails with
`Cannot read properties of null (reading 'edgesOut')`, that is a bug in npm 10
with vitest's peer set — run that one install with `npx npm@11 install`; the
lockfile it writes installs fine with npm 10.

## Layout

```
src/
├── app/[locale]/        # every page is under /ar or /en
│   ├── auth/login/      # sign-in
│   └── dashboard/       # the signed-in app (placeholder until phase 4)
├── components/ui/       # shadcn — generated, excluded from Biome, do not hand-edit lightly
├── config/app-config.ts # the product's name, in one place
├── i18n/                # next-intl routing / request / navigation
├── lib/supabase/        # client.ts (browser), server.ts (RSC + routes), middleware.ts (session + front door)
├── messages/{ar,en}.json
├── proxy.ts             # runs before every request: locale, then session
└── types/database.ts    # database types (placeholder until the API lands)
supabase/
├── migrations/          # the schema — see supabase/README.md for what each file is
└── tests/               # SQL test suites and the local runner
```

## Database

`supabase/migrations/` is the source of truth. The `cmms_*` files are copies
of the HR system's migrations and are kept comparable with them: do not edit
them for product reasons — add a migration instead (as
`20261201000001_standalone.sql` does). Identity (`current_company_id()`,
`current_employee_id()`, `get_user_role()`) is read from the live `profiles`
row on every check, never from the token.

Supabase opens every new table and function in `public` to its API roles. A
new migration must enable row security on what it adds and revoke what is not
needed; `supabase/tests/security.sql` fails otherwise. Run `npm run test:db`
after any SQL change.

## Rules that must hold

1. **Tenancy.** Every write to a company's table filters by `company_id` as
   well as by `id`. Row security is the backstop, not the only check.
2. **The service-role key bypasses row security.** Default to the anon-key
   clients in `lib/supabase`. Use the service role only for a deliberate system
   operation, server-side, and never in a file the browser can load.
3. **Both languages.** Every user-facing string goes in `ar.json` and
   `en.json` with the same key and the same placeholders
   (`src/messages/__tests__/parity.test.ts` checks this). Layout must work
   right-to-left: prefer logical CSS (`ms-`, `pe-`, `text-start`).
4. **Synthetic data only** in tests, previews and screenshots. Never a real
   company's or person's data.
5. **Fonts.** Cairo and Geist Mono (SIL Open Font License) are the only
   typefaces bundled. Do not add a typeface without checking its licence allows
   it here.
6. **No secrets in the repository.** `.env.example` lists names only.

## Code style

Biome owns formatting and linting: 2-space indent, double quotes, semicolons,
trailing commas, 120 columns, sorted Tailwind classes, sorted imports
(react → next → packages → `@/` → relative). Use the `@/*` alias (maps to
`src/*`). Prefer real types over `any`.

## Before calling a change done

`npm run typecheck`, `npm run check`, `npm run test:run` and `npm run build`
all pass — and `npm run test:db` when SQL changed. When a change touches a screen, look at it in a browser in Arabic and
English, light and dark, and at phone width.
