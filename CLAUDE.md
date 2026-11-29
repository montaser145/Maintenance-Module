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
| 2 | Sign-in, tenancy, maintenance roles, API guard | done |
| 3 | API routes and domain logic, with their tests | done |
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

npm run create-company -- --name "…" --currency USD --email admin@example.com
                     # the operator's tool: a company and its first administrator
```

Installing: `npm ci`. If `npm install` fails with
`Cannot read properties of null (reading 'edgesOut')`, that is a bug in npm 10
with vitest's peer set — run that one install with `npx npm@11 install`; the
lockfile it writes installs fine with npm 10.

## Layout

```
src/
├── app/[locale]/        # every page is under /ar or /en
│   ├── auth/login/      # sign-in: employee code + company name, or e-mail
│   └── dashboard/       # the signed-in app (placeholder until phase 4); its layout blocks an account that may not use it
├── app/api/maintenance/ # route handlers, each wrapped in maintenanceRoute
├── components/ui/       # shadcn — generated, excluded from Biome, do not hand-edit lightly
├── config/app-config.ts # the product's name, in one place
├── i18n/                # next-intl routing / request / navigation
├── lib/auth/            # account.ts (who a sign-in is), with-auth.ts (front of every route), actions.ts (sign in / out)
├── lib/auth/client-ip.ts  # the caller's address — ONE rule for sign-in throttling, public reports and the audit trail
├── lib/maintenance/     # the domain: actor.ts (roles + building scope), route.ts (maintenanceRoute), errors.ts,
│                        #   rpc.ts (calls into the database functions), dispatch*.ts + board.ts (who takes a job),
│                        #   sla.ts, public-gateway.ts (QR reports: limits, human check), files.ts, accounts.ts, dto.ts
├── lib/operator/        # provision-company.ts, run by scripts/create-company.ts
├── lib/supabase/        # client.ts (browser), server.ts (RSC + routes), admin.ts (service role), middleware.ts (session + front door)
├── messages/{ar,en}.json
├── proxy.ts             # runs before every request: locale, then session
└── types/database.ts    # database types: the four core tables and the cmms_* schema
supabase/
├── migrations/          # the schema — see supabase/README.md for what each file is
└── tests/               # SQL test suites and the local runner
```

## Who is asking

Three layers, each asked on every request:

1. **Signed in** — `proxy.ts` keeps anyone without a session out of
   `/dashboard`; `withAuth` answers 401 on the API.
2. **An account that may use the app** — `lib/auth/account.ts` reads the live
   profile, company and person with the service role: no company, a company
   that is suspended or removed, or a person who is no longer active → blocked
   (403 `ACCOUNT_BLOCKED` on the API, a page that says so in the app). A read
   that fails is never taken for either answer: 503, try again.
3. **What they may do in maintenance** — `lib/maintenance/actor.ts`: the
   company's access is on, their roles and buildings from `cmms_staff`
   (`company_admin` / `admin` run everything without a team row). A route then
   calls `requireRoles(...)` and `requireSite(...)` for what it does.

New API routes use `maintenanceRoute({ bodySchema, paramsSchema }, handler)`.
The handler gets the service-role client — row security does not apply to it,
so every query filters by `maint.companyId`.

Sign-in is a server action (`lib/auth/actions.ts`). The maintenance team signs
in with company name + employee code + password (most have no e-mail: their
account sits under a hidden address); an administrator signs in by e-mail.
Before authentication it says one thing for every failure, and it is
throttled per address and per identity in the database.

There is no self-service sign-up. The operator creates a company and its
first administrator with `scripts/create-company.ts`; the administrator adds
the team from inside the app.

Schemas are zod 4 (`error.issues`, not `error.errors`).

## What the API does not have (on purpose)

This product is maintenance and nothing else. Where the original reads HR, the
copy was cut, not stubbed:

- **Availability** (`lib/maintenance/dispatch.ts`) comes from maintenance data
  alone: `available`, `busy` (a running session or live jobs), `unknown`
  (certificates that cannot be read) and `unavailable` (an expired
  certificate — the only thing a manager must override). There is no shift,
  punch, day off or leave, and no field for them in any answer.
- **Labour cost** is an operational hourly rate (a default, or one per trade).
  No route reads a salary, and none passes `p_salary_*` to the database; the
  settings route always writes `labor_rate_mode = 'operational'` and refuses
  the key in a request. Cost lines are for maintenance managers and
  `cmms_admin`.
- **People** are added from inside maintenance (`POST /staff/accounts`). The
  `employees` table holds a name, a code and a state — no department, job
  title or contract.
- **Modules**: `maintenance` is the only one (`lib/company/modules.ts`).

Do not bring any of it back to make a copied screen compile: change the screen.

## Tests

`npm run test:run`. Route tests live in `src/app/api/maintenance/__tests__/`
and run the real handlers against `fake-db.ts` (an in-memory stand-in for the
service-role client that records writes, function calls and the tables read).
Who is signed in is set per test by replacing `readAccount`
(`lib/auth/account`); that function has its own tests.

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
7. **Errors.** A refusal is thrown as `ApiError` / `maintenanceError(...)`;
   anything unexpected is logged and answered with a plain 500. Table names,
   constraints and query text never reach a browser.

## Code style

Biome owns formatting and linting: 2-space indent, double quotes, semicolons,
trailing commas, 120 columns, sorted Tailwind classes, sorted imports
(react → next → packages → `@/` → relative). Use the `@/*` alias (maps to
`src/*`). Prefer real types over `any`.

## Before calling a change done

`npm run typecheck`, `npm run check`, `npm run test:run` and `npm run build`
all pass — and `npm run test:db` when SQL changed. When a change touches a screen, look at it in a browser in Arabic and
English, light and dark, and at phone width.
