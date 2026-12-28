// cancel-event-registration — cancels an unpaid event checkout from the
// payment page.
//   * new flow: accepts { checkout_id } → expires the open Stripe session and
//     deletes the disposable pending_event_checkouts row (no registration row
//     exists yet). Refuses if payment already completed/processing.
//   * legacy flow: accepts { registration_id } for a pre-migration pending
//     registration draft (kept for safety; new rows are never 'pending').
import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import {
  adminClient,
  corsHeaders,
  handlePaidEventSession,
  isPaidSession,
  jsonResponse,
  normalizeUserId,
  reconcilePaymentRow,
  stripe,
  userClient,
  type StripeSession,
} from '../_shared/stripe-payments.ts';

type CancelRequest = {
  checkout_id?: string;
  registration_id?: string;
};

const cancelPendingCheckout = async (checkoutId: string, userId: string) => {
  const { data: staging, error: stagingError } = await adminClient
    .from('pending_event_checkouts')
    .select('id, user_id, status, stripe_session_id')
    .eq('id', checkoutId)
    .maybeSingle();
  if (stagingError) throw stagingError;

  // Idempotent: already gone → treat as success.
  if (!staging) {
    return jsonResponse({ message: 'Checkout cancelled.' });
  }
  if (staging.user_id !== userId) {
    return jsonResponse({ error: 'Forbidden' }, 403);
  }
  if (staging.status === 'processing') {
    return jsonResponse(
      { error: 'Your payment is being processed and can no longer be cancelled.' },
      409,
    );
  }

  const sessionId = staging.stripe_session_id as string | null;
  if (sessionId) {
    let safeToDelete = false;
    try {
      await stripe().checkout.sessions.expire(sessionId);
      safeToDelete = true;
    } catch (expireErr) {
      console.warn('cancel-event-registration: session expire failed', expireErr);
      // Expire fails when the session already completed — re-check first so
      // we never delete staging for a paid session.
      try {
        const session = (await stripe().checkout.sessions.retrieve(
          sessionId,
        )) as unknown as StripeSession;
        if (isPaidSession(session)) {
          const outcome = await handlePaidEventSession(session);
          const registrationId =
            'registrationId' in outcome ? outcome.registrationId : undefined;
          return jsonResponse(
            {
              error: 'Payment already completed — you are registered.',
              registration_id: registrationId,
            },
            409,
          );
        }
        if (session.status === 'complete') {
          return jsonResponse(
            { error: 'Your payment is being processed and can no longer be cancelled.' },
            409,
          );
        }
        if (session.status === 'expired') {
          safeToDelete = true;
        }
      } catch (retrieveErr) {
        console.warn('cancel-event-registration: session re-check failed', retrieveErr);
      }
    }

    if (!safeToDelete) {
      return jsonResponse(
        { error: 'Could not cancel the checkout right now. Please try again.' },
        500,
      );
    }

    const { error: deleteError } = await adminClient
      .from('pending_event_checkouts')
      .delete()
      .eq('id', checkoutId)
      .eq('stripe_session_id', sessionId);
    if (deleteError) throw deleteError;
  } else {
    const { error: deleteError } = await adminClient
      .from('pending_event_checkouts')
      .delete()
      .eq('id', checkoutId);
    if (deleteError) throw deleteError;
  }

  return jsonResponse({ message: 'Checkout cancelled.' });
};


const cancelLegacyRegistration = async (
  registrationId: string,
  userId: string,
) => {
  const { data: registration, error: regError } = await adminClient
    .from('event_registrations')
    .select('id, user_id, transaction:transactions(id, payment_status, stripe_session_id)')
    .eq('id', registrationId)
    .maybeSingle();
  if (regError) throw regError;

  // Idempotent: already gone → treat as success.
  if (!registration) {
    return jsonResponse({ message: 'Registration cancelled.' });
  }
  if (registration.user_id !== userId) {
    return jsonResponse({ error: 'Forbidden' }, 403);
  }

  const txn = registration.transaction as unknown as
    | { id: string; payment_status: string; stripe_session_id: string | null }
    | null;

  if (txn?.payment_status === 'paid') {
    return jsonResponse(
      {
        error:
          'This registration is already paid. Contact the treasurer to cancel and request a refund.',
      },
      409,
    );
  }

  const sessionId = txn?.stripe_session_id ?? null;
  if (sessionId) {
    try {
      await stripe().checkout.sessions.expire(sessionId);
    } catch {
      try {
        const session = (await stripe().checkout.sessions.retrieve(
          sessionId,
        )) as unknown as StripeSession;
        if (isPaidSession(session)) {
          await reconcilePaymentRow(session, 'paid');
          return jsonResponse(
            {
              error:
                'Payment already completed — contact the treasurer to cancel and request a refund.',
            },
            409,
          );
        }
      } catch (retrieveErr) {
        console.warn('cancel-event-registration: legacy session re-check failed', retrieveErr);
      }
    }
  }

  const { error: deleteError } = await adminClient
    .from('event_registrations')
    .delete()
    .eq('id', registrationId);
  if (deleteError) throw deleteError;

  if (txn?.id) {
    await adminClient.from('transactions').delete().eq('id', txn.id);
  }

  return jsonResponse({ message: 'Registration cancelled.' });
};

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  try {
    const body = (await req.json()) as CancelRequest;

    const {
      data: { user },
      error: authError,
    } = await userClient(req).auth.getUser();
    if (authError || !user) {
      return jsonResponse({ error: 'Unauthorized' }, 401);
    }

    const checkoutId = normalizeUserId(body.checkout_id);
    if (checkoutId) {
      return await cancelPendingCheckout(checkoutId, user.id);
    }

    const registrationId = normalizeUserId(body.registration_id);
    if (registrationId) {
      return await cancelLegacyRegistration(registrationId, user.id);
    }

    return jsonResponse({ error: 'checkout_id is required' }, 400);
  } catch (error) {
    console.error('cancel-event-registration error:', error);
    return jsonResponse(
      { error: error instanceof Error ? error.message : 'Internal error' },
      500,
    );
  }
});
