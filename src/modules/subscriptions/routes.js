import express from "express";
import * as subscriptionController from "./controller.js";
import { changeSeats, listSeats } from "./seats.js";
import { formatApiResponse } from "../../utils/helpers.js";
import { isRetiredSowerTier } from "./planPolicy.js";
import {
  authenticate,
  requireAdmin,
} from "../../middlewares/auth.middleware.js";

const router = express.Router();

router.get("/study-plans", subscriptionController.listStudyPlans);
router.post("/members", authenticate, listSeats);
router.post("/members/change", authenticate, changeSeats);
router.post("/members/quantity", authenticate, subscriptionController.changeAdditionalMembers);

router.post(
  "/create-checkout-session",
  authenticate,
  (req, res, next) => {
    if (isRetiredSowerTier(req.body?.tier)) {
      return res.status(410).json(formatApiResponse({
        status: 410, message: "This plan is retired. Choose Individual, Family, or Group.",
      }));
    }
    next();
  },
  subscriptionController.createCheckoutSession,
);

router.post(
  "/create-portal-session",
  authenticate,
  subscriptionController.createPortalSession,
);

router.post(
  "/status",
  authenticate,
  subscriptionController.getSubscriptionStatus,
);

router.post(
  "/tiers",
  subscriptionController.listTiers,
);

router.post(
  "/get-subscriptions-users",
  authenticate,
  requireAdmin,
  subscriptionController.handleGetSubscribedUsers,
);

export default router;
