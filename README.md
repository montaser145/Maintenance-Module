# Juthour Maintenance — جذور · الصيانة

Maintenance management as a standalone product: fault reports from QR labels,
work orders, dispatch, assets, SLA clocks and a field app for technicians.
Arabic (right-to-left) and English.

It is being copied, phase by phase, from the maintenance add-on of the Juthour
HR system so that it can run on its own server with its own database. See
`CLAUDE.md` for where the copy stands.

## Run it

Requires Node 22 and a Supabase project of its own.

```bash
cp .env.example .env.local   # then fill in the values
npm ci
npm run dev                  # http://localhost:3000
```

| Variable | What it is |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | This deployment's Supabase URL |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Its anon (public) key |
| `SUPABASE_SERVICE_ROLE_KEY` | Its service-role key — server only |
| `NEXT_PUBLIC_APP_URL` | The public address of this app |
| `CRON_SECRET` | Bearer token the scheduled jobs send |
| `TRUSTED_PROXY_HOPS` | Reverse proxies in front of the app (default 1) |

## The first company

There is no sign-up page. Once the database has the migrations
(`supabase/README.md`), the operator creates a company and its administrator:

```bash
node --env-file=.env.local scripts/create-company.ts \
  --name "Northwind Logistics" --currency USD --email admin@example.com
```

It shows which database it is about to write to and asks before it does. The
administrator signs in by e-mail and adds the team from inside the app; the
team signs in with company name + employee code + password.

## Check it

```bash
npm run typecheck
npm run check
npm run test:run
npm run build
```
