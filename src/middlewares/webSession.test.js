import { createHash } from "node:crypto";
import express from "express";
import { prisma } from "../config/db.js";
import { generateToken } from "../utils/helpers.js";
import { authenticate, requireAdmin } from "./auth.middleware.js";
import { readWebSession, requestClientIp, webAuthResponse } from "./webSession.js";

jest.mock("../config/db.js", () => ({
  prisma: { systemUser: { findUnique: jest.fn() } },
}));

const proxyKey = "test-proxy-key-00000000000000000000";
const proxyHeaders = { "x-exegesis-web": "1", "x-exegesis-proxy-key": proxyKey, "sec-fetch-site": "same-origin" };

beforeEach(() => {
  process.env.WEB_PROXY_KEY = proxyKey;
  process.env.JWT_SECRET = "test-jwt-signing-key";
});

function response() {
  return {
    statusCode: 200,
    status: jest.fn().mockReturnThis(),
    set: jest.fn(),
    json: jest.fn(),
    cookie: jest.fn(),
    clearCookie: jest.fn(),
  };
}

test("a proxied login returns a non-bearer marker and sets a host-only HttpOnly cookie", () => {
  const token = generateToken({ id: "reader", userRole: 2 });
  const res = response();
  const sendJson = res.json;
  webAuthResponse({ path: "/login", get: key => proxyHeaders[key], headers: proxyHeaders }, res, jest.fn());
  res.json({ returnData: { token, username: "reader" } });
  const sessionMarker = `web.${createHash("sha256").update(token).digest("base64url")}`;
  expect(sendJson).toHaveBeenCalledWith({ returnData: { token: sessionMarker, username: "reader" } });
  expect(res.cookie).toHaveBeenCalledWith("__Host-exegesis-session", token, {
    httpOnly: true, secure: true, path: "/", sameSite: "strict", expires: expect.any(Date),
  });
  const headers = { ...proxyHeaders, cookie: `__Host-exegesis-session=${token}` };
  expect(readWebSession(headers, sessionMarker)).toBe(token);
  expect(readWebSession(headers, "web.other-account")).toBeNull();
  expect(readWebSession({ ...headers, "sec-fetch-site": "same-site" }, sessionMarker)).toBeNull();
});

test("direct clients cannot spoof a proxy client address", () => {
  const client = { ip: "192.0.2.1", headers: { ...proxyHeaders, "x-exegesis-client-ip": "192.0.2.2" } };
  expect(requestClientIp(client)).toBe("192.0.2.2");
  client.headers["x-exegesis-proxy-key"] = "incorrect";
  expect(requestClientIp(client)).toBe("192.0.2.1");
});

test("cookie sessions require the matching marker, and admin access uses the current role", async () => {
  const app = express();
  const adminToken = generateToken({ id: "reader", userRole: 1 });
  const auth = express.Router();
  auth.use(webAuthResponse);
  auth.post("/login", (_req, res) => res.json({ returnData: { token: adminToken } }));
  app.use("/auth", auth);
  app.post("/admin/check", authenticate, requireAdmin, (_req, res) => res.json({ ok: true }));
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (path, headers = {}) => fetch(`${base}${path}`, { method: "POST", headers: { ...proxyHeaders, ...headers } });
    const login = await post("/auth/login");
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const { returnData } = await login.json();
    expect((await post("/admin/check", { cookie })).status).toBe(401);
    const headers = { cookie, "x-web-session": returnData.token };
    prisma.systemUser.findUnique.mockResolvedValue({ status: true, accountStatus: "active", userRole: 2 });
    expect((await post("/admin/check", headers)).status).toBe(403);
    prisma.systemUser.findUnique.mockResolvedValue({ status: true, accountStatus: "active", userRole: 1 });
    const authorized = await post("/admin/check", headers);
    expect(authorized.status).toBe(200);
    expect(authorized.headers.get("cache-control")).toBe("no-store");
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
