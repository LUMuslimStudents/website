// payment-webhook — Stripe webhook receiver. Verifies the signature, then:
//   * event registrations: commits the staged registration atomically via
//     commit_paid_event_checkout() once the session is actually paid
//     (checkout.session.completed with paid OR async_payment_succeeded);
//   * membership: atomically commits transaction + membership_payment from the
//     pending_membership_checkouts staging row once verified paid;
//   * donations: creates the transaction row only when verified paid;
//   * legacy (pre-embedded) event rows: reconciles the existing transaction.
// Idempotent: rows already 'paid' are never downgraded, and commit RPCs are
// idempotent on the Stripe session id. 500 responses make Stripe retry.
import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import {
  adminClient,
  ensureDonationTransaction,
  handlePaidEventSession,
  handlePaidMembershipSession,
  isPaidSession,
  jsonResponse,
  normalizeUserId,
  reconcilePaymentRow,
  stripe,
  type StripeSession,
} from '../_shared/stripe-payments.ts';

const PROCESSING_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const fulfillPaidSession = async (session: StripeSession) => {
  const metadata = session.metadata ?? {};
  const kind = metadata.kind;

  if (kind === 'event') {
    const outcome = await handlePaidEventSession(session);
    if (outcome.status === 'error') {
      // Retryable: Stripe will redeliver. Permanent cases (amount mismatch,
      // vanished staging) record an audit transaction first, so the retry
      // resolves to duplicate_payment and stops.
      throw new Error(`event commit failed: ${outcome.reason}`);
    }
    if (outcome.status === 'missing') {
      console.error('payment-webhook: event payment had no matching row', session.id);
    }
    if (outcome.status === 'duplicate_payment') {
      console.warn(
        'payment-webhook: duplicate event payment recorded for refund',
        session.id,
        outcome.transactionId,
      );
    }
    return;
  }

  if (kind === 'donation') {
    const result = await ensureDonationTransaction(session);
    if (!result.paid) {
      throw new Error(`donation commit failed: ${result.error ?? 'unknown'}`);
    }
    return;
  }

  if (kind === 'membership') {
    const outcome = await handlePaidMembershipSession(session);
    if (outcome.status === 'error') {
      throw new Error(`membership commit failed: ${outcome.reason}`);
    }
    if (outcome.status === 'missing') {
      console.warn('payment-webhook: membership payment had no matching row', session.id);
    }
    if (outcome.status === 'duplicate_payment') {
      console.warn(
        'payment-webhook: duplicate membership payment recorded for refund',
        session.id,
        outcome.transactionId,
      );
    }
    return;
  }

  // Legacy / unknown kind: reconcile by stripe_session_id.
  const legacy = await reconcilePaymentRow(session, 'paid');
  if (legacy === 'missing') {
    console.warn(`payment-webhook: transaction row not found for session ${session.id}`);
  }
};

const markProcessing = async (session: StripeSession) => {
  const metadata = session.metadata ?? {};
  const checkoutId = normalizeUserId(metadata.checkout_id);
  if (!checkoutId) return; // legacy flow has no staging row
  if (metadata.kind !== 'event' && metadata.kind !== 'membership') return;

  const table =
    metadata.kind === 'membership'
      ? 'pending_membership_checkouts'
      : 'pending_event_checkouts';

  const { error } = await adminClient
    .from(table)
    .update({
      status: 'processing',
      expires_at: new Date(Date.now() + PROCESSING_WINDOW_MS).toISOString(),
    })
    .eq('id', checkoutId)
    .eq('stripe_session_id', session.id)
    .eq('status', 'open');
  if (error) throw error;
};

const releaseUnpaidSession = async (session: StripeSession) => {
  const metadata = session.metadata ?? {};
  const checkoutId = normalizeUserId(metadata.checkout_id);

  if (checkoutId && metadata.kind === 'event') {
    const { error } = await adminClient
      .from('pending_event_checkouts')
      .delete()
      .eq('id', checkoutId)
      .eq('stripe_session_id', session.id);
    if (error) throw error;
  }

  if (checkoutId && metadata.kind === 'membership') {
    const { error } = await adminClient
      .from('pending_membership_checkouts')
      .delete()
      .eq('id', checkoutId)
      .eq('stripe_session_id', session.id);
    if (error) throw error;
  }

  // Legacy unpaid/failed transaction rows may exist (old redirect flow).
  const result = await reconcilePaymentRow(session, 'failed');
  if (
    result === 'missing' &&
    metadata.kind !== 'donation' &&
    metadata.kind !== 'membership' &&
    !(metadata.kind === 'event' && checkoutId)
  ) {
    console.warn('payment-webhook: no row to mark failed for session', session.id);
  }
};

serve(async (req) => {
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405 });
  }

  const signature = req.headers.get('stripe-signature');
  const webhookSecret = Deno.env.get('STRIPE_WEBHOOK_SECRET');
  if (!signature || !webhookSecret) {
    return new Response(
      JSON.stringify({ error: 'Missing stripe-signature or STRIPE_WEBHOOK_SECRET' }),
      { status: 400 },
    );
  }

  let event;
  try {
    // Deno/worker runtime: WebCrypto is async-only, so the sync constructEvent
    // throws — constructEventAsync is required here.
    event = await stripe().webhooks.constructEventAsync(
      await req.text(),
      signature,
      webhookSecret,
    );
  } catch (err) {
    console.error('Webhook signature verification failed:', err);
    return new Response(
      JSON.stringify({ error: 'Signature verification failed' }),
      { status: 400 },
    );
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object as unknown as StripeSession;
        if (isPaidSession(session)) {
          await fulfillPaidSession(session);
        } else {
          // Delayed-notification payment method: wait for async_payment_*.
          await markProcessing(session);
        }
        break;
      }
      case 'checkout.session.async_payment_succeeded': {
        const session = event.data.object as unknown as StripeSession;
        await fulfillPaidSession(session);
        break;
      }
      case 'checkout.session.async_payment_failed':
      case 'checkout.session.expired': {
        const session = event.data.object as unknown as StripeSession;
        await releaseUnpaidSession(session);
        break;
      }
      default:
        break;
    }

    return jsonResponse({ received: true });
  } catch (error) {
    console.error('payment-webhook processing error:', error);
    // 500 → Stripe retries the delivery with backoff.
    return jsonResponse({ error: 'Processing failed' }, 500);
  }
});
