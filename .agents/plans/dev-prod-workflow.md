# Supabase Dev → Prod Workflow

> This plan was AI-generated. These guidelines are not strict rules: before acting, ALWAYS show the user what you intend to do and ask for their input/confirmation.

Two hosted Supabase projects (free plan, no branches).

| | Dev | Prod |
|---|---|---|
| Project | `website-dev` (`ckwpgocqdyrhrrswkaeb`) | `website` (`vcvbjvmqdjjlidrulbel`) |
| CLI | linked to dev (`--remote` = dev) | use explicit `--remote=vcvbjvmqdjjlidrulbel` |
| Local env | `.env` | `.env.prod` (gitignored) |
| MCP | `supabase-dev` | `supabase-prod` (intentionally read-write; keep disabled except during releases) |

Env names (do not rename): `VITE_SUPABASE_URL` = API URL, `SUPABASE_URL` = transaction pooler (6543), `DIRECT_SB_URL` = session pooler (5432) used by Prisma/REST. `.env*` files are gitignored.

## Rules

- Dev is **schema/config only**. Do not copy prod users, registrations, transactions, other PII, or storage objects into dev. Seed synthetic data when testing.
- Never push dev data or dev/test secrets to prod.
- Prod changes are explicit. Use CLI with the prod `--remote` ref (it prints the target project — check it), or enable prod MCP only for the release. Do not leave prod MCP running by default.
- Schema changes go in `supabase/sql/` as idempotent SQL. Avoid `npx supabase db push`: `supabase/migrations/` does not reflect the full prod schema.
- Edge function JWT settings live in `supabase/config.toml`; prod currently has `verify_jwt = false` for `create-checkout`, `payment-webhook`, `validate-lu-email`, `verify-payment`.
- Secrets are per-project; function deploys do not copy them. Do not print secret values.

## Dev state

- DB schema, functions, triggers (including `auth` triggers), RLS, `site_stats`, storage buckets/policies, all 13 edge functions, and cron jobs mirror prod.
- All tables, `auth.users`, and storage objects are empty.
- Dev secrets still needed: `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `IG_USER_ID`, `IG_ACCESS_TOKEN`. `SITE_URL` is set to `http://localhost:3000`.
- Dev Auth settings: enable email confirmations, Site URL `http://localhost:3000`, redirect `http://localhost:3000/reset-password`.

## Dev loop

```bash
npm run dev                                                        # uses .env (dev)
npx supabase db query --remote -f supabase/sql/<file>.sql           # linked = dev
npx supabase functions deploy <slug> --remote=ckwpgocqdyrhrrswkaeb
```

## Release to prod

1. Test the change on dev; check it works against the existing prod shape.
2. For destructive changes, back up prod first and delete the local dump afterward.
3. Apply additive SQL to prod:
   ```bash
   npx supabase db query --remote=vcvbjvmqdjjlidrulbel -f supabase/sql/<file>.sql
   ```
4. Deploy changed edge functions to prod:
   ```bash
   npx supabase functions deploy <slug> --remote=vcvbjvmqdjjlidrulbel
   ```
   Update prod secrets only if the change requires it.
5. Deploy frontend via Vercel (Production env = prod). Verify read-only and smoke-test.
6. For drops/renames: deploy functions/frontend first, apply destructive SQL to prod last.

Rollback: restore the backup or run prepared rollback SQL; use Vercel rollback for frontend.
