import express from "express";
import * as ledgerController from "./controller.js";
import { authenticate } from "../../middlewares/auth.middleware.js";
import { requireTier } from "../../middlewares/gating.middleware.js";

const router = express.Router();

router.use(authenticate);
const requireStudyPlan = requireTier("legacy_sower");

// Archive/read model over journal_entries.
router.post("/list", requireStudyPlan, ledgerController.listEntries);
router.post("/get-all", requireStudyPlan, ledgerController.listEntries);
router.post("/discover", ledgerController.discoverEntries);
router.post("/get-public", ledgerController.discoverEntries);
router.post("/search-by-strongs", requireStudyPlan, ledgerController.searchByStrongs);
router.post("/stats", requireStudyPlan, ledgerController.getStats);
router.post("/tags", requireStudyPlan, ledgerController.listTags);
router.post("/books", requireStudyPlan, ledgerController.listBooks);

// Export selection: all entries or the ids chosen in the ledger.
router.post("/export-all", requireStudyPlan, ledgerController.exportAllEntries);
router.post("/export-one", requireStudyPlan, ledgerController.exportOneEntry);

export default router;
