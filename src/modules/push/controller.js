/**
 * controller.js — Push notification endpoints
 * ─────────────────────────────────────────────────────────────────────────────
 * All endpoints require authentication (JWT) except none — tokens are
 * always tied to a logged-in user.
 *
 *   POST /push/register-token     { token, platform }   — upsert FCM token
 *   POST /push/unregister-token   { token }             — remove FCM token
 *   POST /push/get-settings       {}                    — per-user push prefs
 *   POST /push/update-settings    { dailyVerseReminder, reminderTime, timezone }
 *   POST /push/test               {}                    — send a test push
 */

import {
  registerToken,
  unregisterToken,
  getSettings,
  updateSettings,
  sendToUsers,
  getUnreadSupportAlerts,
  ok,
} from "./service.js";
import { formatApiResponse as format } from "../../utils/helpers.js";

export const getPendingSupportPushes = async (req, res, next) => {
  try {
    const alerts = await getUnreadSupportAlerts(req.user.id);
    return ok(res, "Unread support alerts fetched", alerts);
  } catch (error) {
    next(error);
  }
};

export const registerPushToken = async (req, res) => {
  try {
    const { token, platform = "web", timezone } = req.body || {};
    if (!token || typeof token !== "string" || token.length < 16) {
      return res.status(400).json(
        format({ status: 400, message: "A valid push token is required" }),
      );
    }
    if (!["web", "android", "ios"].includes(platform)) {
      return res.status(400).json(format({ status: 400, message: "Invalid push platform" }));
    }
    await registerToken(req.user.id, token, platform, timezone);
    return ok(res, "Push token registered");
  } catch (error) {
    console.error("[push] register-token error:", error.message);
    return res.status(500).json(format({ status: 500, message: "Failed to register push token" }));
  }
};

export const unregisterPushToken = async (req, res) => {
  try {
    const { token } = req.body || {};
    if (!token) {
      return res.status(400).json(format({ status: 400, message: "Token is required" }));
    }
    await unregisterToken(req.user.id, token);
    return ok(res, "Push token removed");
  } catch (error) {
    console.error("[push] unregister-token error:", error.message);
    return res.status(500).json(format({ status: 500, message: "Failed to remove push token" }));
  }
};

export const getPushSettings = async (req, res) => {
  try {
    const settings = await getSettings(req.user.id);
    return ok(res, "Push settings fetched", settings);
  } catch (error) {
    console.error("[push] get-settings error:", error.message);
    return res.status(500).json(format({ status: 500, message: "Failed to fetch push settings" }));
  }
};

export const updatePushSettings = async (req, res) => {
  try {
    const settings = await updateSettings(req.user.id, req.body || {});
    return ok(res, "Push settings updated", settings);
  } catch (error) {
    console.error("[push] update-settings error:", error.message);
    const status = error.statusCode || 500;
    return res.status(status).json(format({ status, message: status === 400 ? error.message : "Failed to update push settings" }));
  }
};

export const sendTestPush = async (req, res) => {
  try {
    const platform = req.body?.platform;
    if (platform !== undefined && !['web', 'android', 'ios'].includes(platform)) {
      return res.status(400).json(format({ status: 400, message: 'Invalid push test platform' }));
    }
    const result = await sendToUsers([req.user.id], {
      title: "Exegesis",
      body: "Test push notification — device push delivery is working.",
      data: { kind: "test", link: "/" },
      ...(platform && { platforms: [platform] }),
    });
    if (result.disabled) {
      return res.status(503).json(format({ status: 503,
        message: 'Push is unavailable: configure Firebase Admin credentials on the backend for this app project.', data: result }));
    }
    if (!result.sent) {
      return res.status(result.noTokens ? 409 : 502).json(format({ status: result.noTokens ? 409 : 502,
        message: result.noTokens
          ? platform === 'web' ? 'No registered browser token. Sign in and enable browser alerts first.' : 'No registered device token. Open the app, sign in and enable notifications.'
          : 'Firebase did not accept the test push. Check backend push delivery errors.', data: result }));
    }
    return ok(res, `Test push sent to ${result.sent} device(s)`, result);
  } catch (error) {
    console.error("[push] test error:", error.message);
    return res.status(500).json(format({ status: 500, message: "Failed to send test push" }));
  }
};
