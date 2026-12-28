// Shared helpers for the Stripe payment edge functions.
import Stripe from 'https://esm.sh/stripe@22.5.0?target=deno';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
};

export const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });

// Service-role client (bypasses RLS). Caller identity is always verified
// separately with auth.getUser() before any privileged work happens.
export const adminClient = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  { auth: { persistSession: false, autoRefreshToken: false } },
);

// User-scoped client: forwards the browser's Authorization header so that
// auth.getUser() reflects the calling user.
export const userClient = (req: Request) =>
  createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_ANON_KEY')!,
    {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        headers: { Authorization: req.headers.get('Authorization') ?? '' },
      },
    },
  );

let stripeInstance: Stripe | null = null;

export const stripe = () => {
  if (!stripeInstance) {
    stripeInstance = new Stripe(Deno.env.get('STRIPE_SECRET_KEY') ?? '', {
      apiVersion: '2026-07-29.dahlia',
    });
  }
  return stripeInstance;
};

// Site URL used for return_url. Override via the SITE_URL secret.
export const siteUrl = () =>
  (Deno.env.get('SITE_URL') ?? 'http://localhost:3000').replace(/\/+$/, '');

// 8 random lowercase letters for the integration_identifier suffix.
export const randomSuffix = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(8)))
    .map((byte) => String.fromCharCode(97 + (byte % 26)))
    .join('');

// ── Rate limiting ────────────────────────────────────────────────────────────

export const getClientIp = (req: Request) =>
  req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
  req.headers.get('x-real-ip')?.trim() ||
  'unknown';

/** Returns false when the caller exceeded the limit. Fails open on DB errors. */
export const checkRateLimit = async (
  scope: string,
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<boolean> => {
  const { data, error } = await adminClient.rpc('consume_payment_rate_limit', {
    p_scope: scope,
    p_key: key,
    p_limit: limit,
    p_window_seconds: windowSeconds,
  });
  if (error) {
    console.warn('checkRateLimit failed (failing open):', error);
    return true;
  }
  return data !== false;
};

// ── Stripe session helpers ───────────────────────────────────────────────────

export type StripeSession = {
  id: string;
  object?: string;
  amount_total: number | null;
  currency: string | null;
  payment_status: string; // 'paid' | 'unpaid' | 'no_payment_required'
  status?: string | null; // 'open' | 'complete' | 'expired'
  ui_mode?: string | null; // 'form' | 'embedded_page' | ...
  client_secret?: string | null;
  expires_at?: number;
  metadata?: Record<string, string> | null;
  url?: string | null;
};

export const isPaidSession = (session: {
  payment_status?: string | null;
}) =>
  session.payment_status === 'paid' ||
  session.payment_status === 'no_payment_required';

export type EmbeddedSessionParams = {
  lineItemName: string;
  amountSek: number;
  returnUrl: string;
  customerEmail?: string | null;
  metadata: Record<string, string>;
  integrationIdentifier: string;
  submitType?: 'pay' | 'donate';
};

/**
 * Creates an embedded-form Checkout Session (`ui_mode: 'form'`). The form
 * renders only the payment card (no Stripe page chrome/order summary), and we
 * control styling via the Appearance API. Cards/wallets complete on our page
 * (`confirm({ redirect: 'if_required' })`); only redirect-based methods
 * (Swish, 3DS) use `return_url`. Dynamic payment methods are used (no
 * `payment_method_types`).
 */
export const createEmbeddedSession = (params: EmbeddedSessionParams) =>
  stripe().checkout.sessions.create({
    mode: 'payment',
    ui_mode: 'form',
    return_url: params.returnUrl,
    ...(params.customerEmail
      ? { customer_email: params.customerEmail }
      : {}),
    ...(params.submitType ? { submit_type: params.submitType } : {}),
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: 'sek',
          unit_amount: params.amountSek * 100, // Stripe amounts are in öre
          product_data: { name: params.lineItemName },
        },
      },
    ],
    metadata: { ...params.metadata, embed_mode: 'form' },
    integration_identifier: params.integrationIdentifier,
  } as Parameters<Stripe['checkout']['sessions']['create']>[0]);

export const sessionExpiresAtIso = (session: {
  expires_at?: number | null;
}): string => {
  const seconds = session.expires_at ?? Math.floor(Date.now() / 1000) + 3600;
  return new Date(seconds * 1000).toISOString();
};

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const normalizeUserId = (value: unknown): string | null =>
  typeof value === 'string' && UUID_REGEX.test(value) ? value : null;

// ── Payment reconciliation (membership + legacy event rows) ──────────────────
// Shared by payment-webhook and verify-payment. Marks a membership/legacy
// transaction paid/failed based on the Stripe session. Idempotent: already-paid
// rows are never downgraded. Amount + currency are validated before marking
// anything paid, and `payment_status` must confirm the payment.

export type ReconcileResult =
  | 'paid'
  | 'failed'
  | 'missing'
  | 'already_paid'
  | 'not_paid';

export const reconcilePaymentRow = async (
  session: StripeSession,
  desired: 'paid' | 'failed',
): Promise<ReconcileResult> => {
  const { data: row, error: rowError } = await adminClient
    .from('transactions')
    .select('id, amount, currency, source, payment_status')
    .eq('stripe_session_id', session.id)
    .maybeSingle();
  if (rowError) throw rowError;

  if (!row) return 'missing';
  if (row.payment_status === 'paid') return 'already_paid';

  let finalStatus: 'paid' | 'failed' = desired;

  if (desired === 'paid') {
    if (!isPaidSession(session)) return 'not_paid';

    const amountMatches =
      session.amount_total === row.amount * 100 &&
      (session.currency ?? '').toLowerCase() ===
        String(row.currency ?? 'sek').toLowerCase();
    if (!amountMatches) finalStatus = 'failed';
  }

  const { error } = await adminClient
    .from('transactions')
    .update({
      payment_status: finalStatus,
      paid_at: finalStatus === 'paid' ? new Date().toISOString() : null,
    })
    .eq('id', row.id);
  if (error) throw error;

  return finalStatus;
};

// ── Event checkout commit ────────────────────────────────────────────────────

export type CommitOutcome =
  | { status: 'committed'; registrationId: string; transactionId: string }
  | { status: 'already_committed'; registrationId?: string; transactionId?: string }
  | { status: 'duplicate_payment'; transactionId?: string }
  | { status: 'legacy_paid' }
  | { status: 'missing' }
  | { status: 'error'; reason: string };

const eventTermFor = async (eventIdRaw: unknown): Promise<string> => {
  const eventId = Number(eventIdRaw);
  if (!Number.isInteger(eventId)) return '';
  const { data } = await adminClient
    .from('events_info')
    .select('term')
    .eq('id', eventId)
    .maybeSingle();
  return typeof data?.term === 'string' ? data.term : '';
};

/**
 * Records a paid Stripe session as an audit transaction when there is no valid
 * registration to attach it to (duplicate payment, amount mismatch, vanished
 * staging row). Never loses the payment record; the treasurer can refund it.
 */
export const recordUnlinkedPaidTransaction = async (
  session: StripeSession,
  options: { source?: 'event' | 'donation' | 'membership'; term?: string } = {},
): Promise<{ transactionId?: string; error?: string }> => {
  const existing = await adminClient
    .from('transactions')
    .select('id')
    .eq('stripe_session_id', session.id)
    .maybeSingle();
  if (existing.data?.id) return { transactionId: existing.data.id };

  const amountOre = session.amount_total;
  const currency = (session.currency ?? '').toLowerCase();
  if (
    typeof amountOre !== 'number' ||
    !Number.isInteger(amountOre) ||
    amountOre <= 0 ||
    currency !== 'sek'
  ) {
    return { error: `Invalid paid session amount/currency (${amountOre}/${currency})` };
  }

  const metadata = session.metadata ?? {};
  const source =
    options.source ??
    (metadata.kind === 'membership'
      ? 'membership'
      : metadata.kind === 'donation'
        ? 'donation'
        : 'event');
  const term = (options.term ?? metadata.term ?? '').slice(0, 4);
  const userId = normalizeUserId(metadata.user_id);

  const baseRow = {
    id: crypto.randomUUID(),
    user_id: userId,
    source,
    term,
    amount: Math.round(amountOre / 100),
    currency: 'sek',
    stripe_session_id: session.id,
    payment_status: 'paid',
    paid_at: new Date().toISOString(),
  };

  let insert = await adminClient.from('transactions').insert(baseRow);
  if (insert.error && insert.error.code === '23503' && userId) {
    // The referenced user disappeared — keep the financial record without FK.
    insert = await adminClient
      .from('transactions')
      .insert({ ...baseRow, user_id: null });
  }
  if (insert.error) {
    const raced = await adminClient
      .from('transactions')
      .select('id')
      .eq('stripe_session_id', session.id)
      .maybeSingle();
    if (raced.data?.id) return { transactionId: raced.data.id };
    return { error: insert.error.message };
  }
  return { transactionId: baseRow.id };
};

/**
 * Handles a verified-paid event Checkout Session:
 *  - new flow (metadata.checkout_id): atomic commit RPC
 *  - legacy flow (no checkout_id): reconcile the pre-created transaction
 */
export const handlePaidEventSession = async (
  session: StripeSession,
): Promise<CommitOutcome> => {
  const metadata = session.metadata ?? {};
  const checkoutId = normalizeUserId(metadata.checkout_id);

  if (checkoutId) {
    const { data, error } = await adminClient.rpc('commit_paid_event_checkout', {
      p_checkout_id: checkoutId,
      p_stripe_session_id: session.id,
      p_amount_total: session.amount_total ?? -1,
      p_currency: (session.currency ?? '').toLowerCase(),
      p_paid_at: new Date().toISOString(),
    });
    if (error) return { status: 'error', reason: error.message };

    const result = (data ?? {}) as Record<string, unknown>;
    switch (result.status) {
      case 'committed':
        return {
          status: 'committed',
          registrationId: String(result.registration_id ?? ''),
          transactionId: String(result.transaction_id ?? ''),
        };
      case 'already_committed':
        return {
          status: 'already_committed',
          registrationId: result.registration_id
            ? String(result.registration_id)
            : undefined,
          transactionId: result.transaction_id
            ? String(result.transaction_id)
            : undefined,
        };
      case 'duplicate_payment':
        return {
          status: 'duplicate_payment',
          transactionId: result.transaction_id
            ? String(result.transaction_id)
            : undefined,
        };
      case 'amount_mismatch': {
        console.error('Payment amount mismatch for checkout', checkoutId, result);
        const term = await eventTermFor(metadata.event_id);
        await recordUnlinkedPaidTransaction(session, { source: 'event', term });
        return {
          status: 'error',
          reason: `Amount mismatch: expected ${result.expected}, got ${result.actual}`,
        };
      }
      case 'not_found':
      case 'invalid': {
        // Staging vanished or session no longer matches staging. Try the legacy
        // path first; otherwise keep an audit record of the payment.
        const legacy = await reconcilePaymentRow(session, 'paid');
        if (legacy === 'paid' || legacy === 'already_paid') {
          return { status: 'legacy_paid' };
        }
        const term = await eventTermFor(metadata.event_id);
        const recorded = await recordUnlinkedPaidTransaction(session, {
          source: 'event',
          term,
        });
        console.error(
          'Event payment could not be committed:',
          result,
          'audit transaction:',
          recorded,
        );
        return {
          status: 'error',
          reason: String(result.reason ?? result.status ?? 'invalid checkout'),
        };
      }
      case 'conflict': {
        const recorded = await recordUnlinkedPaidTransaction(session, {
          source: 'event',
        });
        console.error('Event payment commit conflict; recorded for review:', recorded);
        return {
          status: 'duplicate_payment',
          transactionId: recorded.transactionId,
        };
      }
      default:
        return {
          status: 'error',
          reason: `Unexpected commit status: ${String(result.status)}`,
        };
    }
  }

  // Legacy flow: transaction row exists from the old redirect checkout.
  const legacy = await reconcilePaymentRow(session, 'paid');
  if (legacy === 'paid' || legacy === 'already_paid') {
    return { status: 'legacy_paid' };
  }
  if (legacy === 'not_paid') return { status: 'error', reason: 'Session is not paid' };

  // No transaction row at all — record an audit transaction if paid.
  const term = await eventTermFor(metadata.event_id);
  const recorded = await recordUnlinkedPaidTransaction(session, {
    source: 'event',
    term,
  });
  console.error('Legacy event payment had no transaction row:', recorded);
  return { status: 'missing' };
};

// ── Membership commit ────────────────────────────────────────────────────────

export type MembershipCommitOutcome =
  | { status: 'committed'; transactionId: string; membershipPaymentId?: string }
  | { status: 'already_committed'; transactionId?: string; membershipPaymentId?: string }
  | { status: 'duplicate_payment'; transactionId?: string }
  | { status: 'legacy_paid' }
  | { status: 'missing' }
  | { status: 'error'; reason: string };

const membershipPlanFromMetadata = (
  value: unknown,
): 'single_term' | 'two_term' | null =>
  value === 'single_term' || value === 'two_term' ? value : null;

/**
 * Handles a verified-paid membership Checkout Session:
 *  - new flow (metadata.checkout_id): atomic commit RPC (transaction +
 *    membership_payment + delete staging);
 *  - legacy flow (no checkout_id): reconcile the pre-created transaction row;
 *  - recovery: if staging was cleaned up before a delayed webhook, the RPC
 *    commits from the verified session metadata so a real payment is not lost.
 */
export const handlePaidMembershipSession = async (
  session: StripeSession,
): Promise<MembershipCommitOutcome> => {
  if (!isPaidSession(session)) {
    return { status: 'error', reason: 'Session is not paid' };
  }

  const metadata = session.metadata ?? {};
  const checkoutId = normalizeUserId(metadata.checkout_id);
  const metaUserId = normalizeUserId(metadata.user_id);
  const metaTerm =
    typeof metadata.term === 'string' ? metadata.term.trim() : null;
  const metaPlan = membershipPlanFromMetadata(metadata.plan);

  if (!checkoutId) {
    // Legacy redirect checkout had an unpaid transaction row created up front.
    const legacy = await reconcilePaymentRow(session, 'paid');
    if (legacy === 'paid' || legacy === 'already_paid') {
      return { status: 'legacy_paid' };
    }
    if (legacy === 'not_paid') {
      return { status: 'error', reason: 'Session is not paid' };
    }
    if (legacy === 'failed') {
      return {
        status: 'error',
        reason: 'Legacy membership payment amount/currency mismatch',
      };
    }
    // No legacy row: fall through to metadata recovery below.
  }

  const { data, error } = await adminClient.rpc(
    'commit_paid_membership_checkout',
    {
      p_checkout_id: checkoutId,
      p_stripe_session_id: session.id,
      p_amount_total: session.amount_total ?? -1,
      p_currency: (session.currency ?? '').toLowerCase(),
      p_paid_at: new Date().toISOString(),
      p_user_id: metaUserId,
      p_term: metaTerm,
      p_plan: metaPlan,
    },
  );
  if (error) return { status: 'error', reason: error.message };

  const result = (data ?? {}) as Record<string, unknown>;
  switch (result.status) {
    case 'committed':
      return {
        status: 'committed',
        transactionId: String(result.transaction_id ?? ''),
        membershipPaymentId: result.membership_payment_id
          ? String(result.membership_payment_id)
          : undefined,
      };
    case 'already_committed':
      return {
        status: 'already_committed',
        transactionId: result.transaction_id
          ? String(result.transaction_id)
          : undefined,
        membershipPaymentId: result.membership_payment_id
          ? String(result.membership_payment_id)
          : undefined,
      };
    case 'duplicate_payment':
      return {
        status: 'duplicate_payment',
        transactionId: result.transaction_id
          ? String(result.transaction_id)
          : undefined,
      };
    case 'amount_mismatch': {
      console.error('Membership payment amount mismatch for checkout', checkoutId, result);
      const recorded = await recordUnlinkedPaidTransaction(session, {
        source: 'membership',
        term: metaTerm ?? '',
      });
      console.error('Membership payment recorded for review:', recorded);
      return {
        status: 'error',
        reason: `Amount mismatch: expected ${result.expected}, got ${result.actual}`,
      };
    }
    case 'not_found':
    case 'invalid': {
      const recorded = await recordUnlinkedPaidTransaction(session, {
        source: 'membership',
        term: metaTerm ?? '',
      });
      console.error(
        'Membership payment could not be committed:',
        result,
        'audit transaction:',
        recorded,
      );
      return {
        status: 'error',
        reason: String(result.reason ?? result.status ?? 'invalid checkout'),
      };
    }
    case 'conflict': {
      const recorded = await recordUnlinkedPaidTransaction(session, {
        source: 'membership',
        term: metaTerm ?? '',
      });
      console.error('Membership payment commit conflict; recorded for review:', recorded);
      return {
        status: 'duplicate_payment',
        transactionId: recorded.transactionId,
      };
    }
    default:
      return {
        status: 'error',
        reason: `Unexpected membership commit status: ${String(result.status)}`,
      };
  }
};

// ── Donation commit ──────────────────────────────────────────────────────────

/**
 * Creates the transaction row for a verified-paid donation (idempotent).
 * Legacy donations that pre-created an unpaid transaction row are reconciled.
 */
export const ensureDonationTransaction = async (
  session: StripeSession,
): Promise<{ paid: boolean; transactionId?: string; error?: string }> => {
  if (!isPaidSession(session)) return { paid: false };

  const existing = await adminClient
    .from('transactions')
    .select('id, payment_status')
    .eq('stripe_session_id', session.id)
    .maybeSingle();
  if (existing.error) return { paid: false, error: existing.error.message };
  if (existing.data) {
    if (existing.data.payment_status !== 'paid') {
      const reconciled = await reconcilePaymentRow(session, 'paid');
      if (reconciled !== 'paid' && reconciled !== 'already_paid') {
        return { paid: false, error: `Donation reconcile returned ${reconciled}` };
      }
    }
    return { paid: true, transactionId: existing.data.id };
  }

  const result = await recordUnlinkedPaidTransaction(session, {
    source: 'donation',
  });
  if (result.error) return { paid: false, error: result.error };
  return { paid: true, transactionId: result.transactionId };
};
