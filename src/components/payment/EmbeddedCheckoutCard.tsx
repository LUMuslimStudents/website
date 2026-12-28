import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckoutForm,
  CheckoutFormProvider,
  useCheckoutForm,
} from '@stripe/react-stripe-js/checkout';
import type { StripeCheckoutFormConfirmEvent } from '@stripe/stripe-js';
import { useTheme } from 'next-themes';
import { AlertTriangle, Loader2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { apiRequest } from '@/lib/api';
import { getStripe } from '@/lib/stripe';
import { getCheckoutAppearance } from '@/lib/stripe-appearance';

export type VerifyPaymentResult = {
  paid: boolean;
  kind: string | null;
  payment_status: string;
  status?: string;
  registration_id?: string;
  error?: string;
};

type EmbeddedCheckoutCardProps = {
  clientSecret: string;
  sessionId: string;
  onPaid: (result: VerifyPaymentResult) => void;
  onCancel?: () => void;
  cancelLabel?: string;
  cancelDisabled?: boolean;
};

type CheckoutState = 'checkout' | 'verifying' | 'processing' | 'error' | 'paid';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const verifySession = (sessionId: string): Promise<VerifyPaymentResult> =>
  apiRequest(`/payment/verify?session_id=${encodeURIComponent(sessionId)}`, 'GET');

const formOptions = {
  layout: 'expanded' as const,
  expressCheckout: {
    buttonHeight: 48,
    paymentMethods: {
      applePay: 'always' as const,
      googlePay: 'always' as const,
    },
  },
};

type EmbeddedFormInnerProps = {
  onConfirmed: () => void;
};

/**
 * Renders Stripe's embedded payment form (`ui_mode: 'form'`) and confirms
 * payments with `redirect: 'if_required'` so cards/wallets finish in-page while
 * redirect-based methods (Swish, 3DS) go to `return_url`.
 */
const EmbeddedFormInner = ({ onConfirmed }: EmbeddedFormInnerProps) => {
  const checkoutState = useCheckoutForm();
  const [confirming, setConfirming] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const confirmingRef = useRef(false);
  const onConfirmedRef = useRef(onConfirmed);

  useEffect(() => {
    onConfirmedRef.current = onConfirmed;
  }, [onConfirmed]);

  if (checkoutState.type === 'loading') {
    return (
      <div className="flex flex-col items-center gap-3 py-10 text-center">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
        <p className="text-sm text-muted-foreground">Loading secure payment form…</p>
      </div>
    );
  }

  if (checkoutState.type === 'error') {
    return (
      <div className="flex flex-col items-center gap-3 py-8 text-center">
        <AlertTriangle className="h-8 w-8 text-amber-600" />
        <p className="text-sm text-destructive">
          {checkoutState.error?.message || 'The payment form could not be loaded.'}
        </p>
        <Button variant="outline" onClick={() => window.location.reload()}>
          Refresh page
        </Button>
      </div>
    );
  }

  const handleConfirm = async (event: StripeCheckoutFormConfirmEvent) => {
    if (confirmingRef.current) return;
    confirmingRef.current = true;
    setConfirming(true);
    setConfirmError(null);

    try {
      const result = await checkoutState.checkout.confirm({
        formConfirmEvent: event,
        redirect: 'if_required',
      });

      if (result.type === 'success') {
        onConfirmedRef.current();
        return;
      }

      setConfirmError(
        result.error?.message || 'Payment could not be completed. Please try again.',
      );
      confirmingRef.current = false;
      setConfirming(false);
    } catch (error) {
      setConfirmError(
        error instanceof Error
          ? error.message
          : 'Payment could not be completed. Please try again.',
      );
      confirmingRef.current = false;
      setConfirming(false);
    }
  };

  return (
    <div className="space-y-3">
      <CheckoutForm options={formOptions} onConfirm={handleConfirm} />
      {confirming && !confirmError ? (
        <div className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Processing payment…
        </div>
      ) : null}
      {confirmError ? (
        <p className="text-center text-sm text-destructive">{confirmError}</p>
      ) : null}
    </div>
  );
};

/**
 * Mounts Stripe's embedded form and verifies the payment server-side once the
 * form confirms. Cards/wallets complete in-page; redirect-based methods
 * (Swish, 3DS) leave for `return_url` instead.
 */
export const EmbeddedCheckoutCard = ({
  clientSecret,
  sessionId,
  onPaid,
  onCancel,
  cancelLabel = 'Back to events',
  cancelDisabled = false,
}: EmbeddedCheckoutCardProps) => {
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === 'dark';
  const stripePromise = useMemo(() => {
    try {
      return getStripe();
    } catch {
      return null;
    }
  }, []);
  const [state, setState] = useState<CheckoutState>(
    stripePromise ? 'checkout' : 'error',
  );
  const [message, setMessage] = useState<string | null>(
    stripePromise
      ? null
      : 'The payment form could not be loaded. Please refresh and try again.',
  );
  const completionHandledRef = useRef(false);
  const onPaidRef = useRef(onPaid);
  const mountedRef = useRef(true);

  useEffect(() => {
    onPaidRef.current = onPaid;
  }, [onPaid]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Surface Stripe.js load failures (e.g. blocked script) instead of a blank box.
  useEffect(() => {
    if (!stripePromise) return;
    let cancelled = false;
    stripePromise
      .then((stripe) => {
        if (!cancelled && !stripe) {
          setMessage('The payment form could not be loaded. Please refresh and try again.');
          setState('error');
        }
      })
      .catch(() => {
        if (!cancelled) {
          setMessage('The payment form could not be loaded. Please refresh and try again.');
          setState('error');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [stripePromise]);

  const providerOptions = useMemo(
    () => ({
      clientSecret,
      appearance: getCheckoutAppearance(isDark),
      loader: 'auto' as const,
    }),
    [clientSecret, isDark],
  );

  const runVerification = useCallback(async () => {
    if (completionHandledRef.current) return;
    completionHandledRef.current = true;

    setState('verifying');
    setMessage(null);

    let result: VerifyPaymentResult | null = null;
    let lastError: unknown = null;

    // Immediate verify reconciles webhook lag server-side.
    try {
      result = await verifySession(sessionId);
    } catch (error) {
      lastError = error;
    }
    if (!mountedRef.current) return;

    if (result?.paid) {
      setState('paid');
      onPaidRef.current(result);
      return;
    }

    // Delayed-notification methods: session complete but payment unpaid.
    if (result?.status === 'processing') {
      setState('processing');
      setMessage('Your payment is being processed. This can take a moment.');
      for (let attempt = 0; attempt < 20; attempt += 1) {
        await sleep(3000);
        if (!mountedRef.current) return;
        try {
          result = await verifySession(sessionId);
        } catch {
          continue;
        }
        if (!mountedRef.current) return;
        if (result?.paid) {
          setState('paid');
          onPaidRef.current(result);
          return;
        }
        if (result?.status !== 'processing') break;
      }
      setMessage(
        'Your payment is still processing. You can refresh this page shortly to confirm it.',
      );
      return;
    }

    setState('error');
    setMessage(
      result?.error ||
        (lastError instanceof Error ? lastError.message : null) ||
        'We could not confirm your payment yet. If you completed it, give it a moment and refresh this page.',
    );
  }, [sessionId]);

  const handleConfirmed = useCallback(() => {
    void runVerification();
  }, [runVerification]);

  const handleRetry = () => {
    completionHandledRef.current = false;
    void runVerification();
  };

  if (state === 'paid') {
    return (
      <div className="flex flex-col items-center gap-3 rounded-2xl border border-border/60 bg-card p-8 text-center">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
        <p className="text-sm text-muted-foreground">Payment confirmed. Finishing up…</p>
      </div>
    );
  }

  if (state === 'verifying') {
    return (
      <div className="flex flex-col items-center gap-3 rounded-2xl border border-border/60 bg-card p-8 text-center">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
        <p className="text-sm text-muted-foreground">Confirming your payment…</p>
      </div>
    );
  }

  if (state === 'processing') {
    return (
      <div className="flex flex-col items-center gap-3 rounded-2xl border border-border/60 bg-card p-8 text-center">
        <Loader2 className="h-8 w-8 animate-spin text-amber-600" />
        <p className="text-sm font-medium">Payment processing</p>
        <p className="max-w-sm text-sm text-muted-foreground">
          {message ?? 'Your payment is being processed. This can take a moment.'}
        </p>
        <Button variant="outline" onClick={() => window.location.reload()}>
          Refresh status
        </Button>
      </div>
    );
  }

  if (state === 'error') {
    return (
      <div className="flex flex-col items-center gap-4 rounded-2xl border border-border/60 bg-card p-8 text-center">
        <div className="flex h-14 w-14 items-center justify-center rounded-full bg-amber-100 dark:bg-amber-950/50">
          <AlertTriangle className="h-7 w-7 text-amber-600" />
        </div>
        <p className="max-w-md text-sm text-destructive">{message}</p>
        <div className="flex flex-wrap justify-center gap-2">
          <Button variant="outline" onClick={handleRetry}>
            Try again
          </Button>
          {onCancel ? (
            <Button variant="outline" onClick={onCancel} disabled={cancelDisabled}>
              {cancelLabel}
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="w-full space-y-4">
      <div className="w-full rounded-2xl border border-border/70 bg-card p-5 shadow-soft sm:p-6">
        {stripePromise ? (
          <CheckoutFormProvider
            key={`${sessionId}:${clientSecret}`}
            stripe={stripePromise}
            options={providerOptions}
          >
            <EmbeddedFormInner onConfirmed={handleConfirmed} />
          </CheckoutFormProvider>
        ) : null}
      </div>
      {onCancel ? (
        <Button
          type="button"
          variant="outline"
          onClick={onCancel}
          disabled={cancelDisabled}
          className="w-full border-red-600/40 text-red-600 hover:bg-red-50 hover:text-red-700 dark:border-red-500/40 dark:text-red-400 dark:hover:bg-red-950/30 dark:hover:text-red-300"
        >
          <X className="mr-2 h-4 w-4" />
          {cancelLabel}
        </Button>
      ) : null}
    </div>
  );
};

export default EmbeddedCheckoutCard;
