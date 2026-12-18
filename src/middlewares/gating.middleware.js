import { prisma } from "../config/db.js";
import { isRetiredSowerTier, STUDY_TIER_ORDER } from "../modules/subscriptions/planPolicy.js";
import { getSeatEntitlement } from "../modules/subscriptions/seats.js";

const TIER_ORDER = {
  free: 0,
  // Retired plan ids remain here only as an internal minimum-tier alias for
  // existing guarded routes. Retired users are normalized to free above, so
  // they still never pass this threshold.
  legacy_sower: 1,
  individual: 2, family: 2, group: 2,
  ...STUDY_TIER_ORDER,
};
const currentAccess = async (id, minimumTier, accountAccess) => {
  const user = accountAccess ?? await prisma.systemUser.findUnique({
    where: { id }, select: { subscriptionTier: true, accessExpiresAt: true },
  });
  if (!user) return user;
  const free = user.subscriptionTier === 'free' || isRetiredSowerTier(user.subscriptionTier);
  const expired = user.accessExpiresAt != null && new Date(user.accessExpiresAt) <= new Date();
  if (!free && !expired) return user;
  return (TIER_ORDER[minimumTier] > 0 && await getSeatEntitlement(id)) ||
    (free ? { subscriptionTier: 'free', accessExpiresAt: null } : user);
};

export const requireTier = (minimumTier) => {
  return async (req, res, next) => {
    try {
      // Admin users bypass subscription checks entirely
      if (Number(req.user?.userRole) === 1) return next();
      if (!req.user?.id) return res.status(401).json({ returnCode: 401, returnMessage: 'Sign in required' });

      const user = await currentAccess(req.user.id, minimumTier, req.accountAccess);

      if (!user) {
        return res.status(401).json({ returnCode: 401, returnMessage: "User not found" });
      }

      if (!Object.hasOwn(TIER_ORDER, user.subscriptionTier) || !Object.hasOwn(TIER_ORDER, minimumTier) || TIER_ORDER[user.subscriptionTier] < TIER_ORDER[minimumTier]) {
        return res.status(403).json({
          returnCode: 403,
          returnMessage: "Subscription required",
          requiredTier: minimumTier,
          currentTier: user.subscriptionTier,
        });
      }

      // Only check expiry if accessExpiresAt is explicitly set.
      // null means the subscription has no expiry (e.g. lifetime or untracked).
      if (user.accessExpiresAt != null && (!Number.isFinite(new Date(user.accessExpiresAt).getTime()) || new Date() >= new Date(user.accessExpiresAt))) {
        return res.status(403).json({
          returnCode: 403,
          returnMessage: "Subscription expired",
          requiredTier: minimumTier,
          currentTier: user.subscriptionTier,
          expiresAt: user.accessExpiresAt,
        });
      }

      next();
    } catch (error) {
      console.error("[GatingMiddleware] requireTier error:", error);
      return res.status(500).json({ returnCode: 500, returnMessage: "Internal server error" });
    }
  };
};

export const checkTier = (minimumTier) => {
  return async (req, res, next) => {
    try {
      // Admin users bypass subscription checks entirely
      if (Number(req.user?.userRole) === 1) {
        req.hasSubscriptionAccess = true;
        return next();
      }

      const user = await currentAccess(req.user.id, minimumTier, req.accountAccess);

      // accessExpiresAt null = no expiry (always valid)
      const notExpired = user?.accessExpiresAt == null ||
        (Number.isFinite(new Date(user.accessExpiresAt).getTime()) && new Date() < new Date(user.accessExpiresAt));

      const hasAccess = user &&
        Object.hasOwn(TIER_ORDER, user.subscriptionTier) && Object.hasOwn(TIER_ORDER, minimumTier) &&
        TIER_ORDER[user.subscriptionTier] >= TIER_ORDER[minimumTier] &&
        notExpired;

      req.hasSubscriptionAccess = !!hasAccess;
    } catch {
      req.hasSubscriptionAccess = false;
    }
    next();
  };
};
