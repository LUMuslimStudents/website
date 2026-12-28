// MembershipGate — app-wide guard: a signed-in user without a paid membership
// may only visit the membership checkout (plus auth + payment-success pages).
// UX only — server-side checks enforce the same rule on every API path.
import { useEffect, useState, type ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '@/hooks/useAuth';
import { apiRequest } from '@/lib/api';
import { toast } from 'sonner';

const ALLOWED_PREFIXES = [
  '/membership/checkout',
  '/membership/welcome',
  '/payment-success',
  '/donate',
  '/login',
  '/signup',
  '/forgot-password',
  '/reset-password',
  '/verify-email',
];

export const MembershipGate = ({ children }: { children: ReactNode }) => {
  const { user, loading } = useAuth();
  const location = useLocation();
  const pathname = location.pathname;
  const userId = user?.id;
  const userRole = user?.role;
  const [check, setCheck] = useState<{
    path: string;
    userId: string;
    paid: boolean;
  } | null>(null);

  useEffect(() => {
    if (!userId || userRole === 'admin') return;
    let cancelled = false;
    apiRequest('/membership/status', 'GET')
      .then((status) => {
        if (!cancelled) {
          setCheck({ path: pathname, userId, paid: Boolean(status?.paid) });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setCheck({ path: pathname, userId, paid: false });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [userId, userRole, pathname]);

  const isAllowed = ALLOWED_PREFIXES.some((prefix) =>
    pathname.startsWith(prefix),
  );
  const isCheckingStatus = Boolean(
    userId && userRole !== 'admin' && check?.path !== pathname,
  ) || Boolean(userId && userRole !== 'admin' && check?.userId !== userId);
  const currentPaid =
    userId && check?.path === pathname && check?.userId === userId
      ? check.paid
      : null;
  const shouldRedirect = Boolean(
    userId && userRole !== 'admin' && currentPaid === false && !isAllowed,
  );

  useEffect(() => {
    if (shouldRedirect) {
      toast('You need to pay the membership fee to continue');
    }
  }, [shouldRedirect]);

  // Show a spinner while the auth session or payment status is resolving.
  // Re-check on route changes so an in-page payment unlocks the app
  // immediately without a full page reload. Admins bypass the check.
  if (loading || isCheckingStatus) {
    return (
      <div className="min-h-dvh flex items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
      </div>
    );
  }

  if (shouldRedirect) {
    return <Navigate to="/membership/checkout" replace />;
  }

  return <>{children}</>;
};
