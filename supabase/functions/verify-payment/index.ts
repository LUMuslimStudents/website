// verify-payment — called after embedded Checkout completes and by the
// return pages (redirect-based methods). Confirms server-side that the Checkout
// Session is paid, enforces ownership for event/membership payments, and runs
// the same idempotent commit path as the webhook (closing webhook lag).
//
// NOTE: accepts POST (not GET) — supabase-js cannot send a body on GET
// requests (Firefox rejects fetch with a GET body).
// NOTE: verify_jwt is OFF (deploy flag) — donations may be anonymous. Auth is
// enforced in-function below for membership/event payments.
import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import {
  adminClient,
  corsHeaders,
  ensureDonationTransaction,
  handlePaidEventSession,
  handlePaidMembershipSession,
  isPaidSession,
  jsonResponse,
  normalizeUserId,
  reconcilePaymentRow,
  stripe,
  userClient,
  type StripeSession,
} from '../_shared/stripe-payments.ts';

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  try {
    const { session_id: rawSessionId } = (await req.json()) as {
      session_id?: string;
    };
    const sessionId =
      typeof rawSessionId === 'string' ? rawSessionId.trim() : '';
    if (!sessionId) {
      return jsonResponse({ error: 'session_id is required' }, 400);
    }
    if (!/^cs_(test|live)_[A-Za-z0-9]+$/.test(sessionId)) {
      return jsonResponse({ error: 'Invalid session_id' }, 400);
    }

    // Donations may be anonymous, so auth is optional here.
    const {
      data: { user },
      error: authError,
    } = await userClient(req).auth.getUser();

    let session: StripeSession;
    try {
      session = (await stripe().checkout.sessions.retrieve(
        sessionId,
      )) as unknown as StripeSession;
    } catch (retrieveError) {
      const err = retrieveError as {
        code?: string;
        statusCode?: number;
        message?: string;
      };
      if (
        err?.code === 'resource_missing' ||
        err?.statusCode === 404 ||
        /No such checkout\.session/i.test(err?.message ?? '')
      ) {
        return jsonResponse({ error: 'Checkout session not found' }, 404);
      }
      throw retrieveError;
    }
    const metadata = session.metadata ?? {};
    const kind = metadata.kind ?? null;

    // ── Ownership checks ────────────────────────────────────────────────────
    if (kind === 'event') {
      if (authError || !user) {
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }
      const checkoutId = normalizeUserId(metadata.checkout_id);
      let ownerId: string | null = null;

      if (checkoutId) {
        const { data: staging } = await adminClient
          .from('pending_event_checkouts')
          .select('user_id')
          .eq('id', checkoutId)
          .maybeSingle();
        ownerId = staging?.user_id ?? null;
      }
      if (!ownerId) {
        const { data: tx } = await adminClient
          .from('transactions')
          .select('user_id')
          .eq('stripe_session_id', session.id)
          .maybeSingle();
        ownerId = tx?.user_id ?? null;
      }
      if (!ownerId) {
        const metaUser = normalizeUserId(metadata.user_id);
        if (metaUser) ownerId = metaUser;
      }
      if (!ownerId || ownerId !== user.id) {
        return jsonResponse({ error: 'Forbidden' }, 403);
      }
    } else if (kind === 'membership') {
      if (authError || !user) {
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }
      const checkoutId = normalizeUserId(metadata.checkout_id);
      let ownerId: string | null = null;
      if (checkoutId) {
        const { data: staging } = await adminClient
          .from('pending_membership_checkouts')
          .select('user_id')
          .eq('id', checkoutId)
          .maybeSingle();
        ownerId = staging?.user_id ?? null;
      }
      if (!ownerId) {
        const { data: tx } = await adminClient
          .from('transactions')
          .select('user_id')
          .eq('stripe_session_id', session.id)
          .maybeSingle();
        ownerId = tx?.user_id ?? null;
      }
      if (!ownerId) ownerId = normalizeUserId(metadata.user_id);
      if (!ownerId || ownerId !== user.id) {
        return jsonResponse({ error: 'Forbidden' }, 403);
      }
    } else if (kind === null) {
      // Legacy / unknown: enforce ownership for non-donation transactions.
      const { data: tx } = await adminClient
        .from('transactions')
        .select('user_id, source')
        .eq('stripe_session_id', session.id)
        .maybeSingle();
      if (tx && tx.source !== 'donation') {
        if (authError || !user) {
          return jsonResponse({ error: 'Unauthorized' }, 401);
        }
        if (tx.user_id !== user.id) {
          return jsonResponse({ error: 'Forbidden' }, 403);
        }
      }
    }

    // ── Paid: run the idempotent commit path ────────────────────────────────
    if (isPaidSession(session)) {
      if (kind === 'event') {
        const outcome = await handlePaidEventSession(session);
        if (
          outcome.status === 'committed' ||
          outcome.status === 'already_committed' ||
          outcome.status === 'legacy_paid' ||
          outcome.status === 'duplicate_payment' ||
          outcome.status === 'missing'
        ) {
          return jsonResponse({
            paid: true,
            kind: 'event',
            payment_status: session.payment_status,
            status: 'paid',
            registration_id:
              'registrationId' in outcome ? outcome.registrationId : undefined,
          });
        }
        return jsonResponse({
          paid: false,
          kind: 'event',
          payment_status: session.payment_status,
          status: 'error',
          error: outcome.reason,
        });
      }

      if (kind === 'membership') {
        const outcome = await handlePaidMembershipSession(session);
        if (
          outcome.status === 'committed' ||
          outcome.status === 'already_committed' ||
          outcome.status === 'legacy_paid' ||
          outcome.status === 'duplicate_payment'
        ) {
          return jsonResponse({
            paid: true,
            kind: 'membership',
            payment_status: session.payment_status,
            status: 'paid',
          });
        }
        return jsonResponse({
          paid: false,
          kind: 'membership',
          payment_status: session.payment_status,
          status: 'error',
          error: outcome.status === 'error' ? outcome.reason : undefined,
        });
      }

      if (kind === 'donation') {
        const result = await ensureDonationTransaction(session);
        if (!result.paid) {
          return jsonResponse(
            {
              paid: false,
              kind: 'donation',
              payment_status: session.payment_status,
              status: 'error',
              error: result.error,
            },
            500,
          );
        }
        return jsonResponse({
          paid: true,
          kind: 'donation',
          payment_status: session.payment_status,
          status: 'paid',
        });
      }

      const result = await reconcilePaymentRow(session, 'paid');
      const paid = result === 'paid' || result === 'already_paid';
      return jsonResponse({
        paid,
        kind,
        payment_status: session.payment_status,
        status: paid ? 'paid' : result,
      });
    }

    // ── Not paid yet ────────────────────────────────────────────────────────
    const processing = session.status === 'complete';
    return jsonResponse({
      paid: false,
      kind,
      payment_status: session.payment_status,
      status: processing ? 'processing' : (session.status ?? 'open'),
    });
  } catch (error) {
    console.error('verify-payment error:', error);
    return jsonResponse({ error: 'Internal error' }, 500);
  }
});
