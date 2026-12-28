-- ============================================================================
-- Embedded Checkout + commit-on-payment schema (idempotent).
--
-- Adds:
--   * public.pending_event_checkouts — disposable staging rows for paid event
--     checkouts. No event_registrations row exists until payment is verified.
--   * public.pending_membership_checkouts — disposable staging rows for
--     membership checkouts. No transactions/membership_payments row exists
--     until payment is verified.
--   * public.payment_rate_limits + consume_payment_rate_limit() — lightweight
--     throttle for session creation.
--   * commit_paid_event_checkout() — atomic, idempotent commit from a verified
--     Stripe Checkout Session (creates transaction + registration + profile +
--     answers in one database transaction, deletes staging).
--   * commit_paid_membership_checkout() — atomic, idempotent commit from a
--     verified paid membership Checkout Session (creates transaction +
--     membership_payment in one database transaction, deletes staging; can
--     also recover a paid session whose staging row was already cleaned up).
--   * commit_free_event_registration() — atomic free-event registration.
--   * cleanup_ephemeral_payment_rows() — called by pg_cron.
--   * Hardened RLS: clients can no longer write registrations/profiles/answers/
--     transactions/membership_payments; all writes go through edge functions /
--     SECURITY DEFINER RPCs.
--
-- NOTE: event_registrations.status is admin attendance tracking ONLY. The RPCs
-- insert new rows with the normal default ('pending') and never use status to
-- represent payment state; payment state lives in transactions.payment_status.
--
-- Run: npx supabase db query --linked -f supabase/sql/embedded_checkout_schema.sql
-- ============================================================================

-- ── Staging table ───────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.pending_event_checkouts (
    id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id             UUID        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    event_id            INT         NOT NULL REFERENCES public.events_info(id) ON DELETE CASCADE,
    status              TEXT        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'processing')),
    quoted_price        INT         NOT NULL CHECK (quoted_price > 0),
    payment_required    BOOLEAN     NOT NULL DEFAULT true,
    invitation_snapshot "Invitation" NOT NULL,
    siblings_snapshot   "Siblings"  NOT NULL,
    profile             JSONB       NOT NULL,
    answers             JSONB       NOT NULL DEFAULT '[]'::jsonb,
    stripe_session_id   TEXT        UNIQUE,
    expires_at          TIMESTAMPTZ NOT NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uniq_active_event_checkout
    ON public.pending_event_checkouts (user_id, event_id)
    WHERE status IN ('open', 'processing');

CREATE INDEX IF NOT EXISTS idx_pending_event_checkouts_expires
    ON public.pending_event_checkouts (expires_at);

CREATE INDEX IF NOT EXISTS idx_pending_event_checkouts_event
    ON public.pending_event_checkouts (event_id);

DROP TRIGGER IF EXISTS trg_pending_event_checkouts_updated_at ON public.pending_event_checkouts;
CREATE TRIGGER trg_pending_event_checkouts_updated_at
    BEFORE UPDATE ON public.pending_event_checkouts
    FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

ALTER TABLE public.pending_event_checkouts ENABLE ROW LEVEL SECURITY;

-- Writes are service-role only (edge functions). Owners may SELECT their own
-- staging row so the events UI can offer "Complete payment" for an abandoned
-- checkout without exposing other users' data or touching event_registrations.
REVOKE ALL ON TABLE public.pending_event_checkouts FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.pending_event_checkouts TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.pending_event_checkouts TO service_role;

DROP POLICY IF EXISTS "pending_event_checkouts_read_own" ON public.pending_event_checkouts;
CREATE POLICY "pending_event_checkouts_read_own" ON public.pending_event_checkouts
    FOR SELECT
    USING (auth.uid() = user_id);

-- ── Membership checkout staging ─────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.pending_membership_checkouts (
    id                UUID             PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id           UUID             NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    term              VARCHAR(4)       NOT NULL,
    plan              "MembershipPlan" NOT NULL,
    amount            INT              NOT NULL CHECK (amount > 0),
    status            TEXT             NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'processing')),
    stripe_session_id TEXT             UNIQUE,
    expires_at        TIMESTAMPTZ      NOT NULL,
    created_at        TIMESTAMPTZ      NOT NULL DEFAULT now(),
    updated_at        TIMESTAMPTZ      NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uniq_active_membership_checkout
    ON public.pending_membership_checkouts (user_id)
    WHERE status IN ('open', 'processing');

CREATE INDEX IF NOT EXISTS idx_pending_membership_checkouts_expires
    ON public.pending_membership_checkouts (expires_at);

DROP TRIGGER IF EXISTS trg_pending_membership_checkouts_updated_at ON public.pending_membership_checkouts;
CREATE TRIGGER trg_pending_membership_checkouts_updated_at
    BEFORE UPDATE ON public.pending_membership_checkouts
    FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

ALTER TABLE public.pending_membership_checkouts ENABLE ROW LEVEL SECURITY;

-- Writes are service-role only (edge functions). Owners may SELECT their own
-- staging row so the membership checkout can resume an unfinished payment.
REVOKE ALL ON TABLE public.pending_membership_checkouts FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.pending_membership_checkouts TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.pending_membership_checkouts TO service_role;

DROP POLICY IF EXISTS "pending_membership_checkouts_read_own" ON public.pending_membership_checkouts;
CREATE POLICY "pending_membership_checkouts_read_own" ON public.pending_membership_checkouts
    FOR SELECT
    USING (auth.uid() = user_id);

-- ── Rate limits ─────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.payment_rate_limits (
    scope             TEXT        NOT NULL,
    key               TEXT        NOT NULL,
    window_started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    count             INT         NOT NULL DEFAULT 0,
    PRIMARY KEY (scope, key)
);

ALTER TABLE public.payment_rate_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.payment_rate_limits FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.payment_rate_limits TO service_role;

CREATE OR REPLACE FUNCTION public.consume_payment_rate_limit(
    p_scope text,
    p_key text,
    p_limit integer,
    p_window_seconds integer
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_count integer;
BEGIN
    IF p_scope IS NULL OR p_key IS NULL OR p_key = '' OR p_limit <= 0 OR p_window_seconds <= 0 THEN
        RETURN false;
    END IF;

    INSERT INTO public.payment_rate_limits (scope, key, window_started_at, count)
    VALUES (p_scope, p_key, now(), 1)
    ON CONFLICT (scope, key) DO UPDATE
       SET count = CASE
               WHEN public.payment_rate_limits.window_started_at < now() - make_interval(secs => p_window_seconds)
               THEN 1
               ELSE public.payment_rate_limits.count + 1
           END,
           window_started_at = CASE
               WHEN public.payment_rate_limits.window_started_at < now() - make_interval(secs => p_window_seconds)
               THEN now()
               ELSE public.payment_rate_limits.window_started_at
           END
    RETURNING count INTO v_count;

    RETURN v_count <= p_limit;
END;
$$;

REVOKE ALL ON FUNCTION public.consume_payment_rate_limit(text, text, integer, integer)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_payment_rate_limit(text, text, integer, integer)
    TO service_role;

-- ── Hardened RLS policies ───────────────────────────────────────────────────
-- All registration/payment writes are now server-side (edge functions + the
-- SECURITY DEFINER RPCs below). Clients keep read access to their own rows and
-- admins keep the dashboard's registration status/delete controls.

-- event_registrations: users may READ their own rows only.
DROP POLICY IF EXISTS "registrations_own" ON public.event_registrations;
CREATE POLICY "registrations_own" ON public.event_registrations
    FOR SELECT
    USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "registrations_insert_guest" ON public.event_registrations;
DROP POLICY IF EXISTS "users_read_own_registrations" ON public.event_registrations;

-- event_registrations: admins keep read + UPDATE (status) + DELETE.
DROP POLICY IF EXISTS "registrations_admin_read" ON public.event_registrations;
CREATE POLICY "registrations_admin_read" ON public.event_registrations
    FOR SELECT
    USING (public.is_admin());

DROP POLICY IF EXISTS "registrations_admin_write" ON public.event_registrations;
CREATE POLICY "registrations_admin_write" ON public.event_registrations
    FOR UPDATE
    USING (public.is_admin())
    WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "registrations_admin_delete" ON public.event_registrations;
CREATE POLICY "registrations_admin_delete" ON public.event_registrations
    FOR DELETE
    USING (public.is_admin());

-- event_registration_profiles: own SELECT + admin SELECT only.
DROP POLICY IF EXISTS "reg_profiles_own" ON public.event_registration_profiles;
CREATE POLICY "reg_profiles_own" ON public.event_registration_profiles
    FOR SELECT
    USING (EXISTS (
        SELECT 1 FROM public.event_registrations r
        WHERE r.id = registration_id AND r.user_id = auth.uid()
    ));

DROP POLICY IF EXISTS "reg_profiles_insert_guest" ON public.event_registration_profiles;

DROP POLICY IF EXISTS "reg_profiles_admin_read" ON public.event_registration_profiles;
CREATE POLICY "reg_profiles_admin_read" ON public.event_registration_profiles
    FOR SELECT
    USING (public.is_admin());

-- event_registration_field_answers: own SELECT + admin SELECT only.
DROP POLICY IF EXISTS "field_answers_own" ON public.event_registration_field_answers;
CREATE POLICY "field_answers_own" ON public.event_registration_field_answers
    FOR SELECT
    USING (EXISTS (
        SELECT 1 FROM public.event_registrations r
        WHERE r.id = registration_id AND r.user_id = auth.uid()
    ));

DROP POLICY IF EXISTS "field_answers_insert_guest" ON public.event_registration_field_answers;

DROP POLICY IF EXISTS "field_answers_admin_read" ON public.event_registration_field_answers;
CREATE POLICY "field_answers_admin_read" ON public.event_registration_field_answers
    FOR SELECT
    USING (public.is_admin());

-- transactions: read-only for clients (own + admin). Writes: service role only.
DROP POLICY IF EXISTS "transactions_own_read" ON public.transactions;
CREATE POLICY "transactions_own_read" ON public.transactions
    FOR SELECT
    USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "transactions_admin_read" ON public.transactions;
CREATE POLICY "transactions_admin_read" ON public.transactions
    FOR SELECT
    USING (public.is_admin());

DROP POLICY IF EXISTS "transactions_admin_write" ON public.transactions;

-- membership_payments: read-only for clients (own + admin). Writes: service role only.
DROP POLICY IF EXISTS "membership_payments_own_read" ON public.membership_payments;
CREATE POLICY "membership_payments_own_read" ON public.membership_payments
    FOR SELECT
    USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "membership_payments_admin_read" ON public.membership_payments;
CREATE POLICY "membership_payments_admin_read" ON public.membership_payments
    FOR SELECT
    USING (public.is_admin());

DROP POLICY IF EXISTS "membership_payments_admin_write" ON public.membership_payments;

-- event_registrations.status is ADMIN ATTENDANCE TRACKING ONLY (pending /
-- confirmed / cancelled / waitlisted) — never payment state. Payment/registration
-- state is derived from transactions.payment_status. New rows keep the normal
-- default ('pending') so admins can track attendance as before.
ALTER TABLE public.event_registrations
    ALTER COLUMN status SET DEFAULT 'pending';

-- ── Commit RPC: paid event checkout ─────────────────────────────────────────
-- Called only by edge functions (service role) after Stripe confirms payment.
-- Single database transaction: transaction row + registration + profile +
-- answers + delete staging. Idempotent on the Stripe session id.

CREATE OR REPLACE FUNCTION public.commit_paid_event_checkout(
    p_checkout_id uuid,
    p_stripe_session_id text,
    p_amount_total integer,
    p_currency text,
    p_paid_at timestamptz DEFAULT now()
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_checkout        public.pending_event_checkouts%ROWTYPE;
    v_event           public.events_info%ROWTYPE;
    v_tx              public.transactions%ROWTYPE;
    v_reg             public.event_registrations%ROWTYPE;
    v_tx_id           uuid;
    v_reg_id          text;
    v_answer          jsonb;
    v_field_id        text;
    v_field_type      text;
    v_question        text;
    v_answer_payload  jsonb;
    v_upgrade         boolean := false;
    v_already_paid    boolean := false;
BEGIN
    IF p_checkout_id IS NULL OR p_stripe_session_id IS NULL OR p_stripe_session_id = '' THEN
        RETURN jsonb_build_object('status', 'invalid', 'reason', 'missing_identifiers');
    END IF;

    -- Idempotency: was this Stripe session already recorded?
    SELECT * INTO v_tx FROM public.transactions
     WHERE stripe_session_id = p_stripe_session_id
     LIMIT 1;
    IF FOUND AND v_tx.payment_status = 'paid' THEN
        SELECT * INTO v_reg FROM public.event_registrations WHERE transaction_id = v_tx.id LIMIT 1;
        DELETE FROM public.pending_event_checkouts
         WHERE id = p_checkout_id AND stripe_session_id = p_stripe_session_id;
        IF v_reg.id IS NOT NULL THEN
            RETURN jsonb_build_object(
                'status', 'already_committed',
                'transaction_id', v_tx.id,
                'registration_id', v_reg.id
            );
        END IF;
        RETURN jsonb_build_object('status', 'duplicate_payment', 'transaction_id', v_tx.id);
    END IF;

    -- Lock the staging row.
    SELECT * INTO v_checkout
      FROM public.pending_event_checkouts
     WHERE id = p_checkout_id
       FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('status', 'not_found');
    END IF;

    IF v_checkout.stripe_session_id IS NOT NULL
       AND v_checkout.stripe_session_id <> p_stripe_session_id THEN
        RETURN jsonb_build_object('status', 'invalid', 'reason', 'session_mismatch');
    END IF;

    IF NOT v_checkout.payment_required OR v_checkout.quoted_price <= 0 THEN
        RETURN jsonb_build_object('status', 'invalid', 'reason', 'not_a_paid_checkout');
    END IF;

    IF p_currency IS DISTINCT FROM 'sek'
       OR p_amount_total IS DISTINCT FROM v_checkout.quoted_price * 100 THEN
        RETURN jsonb_build_object(
            'status', 'amount_mismatch',
            'expected', v_checkout.quoted_price * 100,
            'actual', p_amount_total
        );
    END IF;

    SELECT * INTO v_event FROM public.events_info WHERE id = v_checkout.event_id;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('status', 'invalid', 'reason', 'event_missing');
    END IF;

    -- Existing registration for this user + event?
    SELECT * INTO v_reg
      FROM public.event_registrations
     WHERE event_id = v_checkout.event_id
       AND user_id = v_checkout.user_id
     LIMIT 1;

    IF FOUND THEN
        IF v_reg.status <> 'cancelled' THEN
            IF v_reg.transaction_id IS NOT NULL THEN
                SELECT * INTO v_tx FROM public.transactions WHERE id = v_reg.transaction_id;
                IF v_tx.id IS NOT NULL AND v_tx.payment_status = 'paid' THEN
                    v_already_paid := true;
                END IF;
            END IF;

            IF v_already_paid OR NOT v_reg.payment_required THEN
                -- Already registered (paid or free): record the extra payment
                -- unlinked so the treasurer can refund it. Never drop money.
                INSERT INTO public.transactions
                    (user_id, source, term, amount, currency, stripe_session_id, payment_status, paid_at)
                VALUES
                    (v_checkout.user_id, 'event', v_event.term, v_checkout.quoted_price, 'sek',
                     p_stripe_session_id, 'paid', COALESCE(p_paid_at, now()))
                RETURNING id INTO v_tx_id;

                DELETE FROM public.pending_event_checkouts WHERE id = v_checkout.id;
                RETURN jsonb_build_object('status', 'duplicate_payment', 'transaction_id', v_tx_id);
            END IF;
        END IF;

        -- Revive a cancelled registration or upgrade a legacy pending/unpaid one.
        v_upgrade := true;
    END IF;

    INSERT INTO public.transactions
        (user_id, source, term, amount, currency, stripe_session_id, payment_status, paid_at)
    VALUES
        (v_checkout.user_id, 'event', v_event.term, v_checkout.quoted_price, 'sek',
         p_stripe_session_id, 'paid', COALESCE(p_paid_at, now()))
    RETURNING id INTO v_tx_id;

    IF v_upgrade THEN
        DELETE FROM public.event_registration_profiles WHERE registration_id = v_reg.id;
        DELETE FROM public.event_registration_field_answers WHERE registration_id = v_reg.id;

        UPDATE public.event_registrations
           SET status = CASE
                   WHEN v_reg.status = 'cancelled'
                   THEN 'pending'::"EventRegistrationStatus"
                   ELSE status
               END,
               invitation_snapshot = v_checkout.invitation_snapshot,
               siblings_snapshot = v_checkout.siblings_snapshot,
               quoted_price = v_checkout.quoted_price,
               payment_required = true,
               transaction_id = v_tx_id,
               submitted_at = v_checkout.created_at,
               updated_at = now()
         WHERE id = v_reg.id;

        v_reg_id := v_reg.id;
    ELSE
        v_reg_id := gen_random_uuid()::text;

        INSERT INTO public.event_registrations
            (id, event_id, user_id, status, invitation_snapshot, siblings_snapshot,
             quoted_price, payment_required, transaction_id, submitted_at, updated_at)
        VALUES
            (v_reg_id, v_checkout.event_id, v_checkout.user_id, 'pending',
             v_checkout.invitation_snapshot, v_checkout.siblings_snapshot,
             v_checkout.quoted_price, true, v_tx_id, v_checkout.created_at, now());
    END IF;

    INSERT INTO public.event_registration_profiles
        (registration_id, first_name, last_name, email, phone_number, gender,
         is_student, university_name, study_program, is_alumnus)
    VALUES (
        v_reg_id,
        COALESCE(v_checkout.profile->>'first_name', ''),
        COALESCE(v_checkout.profile->>'last_name', ''),
        COALESCE(v_checkout.profile->>'email', ''),
        COALESCE(v_checkout.profile->>'phone_number', ''),
        (v_checkout.profile->>'gender')::"Gender",
        COALESCE((v_checkout.profile->>'is_student')::boolean, false),
        COALESCE(NULLIF(v_checkout.profile->>'university_name', ''), 'N/A'),
        NULLIF(v_checkout.profile->>'study_program', ''),
        COALESCE((v_checkout.profile->>'is_alumnus')::boolean, false)
    );

    IF jsonb_typeof(v_checkout.answers) = 'array' THEN
        FOR v_answer IN SELECT value FROM jsonb_array_elements(v_checkout.answers) LOOP
            v_field_id := v_answer->>'field_id';
            IF v_field_id IS NULL OR v_field_id = '' THEN
                CONTINUE;
            END IF;

            -- If the form field was deleted while checkout was open, skip that
            -- answer so the paid registration still commits cleanly.
            IF NOT EXISTS (
                SELECT 1 FROM public.event_form_fields f
                 WHERE f.id = v_field_id AND f.event_id = v_checkout.event_id
            ) THEN
                CONTINUE;
            END IF;

            v_field_type := COALESCE(v_answer->>'field_type', 'short_text');
            IF v_field_type NOT IN ('short_text', 'checkbox_multi', 'radio_single') THEN
                CONTINUE;
            END IF;
            v_question := LEFT(COALESCE(v_answer->>'question', ''), 255);
            v_answer_payload := COALESCE(v_answer->'answer_payload', '""'::jsonb);

            INSERT INTO public.event_registration_field_answers
                (id, registration_id, field_id, answer_payload, field_type_snapshot, field_question_snapshot)
            VALUES
                (gen_random_uuid()::text, v_reg_id, v_field_id, v_answer_payload,
                 v_field_type::"EventFormFieldType", v_question);
        END LOOP;
    END IF;

    DELETE FROM public.pending_event_checkouts WHERE id = v_checkout.id;

    RETURN jsonb_build_object(
        'status', 'committed',
        'transaction_id', v_tx_id,
        'registration_id', v_reg_id
    );
EXCEPTION
    WHEN unique_violation THEN
        -- Concurrent commit/registration won the race; surface for the caller.
        RETURN jsonb_build_object('status', 'conflict');
END;
$$;

REVOKE ALL ON FUNCTION public.commit_paid_event_checkout(uuid, text, integer, text, timestamptz)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commit_paid_event_checkout(uuid, text, integer, text, timestamptz)
    TO service_role;

-- ── Commit RPC: paid membership checkout ────────────────────────────────────
-- Called only by edge functions (service role) after Stripe confirms payment.
-- Single database transaction: transaction row + membership_payment + delete
-- staging. Idempotent on the Stripe session id.
--
-- If the staging row has already been cleaned up, the caller may pass the
-- session metadata fields (p_user_id/p_term/p_plan) so a real payment is never
-- lost; amount/currency still come from the verified Stripe session.

CREATE OR REPLACE FUNCTION public.commit_paid_membership_checkout(
    p_checkout_id uuid,
    p_stripe_session_id text,
    p_amount_total integer,
    p_currency text,
    p_paid_at timestamptz,
    p_user_id uuid,
    p_term text,
    p_plan "MembershipPlan"
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_checkout        public.pending_membership_checkouts%ROWTYPE;
    v_tx              public.transactions%ROWTYPE;
    v_mp_id           uuid;
    v_existing_mp_id  uuid;
    v_tx_id           uuid;
    v_user_id         uuid;
    v_term            varchar(4);
    v_plan            "MembershipPlan";
    v_amount          integer;
BEGIN
    IF p_stripe_session_id IS NULL OR p_stripe_session_id = '' THEN
        RETURN jsonb_build_object('status', 'invalid', 'reason', 'missing_session');
    END IF;

    -- Fast idempotency check: this Stripe session was already recorded.
    SELECT * INTO v_tx FROM public.transactions
     WHERE stripe_session_id = p_stripe_session_id
     LIMIT 1;
    IF FOUND AND v_tx.payment_status = 'paid' THEN
        SELECT id INTO v_mp_id FROM public.membership_payments
         WHERE transaction_id = v_tx.id
         LIMIT 1;
        DELETE FROM public.pending_membership_checkouts
         WHERE id = p_checkout_id
           AND (stripe_session_id IS NULL OR stripe_session_id = p_stripe_session_id);
        IF v_mp_id IS NOT NULL THEN
            RETURN jsonb_build_object(
                'status', 'already_committed',
                'transaction_id', v_tx.id,
                'membership_payment_id', v_mp_id
            );
        END IF;
        RETURN jsonb_build_object('status', 'duplicate_payment', 'transaction_id', v_tx.id);
    END IF;

    -- Lock the staging row when it exists.
    IF p_checkout_id IS NOT NULL THEN
        SELECT * INTO v_checkout
          FROM public.pending_membership_checkouts
         WHERE id = p_checkout_id
           FOR UPDATE;
    END IF;

    IF v_checkout.id IS NOT NULL THEN
        IF v_checkout.stripe_session_id IS NOT NULL
           AND v_checkout.stripe_session_id <> p_stripe_session_id THEN
            RETURN jsonb_build_object('status', 'invalid', 'reason', 'session_mismatch');
        END IF;

        v_user_id := v_checkout.user_id;
        v_term := v_checkout.term;
        v_plan := v_checkout.plan;
        v_amount := v_checkout.amount;

        IF p_currency IS DISTINCT FROM 'sek'
           OR p_amount_total IS DISTINCT FROM v_amount * 100 THEN
            RETURN jsonb_build_object(
                'status', 'amount_mismatch',
                'expected', v_amount * 100,
                'actual', p_amount_total
            );
        END IF;
    ELSE
        -- Staging vanished (e.g. cleanup ran before a delayed webhook). Recheck
        -- idempotency after the row lock, then recover from session metadata.
        SELECT * INTO v_tx FROM public.transactions
         WHERE stripe_session_id = p_stripe_session_id
         LIMIT 1;
        IF FOUND AND v_tx.payment_status = 'paid' THEN
            SELECT id INTO v_mp_id FROM public.membership_payments
             WHERE transaction_id = v_tx.id
             LIMIT 1;
            DELETE FROM public.pending_membership_checkouts
             WHERE id = p_checkout_id
               AND (stripe_session_id IS NULL OR stripe_session_id = p_stripe_session_id);
            IF v_mp_id IS NOT NULL THEN
                RETURN jsonb_build_object(
                    'status', 'already_committed',
                    'transaction_id', v_tx.id,
                    'membership_payment_id', v_mp_id
                );
            END IF;
            RETURN jsonb_build_object('status', 'duplicate_payment', 'transaction_id', v_tx.id);
        END IF;

        IF p_user_id IS NULL OR p_term IS NULL OR p_plan IS NULL THEN
            RETURN jsonb_build_object('status', 'not_found');
        END IF;
        IF char_length(trim(p_term)) = 0 OR char_length(trim(p_term)) > 4 THEN
            RETURN jsonb_build_object('status', 'invalid', 'reason', 'bad_term');
        END IF;
        IF p_currency IS DISTINCT FROM 'sek'
           OR p_amount_total IS NULL
           OR p_amount_total <= 0
           OR p_amount_total % 100 <> 0 THEN
            RETURN jsonb_build_object('status', 'invalid', 'reason', 'bad_amount');
        END IF;

        v_user_id := p_user_id;
        v_term := trim(p_term);
        v_plan := p_plan;
        v_amount := p_amount_total / 100;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = v_user_id) THEN
        RETURN jsonb_build_object('status', 'invalid', 'reason', 'user_missing');
    END IF;

    -- Already paid for this term through another session? Keep the extra
    -- payment as an audit transaction (no second membership_payment) so the
    -- treasurer can refund it.
    SELECT mp.id INTO v_existing_mp_id
      FROM public.membership_payments mp
      JOIN public.transactions t ON t.id = mp.transaction_id
     WHERE mp.user_id = v_user_id
       AND mp.term = v_term
       AND t.payment_status = 'paid'
     LIMIT 1;

    INSERT INTO public.transactions
        (user_id, source, term, amount, currency, stripe_session_id, payment_status, paid_at)
    VALUES
        (v_user_id, 'membership', v_term, v_amount, 'sek',
         p_stripe_session_id, 'paid', COALESCE(p_paid_at, now()))
    RETURNING id INTO v_tx_id;

    DELETE FROM public.pending_membership_checkouts WHERE id = v_checkout.id;

    IF v_existing_mp_id IS NOT NULL THEN
        RETURN jsonb_build_object('status', 'duplicate_payment', 'transaction_id', v_tx_id);
    END IF;

    INSERT INTO public.membership_payments (user_id, term, plan, transaction_id)
    VALUES (v_user_id, v_term, v_plan, v_tx_id)
    RETURNING id INTO v_mp_id;

    RETURN jsonb_build_object(
        'status', 'committed',
        'transaction_id', v_tx_id,
        'membership_payment_id', v_mp_id
    );
EXCEPTION
    WHEN unique_violation THEN
        -- Concurrent commit of the same Stripe session.
        SELECT * INTO v_tx FROM public.transactions
         WHERE stripe_session_id = p_stripe_session_id
         LIMIT 1;
        IF FOUND THEN
            IF v_tx.payment_status <> 'paid' THEN
                RETURN jsonb_build_object('status', 'conflict');
            END IF;
            SELECT id INTO v_mp_id FROM public.membership_payments
             WHERE transaction_id = v_tx.id
             LIMIT 1;
            DELETE FROM public.pending_membership_checkouts
             WHERE id = p_checkout_id
               AND (stripe_session_id IS NULL OR stripe_session_id = p_stripe_session_id);
            IF v_mp_id IS NOT NULL THEN
                RETURN jsonb_build_object(
                    'status', 'already_committed',
                    'transaction_id', v_tx.id,
                    'membership_payment_id', v_mp_id
                );
            END IF;
            RETURN jsonb_build_object('status', 'duplicate_payment', 'transaction_id', v_tx.id);
        END IF;
        RETURN jsonb_build_object('status', 'conflict');
END;
$$;

REVOKE ALL ON FUNCTION public.commit_paid_membership_checkout(uuid, text, integer, text, timestamptz, uuid, text, "MembershipPlan")
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commit_paid_membership_checkout(uuid, text, integer, text, timestamptz, uuid, text, "MembershipPlan")
    TO service_role;

-- ── Commit RPC: free event registration ─────────────────────────────────────

CREATE OR REPLACE FUNCTION public.commit_free_event_registration(
    p_event_id integer,
    p_user_id uuid,
    p_invitation_snapshot "Invitation",
    p_siblings_snapshot "Siblings",
    p_profile jsonb,
    p_answers jsonb DEFAULT '[]'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_event          public.events_info%ROWTYPE;
    v_reg            public.event_registrations%ROWTYPE;
    v_reg_id         text;
    v_answer         jsonb;
    v_field_id       text;
    v_field_type     text;
    v_question       text;
    v_answer_payload jsonb;
    v_revive         boolean := false;
BEGIN
    IF p_event_id IS NULL OR p_user_id IS NULL THEN
        RETURN jsonb_build_object('status', 'invalid', 'reason', 'missing_identifiers');
    END IF;

    SELECT * INTO v_event FROM public.events_info WHERE id = p_event_id;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('status', 'invalid', 'reason', 'event_missing');
    END IF;

    SELECT * INTO v_reg
      FROM public.event_registrations
     WHERE event_id = p_event_id AND user_id = p_user_id
     LIMIT 1;

    IF FOUND THEN
        IF v_reg.status <> 'cancelled' THEN
            RETURN jsonb_build_object('status', 'already_registered');
        END IF;
        v_revive := true;
    END IF;

    IF v_revive THEN
        DELETE FROM public.event_registration_profiles WHERE registration_id = v_reg.id;
        DELETE FROM public.event_registration_field_answers WHERE registration_id = v_reg.id;

        UPDATE public.event_registrations
           SET status = 'pending',
               invitation_snapshot = p_invitation_snapshot,
               siblings_snapshot = p_siblings_snapshot,
               quoted_price = 0,
               payment_required = false,
               transaction_id = NULL,
               submitted_at = now(),
               updated_at = now()
         WHERE id = v_reg.id;

        v_reg_id := v_reg.id;
    ELSE
        v_reg_id := gen_random_uuid()::text;

        INSERT INTO public.event_registrations
            (id, event_id, user_id, status, invitation_snapshot, siblings_snapshot,
             quoted_price, payment_required, transaction_id, submitted_at, updated_at)
        VALUES
            (v_reg_id, p_event_id, p_user_id, 'pending',
             p_invitation_snapshot, p_siblings_snapshot, 0, false, NULL, now(), now());
    END IF;

    INSERT INTO public.event_registration_profiles
        (registration_id, first_name, last_name, email, phone_number, gender,
         is_student, university_name, study_program, is_alumnus)
    VALUES (
        v_reg_id,
        COALESCE(p_profile->>'first_name', ''),
        COALESCE(p_profile->>'last_name', ''),
        COALESCE(p_profile->>'email', ''),
        COALESCE(p_profile->>'phone_number', ''),
        (p_profile->>'gender')::"Gender",
        COALESCE((p_profile->>'is_student')::boolean, false),
        COALESCE(NULLIF(p_profile->>'university_name', ''), 'N/A'),
        NULLIF(p_profile->>'study_program', ''),
        COALESCE((p_profile->>'is_alumnus')::boolean, false)
    );

    IF jsonb_typeof(p_answers) = 'array' THEN
        FOR v_answer IN SELECT value FROM jsonb_array_elements(p_answers) LOOP
            v_field_id := v_answer->>'field_id';
            IF v_field_id IS NULL OR v_field_id = '' THEN
                CONTINUE;
            END IF;
            IF NOT EXISTS (
                SELECT 1 FROM public.event_form_fields f
                 WHERE f.id = v_field_id AND f.event_id = p_event_id
            ) THEN
                CONTINUE;
            END IF;

            v_field_type := COALESCE(v_answer->>'field_type', 'short_text');
            IF v_field_type NOT IN ('short_text', 'checkbox_multi', 'radio_single') THEN
                CONTINUE;
            END IF;
            v_question := LEFT(COALESCE(v_answer->>'question', ''), 255);
            v_answer_payload := COALESCE(v_answer->'answer_payload', '""'::jsonb);

            INSERT INTO public.event_registration_field_answers
                (id, registration_id, field_id, answer_payload, field_type_snapshot, field_question_snapshot)
            VALUES
                (gen_random_uuid()::text, v_reg_id, v_field_id, v_answer_payload,
                 v_field_type::"EventFormFieldType", v_question);
        END LOOP;
    END IF;

    RETURN jsonb_build_object('status', 'committed', 'registration_id', v_reg_id);
EXCEPTION
    WHEN unique_violation THEN
        RETURN jsonb_build_object('status', 'already_registered');
END;
$$;

REVOKE ALL ON FUNCTION public.commit_free_event_registration(integer, uuid, "Invitation", "Siblings", jsonb, jsonb)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commit_free_event_registration(integer, uuid, "Invitation", "Siblings", jsonb, jsonb)
    TO service_role;

-- ── Cleanup helper (scheduled by embedded_checkout_cron.sql) ────────────────

CREATE OR REPLACE FUNCTION public.cleanup_ephemeral_payment_rows()
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    DELETE FROM public.pending_event_checkouts WHERE expires_at < now();
    DELETE FROM public.pending_membership_checkouts WHERE expires_at < now();
    DELETE FROM public.payment_rate_limits WHERE window_started_at < now() - interval '1 day';
$$;

REVOKE ALL ON FUNCTION public.cleanup_ephemeral_payment_rows() FROM PUBLIC, anon, authenticated;
