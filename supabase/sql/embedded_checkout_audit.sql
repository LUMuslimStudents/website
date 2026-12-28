-- ============================================================================
-- Read-only audit for the embedded checkout / commit-on-payment migration.
-- Run before and after the cutover:
--   npx supabase db query --remote=<ref> --read-only -f supabase/sql/embedded_checkout_audit.sql
--
-- NOTE: event_registrations.status is ADMIN ATTENDANCE TRACKING ONLY
-- (pending / confirmed / cancelled / waitlisted) — never payment state.
-- "Registered" means a row exists (and is not cancelled) with its payment
-- requirement satisfied (free event or paid transaction). No status rewriting
-- is part of this migration.
-- ============================================================================

SELECT 'registrations_by_status_payment' AS audit_check,
       coalesce(r.status::text, '?') || '/' || coalesce(r.payment_required::text, '?') || '/' ||
       coalesce(t.payment_status::text, 'none') AS bucket,
       count(*)::text AS value
  FROM public.event_registrations r
  LEFT JOIN public.transactions t ON t.id = r.transaction_id
 GROUP BY 1, 2

UNION ALL

SELECT 'transactions_by_source_status',
       t.source::text || '/' || t.payment_status::text,
       count(*)::text
  FROM public.transactions t
 GROUP BY 2

UNION ALL

SELECT 'profiles_count', 'event_registration_profiles', count(*)::text
  FROM public.event_registration_profiles

UNION ALL

SELECT 'answers_count', 'event_registration_field_answers', count(*)::text
  FROM public.event_registration_field_answers

UNION ALL

SELECT 'membership_payments_count', 'membership_payments', count(*)::text
  FROM public.membership_payments

UNION ALL

SELECT 'pending_membership_checkouts_count', 'pending_membership_checkouts', count(*)::text
  FROM public.pending_membership_checkouts

UNION ALL

SELECT 'active_paid_required_without_paid_txn',
       'data integrity check (review if > 0)',
       count(*)::text
  FROM public.event_registrations r
  LEFT JOIN public.transactions t ON t.id = r.transaction_id
 WHERE r.status <> 'cancelled'
   AND r.payment_required = true
   AND t.payment_status IS DISTINCT FROM 'paid'

UNION ALL

SELECT 'pending_paid_required_without_paid_txn',
       'legacy pending payments needing review',
       count(*)::text
  FROM public.event_registrations r
  LEFT JOIN public.transactions t ON t.id = r.transaction_id
 WHERE r.status = 'pending'
   AND r.payment_required = true
   AND t.payment_status IS DISTINCT FROM 'paid'

ORDER BY audit_check, bucket;
