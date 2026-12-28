import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Loader2,
  Lock,
  ShieldCheck,
} from 'lucide-react';
import { toast } from 'sonner';
import { Navbar } from '@/components/Navbar';
import { Footer } from '@/components/Footer';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { EmbeddedCheckoutCard } from '@/components/payment/EmbeddedCheckoutCard';
import { apiRequest } from '@/lib/api';
import { useAuth } from '@/hooks/useAuth';
import { toEventRoute } from '@/lib/utils';

type PageState = 'loading' | 'checkout' | 'processing' | 'paid' | 'error';

type EventInfo = {
  id: number;
  title: string;
  term: string | null;
  date: string | null;
  start_time: string | null;
  address: string | null;
};

const formatEventMeta = (info: EventInfo | null) => {
  if (!info) return '';
  const parts: string[] = [];

  if (info.date) {
    const parsed = new Date(info.date);
    if (!Number.isNaN(parsed.getTime())) {
      parts.push(
        parsed.toLocaleDateString('en-GB', {
          day: 'numeric',
          month: 'short',
          year: 'numeric',
        }),
      );
    } else {
      parts.push(info.date);
    }
  }

  if (info.start_time) {
    parts.push(String(info.start_time).slice(0, 5));
  }

  if (info.address) {
    parts.push(info.address);
  }

  return parts.join(' · ');
};

const EventPayment = () => {
  const navigate = useNavigate();
  const { eventId } = useParams<{ eventId: string }>();
  const [searchParams] = useSearchParams();
  const checkoutId = searchParams.get('checkout_id');
  const { loading: authLoading, refresh } = useAuth();

  const [state, setState] = useState<PageState>('loading');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [clientSecret, setClientSecret] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [priceLabel, setPriceLabel] = useState<string | null>(null);
  const [eventInfo, setEventInfo] = useState<EventInfo | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [confirmCancelOpen, setConfirmCancelOpen] = useState(false);

  const startCheckout = useCallback(async () => {
    if (!eventId || !checkoutId) {
      setErrorMessage('Missing checkout information. Please go back and register again.');
      setState('error');
      return;
    }

    setState('loading');
    setErrorMessage(null);

    try {
      // Also resolves the event for the header/back link (best effort).
      try {
        const event = await apiRequest(
          `/events/event-by-id?id=${eventId}&include_form_fields=false`,
          'GET',
        );
        if (event) {
          setEventInfo({
            id: Number(event.id),
            title: String(event.title ?? 'Event'),
            term: (event.term as string | null) ?? null,
            date: (event.date as string | null) ?? null,
            start_time: (event.start_time as string | null) ?? null,
            address: (event.address as string | null) ?? null,
          });
          if (event.is_registered) {
            // Already paid/registered — e.g. reload after success or webhook won the race.
            setState('paid');
            return;
          }
        }
      } catch {
        // Non-fatal — the checkout still works and we show a generic header.
      }

      const result = await apiRequest(`/events/${eventId}/checkout`, 'POST', {
        checkout_id: checkoutId,
      });

      if (result?.status === 'requires_payment' && result.client_secret) {
        setClientSecret(result.client_secret);
        setSessionId(result.session_id);
        if (typeof result.amount === 'number' && Number.isFinite(result.amount)) {
          const currency =
            typeof result.currency === 'string' && result.currency
              ? result.currency.toUpperCase()
              : 'SEK';
          setPriceLabel(`${result.amount} ${currency}`);
        }
        setState('checkout');
        return;
      }

      if (result?.status === 'paid') {
        setState('paid');
        return;
      }

      if (result?.status === 'processing') {
        setState('processing');
        return;
      }

      throw new Error('Could not start the payment. Please go back and try again.');
    } catch (error: unknown) {
      // The staging row is deleted once payment commits (webhook or verify), so
      // a stale checkout_id will 404 even though the user is now registered.
      try {
        const event = await apiRequest(
          `/events/event-by-id?id=${eventId}&include_form_fields=false`,
          'GET',
        );
        if (event?.is_registered) {
          setState('paid');
          return;
        }
      } catch {
        // fall through to the original error
      }
      setErrorMessage(
        error instanceof Error ? error.message : 'Could not start the payment.',
      );
      setState('error');
    }
  }, [eventId, checkoutId]);

  useEffect(() => {
    if (authLoading) return;
    let cancelled = false;

    (async () => {
      // Refresh the session first in case it expired while away from the page.
      try {
        await refresh();
      } catch {
        // verification below reports auth failures
      }
      if (cancelled) return;
      await startCheckout();
    })();

    return () => {
      cancelled = true;
    };
  }, [authLoading, refresh, startCheckout]);

  const handleCancel = async () => {
    if (!eventId || !checkoutId || cancelling) return;
    setCancelling(true);
    try {
      await apiRequest(`/events/${eventId}/cancel-registration`, 'POST', {
        checkout_id: checkoutId,
      });
      setConfirmCancelOpen(false);
      navigate('/events');
    } catch (error: unknown) {
      setConfirmCancelOpen(false);
      const message = error instanceof Error ? error.message : '';
      if (/already completed/i.test(message)) {
        setState('paid');
      } else if (/being processed/i.test(message)) {
        setState('processing');
      } else {
        toast.error(message || 'Could not cancel the checkout. Please try again.');
      }
    } finally {
      setCancelling(false);
    }
  };

  const eventRoute = eventInfo ? toEventRoute(eventInfo.term, eventInfo.title) : null;
  const eventMeta = formatEventMeta(eventInfo);

  return (
    <div className="min-h-dvh flex flex-col">
      <Navbar overlay />
      <main className="flex-1 container pt-32 md:pt-36 pb-16 flex justify-center items-start">
        {state === 'checkout' && clientSecret && sessionId ? (
          <div className="w-full max-w-[560px] space-y-6">
            <div className="space-y-2.5 text-center">
              <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-primary/10 text-primary">
                <ShieldCheck className="h-5 w-5" />
              </div>
              <h1 className="font-display text-2xl font-semibold tracking-tight md:text-3xl">
                Complete your payment
              </h1>
              {eventInfo ? (
                <p className="font-medium">{eventInfo.title}</p>
              ) : null}
              {eventMeta || priceLabel ? (
                <div className="flex flex-wrap items-center justify-center gap-2 text-sm text-muted-foreground">
                  {eventMeta ? <span>{eventMeta}</span> : null}
                  {priceLabel ? (
                    <span className="rounded-full bg-primary/10 px-2.5 py-0.5 text-sm font-semibold text-primary">
                      {priceLabel}
                    </span>
                  ) : null}
                </div>
              ) : null}
              <p className="mx-auto max-w-md text-sm text-muted-foreground">
                Your spot is not reserved until payment is complete.
              </p>
            </div>

            <EmbeddedCheckoutCard
              key={`${sessionId}:${clientSecret}`}
              clientSecret={clientSecret}
              sessionId={sessionId}
              onPaid={() => setState('paid')}
              onCancel={() => {
                if (!cancelling) setConfirmCancelOpen(true);
              }}
              cancelLabel="Cancel registration"
              cancelDisabled={cancelling}
            />

            <p className="flex items-center justify-center gap-1.5 text-xs text-muted-foreground">
              <Lock className="h-3.5 w-3.5" />
              Payments are securely processed by Stripe
            </p>
          </div>
        ) : (
          <Card className="w-full max-w-md">
            <CardHeader>
              <CardTitle className="text-center text-2xl">
                {state === 'paid'
                  ? "You're registered!"
                  : state === 'processing'
                    ? 'Payment processing'
                    : state === 'error'
                      ? 'Payment could not be completed'
                      : 'Preparing payment'}
              </CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col items-center space-y-4">
              {state === 'loading' ? (
                <div className="flex flex-col items-center space-y-4 py-4">
                  <Loader2 className="h-12 w-12 animate-spin text-primary" />
                  <p className="text-center text-sm text-muted-foreground">
                    Preparing your secure payment…
                  </p>
                </div>
              ) : null}

              {state === 'processing' ? (
                <>
                  <div className="rounded-full bg-amber-100 p-3 dark:bg-amber-950/40">
                    <Loader2 className="h-14 w-14 animate-spin text-amber-600" />
                  </div>
                  <p className="text-center">
                    Your payment is being processed. Your registration will be confirmed as
                    soon as the payment clears.
                  </p>
                  <Button
                    className="mt-4 w-full"
                    onClick={() => void startCheckout()}
                  >
                    Refresh Status
                  </Button>
                  <Button
                    variant="outline"
                    className="w-full"
                    onClick={() => navigate('/events')}
                  >
                    Back to Events
                  </Button>
                </>
              ) : null}

              {state === 'paid' ? (
                <>
                  <div className="rounded-full bg-green-100 p-3 dark:bg-green-950/40">
                    <Check className="h-16 w-16 text-green-600" />
                  </div>
                  {eventInfo ? (
                    <div className="space-y-1 text-center">
                      <p className="font-medium">{eventInfo.title}</p>
                      {eventMeta ? (
                        <p className="text-sm text-muted-foreground">{eventMeta}</p>
                      ) : null}
                    </div>
                  ) : null}
                  <p className="text-center">
                    Your payment was successful and your registration is confirmed. See you
                    there!
                  </p>
                  {eventRoute ? (
                    <Button
                      className="mt-4 w-full"
                      onClick={() => navigate(eventRoute)}
                    >
                      View event
                    </Button>
                  ) : null}
                  <Button
                    variant="outline"
                    className="w-full"
                    onClick={() => navigate('/events')}
                  >
                    <ArrowLeft className="mr-2 h-4 w-4" />
                    Back to Events
                  </Button>
                </>
              ) : null}

              {state === 'error' ? (
                <>
                  <div className="rounded-full bg-amber-100 p-3 dark:bg-amber-950/40">
                    <AlertTriangle className="h-16 w-16 text-amber-600" />
                  </div>
                  <p className="text-center text-destructive">
                    {errorMessage || 'Something went wrong while preparing your payment.'}
                  </p>
                  <Button
                    variant="outline"
                    className="mt-4 w-full"
                    onClick={() => void startCheckout()}
                  >
                    Try Again
                  </Button>
                  <Button
                    variant="outline"
                    className="w-full"
                    onClick={() => navigate('/events')}
                  >
                    Back to Events
                  </Button>
                </>
              ) : null}
            </CardContent>
          </Card>
        )}
      </main>
      <Footer />

      <AlertDialog
        open={confirmCancelOpen}
        onOpenChange={(open) => {
          if (!cancelling) setConfirmCancelOpen(open);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancel registration?</AlertDialogTitle>
            <AlertDialogDescription>
              No payment has been made. You will need to fill out the registration form again to register.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={cancelling}>Complete payment</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                void handleCancel();
              }}
              disabled={cancelling}
              className="bg-red-600 text-white hover:bg-red-700"
            >
              {cancelling ? 'Cancelling…' : 'Cancel registration'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};

export default EventPayment;
