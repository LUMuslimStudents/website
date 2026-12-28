// MembershipCheckout — the ONLY page an unpaid user can visit. Reached:
//  a) via the signup confirmation email link (?token_hash=...&type=signup)
//  b) via the membership gate after logging in unpaid
//    c) via /membership?plan=… "Continue to payment"
// Shows the chosen plan, mounts Stripe's embedded Checkout form in-page, and
// commits the transaction only after Stripe confirms payment.
// Cancel deletes the account entirely (after re-checking Stripe server-side).
import { useEffect, useState } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { Navbar } from '@/components/Navbar';
import { Footer } from '@/components/Footer';
import { Card, CardContent, CardHeader, CardTitle, CardFooter } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Loader2, ShieldCheck, XCircle } from 'lucide-react';
import { apiRequest } from '@/lib/api';
import { useAuth } from '@/hooks/useAuth';
import { toast } from 'sonner';
import { supabase } from ']/client';
import { EmbeddedCheckoutCard } from '@/components/payment/EmbeddedCheckoutCard';
import type { MembershipPlanId, MembershipStatus } from '@/hooks/useMembershipStatus';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';

const CANCEL_CONFIRM_TEXT =
  'You must pay to be a member. If you cancel now, you need to restart the whole signup process again to become a member.';

type CheckoutInfo = {
  clientSecret: string;
  sessionId: string;
  amount: number | null;
  currency: string;
};

const MembershipCheckout = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const { user, loading: authLoading, refresh } = useAuth();

  const queryPlan = new URLSearchParams(location.search).get('plan');
  const [plan, setPlan] = useState<MembershipPlanId>(
    queryPlan === 'two_term' ? 'two_term' : 'single_term',
  );
  const [status, setStatus] = useState<MembershipStatus | null>(null);
  const [statusLoadedFor, setStatusLoadedFor] = useState<string | null>(null);
  const [checkout, setCheckout] = useState<CheckoutInfo | null>(null);
  const [starting, setStarting] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [verifyingToken, setVerifyingToken] = useState(false);
  const [tokenError, setTokenError] = useState<string | null>(null);

  // ── Verify the signup confirmation link (establishes the session) ────────
  useEffect(() => {
    // The token can arrive in the query string or the URL hash depending on
    // how the auth provider built the confirmation link — read both.
    const query = new URLSearchParams(location.search);
    const fragment = new URLSearchParams(location.hash.replace(/^#/, ''));
    const tokenHash = query.get('token_hash') ?? fragment.get('token_hash');
    if (!tokenHash || user) return;

    let cancelled = false;
    (async () => {
      setVerifyingToken(true);
      try {
        await apiRequest('/auth/verify-signup', 'POST', { token_hash: tokenHash });
        // Re-sync from the server instead of relying on the SIGNED_IN event
        // alone — the payment gate must see the session immediately.
        await refresh();
      } catch (error: unknown) {
        if (!cancelled) {
          setTokenError(
            error instanceof Error
              ? error.message
              : 'This confirmation link is invalid or expired.',
          );
        }
      } finally {
        if (!cancelled) setVerifyingToken(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [location.search, location.hash, user, refresh]);

  // ── Membership status + plan (URL plan wins, then signup metadata, then pending) ─
  useEffect(() => {
    if (!user) return;
    const currentUserId = user.id;
    let cancelled = false;

    (async () => {
      let loadedStatus: MembershipStatus | null = null;
      try {
        const s = (await apiRequest('/membership/status', 'GET')) as MembershipStatus;
        loadedStatus = s;
        if (!cancelled) setStatus(s);
      } catch {
        // ignore — defaults below
      }
      try {
        const { data } = await supabase.auth.getUser();
        const metadataPlan = data.user?.user_metadata?.plan;
        const urlPlan = new URLSearchParams(location.search).get('plan');
        if (cancelled) return;
        if (urlPlan === 'single_term' || urlPlan === 'two_term') {
          setPlan(urlPlan);
        } else if (loadedStatus?.pendingCheckout?.plan) {
          setPlan(loadedStatus.pendingCheckout.plan);
        } else if (metadataPlan === 'single_term' || metadataPlan === 'two_term') {
          setPlan(metadataPlan);
        }
      } catch {
        // keep current plan
      }
      if (!cancelled) setStatusLoadedFor(currentUserId);
    })();

    return () => {
      cancelled = true;
    };
    // location.search is read only on mount / user change; URL changes remount the page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id]);

  // Already paid → show the celebration page.
  useEffect(() => {
    if (status?.paid) {
      navigate('/membership/welcome', { replace: true });
    }
  }, [status?.paid, navigate]);

  const handlePaid = async () => {
    setCheckout(null);
    setStarting(false);
    setProcessing(false);
    try {
      await refresh();
    } catch {
      // MembershipWelcome re-fetches status regardless.
    }
    navigate('/membership/welcome', { replace: true });
  };

  const handleContinue = async () => {
    if (!user || starting) return;
    setStarting(true);
    setProcessing(false);
    try {
      const result = await apiRequest('/membership/checkout', 'POST', { plan });
      if (
        result?.status === 'requires_payment' &&
        result.client_secret &&
        result.session_id
      ) {
        setCheckout({
          clientSecret: result.client_secret,
          sessionId: result.session_id,
          amount:
            typeof result.amount === 'number' && Number.isFinite(result.amount)
              ? result.amount
              : null,
          currency:
            typeof result.currency === 'string' && result.currency
              ? result.currency.toUpperCase()
              : 'SEK',
        });
        return;
      }
      if (result?.status === 'paid') {
        await handlePaid();
        return;
      }
      if (result?.status === 'processing') {
        setProcessing(true);
        return;
      }
      throw new Error('Could not start the payment. Please try again.');
    } catch (error: unknown) {
      toast.error(
        error instanceof Error
          ? error.message
          : 'Could not start the payment. Please try again.',
      );
    } finally {
      setStarting(false);
    }
  };

  const handleCancel = () => {
    setCancelling(true);
    // Unmount the Stripe form before deleting the account.
    setCheckout(null);
    setProcessing(false);
    (async () => {
      try {
        await apiRequest('/membership/cancel', 'POST');
        await supabase.auth.signOut();
        toast('Signup cancelled. You can create a new account anytime.');
        navigate('/signup', { replace: true });
      } catch (error: unknown) {
        setCancelling(false);
        setConfirmOpen(false);
        toast.error(
          error instanceof Error
            ? error.message
            : 'Could not cancel. Please try again.',
        );
      }
    })();
  };

  const priceSingle = status?.priceSingleTerm ?? 150;
  const priceTwo = status?.priceTwoTerm ?? 300;
  const selectedPrice = plan === 'two_term' ? priceTwo : priceSingle;
  const savings = Math.max(0, priceSingle * 2 - priceTwo);
  const term = status?.term;
  const membershipClosed = status?.membershipOpen === false;
  const statusLoading = Boolean(user && statusLoadedFor !== user.id);
  const pendingMatchesPlan =
    status?.pendingCheckout?.plan === plan &&
    !checkout &&
    !processing &&
    !starting;

  const cancelButton = (
    <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
      <AlertDialogTrigger asChild>
        <Button
          variant="outline"
          className="w-full border-red-600/40 text-red-600 hover:bg-red-50 hover:text-red-700 dark:border-red-500/40 dark:text-red-400 dark:hover:bg-red-950/30 dark:hover:text-red-300"
          disabled={starting || cancelling}
        >
          {cancelling ? 'Cancelling…' : 'Cancel signup'}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Cancel signup?</AlertDialogTitle>
          <AlertDialogDescription>{CANCEL_CONFIRM_TEXT}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={cancelling}>Keep going</AlertDialogCancel>
          <AlertDialogAction
            className="bg-red-600 text-white hover:bg-red-700"
            disabled={cancelling}
            onClick={(event) => {
              event.preventDefault();
              handleCancel();
            }}
          >
            {cancelling ? 'Cancelling…' : 'Yes, cancel my signup'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );

  return (
    <div className="min-h-dvh flex flex-col">
      <Navbar />
      <main className="flex-1 container py-16 flex justify-center items-start">
        <Card className="w-full max-w-[560px]">
          <CardHeader>
            <CardTitle className="text-2xl text-center">
              Complete your membership
            </CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col items-center space-y-4">
            {verifyingToken ? (
              <div className="flex flex-col items-center space-y-3 py-6">
                <Loader2 className="h-8 w-8 animate-spin text-primary" />
                <p className="text-sm text-muted-foreground">
                  Confirming your email…
                </p>
              </div>
            ) : tokenError ? (
              <div className="flex flex-col items-center space-y-4 py-4">
                <XCircle className="h-10 w-10 text-red-500" />
                <p className="text-center text-sm text-destructive">{tokenError}</p>
                <Button onClick={() => navigate('/login')}>Go to login</Button>
              </div>
            ) : !user && !authLoading ? (
              <div className="flex flex-col items-center space-y-4 py-4">
                <p className="text-center text-sm text-muted-foreground">
                  Sign up or log in to complete your membership payment.
                </p>
                <div className="flex gap-3">
                  <Button variant="outline" onClick={() => navigate('/login')}>
                    Log in
                  </Button>
                  <Button onClick={() => navigate('/signup')}>Sign up</Button>
                </div>
              </div>
            ) : user && statusLoading ? (
              <div className="flex flex-col items-center space-y-3 py-6">
                <Loader2 className="h-8 w-8 animate-spin text-primary" />
                <p className="text-sm text-muted-foreground">
                  Loading membership details…
                </p>
              </div>
            ) : user && processing ? (
              <div className="flex w-full flex-col items-center space-y-4 py-4 text-center">
                <Loader2 className="h-10 w-10 animate-spin text-amber-600" />
                <p className="text-sm text-muted-foreground">
                  Your payment is still being processed. Refresh in a moment to check
                  your membership status.
                </p>
                <Button
                  className="w-full"
                  onClick={() => {
                    setProcessing(false);
                    void handleContinue();
                  }}
                >
                  Refresh status
                </Button>
              </div>
            ) : user && checkout ? (
              <div className="w-full space-y-4">
                <div className="space-y-1.5 text-center">
                  <p className="font-medium">
                    {plan === 'two_term' ? 'Two terms' : 'Single term'}
                  </p>
                  <div className="flex flex-wrap items-center justify-center gap-2 text-sm text-muted-foreground">
                    {term ? <span>{term}</span> : null}
                    <span className="rounded-full bg-primary/10 px-2.5 py-0.5 text-sm font-semibold text-primary">
                      {checkout.amount ?? selectedPrice} {checkout.currency}
                    </span>
                  </div>
                </div>

                <EmbeddedCheckoutCard
                  key={`${checkout.sessionId}:${checkout.clientSecret}`}
                  clientSecret={checkout.clientSecret}
                  sessionId={checkout.sessionId}
                  onPaid={() => void handlePaid()}
                />

                <p className="flex items-center justify-center gap-1.5 text-xs text-muted-foreground">
                  <ShieldCheck className="h-4 w-4" />
                  Payments are securely processed by Stripe
                </p>
              </div>
            ) : user ? (
              <>
                {membershipClosed ? (
                  <p className="w-full rounded-xl border border-border/70 bg-muted/40 px-4 py-3 text-center text-sm text-muted-foreground">
                    Membership is currently closed
                    {term ? ` for ${term}` : ''}.
                  </p>
                ) : null}

                {pendingMatchesPlan ? (
                  <p className="w-full rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-center text-sm text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
                    You have an unfinished payment for this plan. Continue to complete it.
                  </p>
                ) : null}

                <div className="w-full grid gap-3">
                  <button
                    type="button"
                    onClick={() => setPlan('single_term')}
                    disabled={starting || cancelling}
                    className={`flex items-center justify-between rounded-lg border-2 px-4 py-3 text-left transition-colors ${
                      plan === 'single_term'
                        ? 'border-primary bg-primary/5'
                        : 'border-border hover:border-primary/50'
                    }`}
                  >
                    <div>
                      <p className="font-medium">Single term</p>
                      <p className="text-sm text-muted-foreground">One semester</p>
                    </div>
                    <span className="text-lg font-bold">{priceSingle} SEK</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setPlan('two_term')}
                    disabled={starting || cancelling}
                    className={`flex items-center justify-between rounded-lg border-2 px-4 py-3 text-left transition-colors ${
                      plan === 'two_term'
                        ? 'border-primary bg-primary/5'
                        : 'border-border hover:border-primary/50'
                    }`}
                  >
                    <div>
                      <p className="font-medium">Two terms</p>
                      <p className="text-sm text-muted-foreground">
                        Both semesters — save {savings} SEK
                      </p>
                    </div>
                    <span className="text-lg font-bold">{priceTwo} SEK</span>
                  </button>
                </div>

                <p className="flex items-center gap-2 text-xs text-muted-foreground">
                  <ShieldCheck className="h-4 w-4" />
                  Your payment unlocks member prices and members-only benefits.
                </p>
              </>
            ) : null}
          </CardContent>
          {user && !tokenError && !verifyingToken && !statusLoading && (
            <CardFooter className="flex flex-col gap-3">
              {checkout && !processing ? (
                <Button
                  variant="outline"
                  className="w-full"
                  disabled={starting || cancelling}
                  onClick={() => setCheckout(null)}
                >
                  Change plan
                </Button>
              ) : !processing ? (
                <Button
                  className="w-full bg-[#004aac] hover:bg-[#004aac]/90 text-white"
                  disabled={starting || cancelling || membershipClosed}
                  onClick={handleContinue}
                >
                  {starting
                    ? 'Preparing payment…'
                    : pendingMatchesPlan
                      ? 'Complete payment'
                      : 'Continue to payment'}
                </Button>
              ) : null}
              {cancelButton}
            </CardFooter>
          )}
        </Card>
      </main>
      <Footer />
    </div>
  );
};

export default MembershipCheckout;
