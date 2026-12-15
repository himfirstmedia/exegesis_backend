import { createHash, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { formatApiResponse, verifyToken } from "../utils/helpers.js";

const cookieName = "__Host-exegesis-session";
const cookieOptions = { httpOnly: true, secure: true, sameSite: "strict", path: "/" };
const marker = (token) => `web.${createHash("sha256").update(token).digest("base64url")}`;
const sessionActions = new Set([
  "/login", "/google-login", "/verify-account", "/complete-google-registration",
  "/refresh", "/force-change-password",
]);

export function readWebSession(headers, expectedMarker) {
  if (!isWebProxy(headers) || typeof expectedMarker !== "string") return null;
  if (headers["sec-fetch-site"] && headers["sec-fetch-site"] !== "same-origin") return null;
  const token = headers.cookie?.split(/;\s*/).find(value => value.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
  return token && marker(token) === expectedMarker ? token : null;
}

export function isWebProxy(headers) {
  const key = process.env.WEB_PROXY_KEY;
  const supplied = headers["x-exegesis-proxy-key"];
  if (headers["x-exegesis-web"] !== "1" || !key || typeof supplied !== "string") return false;
  const actual = Buffer.from(supplied);
  const expected = Buffer.from(key);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function requestClientIp(req) {
  const headers = req.headers ?? {};
  const forwarded = headers["x-exegesis-client-ip"];
  return isWebProxy(headers) && typeof forwarded === "string" && isIP(forwarded) ? forwarded : req.ip;
}

export function webAuthResponse(req, res, next) {
  if (req.get("x-exegesis-web") !== "1") return next();
  res.set("Cache-Control", "no-store");
  if (!isWebProxy(req.headers)) {
    return res.status(503).json(formatApiResponse({ status: 503, message: "Web session service unavailable" }));
  }
  if (req.get("sec-fetch-site") && req.get("sec-fetch-site") !== "same-origin") {
    return res.status(403).json(formatApiResponse({ status: 403, message: "Cross-origin sign-in request denied" }));
  }
  if (req.body?.deviceInfo && typeof req.body.deviceInfo === "object" && !Array.isArray(req.body.deviceInfo)) {
    req.body.deviceInfo.ip = requestClientIp(req);
  }
  if (req.path === "/logout" || req.path === "/delete-account") {
    const json = res.json.bind(res);
    res.json = (body) => {
      if (readWebSession(req.headers, req.get("x-web-session")) &&
          (req.path === "/logout" || res.statusCode < 300)) res.clearCookie(cookieName, cookieOptions);
      return json(body);
    };
  } else if (sessionActions.has(req.path)) {
    const json = res.json.bind(res);
    res.json = (body) => {
      const token = body?.returnData?.token;
      if (typeof token !== "string" || res.statusCode >= 300) return json(body);
      const claims = verifyToken(token);
      if (!claims?.exp) {
        res.status(500);
        return json({ returnCode: 500, returnMessage: "Could not establish a web session" });
      }
      res.cookie(cookieName, token, { ...cookieOptions, expires: new Date(claims.exp * 1000) });
      return json({ ...body, returnData: { ...body.returnData, token: marker(token) } });
    };
  }
  next();
}
