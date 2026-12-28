// MembershipWelcome — celebratory confirmation page shown after a membership
// payment is verified (in-page embedded checkout or redirect return_url).
// Verifies the Stripe session when returning from a redirect method, then
// confirms the membership is active server-side before celebrating.
import { useEffect, useMemo, useState } from 'react';
import { motion, useReducedMotion } from 'framer-motion';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  BadgePercent,
  Check,
  HandHeart,
  Home,
  Loader2,
  RotateCcw,
  Ticket,
  Vote,
} from 'lucide-react';
import { Navbar } from '@/components/Navbar';
import { Footer } from '@/components/Footer';
import { Button } from '@/components/ui/button';
import { AuroraBackground } from '@/components/AuroraBackground';
import {
  KhatamPattern,
  OrnamentDivider,
  StarMark,
} from '@/components/IslamicPattern';
import { apiRequest } from '@/lib/api';
import { useAuth } from '@/hooks/useAuth';
import type { MembershipStatus } from '@/hooks/useMembershipStatus';

type PageState = 'loading' | 'ready' | 'processing' | 'error';

const CONFETTI_COLORS = [
  '#1f6feb',
  '#c08a3e',
  '#2f9e44',
  '#e03131',
  '#f59f00',
  '#7048e8',
];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Deterministic pseudo-random helper so render/useMemo stays pure.
const rand = (seed: number) => {
  const value = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
  return value - Math.floor(value);
};

const formatMemberSince = (value?: string | null) => {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
};

const ConfettiBurst = () => {
  const prefersReducedMotion = useReducedMotion();
  const particles = useMemo(
    () =>
      Array.from({ length: 64 }, (_, index) => {
        const base = index * 7 + 1;
        const angle = rand(base) * Math.PI * 2;
        const distance = 150 + rand(base + 1) * 260;
        return {
          id: index,
          x: Math.cos(angle) * distance,
          y: Math.sin(angle) * distance * 0.75 - 40,
          rotate: (rand(base + 2) - 0.5) * 800,
          color: CONFETTI_COLORS[index % CONFETTI_COLORS.length],
          delay: rand(base + 3) * 0.25,
          size: 6 + rand(base + 4) * 9,
          round: rand(base + 5) > 0.45,
        };
      }),
    [],
  );

  if (prefersReducedMotion) return null;

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-20 overflow-hidden"
    >
      {particles.map((particle) => (
        <motion.span
          key={particle.id}
          initial={{ x: 0, y: 0, scale: 0, opacity: 1, rotate: 0 }}
          animate={{
            x: particle.x,
            y: particle.y,
            scale: 1,
            opacity: 0,
            rotate: particle.rotate,
          }}
          transition={{
            duration: 1.7,
            delay: particle.delay,
            ease: 'easeOut',
          }}
          className="absolute left-1/2 top-1/2"
          style={{
            width: particle.size,
            height: particle.size * (particle.round ? 1 : 0.4),
            backgroundColor: particle.color,
            borderRadius: particle.round ? '50%' : '2px',
          }}
        />
      ))}
    </div>
  );
};

const FloatingSparkles = () => {
  const prefersReducedMotion = useReducedMotion();
  if (prefersReducedMotion) return null;

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 overflow-hidden"
    >
      {Array.from({ length: 7 }).map((_, index) => (
        <motion.span
          key={index}
          initial={{ y: 30, opacity: 0, scale: 0.7 }}
          animate={{ y: -180, opacity: [0, 0.7, 0], scale: [0.7, 1, 0.7] }}
          transition={{
            duration: 5 + index * 0.8,
            delay: index * 0.7,
            repeat: Infinity,
            ease: 'easeInOut',
          }}
          className="absolute text-gold/70"
          style={{ left: `${10 + index * 13}%`, bottom: '5%' }}
        >
          <StarMark className="h-4 w-4" />
        </motion.span>
      ))}
    </div>
  );
};

const benefits = [
  {
    title: 'Member-only events',
    description: 'Access gatherings reserved for our members.',
    Icon: Ticket,
  },
  {
    title: 'Reduced event prices',
    description: 'Member pricing on every paid event.',
    Icon: BadgePercent,
  },
  {
    title: 'Vote at the annual meeting',
    description: 'Help shape the future of LUMS.',
    Icon: Vote,
  },
  {
    title: 'Volunteer & belong',
    description: 'Build friendships and be part of something meaningful.',
    Icon: HandHeart,
  },
];

const MembershipWelcome = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const { user, loading: authLoading, refresh } = useAuth();

  const [state, setState] = useState<PageState>('loading');
  const [status, setStatus] = useState<MembershipStatus | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState(0);

  useEffect(() => {
    if (authLoading) return;
    let cancelled = false;

    const verifyAndLoad = async () => {
      setErrorMessage(null);
      setState('loading');

      try {
        await refresh();
      } catch {
        // verification below reports auth failures
      }
      if (cancelled) return;

      const sessionId = new URLSearchParams(location.search).get('session_id');
      let verifiedPaid = false;
      let sawProcessing = false;

      if (sessionId) {
        const delays = [0, 1500, 2500, 4000, 6000];
        for (let attempt = 0; attempt < delays.length; attempt += 1) {
          if (attempt > 0) await sleep(delays[attempt]);
          if (cancelled) return;
          try {
            const result = await apiRequest(
              `/payment/verify?session_id=${encodeURIComponent(sessionId)}`,
              'GET',
            );
            if (cancelled) return;
            if (result?.paid) {
              if (result.kind && result.kind !== 'membership') {
                setState('error');
                setErrorMessage('This payment is not a membership payment.');
                return;
              }
              verifiedPaid = true;
              break;
            }
            if (result?.status === 'processing') {
              sawProcessing = true;
            }
          } catch (error) {
            console.error('Membership payment verification attempt failed:', error);
            if (error instanceof Error && /unauthorized|forbidden/i.test(error.message)) {
              if (!cancelled) {
                setState('error');
                setErrorMessage('Please log in to confirm your membership.');
              }
              return;
            }
          }
        }

        if (!verifiedPaid) {
          if (cancelled) return;
          if (sawProcessing) {
            setState('processing');
          } else {
            setState('error');
            setErrorMessage(
              'We could not confirm your membership payment yet. If you completed it, give it a moment and try again.',
            );
          }
          return;
        }
      }

      let loadedStatus: MembershipStatus | null = null;
      const statusAttempts = verifiedPaid ? 3 : 1;
      for (let attempt = 0; attempt < statusAttempts; attempt += 1) {
        if (attempt > 0) await sleep(800);
        if (cancelled) return;
        try {
          loadedStatus = (await apiRequest(
            '/membership/status',
            'GET',
          )) as MembershipStatus;
          if (loadedStatus?.paid) break;
        } catch (error) {
          console.error('Membership status check failed:', error);
        }
      }
      if (cancelled) return;

      if (loadedStatus?.paid) {
        setStatus(loadedStatus);
        setState('ready');
        return;
      }

      if (verifiedPaid) {
        setStatus(loadedStatus);
        setState('processing');
        return;
      }

      if (loadedStatus?.pendingCheckout?.status === 'processing') {
        setState('processing');
        return;
      }

      // Not an active member — send them back to complete the payment.
      navigate('/membership/checkout', { replace: true });
    };

    void verifyAndLoad();
    return () => {
      cancelled = true;
    };
  }, [authLoading, location.search, navigate, refresh, retryTick, user?.id]);

  const firstName = user?.first_name?.trim();
  const displayName =
    [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim() ||
    'LUMS member';
  const planLabel =
    status?.paidPlan === 'two_term'
      ? 'Two-term membership'
      : status?.paidPlan === 'single_term'
        ? 'Single-term membership'
        : 'LUMS membership';
  const term = status?.term;
  const memberSince = formatMemberSince(status?.paidAt);

  return (
    <div className="min-h-dvh flex flex-col page">
      <Navbar overlay />
      <main className="relative flex-1 overflow-hidden">
        <section className="relative grain overflow-hidden">
          <AuroraBackground intensity="strong" jade />
          <div className="container relative z-10 pt-28 md:pt-36 pb-16 md:pb-24">
            {state === 'ready' ? (
              <>
                <ConfettiBurst />
                <FloatingSparkles />
                <div className="relative mx-auto max-w-3xl">
                  <div className="flex flex-col items-center text-center">
                    <motion.div
                      initial={{ scale: 0, rotate: -25 }}
                      animate={{ scale: 1, rotate: 0 }}
                      transition={{
                        type: 'spring',
                        stiffness: 230,
                        damping: 17,
                        delay: 0.05,
                      }}
                      className="relative flex h-24 w-24 items-center justify-center"
                    >
                      <span className="absolute inset-0 rounded-full bg-gold/20 blur-xl" />
                      <span className="relative flex h-16 w-16 items-center justify-center rounded-full bg-gradient-to-br from-[#00BC7D] to-[#007A55] text-white shadow-glow">
                        <Check className="h-8 w-8" strokeWidth={2.5} />
                      </span>
                    </motion.div>

                    <motion.p
                      initial={{ opacity: 0, y: 10 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ duration: 0.45, delay: 0.18 }}
                      className="mt-6 text-sm font-medium uppercase tracking-[0.24em] text-gold"
                    >
                      Membership confirmed
                    </motion.p>

                    <motion.h1
                      initial={{ opacity: 0, y: 16 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ duration: 0.5, delay: 0.26 }}
                      className="mt-3 font-display text-4xl tracking-tight md:text-6xl"
                    >
                      You&apos;re officially a{' '}
                      <em className="italic text-gold">member</em>
                    </motion.h1>

                    <motion.p
                      initial={{ opacity: 0, y: 12 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ duration: 0.5, delay: 0.36 }}
                      className="mt-5 max-w-xl text-lg text-muted-foreground text-balance"
                    >
                      Welcome to the LUMS family
                      {firstName ? `, ${firstName}` : ''}. Your membership is active
                      {term ? ` for ${term}` : ''} — we&apos;re so glad you&apos;re here.
                    </motion.p>

                    <OrnamentDivider className="mt-8" />
                  </div>

                  <motion.div
                    initial={{ opacity: 0, y: 22 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.55, delay: 0.44 }}
                    className="relative mx-auto mt-10 max-w-[460px]"
                  >
                    <div
                      aria-hidden="true"
                      className="absolute -inset-2 rounded-[2rem] bg-gradient-to-br from-gold/25 via-primary/10 to-emerald-400/10 blur-2xl"
                    />
                    <div className="relative overflow-hidden rounded-[1.75rem] border border-gold/35 bg-card/85 p-6 text-left shadow-soft backdrop-blur-md sm:p-7">
                      {/* <KhatamPattern className="text-gold/[0.07]" /> */}
                      <div className="relative flex items-start justify-between gap-4">
                        <div>
                          <p className="text-[10px] font-semibold uppercase tracking-[0.22em] text-gold">
                            Lund University Muslim Students
                          </p>
                          <p className="mt-1 text-xs uppercase tracking-[0.18em] text-muted-foreground">
                            Membership card
                          </p>
                          <h2 className="mt-3 font-display text-2xl tracking-tight sm:text-[1.7rem]">
                            {displayName}
                          </h2>
                        </div>
                        <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full border border-gold/35 bg-gold/10 text-gold">
                          {/* <StarMark className="h-6 w-6 animate-spin-slow" /> */}
                          <img
                            src="/logos/logo_minimalist_transparent.png"
                            alt="LUMS Logo"
                            className="h-8 w-auto transition-transform duration-500 ease-organic group-hover:scale-105"
                          />
                        </div>
                      </div>

                      <div className="relative mt-7 flex flex-wrap items-end justify-between gap-5 border-t border-border/60 pt-5">
                        <div>
                          <p className="text-[11px] uppercase tracking-[0.16em] text-muted-foreground">
                            Plan
                          </p>
                          <p className="mt-1 font-medium">{planLabel}</p>
                        </div>
                        <div>
                          <p className="text-[11px] uppercase tracking-[0.16em] text-muted-foreground">
                            Term
                          </p>
                          <p className="mt-1 font-medium">{term ?? 'Active'}</p>
                        </div>
                        <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/10 px-3 py-1 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                          <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                          Active member
                        </span>
                      </div>

                      {memberSince ? (
                        <p className="relative mt-4 text-xs text-muted-foreground">
                          Member since {memberSince}
                        </p>
                      ) : null}
                    </div>
                  </motion.div>

                  <motion.div
                    initial={{ opacity: 0, y: 18 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.5, delay: 0.56 }}
                    className="mx-auto mt-10 max-w-2xl"
                  >
                    <p className="text-center text-sm font-medium uppercase tracking-[0.18em] text-muted-foreground">
                      You&apos;ve unlocked
                    </p>
                    <div className="mt-4 grid gap-3 sm:grid-cols-2">
                      {benefits.map((benefit) => (
                        <div
                          key={benefit.title}
                          className="flex items-start gap-3 rounded-2xl border border-border/60 bg-card/60 p-4 text-left backdrop-blur-sm"
                        >
                          <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gold/10 text-gold">
                            <benefit.Icon className="h-4 w-4" />
                          </span>
                          <div>
                            <p className="font-medium leading-snug">{benefit.title}</p>
                            <p className="mt-0.5 text-sm text-muted-foreground">
                              {benefit.description}
                            </p>
                          </div>
                        </div>
                      ))}
                    </div>
                  </motion.div>

                  <motion.div
                    initial={{ opacity: 0, y: 14 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.5, delay: 0.68 }}
                    className="mt-10 flex flex-col justify-center gap-3 sm:flex-row"
                  >
                    <Button
                      size="lg"
                      className="rounded-full px-8 shadow-glow transition-all duration-300 ease-organic hover:-translate-y-0.5 hover:shadow-lift active:scale-[0.98]"
                      onClick={() => navigate('/events')}
                    >
                      Explore events
                      <ArrowRight className="h-4 w-4" />
                    </Button>
                    <Button
                      size="lg"
                      variant="outline"
                      className="rounded-full px-8"
                      onClick={() => navigate('/')}
                    >
                      <Home className="h-4 w-4" />
                      Back to home
                    </Button>
                  </motion.div>

                  <p className="mt-8 text-center text-sm text-muted-foreground">
                    Thank you for supporting LUMS.
                  </p>
                </div>
              </>
            ) : (
              <div className="relative mx-auto flex max-w-md flex-col items-center text-center">
                {state === 'loading' ? (
                  <>
                    <Loader2 className="h-12 w-12 animate-spin text-primary" />
                    <h1 className="mt-6 font-display text-3xl tracking-tight md:text-4xl">
                      Confirming your membership…
                    </h1>
                    <p className="mt-3 text-muted-foreground">
                      Just a moment while we activate your membership.
                    </p>
                  </>
                ) : state === 'processing' ? (
                  <>
                    <div className="flex h-20 w-20 items-center justify-center rounded-full bg-amber-100 dark:bg-amber-950/50">
                      <Loader2 className="h-10 w-10 animate-spin text-amber-600" />
                    </div>
                    <h1 className="mt-6 font-display text-3xl tracking-tight md:text-4xl">
                      Activating your membership
                    </h1>
                    <p className="mt-3 text-muted-foreground">
                      Your payment is being processed. Your membership will be
                      confirmed as soon as the payment clears.
                    </p>
                    <div className="mt-7 flex flex-col gap-3 sm:flex-row">
                      <Button onClick={() => setRetryTick((tick) => tick + 1)}>
                        <RotateCcw className="h-4 w-4" />
                        Refresh status
                      </Button>
                      <Button variant="outline" onClick={() => navigate('/')}>
                        <Home className="h-4 w-4" />
                        Back to home
                      </Button>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="flex h-20 w-20 items-center justify-center rounded-full bg-amber-100 dark:bg-amber-950/50">
                      <AlertTriangle className="h-10 w-10 text-amber-600" />
                    </div>
                    <h1 className="mt-6 font-display text-3xl tracking-tight md:text-4xl">
                      We couldn&apos;t confirm your membership
                    </h1>
                    <p className="mt-3 text-muted-foreground">
                      {errorMessage ||
                        'Something went wrong while confirming your membership. If you completed the payment, give it a moment and try again.'}
                    </p>
                    <div className="mt-7 flex flex-col gap-3 sm:flex-row">
                      <Button onClick={() => setRetryTick((tick) => tick + 1)}>
                        <RotateCcw className="h-4 w-4" />
                        Try again
                      </Button>
                      <Button variant="outline" onClick={() => navigate('/')}>
                        <Home className="h-4 w-4" />
                        Back to home
                      </Button>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        </section>
      </main>
      <Footer />
    </div>
  );
};

export default MembershipWelcome;
