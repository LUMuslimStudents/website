import { supabase } from ']/client';

// ── Types ───────────────────────────────────────────────────────────────────

export type RegistrationProfilePayload = {
  first_name?: string;
  last_name?: string;
  email?: string;
  phone_number?: string;
  gender?: string;
  is_student?: boolean;
  university_name?: string;
  study_program?: string | null;
  is_alumnus?: boolean;
};

export type RegistrationAnswerPayload = {
  field_id: string;
  value?: unknown;
};

export type RegisterEventResult =
  | {
      payment_required: false;
      registered: true;
      registration_id: string;
    }
  | {
      payment_required: true;
      checkout_id: string;
      quoted_price: number;
    };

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

// ── Submit Registration ────────────────────────────────────────────────────

/**
 * POST /events/:id/register
 *
 * All validation, pricing, and writes happen server-side in the
 * `register-event` edge function. Free events commit immediately; paid events
 * return a staged `checkout_id` (no registration row exists until payment).
 */
export const submitRegistration = async (
  eventId: number,
  profilePayload: RegistrationProfilePayload,
  answersPayload: RegistrationAnswerPayload[],
): Promise<RegisterEventResult> => {
  const {
    data: { user },
    error: userError,
  } = await supabase.auth.getUser();

  if (userError && !/Auth session missing/i.test(userError.message)) {
    throw new Error(userError.message);
  }

  if (!user) {
    const { error: anonError } = await supabase.auth.signInAnonymously();
    if (anonError) {
      throw new Error('Could not start a guest session. Please try again.');
    }
  }

  const { data, error } = await supabase.functions.invoke('register-event', {
    body: {
      eventId,
      profile: profilePayload,
      answers: answersPayload,
    },
  });

  if (error) {
    throw new Error(await readFunctionErrorMessage(error));
  }

  const result = data as {
    payment_required?: boolean;
    checkout_id?: string;
    quoted_price?: number;
    registration_id?: string;
  };

  if (result?.payment_required) {
    if (!result.checkout_id) {
      throw new Error('Could not start checkout. Please try again.');
    }
    return {
      payment_required: true,
      checkout_id: result.checkout_id,
      quoted_price: Number(result.quoted_price ?? 0),
    };
  }

  if (!result?.registration_id) {
    throw new Error('Registration failed. Please try again.');
  }

  return {
    payment_required: false,
    registered: true,
    registration_id: result.registration_id,
  };
};
