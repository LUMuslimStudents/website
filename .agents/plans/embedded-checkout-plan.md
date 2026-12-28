# Embedded Checkout + Commit-on-Payment Migration Plan

**Status:** approved 2026-12-26 (decisions in §1). Supersedes the 2026-08-14 plan.
**Goal:** eliminate redirect-to-Stripe checkouts and make it impossible for an
event registration (or other paid record) to exist without a verified payment.
Users stay on our domain; the payment UI is Stripe's embedded Checkout
(`ui_mode: "embedded_page"`). Abandoning a checkout leaves **no** real rows.

**Non-goals:** Checkout Elements / `ui_mode: "form"`, custom Payment Element,
subscriptions, webhook IP allowlist, new test framework, membership
abandoned-account cleanup (later).

---

## 1. Confirmed decisions

| Topic | Decision |
|---|---|
| Embedded UI | **Embedded form**: `ui_mode: "form"` — `CheckoutFormProvider` + `CheckoutForm` + `useCheckoutForm` from `@stripe/react-stripe-js/checkout`, styled with the Appearance API. Renders only the payment form card (no Stripe page chrome/order summary); same Checkout Sessions security/webhooks. |
| Redirects | Client-side `confirm({ formConfirmEvent, redirect: "if_required" })` + `return_url`. Cards/wallets (and inline 3DS) stay on-site; only methods that inherently redirect (Swish) leave and return. **Keep Swish/3DS.** |
| Event registration | **Commit-on-payment.** No `event_registrations` row exists before verified payment. Validate → stage → pay → atomic commit. Free events commit directly, atomically. |
| Status semantics | `event_registrations.status` is **admin attendance tracking only** (`pending` / `confirmed` / `cancelled` / `waitlisted`). Payment/registration state is derived from the paid transaction; the migration never rewrites `status`. |
| Resume UX | **Pending "Complete payment" UI** backed by `pending_event_checkouts` (owner may SELECT own row). Event card/modal resume directly to `/events/:id/payment?checkout_id=…` (reuses open session or creates a new one if expired) and can cancel; no `event_registrations` or `transactions` row exists before payment. Staging is cleaned **daily**. |
| Donations | Commit-on-payment too: create the `transactions` row only when the session is verified paid. |
| Membership | **Commit-on-payment too**: account (`auth.users`/`public.users`) still exists pre-payment (email verification + gate require it), but `transactions` + `membership_payments` rows are created only once Stripe confirms payment. Pending attempts live in `pending_membership_checkouts`; resume/cancel handled like events. Abandoned-account cleanup is a later task. |
| Legacy rows | No data conversion needed: `status` is attendance-only and stays untouched; existing rows keep their payment links. Pre-flight confirmed no unpaid transactions and no paid-required rows without a paid transaction (one pre-existing anomaly flagged for review). No archive table. |
| Cutover | Short maintenance window: freeze **all** payment entry points (events, membership, donations), because `create-checkout` changes response shape for all three. |
| Stripe SDK / API | Keep pinned `stripe@22.5.0` via esm.sh and API version `2026-07-29.dahlia` (supports `embedded_page`). SDK/API bump is an optional later task. |
| Client write access | All registration/payment writes move server-side (edge functions + RPC). Client write RLS is revoked; `rls_policies.sql` must be fixed so re-running it can't re-grant writes. |
| Event payment UI | Dedicated SPA route `/events/:id/payment?checkout_id=…` mounting the shared embedded-form component (survives refresh: on reload it re-requests `create-checkout` for the same `checkout_id` and reuses the open session; our header shows event details + price). |
| Donation UI | Inline embedded component under the amount picker on `/donate`; keep `/donate/thank-you` as `return_url`. |

Facts verified against current Stripe docs/SDK (API `2026-07-29.dahlia`):
`ui_mode` enum is `hosted_page | embedded_page | form | elements`.
`success_url` and `cancel_url` are **not allowed** with `embedded_page`/`elements`;
`return_url` is required while redirect-based methods are enabled.
`redirect_on_completion` applies to `embedded_page` (`always | if_required | never`).
Never send `payment_method_types` (dynamic payment methods; Swish is enabled in the
Dashboard). Pass `integration_identifier` with a label + 8 random letters.

---

## 2. Problems in the current implementation

1. **Records are written before payment.**
   `register-event` inserts `event_registrations` + `event_registration_profiles` +
   `event_registration_field_answers` before any payment happens. Abandoned
   checkouts leave permanent pending rows; re-registration then hits
   `409 "You already have a pending payment…"` (a UX quirk), and admin counts must
   derive "real registration" in several places (`publicPathways`,
   `adminPathways`, treasury).
2. **The frontend doesn't even use the authoritative edge function.**
   With `VITE_BACKEND=supabase`, `apiRequest('/events/:id/register')` →
   `backend/supabase/services/events/pathways/registrationPathways.ts`, which
   validates and inserts **from the browser**. Meanwhile `rls_policies.sql` grants
   `registrations_own FOR ALL`, profiles/answers `FOR ALL`, so direct writes are
   possible even though `lock_registration_writes.sql` exists (a later re-run of
   `rls_policies.sql` undoes the lock). This must be closed.
3. **Payment state is re-derived everywhere.** `event_registrations.status` is
   admin attendance tracking (`pending`/`confirmed`/`cancelled`/`waitlisted`) and
   must not be used for payment, yet "is this real?" is re-derived from
   `payment_required` + transaction status in several code paths (`publicPathways`,
   `adminPathways`, treasury). Rows are created before payment, so row existence
   itself can't be trusted either.
4. **Multi-step non-atomic writes.** Registration, profile and answers are three
   separate inserts with best-effort rollback only.
5. **Webhook correctness gaps.** `checkout.session.completed` is treated as paid
   regardless of `payment_status` (delayed-notification methods complete as
   `unpaid`), and `checkout.session.async_payment_succeeded` /
   `async_payment_failed` are not handled.
6. **Session/transaction races.** Membership and donation overwrite
   `transactions.stripe_session_id` on each new session; paying a still-open earlier
   session makes the webhook's lookup fail (`missing`) → paid but not activated.
7. **Pre-payment rows everywhere.** Membership and donation create unpaid
   transactions before payment; donations can be spammed (anonymous session
   creation, no throttle).
8. **Stale CSP / go-live gaps.** No CSP headers in `vercel.json`; `siteUrl()`
   defaults to `http://localhost:3000` (prod `SITE_URL` secret must be verified);
   wallet domain registration and webhook event subscription need verification.

---

## 3. Target architecture

### 3.1 Event flow (commit-on-payment)

1. User submits the event form. If not signed in, the browser establishes the
   existing anonymous auth session first (`signInAnonymously`) so the edge function
   can identify the attempt; `handle_new_user` already skips anonymous users.
2. `register-event` edge function (single authoritative path) validates everything
   server-side and resolves the price from the event (never trusts the client):
   event published/open/deadline, membership/eligibility, required fields,
   form-field answers, duplicate registration (`event_registrations` non-cancelled
   → 409 "already registered").
3. **Free event (`quoted_price = 0`):** atomic RPC inserts registration (with the
   normal default status `pending` — attendance tracking is admin-only) + profile
   + answers in one transaction. No Stripe, no staging.
4. **Paid event:** upsert a `pending_event_checkouts` staging row for
   `(user_id, event_id)` containing the validated profile/answers snapshots and
   quoted price/eligibility snapshots. **No `event_registrations` row.** Return
   `{ checkout_id }`.
5. Frontend calls `create-checkout` (`kind: 'event'`, `checkout_id`). Server:
   - reuses an open staging row's still-open Stripe session when amount matches;
     otherwise expires any previous session and creates a new one;
   - creates `checkout.sessions.create` with `ui_mode: "embedded_page"`,
     `redirect_on_completion: "if_required"`,
     `return_url: ${siteUrl()}/payment-success?session_id={CHECKOUT_SESSION_ID}`,
     `metadata: { kind: 'event', checkout_id, event_id, user_id }`,
     `customer_email` from profile/user, `integration_identifier`;
   - stores `stripe_session_id` and `expires_at` on the staging row;
   - returns `{ client_secret, session_id }`.
6. Frontend mounts `<EmbeddedCheckoutProvider stripe={stripePromise}
   options={{ clientSecret, onComplete }}><EmbeddedCheckout /></EmbeddedCheckoutProvider>`.
   Cards/wallets complete in the iframe on our page; Swish/3DS redirect to
   `return_url` and back.
7. **Verified payment (authoritative = webhook; immediate = verify-payment):**
   - `checkout.session.completed` with `payment_status` in (`paid`,
     `no_payment_required`) **or** `checkout.session.async_payment_succeeded`
     → `commit_paid_event_checkout` RPC.
   - `checkout.session.completed` with `payment_status = 'unpaid'` (delayed method
     processing) → mark staging `processing`, extend `expires_at`; wait for async event.
   - `checkout.session.async_payment_failed` / `checkout.session.expired` →
     delete staging row (no registration exists).
8. **Commit RPC** (single DB transaction, idempotent, service-role only):
   - verifies staging row matches session id, amount × 100 and `sek`;
   - inserts `transactions` (`source = 'event'`, `payment_status = 'paid'`,
     `paid_at`, `stripe_session_id`, `term` from event) and
     `event_registrations` (status default `pending` — attendance is admin-only;
     snapshots, `transaction_id`, `submitted_at` from staging) + profile + answers;
   - deletes the staging row;
   - if a registration already exists (`(event_id, user_id)` unique) the payment
     is recorded as a paid, unlinked `transactions` row and the RPC returns
     `duplicate_payment` (webhook answers 200; admin refunds) — never crashes the
     webhook or drops financial data;
   - if a `transaction` with the session id already exists → returns
     `already_committed` (idempotent webhook retries).
9. **Abandonment:** nothing exists in `event_registrations`. Staging rows are
   deleted by the `expired`/`async_payment_failed` webhook and by a periodic
   `pg_cron` sweep of `expires_at < now()` rows that are not `processing`.
   Re-submitting the same event later simply creates a fresh staging row/session.
10. **Delayed/redirect methods:** the return page (`/payment-success`) and the
    in-page `onComplete` call `verify-payment`. If `status = complete` but
    `payment_status = unpaid`, show "processing" and poll/refresh; when the async
    webhook lands, the registration appears.
11. **Session reuse / single open checkout:** partial unique index guarantees one
    active staging row per `(user_id, event_id)`. Re-submitting while an open row
    exists updates the staged data; the old session is reused only if still open
    and price unchanged, else expired and replaced.

### 3.2 Database changes (dev SQL, then prod)

All SQL in `supabase/sql/` as idempotent scripts; also update `setup.sql` and
`rls_policies.sql` so fresh/dev projects match (and re-running `rls_policies.sql`
cannot re-open client writes). Regenerate Prisma schema + TS types.

**New tables `public.pending_event_checkouts` and `public.pending_membership_checkouts`**

| Column | Notes |
|---|---|
| `id uuid pk default gen_random_uuid()` | staging id (`checkout_id`) |
| `user_id uuid not null references auth.users(id) on delete cascade` | supports anonymous guests |
| `event_id int not null references events_info(id) on delete cascade` | |
| `status text not null default 'open'` | check in (`open`, `processing`) |
| `quoted_price int not null`, `payment_required bool not null` | server-derived snapshot |
| `invitation_snapshot`, `siblings_snapshot` | enum snapshots, same as registration |
| `profile jsonb not null`, `answers jsonb not null default '[]'` | validated snapshots |
| `stripe_session_id text unique`, `expires_at timestamptz not null` | session expiry |
| `created_at`, `updated_at` | |

- Partial unique index: `(user_id, event_id) WHERE status IN ('open','processing')`.
- RLS enabled; **owners may SELECT their own row** (`auth.uid() = user_id`) for the resumable "Complete payment" UI. All writes remain service-role only; revoke write privileges from `anon`/`authenticated`.
- `pg_cron` sweep: **daily** delete `pending_event_checkouts` where `expires_at < now()` (mirror the existing cron SQL pattern).

**New table `public.pending_membership_checkouts`**

| Column | Notes |
|---|---|
| `id uuid pk default gen_random_uuid()` | staging id (`checkout_id`) |
| `user_id uuid not null references auth.users(id) on delete cascade` | signed-in member |
| `term varchar(4) not null` | current term snapshot |
| `plan "MembershipPlan" not null`, `amount int not null check (amount > 0)` | server-derived price snapshot |
| `status text not null default 'open'` | check in (`open`, `processing`) |
| `stripe_session_id text unique`, `expires_at timestamptz not null` | session expiry |
| `created_at`, `updated_at` | |

- Partial unique index: `(user_id) WHERE status IN ('open','processing')`.
- RLS enabled; owners may SELECT their own row for the pending/resume UI; all
  writes service-role only.
- Cleaned by the same daily `cleanup_ephemeral_payment_rows()` cron.

**RPCs** (SECURITY DEFINER, locked `search_path`, `REVOKE EXECUTE FROM PUBLIC,
anon, authenticated`, `GRANT EXECUTE TO service_role`):
- `commit_paid_event_checkout(p_checkout_id uuid, p_stripe_session_id text, p_amount_total int, p_currency text, p_paid_at timestamptz)` — behavior in §3.1.8.
- `commit_free_event_registration(...)` — atomic registration + profile + answers
  for free events (no transaction row).
- `commit_paid_membership_checkout(p_checkout_id, p_stripe_session_id, p_amount_total, p_currency, p_paid_at, p_user_id, p_term, p_plan)` — atomic, idempotent commit: creates paid `transactions` + `membership_payments`, deletes staging; records duplicate payments as unlinked transactions for refund; can recover from verified session metadata if staging was already cleaned up.

**Existing tables**
- `event_registrations.status`: **admin attendance tracking only** — keep the enum
  and default `pending`; never write payment state into it. New rows start
  `pending` (a revived `cancelled` row resets to `pending`); legacy rows are never
  rewritten.
- `event_registrations.transaction_id`, `payment_required`, `quoted_price` unchanged;
  `prevent_payment_field_inserts` trigger still permits service_role/direct SQL.
- `event_registration_profiles` / `event_registration_field_answers` unchanged
  (inserted only inside the commit RPC; snapshot `field_question`/`field_type`
  copied; if a form field was deleted while the checkout was open, omit that
  answer so the paid registration still commits).
- `transactions`: event rows created only at commit (paid). Donation rows created
  only when verified paid. Membership rows created only at commit (paid); legacy
  unpaid membership rows (none in prod audit) are left untouched and ignored by
  the new checkout flow.
- **RLS hardening (`rls_policies.sql` + new patch):**
  - `event_registrations`: SELECT own / admin read; admin UPDATE/DELETE only — no
    client INSERT/UPDATE/DELETE.
  - `event_registration_profiles`, `event_registration_field_answers`: SELECT own /
    admin read only; remove `FOR ALL` policies and the legacy guest insert policies.
  - `transactions`, `membership_payments`: client read own / admin; no client writes.
  - Keep the admin dashboard's direct writes working (admin policies) or route them
    through the edge function as today.

**SQL file names (suggested):**
- `supabase/sql/embedded_checkout_schema.sql` (staging table, indexes, RLS, RPCs,
  grants)
- `supabase/sql/embedded_checkout_cron.sql` (daily cleanup job)
- `supabase/sql/embedded_checkout_audit.sql` (read-only checks)
- updates to `setup.sql`, `rls_policies.sql`, `backend/prisma/schema.postgres.prisma`
  and regenerated `backend/supabase/types/types.ts`

### 3.3 Edge functions

| Function | Changes |
|---|---|
| `register-event` | Becomes the only registration entry point (frontend must call it). Validation/price/duplicate logic kept; free events commit via RPC; paid events create/replace staging row and return `{ checkout_id, payment_required: true }`. No pre-payment registration/profile/answer inserts. |
| `create-checkout` | Embedded **form** sessions for all 3 kinds (`ui_mode: 'form'`, `return_url`, `embed_mode: 'form'` metadata), return `{ status: 'requires_payment', client_secret, session_id, amount, currency }`. Event takes `checkout_id`; membership uses `pending_membership_checkouts` staging (no transaction/membership_payment row pre-payment) and reuses/expires the open session; donations create no row yet. Lightweight DB-backed throttle on new sessions. Keep server-side prices, no `payment_method_types`, `integration_identifier`. |
| `payment-webhook` | Verify signature (`constructEventAsync`). Gate fulfillment on `payment_status !== 'unpaid'`. Handle `completed`, `async_payment_succeeded`, `async_payment_failed`, `expired`. Event → commit RPC; membership → membership commit RPC (or legacy transaction reconcile if no `checkout_id`); donation → paid-only transaction insert. `expired`/`async_payment_failed` delete staging rows. Legacy fallback keeps in-flight pre-migration sessions working; `status` is never touched. 500 on transient failure so Stripe retries; idempotent. |
| `verify-payment` | Same commit/reconcile path as webhook, triggered by `onComplete` and return pages. Ownership checks: event staging/registration `user_id === auth user`; membership staging/transaction owner; donations anonymous allowed. Returns `{ paid, kind, payment_status }`; return `processing` when session `complete` but `payment_status` `unpaid`. Creates donation transaction when verified paid (idempotent). |
| `cancel-event-registration` | Repurposed to cancel a pending **checkout** by `checkout_id` (expire open Stripe session + delete staging row; refuses paid/processing); legacy `registration_id` branch kept for safety. `cancel-membership` expires staging/legacy sessions, refuses if paid or processing, deletes staging + account/rows. |
| `_shared/stripe-payments.ts` | Embedded session helper; `siteUrl()` (keep prod `SITE_URL` check); payment-status-aware `reconcilePaymentRow`; staging/commit helpers. Keep pinned SDK/API. |

Stripe Dashboard (prod + test): webhook endpoint must subscribe to
`checkout.session.completed`, `checkout.session.async_payment_succeeded`,
`checkout.session.async_payment_failed`, `checkout.session.expired`. Verify the
signing secret matches `STRIPE_WEBHOOK_SECRET`.

### 3.4 Frontend

- `src/lib/stripe.ts`: lazy `loadStripe(VITE_STRIPE_PUBLISHABLE_KEY)` singleton.
- Shared `src/components/payment/EmbeddedCheckoutCard.tsx`:
  - props: `clientSecret`, `sessionId`, `kind`, `onPaid`, `onCancel?`, `onProcessing?`;
  - renders `EmbeddedCheckoutProvider` + `EmbeddedCheckout`; `onComplete` → unmount →
    call `verify-payment` → `onPaid(result)`; if `processing`, show waiting state;
    handle Stripe.js load/iframe errors with a retry message;
  - key the provider on `clientSecret` so a new session remounts cleanly;
    prevent double `onComplete`.
- **Events** (`EventRegistrationForm.tsx`, `Events.tsx`, event pathways):
  - `publicPathways.getRegistrationStates` returns `is_registered`,
    `is_pending_payment`, and `pending_checkout_id` (from `pending_event_checkouts`
    owner-read). Attendance `status` stays admin-only.
  - Event card + modal footer show **Complete payment** when a staging checkout
    exists; resuming navigates directly to `/events/:eventId/payment?checkout_id=…`
    (no form re-fill). The event form also shows the pending banner with Complete
    payment + Cancel registration (cancel deletes staging).
  - Submit → ensure anonymous session for guests → `register-event` → free: done;
    paid: navigate to `/events/:eventId/payment?checkout_id=…` which mounts the
    embedded checkout (on reload it re-requests `create-checkout` with the same
    `checkout_id` to remount the open session or issue a new one if expired). On
    paid → update event state to registered, refresh list/cache; route back.
  - No `window.location.assign` redirects; no fake registration/transaction rows.
- **Membership** (`MembershipCheckout.tsx`, `MembershipPlan.tsx`, `MembershipGate.tsx`):
  - Plan picker + "Continue to payment" → `create-checkout` → mount shared
    `EmbeddedCheckoutCard` in the card area (theme-aware, wallets, in-page confirm).
    On paid → refresh auth + navigate home. Pending staging pre-selects the plan and
    shows "Complete payment"; `Change plan` returns to picker (backend expires/replaces
    the old session on the next continue). Cancel-account dialog unchanged; unmount the
    Stripe form before cancelling.
  - `MembershipPlan` pay button navigates to `/membership/checkout?plan=…` (single
    implementation; no direct session creation).
  - On paid, navigate to the celebratory `/membership/welcome` page (personalized
    confirmation, membership card, unlocked benefits; verifies `session_id` for
    redirect returns). Membership `return_url` points here; legacy return links
    to `/payment-success` redirect membership payments to it too.
  - `MembershipGate` re-checks `/membership/status` on route changes so an in-page
    paid membership unlocks the app immediately without a reload.
- **Donations** (`Donate.tsx`, `DonateThankYou.tsx`):
  - After amount selection, `create-checkout` → mount embedded inline in the panel;
    on paid show thank-you/confetti state or navigate to `/donate/thank-you`.
    Keep `/donate/thank-you` as `return_url` handler (add processing state).
  - Remove `window.location.assign`.
- **`PaymentSuccess.tsx`**: stays as `return_url` landing (Swish/3DS, direct links).
  Keep auth `refresh()` before verify; add a "processing" state for async methods
  instead of declaring failure after 30s; keep retry/backoff for webhook lag.
- **API layer** (`src/lib/supabase.api.ts`, `backend/supabase/services/**`):
  - Route `/events/:id/register` to the `register-event` edge function (not the
    client-side insert pathway); update `payments.ts` return types to
    `{ client_secret, session_id }`; surface real edge-function error bodies
    (including donation errors).
  - Remove the client-side registration insert implementation (or make it delegate
    to the edge function) so no write path can bypass the server.

### 3.5 Security, CSP, go-live

- **CSP** in `vercel.json` `headers` (enforce after testing on preview):
  - `default-src 'self'`; `script-src 'self' https://js.stripe.com https://*.js.stripe.com https://checkout.stripe.com`;
  - `frame-src https://js.stripe.com https://*.js.stripe.com https://hooks.stripe.com https://checkout.stripe.com https://link.com https://*.link.com`;
  - `connect-src 'self' https://api.stripe.com https://checkout.stripe.com https://link.com https://*.link.com <supabase https + wss>`;
  - `img-src 'self' data: https://*.stripe.com https://*.link.com`;
  - `style-src 'self' 'unsafe-inline' https://fonts.googleapis.com`; `font-src 'self' https://fonts.gstatic.com data:`;
  - `frame-ancestors 'none'`; `base-uri 'self'`; `object-src 'none'`.
  - Verify Google Fonts and Vercel Analytics still load with no console violations.
- **Payment method domains:** register production domain (and test/dev HTTPS origin
  for wallet testing) in Stripe Dashboard for Apple Pay / Google Pay.
- **Secrets:** verify prod `SITE_URL` = real origin (not localhost), restricted
  `rk_` `STRIPE_SECRET_KEY` (least privilege), `STRIPE_WEBHOOK_SECRET`; set missing
  dev secrets (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `SITE_URL`). Never log
  or commit secrets.
- Stripe rules already followed: no `payment_method_types`, dynamic PMs (Swish
  enabled in Dashboard), `integration_identifier` label + 8 random letters,
  server-side price resolution, signature verification, Stripe.js only from
  `js.stripe.com`.

---

## 4. Implementation phases (dev first)

1. **Prep:** confirm current dev schema/RLS; seed synthetic prod-shaped data for
   migration dry-run (no prod PII); confirm `register-event`/client-path drift to
   close.
2. **DB (dev):** staging table + RPCs + RLS hardening + cleanup cron; update
   Prisma schema; regenerate TS types.
3. **Edge functions (dev):** shared helpers, `register-event`, `create-checkout`,
   `payment-webhook`, `verify-payment`; deploy to dev project; smoke-test with
   curl/Deno.
4. **Frontend (dev):** `stripe.ts`, `EmbeddedCheckoutCard`, events, membership,
   donations, `PaymentSuccess`/`DonateThankYou`, remove redirects and pending UI.
5. **CSP:** add headers to `vercel.json`; verify on preview/dev.
6. **Dev test matrix** (§6) including migration dry-run on seeded data.

---

## 5. Production upgrade & data conversion (no data loss)

**No data conversion is needed.** `event_registrations.status` is admin attendance
tracking and stays exactly as-is; existing registrations, profiles, answers,
transactions and membership payments are already in the right shape. The upgrade
is additive schema + hardened RLS + new code. The maintenance freeze and the RLS
step prevent new legacy rows from being created during the cutover.

### 5.1 Pre-flight (read-only)

Run against prod via `npx supabase db query --remote=vcvbjvmqdjjlidrulbel` using
`supabase/sql/embedded_checkout_audit.sql`.

Actual prod audit (2026-12-26, read-only, no changes):
- `event_registrations`: `129` `pending/free` (valid free registrations),
  `104` `pending/paid` (valid paid registrations — `pending` is admin attendance),
  `1` `cancelled/paid`, `1` `confirmed/failed` (pre-existing anomaly, review only).
- `0` `pending` + `payment_required` rows without a paid transaction.
- `transactions`: `event/paid 109`, `event/failed 8`, `donation/paid 5`,
  `donation/failed 4`, `membership/paid 41`; zero `unpaid`.
- `membership_payments`: `41`.

Also verify:
- orphan profile/answer counts (expected 0);
- current live RLS policies and deployed edge functions (confirm no drift);
- Stripe: prod webhook endpoint subscribed to the 4 event types; signing secret;
  restricted key; prod `SITE_URL`; installed Dashboard payment methods (Swish etc.);
  PaymentMethodDomain entries.

If the audit shows any **unexpected** paid-required registration without a paid
transaction: **stop and ask** before proceeding.

### 5.2 Backup

Full backup of prod before the window (Supabase backup or `pg_dump` via
`DIRECT_SB_URL`), plus a copy of the audit output. Verify the backup file is
readable; delete the local dump after successful verification.

### 5.3 Cutover window (short maintenance window, all payments frozen)

1. Announce/enter the low-traffic window; freeze all payment entry points (events,
   membership, donations) — the RLS step blocks old client registration writes.
2. Apply additive SQL to prod: staging table, rate-limit table, RPCs, cleanup
   cron, RLS hardening (`embedded_checkout_schema.sql` +
   `embedded_checkout_cron.sql`). Old client inserts now fail closed.
3. Deploy changed edge functions to prod (`register-event`, `create-checkout`,
   `payment-webhook`, `verify-payment`, `cancel-event-registration`, `_shared`
   dependents).
4. Deploy frontend to Vercel Production.
5. Re-run the audit + invariants (§5.4); smoke-test prod (event list, event card,
   admin dashboard, treasury, membership page, donation page). In-flight legacy
   Stripe sessions are handled by the webhook legacy fallback.
6. Unfreeze payments; monitor Stripe Workbench webhook deliveries + Supabase edge
   function logs. Optionally do one small real payment by a board member and
   refund it to confirm live webhook + commit end-to-end.

### 5.4 Post-migration invariants (must all pass)

- Pre-existing registrations/profiles/answers/transactions/membership_payments are
  **unchanged** (counts and sums identical; no status rewrites, no deletes).
- `active_paid_required_without_paid_txn` = same value as pre-migration (the one
  known anomaly; zero new ones).
- No unpaid event/donation/membership transactions created by the new flow before payment.
- No staging rows left from the window; admin dashboard, event cards, treasury
  report and membership gate render correctly.

### 5.5 Rollback

- New schema is additive and the old frontend derives registration state from
  `payment_required` + paid transaction; `status` is untouched, so data is
  compatible both ways.
- Rollback = redeploy previous edge functions + previous Vercel deployment (or
  revert the commit) and, if needed, re-apply the previous RLS SQL. Because no
  rows are deleted or converted, no data restoration is needed beyond the backup
  for catastrophic cases (restore from §5.2).
- Keep the webhook legacy fallback and new tables in place during the soak period
  (harmless); remove unused legacy code later.

## 6. Test matrix

**Dev (Stripe test mode):**
- Event: free vs paid; member / non-member / alumnus pricing; deadline/membership
  guards; duplicate registration 409.
- Abandon: close tab / unmount / reload → no `event_registrations` row; staging
  expires; re-submit works (reuses open session only if valid, otherwise replaces).
- Double tab / double submit → one open staging row + one session; unique
  constraint; duplicate-payment handling in commit RPC.
- Payments: 4242… success, 4000002500003155 (3DS, redirect + `return_url`),
  4000000000009995 decline; Swish in test (redirect + return); wallet in HTTPS
  test with PaymentMethodDomain; `ui_mode: embedded_page` stays on our domain for
  cards; `return_url` path shows success.
- Sync vs async: instant card commits; delayed method → `processing`, then
  `async_payment_succeeded` commits / `async_payment_failed` clears staging.
- Webhook: bad signature → 400; `completed` with `payment_status = unpaid` does
  **not** commit; replay idempotency; legacy fallback for an existing transaction
  row; expired session cleans staging.
- `verify-payment`: ownership (other user → 403), anonymous donation allowed,
  `processing` state, missing session → error.
- Membership: single/two-term embedded flow; status flips after pay; cancel-signup
  still deletes account + expires session; already paid 409; abandoned membership
  still blocked by gate.
- Donations: anonymous + logged-in; min 3 SEK; paid creates transaction row;
  abandoned donation leaves no transaction row; `/donate/thank-you` return path.
- Security: direct client inserts/updates on registrations/profiles/answers/
  transactions rejected; RPC callable only by service role; tampered price/session
  rejected; no secrets in logs.
- UI: no external redirect for card; cancel/back; Stripe.js blocked error state;
  mobile layout; admin dashboard/treasury/event cards; `MembershipGate`.
- Migration dry-run on seeded dev data; rerun SQL twice (idempotent).

**Prod post-deploy:** audit + invariants, smoke pages, webhook deliveries in
Workbench, one small live payment + refund if feasible, monitor 24–48h.

---

## 7. Later / optional (not this migration)

- Membership abandoned-account cleanup (e.g., unverified/unpaid accounts older
  than N days); payment rows no longer exist pre-payment, only staging rows
  (already swept daily).
- Optional SDK/API version bump (`stripe@23.4.0`, `2026-12-16.endive`) with test-mode smoke.
- Optional cleanup of abandoned anonymous `auth.users` rows.
- Optional webhook IP allowlist (signature verification is the primary control).
- Optional guest form draft in `sessionStorage` (browser-only, no DB row) if guests report friction.
- Optional member-only resume UI (staging table already supports it).

