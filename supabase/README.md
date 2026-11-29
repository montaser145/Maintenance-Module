# Database

The schema lives in `migrations/`, applied in file-name order.

| File | What it is |
|---|---|
| `20261101000001_core.sql` | Companies, people (`employees`), sign-ins (`profiles`), the operator's list, the "who is asking" functions row security is written with, and `core_sign_in_user()` (company name + employee code → sign-in). Written for this product. |
| `2026112200000{1,2}_cmms_1a_*.sql`, `2026112400000{1,2,3}_cmms_1a_hardening_*.sql`, `20261127000001_cmms_1b_sla_events.sql` | The maintenance schema: copies of the HR system's migrations of the same names. Five are identical; `…_cmms_1a_schema.sql` leaves out the three views over HR tables and says so at its top. Keep them comparable with their source — put product-specific rules in a migration of their own, not in these. |
| `20261201000001_standalone.sql` | What makes the copy a product of its own: maintenance on for every company, operational labour rates only, and privileges closed (nothing for a visitor, read-only for a signed-in user). |

## On a new Supabase project

Run the files in order in the SQL editor (or with `supabase db push`). They
expect an empty project: the three API roles, the `auth` and `storage` schemas
and `pgcrypto` are Supabase's own. Every file is safe to run twice.

A new migration starts from Supabase's defaults again — every new table and
function is open to the API roles until the migration closes it. Enable row
security on each new table and revoke what it does not need;
`tests/security.sql` fails when one is left open.

## Tests

```bash
supabase/tests/run-local.sh          # or: npm run test:db
```

Builds a disposable local database (PostgreSQL 15 or newer, with `pgcrypto`),
applies every migration twice, and runs the suites:

| Suite | Checks |
|---|---|
| `security.sql` | Catalogue-wide: row security on every table, nothing for `anon`, read-only for `authenticated`, internal helpers closed to the API. |
| `core.sql` | Companies, codes, sign-ins, what each kind of user reads, a suspended company, the standalone rules. |
| `service_role.sql` | With privileges closed, the API's role can still open, assign and sweep a work order. |
| `cmms_*.sql` | The maintenance functions — the HR system's own suites, adapted to this product's core tables. |

`tests/local-supabase.sql` makes a bare PostgreSQL look like an empty Supabase
project (roles, `auth.uid()`, default privileges). It is for disposable test
databases only — never run it on Supabase.
