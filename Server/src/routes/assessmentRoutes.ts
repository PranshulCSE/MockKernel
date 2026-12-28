import { Router } from 'express';
import {
  autoSubmit,
  createAssessment,
  exportAssessmentReport,
  getAdminAssessments,
  getAssessmentReport,
  joinAssessment,
  recordProctorEvent,
  recordStrike,
  resumeAssessmentSession,
  startSession,
  submitAssessment,
  updateAssessment,
  deleteAssessment,
} from '../controllers/assessmentController.js';
import {
  authenticate,
  optionalAuthenticate,
  requireRole,
} from '../middleware/auth.js';
import { rateLimit } from '../middleware/rateLimiter.js';
import { asyncHandler } from '../utils/http.js';

export const publicAssessmentRouter = Router();

// Allow admin creation and export on /api/assessments as well
publicAssessmentRouter.post(
  '/',
  authenticate,
  requireRole('admin', 'superadmin'),
  asyncHandler(createAssessment)
);

publicAssessmentRouter.get(
  '/:id/export',
  authenticate,
  requireRole('admin', 'superadmin'),
  asyncHandler(exportAssessmentReport)
);

publicAssessmentRouter.get(
  '/join/:code',
  authenticate,
  rateLimit('general'),
  asyncHandler(joinAssessment)
);

publicAssessmentRouter.post(
  '/:id/start',
  authenticate,
  rateLimit('submit'),
  asyncHandler(startSession)
);

publicAssessmentRouter.post(
  '/:id/strike',
  authenticate,
  rateLimit('general'),
  asyncHandler(recordStrike)
);

// auto-submit is compatible with navigator.sendBeacon (handles optional auth or plain text body)
publicAssessmentRouter.post(
  '/:id/auto-submit',
  optionalAuthenticate,
  asyncHandler(autoSubmit)
);

publicAssessmentRouter.post(
  '/:id/submit',
  authenticate,
  rateLimit('submit'),
  asyncHandler(submitAssessment)
);

publicAssessmentRouter.post(
  '/:id/proctor-event',
  authenticate,
  rateLimit('general'),
  asyncHandler(recordProctorEvent)
);

export const adminAssessmentRouter = Router();

adminAssessmentRouter.use(authenticate, requireRole('admin', 'superadmin'));
adminAssessmentRouter.get('/', asyncHandler(getAdminAssessments));
adminAssessmentRouter.post('/', asyncHandler(createAssessment));
adminAssessmentRouter.patch('/:id', asyncHandler(updateAssessment));
adminAssessmentRouter.delete('/:id', asyncHandler(deleteAssessment));
adminAssessmentRouter.get('/:id/report', asyncHandler(getAssessmentReport));
adminAssessmentRouter.get('/:id/export', asyncHandler(exportAssessmentReport));
adminAssessmentRouter.post('/:id/sessions/:sessionId/resume', asyncHandler(resumeAssessmentSession));
