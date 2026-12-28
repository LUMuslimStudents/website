import { supabase } from ']/client';

// ── Types ───────────────────────────────────────────────────────────────────

export type MembershipPlan = 'single_term' | 'two_term';

export type MembershipPendingCheckout = {
  plan: MembershipPlan;
  amount: number;
  status: 'open' | 'processing';
};

export type MembershipStatus = {
  loggedIn: boolean;
  term: string | null;
  membershipOpen: boolean;
  priceSingleTerm: number;
  priceTwoTerm: number;
  paid: boolean;
  paidPlan: MembershipPlan | null;
  paidAmount: number | null;
  paidAt: string | null;
  pendingCheckout: MembershipPendingCheckout | null;
};

export type CheckoutSessionResult =
  | {
      status: 'requires_payment';
      client_secret: string;
      session_id: string;
      amount?: number | null;
      currency?: string | null;
    }
  | { status: 'paid'; kind?: string; session_id?: string; registration_id?: string }
  | { status: 'processing'; kind?: string; session_id?: string };

export type VerifyPaymentResult = {
  paid: boolean;
  kind: string | null;
  payment_status: string;
  status?: string;
  registration_id?: string;
  error?: string;
};

// ── Membership status (for the login gate + membership page) ────────────────

export const getMembershipStatus = async (): Promise<MembershipStatus> => {
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const { data: options } = await supabase
    .from('admin_options')
    .select('*')
    .eq('is_current', true)
    .maybeSingle();

  const status: MembershipStatus = {
    loggedIn: Boolean(user && !user.is_anonymous),
    term: (options?.term as string) ?? null,
    membershipOpen: Boolean(options?.membership_open),
    priceSingleTerm: (options?.price_single_term as number) ?? 150,
    priceTwoTerm: (options?.price_discounted_two_term as number) ?? 300,
    paid: false,
    paidPlan: null,
    paidAmount: null,
    paidAt: null,
    pendingCheckout: null,
  };

  if (!user || user.is_anonymous || !options) return status;

  const { data: payments } = await supabase
    .from('membership_payments')
    .select('plan, transaction:transactions(amount, payment_status, paid_at)')
    .eq('user_id', user.id)
    .eq('term', options.term as string);

  const paidRow = (payments ?? []).find(
    (p) => p.transaction?.payment_status === 'paid',
  );
  if (paidRow) {
    status.paid = true;
    status.paidPlan = paidRow.plan as MembershipPlan;
    status.paidAmount = (paidRow.transaction?.amount as number) ?? 0;
    status.paidAt = (paidRow.transaction?.paid_at as string | null) ?? null;
  } else {
    const { data: pending } = await supabase
      .from('pending_membership_checkouts')
      .select('plan, amount, status')
      .eq('user_id', user.id)
      .in('status', ['open', 'processing'])
      .gt('expires_at', new Date().toISOString())
      .maybeSingle();
    if (pending) {
      status.pendingCheckout = {
        plan: pending.plan as MembershipPlan,
        amount: pending.amount as number,
        status: pending.status as 'open' | 'processing',
      };
    }
  }

  return status;
};

// ── Checkout creation (Stripe embedded Checkout) ────────────────────────────

/**
 * supabase.functions.invoke hides a function's JSON error body behind a generic
 * message. Surface the real `{ error }` payload so the UI can show it (and, for
 * the resume-payment flows, detect "already paid").
 */
const readFunctionErrorMessage = async (error: unknown): Promise<string> => {
  const context = (error as { context?: Response })?.context;
  if (context && typeof context.json === 'function') {
    try {
      const body = (await context.json()) as { error?: string };
      if (body?.error) return body.error;
    } catch {
      // keep the generic message
    }
  }
  return (error as { message?: string })?.message ?? 'Something went wrong';
};

export const createMembershipCheckout = async (
  plan: MembershipPlan,
): Promise<CheckoutSessionResult> => {
  const { data, error } = await supabase.functions.invoke('create-checkout', {
    body: { kind: 'membership', plan },
  });
  if (error) throw new Error(await readFunctionErrorMessage(error));
  return data as CheckoutSessionResult;
};

// ── Cancel membership signup (checkout page "Cancel" button) ────────────────

/**
 * Deletes the user's account completely. The edge function refuses if any
 * payment already completed (re-checks Stripe server-side first).
 */
export const cancelMembership = async (): Promise<{ message: string }> => {
  const { data, error } = await supabase.functions.invoke('cancel-membership', {
    body: {},
  });
  if (error) {
    // FunctionsHttpError hides the function's JSON body behind a generic
    // message — dig the real error out of the response context.
    let message = error.message;
    const context = (error as { context?: Response })?.context;
    if (context && typeof context.json === 'function') {
      try {
        const body = (await context.json()) as { error?: string };
        if (body?.error) message = body.error;
      } catch {
        // keep the generic message
      }
    }
    throw new Error(message);
  }
  return data as { message: string };
};

export const cancelEventRegistration = async (
  checkoutId: string,
): Promise<{ message: string }> => {
  const { data, error } = await supabase.functions.invoke(
    'cancel-event-registration',
    {
      body: { checkout_id: checkoutId },
    },
  );
  if (error) throw new Error(await readFunctionErrorMessage(error));
  return data as { message: string };
};

export const createEventCheckout = async (
  checkoutId: string,
): Promise<CheckoutSessionResult> => {
  const { data, error } = await supabase.functions.invoke('create-checkout', {
    body: { kind: 'event', checkout_id: checkoutId },
  });
  if (error) throw new Error(await readFunctionErrorMessage(error));
  return data as CheckoutSessionResult;
};

// ── Donation checkout (custom amount, anonymous allowed) ─────────────────────

export const createDonationCheckout = async (
  amountSek: number,
): Promise<CheckoutSessionResult> => {
  const { data, error } = await supabase.functions.invoke('create-checkout', {
    body: { kind: 'donation', amount: amountSek },
  });
  if (error) throw new Error(await readFunctionErrorMessage(error));
  return data as CheckoutSessionResult;
};

// ── Payment verification (success page) ─────────────────────────────────────

export const verifyPayment = async (
  sessionId: string,
): Promise<VerifyPaymentResult> => {
  // POST (not GET) — supabase-js sends GET bodies as request bodies, which
  // Firefox rejects ("Request with GET/HEAD method cannot have body").
  const { data, error } = await supabase.functions.invoke('verify-payment', {
    body: { session_id: sessionId },
  });
  if (error) throw new Error(await readFunctionErrorMessage(error));
  return data as VerifyPaymentResult;
};
