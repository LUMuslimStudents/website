// create-checkout — creates embedded Stripe Checkout Sessions for membership,
// event registration, or donation payments. Prices are always resolved
// server-side from the database; the client never sends an amount.
//
// Responses:
//   200 { status: 'requires_payment', client_secret, session_id, amount, currency }
//   200 { status: 'paid', kind, ... }
//   200 { status: 'processing', kind, session_id }
//   4xx { error }
//
// NOTE: verify_jwt is OFF (deploy flag) — donations allow anonymous checkouts.
// Auth is enforced in-function for membership/event payments.
import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import {
  adminClient,
  checkRateLimit,
  corsHeaders,
  createEmbeddedSession,
  getClientIp,
  handlePaidEventSession,
  handlePaidMembershipSession,
  isPaidSession,
  jsonResponse,
  normalizeUserId,
  randomSuffix,
  sessionExpiresAtIso,
  siteUrl,
  stripe,
  userClient,
  type StripeSession,
} from '../_shared/stripe-payments.ts';
import { eventPrice, hasPaidMembership } from '../_shared/event-pricing.ts';

type CheckoutRequest =
  | { kind: 'membership'; plan?: 'single_term' | 'two_term' }
  | { kind: 'event'; checkout_id?: string }
  | { kind: 'donation'; amount?: number };

type SessionLike = {
  id: string;
  client_secret?: string | null;
  amount_total?: number | null;
  currency?: string | null;
};

const PROCESSING_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const requiresPayment = (session: SessionLike) => {
  if (!session.client_secret) {
    console.error('create-checkout: session is missing client_secret', session.id);
    return jsonResponse({ error: 'Could not start checkout. Please try again.' }, 500);
  }
  return jsonResponse({
    status: 'requires_payment',
    client_secret: session.client_secret,
    session_id: session.id,
    amount:
      typeof session.amount_total === 'number' ? session.amount_total / 100 : null,
    currency: (session.currency ?? 'sek').toUpperCase(),
  });
};

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  try {
    const body = (await req.json()) as CheckoutRequest;

    // Membership + event require a signed-in user; donations allow anonymous.
    const {
      data: { user },
      error: authError,
    } = await userClient(req).auth.getUser();

    // ── Membership payment ──────────────────────────────────────────────────
    if (body.kind === 'membership') {
      if (authError || !user) {
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }
      if (user.is_anonymous) {
        return jsonResponse({ error: 'Please sign in to become a member.' }, 403);
      }

      const plan = body.plan === 'two_term' ? 'two_term' : 'single_term';

      const { data: options, error: optsError } = await adminClient
        .from('admin_options')
        .select('*')
        .eq('is_current', true)
        .maybeSingle();
      if (optsError) throw optsError;
      if (!options) {
        return jsonResponse({ error: 'Membership is not configured' }, 503);
      }
      if (!options.membership_open) {
        return jsonResponse({ error: 'Membership signup is currently closed' }, 403);
      }

      const term = options.term as string;
      const amountSek =
        plan === 'two_term'
          ? options.price_discounted_two_term
          : options.price_single_term;
      if (!Number.isInteger(amountSek) || amountSek <= 0) {
        return jsonResponse({ error: 'Membership price is not configured' }, 503);
      }

      // Already paid for the current term?
      const { data: paidTx, error: paidError } = await adminClient
        .from('transactions')
        .select('id')
        .eq('user_id', user.id)
        .eq('term', term)
        .eq('source', 'membership')
        .eq('payment_status', 'paid')
        .maybeSingle();
      if (paidError) throw paidError;
      if (paidTx) {
        return jsonResponse({ status: 'paid', kind: 'membership' });
      }

      // One disposable staging row per user; no transactions/membership_payments
      // row exists until the Stripe session is verified paid.
      const { data: staging, error: stagingError } = await adminClient
        .from('pending_membership_checkouts')
        .select('*')
        .eq('user_id', user.id)
        .in('status', ['open', 'processing'])
        .maybeSingle();
      if (stagingError) throw stagingError;

      let session: StripeSession | null = null;
      const checkoutId: string | null = staging?.id ?? null;

      if (staging?.stripe_session_id) {
        try {
          const existing = (await stripe().checkout.sessions.retrieve(
            staging.stripe_session_id,
          )) as unknown as StripeSession;

          if (isPaidSession(existing)) {
            const outcome = await handlePaidMembershipSession(existing);
            if (
              outcome.status === 'committed' ||
              outcome.status === 'already_committed' ||
              outcome.status === 'legacy_paid' ||
              outcome.status === 'duplicate_payment'
            ) {
              return jsonResponse({
                status: 'paid',
                kind: 'membership',
                session_id: existing.id,
              });
            }
            if (outcome.status === 'error') {
              return jsonResponse({ error: outcome.reason }, 500);
            }
          }

          if (existing.status === 'complete' && !isPaidSession(existing)) {
            const { error: processingError } = await adminClient
              .from('pending_membership_checkouts')
              .update({
                status: 'processing',
                expires_at: new Date(Date.now() + PROCESSING_WINDOW_MS).toISOString(),
              })
              .eq('id', staging.id)
              .eq('stripe_session_id', existing.id);
            if (processingError) throw processingError;
            return jsonResponse({
              status: 'processing',
              kind: 'membership',
              session_id: existing.id,
            });
          }

          if (
            existing.status === 'open' &&
            existing.client_secret &&
            existing.amount_total === amountSek * 100 &&
            (existing.currency ?? '').toLowerCase() === 'sek' &&
            existing.metadata?.kind === 'membership' &&
            existing.metadata?.checkout_id === staging.id &&
            existing.metadata?.user_id === user.id &&
            existing.metadata?.term === term &&
            existing.metadata?.plan === plan &&
            existing.metadata?.embed_mode === 'form'
          ) {
            session = existing;
          } else if (existing.status === 'open') {
            try {
              await stripe().checkout.sessions.expire(existing.id);
            } catch (expireErr) {
              console.warn('create-checkout: membership session expire failed', expireErr);
              return jsonResponse(
                { error: 'Could not reset the previous payment attempt. Please try again.' },
                500,
              );
            }
          }
        } catch (retrieveErr) {
          console.warn('create-checkout: membership session re-check failed', retrieveErr);
        }
      }

      if (!session) {
        if (!(await checkRateLimit('checkout-membership', user.id, 20, 600))) {
          return jsonResponse(
            { error: 'Too many payment attempts. Please wait a few minutes and try again.' },
            429,
          );
        }

        let stagingRowId = checkoutId;
        if (!stagingRowId) {
          const { data: createdStaging, error: insertStagingError } = await adminClient
            .from('pending_membership_checkouts')
            .insert({
              user_id: user.id,
              term,
              plan,
              amount: amountSek,
              status: 'open',
              expires_at: new Date(Date.now() + PROCESSING_WINDOW_MS).toISOString(),
            })
            .select('id')
            .single();
          if (insertStagingError) {
            if (insertStagingError.code === '23505') {
              return jsonResponse(
                { error: 'Another payment attempt is being prepared. Please try again.' },
                409,
              );
            }
            throw insertStagingError;
          }
          stagingRowId = createdStaging.id as string;
        } else {
          const { error: resetStagingError } = await adminClient
            .from('pending_membership_checkouts')
            .update({
              term,
              plan,
              amount: amountSek,
              status: 'open',
              stripe_session_id: null,
              expires_at: new Date(Date.now() + PROCESSING_WINDOW_MS).toISOString(),
            })
            .eq('id', stagingRowId);
          if (resetStagingError) throw resetStagingError;
        }

        session = (await createEmbeddedSession({
          lineItemName:
            plan === 'two_term'
              ? 'LUMS membership — two terms'
              : 'LUMS membership — single term',
          amountSek,
          returnUrl: `${siteUrl()}/membership/welcome?session_id={CHECKOUT_SESSION_ID}`,
          customerEmail: user.email ?? null,
          metadata: {
            kind: 'membership',
            checkout_id: stagingRowId,
            user_id: user.id,
            term,
            plan,
          },
          integrationIdentifier: `lums-membership-${randomSuffix()}`,
        })) as unknown as StripeSession;

        const { error: updateSessionError } = await adminClient
          .from('pending_membership_checkouts')
          .update({
            stripe_session_id: session.id,
            expires_at: sessionExpiresAtIso(session),
            status: 'open',
          })
          .eq('id', stagingRowId);
        if (updateSessionError) {
          try {
            await stripe().checkout.sessions.expire(session.id);
          } catch (expireErr) {
            console.warn(
              'create-checkout: could not roll back untracked membership session',
              expireErr,
            );
          }
          if (!checkoutId) {
            await adminClient
              .from('pending_membership_checkouts')
              .delete()
              .eq('id', stagingRowId);
          }
          throw updateSessionError;
        }
      } else if (staging) {
        const { error: updateReusedError } = await adminClient
          .from('pending_membership_checkouts')
          .update({
            term,
            plan,
            amount: amountSek,
            status: 'open',
            stripe_session_id: session.id,
            expires_at: sessionExpiresAtIso(session),
          })
          .eq('id', staging.id);
        if (updateReusedError) throw updateReusedError;
      }

      return requiresPayment(session);
    }

    // ── Event registration payment ──────────────────────────────────────────
    if (body.kind === 'event') {
      if (authError || !user) {
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }

      const checkoutId = normalizeUserId(body.checkout_id);
      if (!checkoutId) {
        return jsonResponse({ error: 'checkout_id is required' }, 400);
      }

      const { data: staging, error: stagingError } = await adminClient
        .from('pending_event_checkouts')
        .select('*')
        .eq('id', checkoutId)
        .maybeSingle();
      if (stagingError) throw stagingError;
      if (!staging) {
        return jsonResponse(
          { error: 'Checkout expired. Please go back and register again.' },
          404,
        );
      }
      if (staging.user_id !== user.id) {
        return jsonResponse({ error: 'Forbidden' }, 403);
      }
      if (staging.status === 'processing') {
        return jsonResponse({
          status: 'processing',
          kind: 'event',
          session_id: staging.stripe_session_id,
        });
      }

      const { data: event, error: eventError } = await adminClient
        .from('events_info')
        .select('term, title, invitation, siblings, price_member, price_nonmember, price_alumnus')
        .eq('id', staging.event_id)
        .maybeSingle();
      if (eventError) throw eventError;
      if (!event) {
        await adminClient.from('pending_event_checkouts').delete().eq('id', checkoutId);
        return jsonResponse({ error: 'Event no longer exists.' }, 404);
      }

      // Re-verify the price from the event + current membership status.
      const paidMembership = await hasPaidMembership(adminClient, user.id);
      const profile = (staging.profile ?? {}) as Record<string, unknown>;
      const isAlumnus = profile.is_alumnus === true;
      const currentPrice = eventPrice(
        event as unknown as {
          price_member: number;
          price_alumnus: number;
          price_nonmember: number;
        },
        paidMembership,
        isAlumnus,
      );

      if (!Number.isFinite(currentPrice) || currentPrice < 0) {
        return jsonResponse(
          { error: 'This event is not available for your registration type.' },
          400,
        );
      }

      // Price became free while the session was open: expire any session and
      // commit the free registration now.
      if (currentPrice <= 0) {
        if (staging.stripe_session_id) {
          try {
            const old = (await stripe().checkout.sessions.retrieve(
              staging.stripe_session_id,
            )) as unknown as StripeSession;
            if (isPaidSession(old)) {
              const outcome = await handlePaidEventSession(old);
              if (
                outcome.status === 'committed' ||
                outcome.status === 'already_committed' ||
                outcome.status === 'legacy_paid'
              ) {
                return jsonResponse({
                  status: 'paid',
                  kind: 'event',
                  session_id: old.id,
                  registration_id: 'registrationId' in outcome ? outcome.registrationId : undefined,
                });
              }
            } else if (old.status === 'open') {
              await stripe().checkout.sessions.expire(old.id);
            } else if (old.status === 'complete') {
              return jsonResponse({
                status: 'processing',
                kind: 'event',
                session_id: old.id,
              });
            }
          } catch (sessionErr) {
            console.warn('create-checkout: could not resolve old event session', sessionErr);
          }
        }

        const { data: commitData, error: commitError } = await adminClient.rpc(
          'commit_free_event_registration',
          {
            p_event_id: staging.event_id,
            p_user_id: user.id,
            p_invitation_snapshot: staging.invitation_snapshot,
            p_siblings_snapshot: staging.siblings_snapshot,
            p_profile: staging.profile,
            p_answers: staging.answers,
          },
        );
        if (commitError) throw commitError;
        const commitStatus = (commitData as { status?: string; registration_id?: string } | null)?.status;
        if (staging.stripe_session_id) {
          await adminClient
            .from('pending_event_checkouts')
            .delete()
            .eq('id', checkoutId)
            .eq('stripe_session_id', staging.stripe_session_id);
        } else {
          await adminClient
            .from('pending_event_checkouts')
            .delete()
            .eq('id', checkoutId);
        }
        if (commitStatus === 'already_registered') {
          return jsonResponse({ status: 'paid', kind: 'event' });
        }
        if (commitStatus !== 'committed') {
          return jsonResponse({ error: 'Could not complete registration.' }, 500);
        }
        return jsonResponse({
          status: 'paid',
          kind: 'event',
          registration_id: (commitData as { registration_id?: string }).registration_id,
        });
      }

      let stagingPrice = staging.quoted_price as number;
      if (stagingPrice !== currentPrice) {
        const { error: priceError } = await adminClient
          .from('pending_event_checkouts')
          .update({ quoted_price: currentPrice })
          .eq('id', checkoutId);
        if (priceError) throw priceError;
        stagingPrice = currentPrice;
      }

      let session: StripeSession | null = null;
      if (staging.stripe_session_id) {
        try {
          const existing = (await stripe().checkout.sessions.retrieve(
            staging.stripe_session_id,
          )) as unknown as StripeSession;

          if (isPaidSession(existing)) {
            const outcome = await handlePaidEventSession(existing);
            if (
              outcome.status === 'committed' ||
              outcome.status === 'already_committed' ||
              outcome.status === 'legacy_paid' ||
              outcome.status === 'duplicate_payment' ||
              outcome.status === 'missing'
            ) {
              return jsonResponse({
                status: 'paid',
                kind: 'event',
                session_id: existing.id,
                registration_id: 'registrationId' in outcome ? outcome.registrationId : undefined,
              });
            }
            return jsonResponse({ error: outcome.reason }, 500);
          }

          if (existing.status === 'complete' && !isPaidSession(existing)) {
            await adminClient
              .from('pending_event_checkouts')
              .update({
                status: 'processing',
                expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
              })
              .eq('id', checkoutId)
              .eq('stripe_session_id', existing.id);
            return jsonResponse({
              status: 'processing',
              kind: 'event',
              session_id: existing.id,
            });
          }

          if (
            existing.status === 'open' &&
            existing.client_secret &&
            existing.amount_total === stagingPrice * 100 &&
            (existing.currency ?? '').toLowerCase() === 'sek' &&
            existing.metadata?.checkout_id === checkoutId &&
            existing.metadata?.embed_mode === 'form'
          ) {
            session = existing;
          } else if (existing.status === 'open') {
            try {
              await stripe().checkout.sessions.expire(existing.id);
            } catch (expireErr) {
              console.warn('create-checkout: event session expire failed', expireErr);
            }
          }
        } catch (retrieveErr) {
          console.warn('create-checkout: event session re-check failed', retrieveErr);
        }
      }

      if (!session) {
        if (!(await checkRateLimit('checkout-event', user.id, 20, 600))) {
          return jsonResponse(
            { error: 'Too many payment attempts. Please wait a few minutes and try again.' },
            429,
          );
        }
        session = (await createEmbeddedSession({
          lineItemName: event.title
            ? `${event.title} — registration`
            : 'Event registration',
          amountSek: stagingPrice,
          returnUrl: `${siteUrl()}/payment-success?session_id={CHECKOUT_SESSION_ID}`,
          customerEmail:
            (typeof profile.email === 'string' ? profile.email : null) ||
            user.email ||
            null,
          metadata: {
            kind: 'event',
            checkout_id: checkoutId,
            event_id: String(staging.event_id),
            user_id: user.id,
          },
          integrationIdentifier: `lums-event-${randomSuffix()}`,
        })) as unknown as StripeSession;
      }

      const { error: updateSessionError } = await adminClient
        .from('pending_event_checkouts')
        .update({
          stripe_session_id: session.id,
          expires_at: sessionExpiresAtIso(session),
          status: 'open',
        })
        .eq('id', checkoutId);
      if (updateSessionError) {
        if (session.id !== staging.stripe_session_id) {
          try {
            await stripe().checkout.sessions.expire(session.id);
          } catch (expireErr) {
            console.warn('create-checkout: could not roll back untracked session', expireErr);
          }
        }
        throw updateSessionError;
      }

      return requiresPayment(session);
    }

    // ── Donation payment ────────────────────────────────────────────────────
    if (body.kind === 'donation') {
      const amountSek = body.amount;
      if (
        typeof amountSek !== 'number' ||
        !Number.isInteger(amountSek) ||
        amountSek <= 0
      ) {
        return jsonResponse({ error: 'Invalid donation amount' }, 400);
      }
      // Stripe's minimum chargeable amount in SEK is 3.00.
      if (amountSek < 3) {
        return jsonResponse({ error: 'Donation must be at least 3 SEK' }, 400);
      }
      if (amountSek > 100000) {
        return jsonResponse(
          { error: 'Donation amount is too large. Please contact us for larger donations.' },
          400,
        );
      }

      const { data: options } = await adminClient
        .from('admin_options')
        .select('term')
        .eq('is_current', true)
        .maybeSingle();
      const term = (options?.term as string | undefined) ?? '';

      const rateKey = user?.id ?? `ip:${getClientIp(req)}`;
      if (!(await checkRateLimit('checkout-donation', rateKey, 10, 600))) {
        return jsonResponse(
          { error: 'Too many payment attempts. Please wait a few minutes and try again.' },
          429,
        );
      }

      // No DB row is created before payment: payment-webhook/verify-payment
      // creates the transaction only when the session is verified paid.
      const session = (await createEmbeddedSession({
        lineItemName: 'Donation to LUMS',
        amountSek,
        returnUrl: `${siteUrl()}/donate/thank-you?session_id={CHECKOUT_SESSION_ID}`,
        customerEmail: user?.email ?? null,
        metadata: {
          kind: 'donation',
          user_id: user?.id ?? '',
          term,
        },
        integrationIdentifier: `lums-donation-${randomSuffix()}`,
        submitType: 'donate',
      })) as unknown as StripeSession;

      return requiresPayment(session);
    }

    return jsonResponse({ error: "kind must be 'membership', 'event' or 'donation'" }, 400);
  } catch (error) {
    console.error('create-checkout error:', error);
    return jsonResponse(
      { error: error instanceof Error ? error.message : 'Internal error' },
      500,
    );
  }
});
