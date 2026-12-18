import { extractToken, verifyToken, formatApiResponse } from "../utils/helpers.js";
import { prisma } from "../config/db.js";
import { withDbRetry, isTransientDbError } from "../utils/dbRetry.js";
import { readWebSession } from "./webSession.js";

const requestToken = req => req.headers["x-exegesis-web"] === "1"
  ? readWebSession(req.headers, req.headers["x-web-session"])
  : extractToken(req.headers.authorization);

export const authenticate = async (req, res, next) => {
  if (req.headers["x-exegesis-web"] === "1") res.set("Cache-Control", "no-store");
  try {
    const token = requestToken(req);
    if (!token) {
      return res.status(401).json(formatApiResponse({ status: 401, message: "No token provided" }));
    }

    const decoded = verifyToken(token);
    if (!decoded) {
      return res.status(401).json(formatApiResponse({ status: 401, message: "Invalid or expired token" }));
    }

    // Lightweight account check by primary key. Retried on
    // transient DB blips (Railway proxy drops connections under load, which
    // previously failed every app-load request with a 500 "Authentication
    // error").
    const userStatus = await withDbRetry(() =>
      prisma.systemUser.findUnique({
        where: { id: decoded.id },
        select: { status: true, accountStatus: true, userRole: true, subscriptionTier: true, accessExpiresAt: true },
      }),
    );

    if (!userStatus) {
      return res.status(401).json(formatApiResponse({ status: 401, message: "User not found" }));
    }

    // Allow logout and push token cleanup even for deleted/disabled accounts.
    // These are idempotent cleanup operations that must succeed so the client
    // can clear local state without being blocked by the account's status.
    const cleanupPaths = ["/auth/logout", "/push/unregister-token"];
    const isCleanup = cleanupPaths.some((p) => req.path.endsWith(p));

    if (!isCleanup) {
      if (userStatus.accountStatus === "deleted" || !userStatus.status) {
        return res.status(403).json(formatApiResponse({ status: 403, message: "Account is disabled" }));
      }
    }

    req.user = { ...decoded, userRole: Number(userStatus.userRole) };
    req.accountAccess = { subscriptionTier: userStatus.subscriptionTier, accessExpiresAt: userStatus.accessExpiresAt };
    next();
  } catch (error) {
    // DB unreachable: the token itself was valid, so this is not an auth
    // failure. Return 503 (retryable) instead of a misleading 500, and fail
    // CLOSED — never unlock protected routes just because the DB blinked.
    if (isTransientDbError(error)) {
      console.error("[auth] Database temporarily unreachable:", error.message);
      return res.status(503).json(
        formatApiResponse({
          status: 503,
          message: "Service temporarily unavailable, please retry",
        }),
      );
    }
    console.error("Auth middleware error:", error);
    return res.status(500).json(formatApiResponse({ status: 500, message: "Authentication error" }));
  }
};

export const optionalAuth = async (req, res, next) => {
  try {
    const token = requestToken(req);
    if (token) {
      const decoded = verifyToken(token);
      if (decoded) {
        // Optional auth trusts the JWT — no DB query
        req.user = decoded;
      }
    }
    next();
  } catch (error) {
    next();
  }
};

export const requireAdmin = async (req, res, next) => {
  if (!req.user || Number(req.user.userRole) !== 1) {
    return res.status(403).json(formatApiResponse({ status: 403, message: "Admin access required" }));
  }
  next();
};
