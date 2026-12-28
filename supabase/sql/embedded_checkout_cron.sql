-- ============================================================================
-- Daily cleanup of abandoned embedded-checkout staging rows + old rate-limit
-- windows. Pure SQL (pg_cron), safe to re-run.
--
--   * pending_event_checkouts and pending_membership_checkouts rows whose
--     expires_at has passed are deleted; Stripe sessions expire at about the
--     same time (24h max).
--   * processing rows get expires_at extended when a delayed payment method
--     completes (see payment-webhook), so they are never swept mid-flight.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pg_cron;

SELECT cron.unschedule('cleanup-pending-checkouts')
WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'cleanup-pending-checkouts');

SELECT cron.schedule(
    'cleanup-pending-checkouts',
    '30 3 * * *',
    $$
    SELECT public.cleanup_ephemeral_payment_rows();
    $$
);
