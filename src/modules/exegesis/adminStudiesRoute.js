import express from 'express';
import { authenticate, requireAdmin } from '../../middlewares/auth.middleware.js';
import { formatApiResponse } from '../../utils/helpers.js';
import { archiveStudy, deleteStudy, getReadingPlans, getStudy, LabStudyError, listStudies, saveStudy } from './adminStudies.js';

const router = express.Router();
router.use(authenticate, requireAdmin);

function respond(action) {
  return async (req, res) => {
    try {
      const data = await action(req.body ?? {});
      return res.status(200).json(formatApiResponse({ status: 200, data }));
    } catch (error) {
      if (error instanceof LabStudyError) {
        return res.status(error.status).json(formatApiResponse({ status: error.status, message: error.message }));
      }
      if (['P2025', 'P2034'].includes(error?.code)) {
        return res.status(409).json(formatApiResponse({ status: 409, message: 'Content changed while saving. Reopen the study and try again.' }));
      }
      console.error('Lab Studies admin request failed:', error);
      return res.status(500).json(formatApiResponse({ status: 500, message: 'Could not complete the Lab Studies request.' }));
    }
  };
}

router.post('/list', respond(listStudies));
router.post('/detail', respond(getStudy));
router.post('/reading-plans', respond(getReadingPlans));
router.post('/save', respond(saveStudy));
router.post('/archive', respond(archiveStudy));
router.post('/delete', respond(deleteStudy));

export default router;
