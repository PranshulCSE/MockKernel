import type { Request, Response } from 'express';
import { Types } from 'mongoose';
import { getAuthUser, type AuthenticatedRequest } from '../middleware/auth.js';
import {
  Assessment,
  type AssessmentDocument,
  type IAssessment,
} from '../models/Assessment.js';
import {
  AssessmentSession,
  type AssessmentSessionDocument,
  type IAssessmentSession,
} from '../models/AssessmentSession.js';
import { Problem } from '../models/Problem.js';
import { TestCase } from '../models/TestCase.js';
import { User } from '../models/User.js';
import { getNextProblemSerialNo } from '../services/problemSerialService.js';
import { insertTestCases, parseTestCases } from './problemController.js';
import { HttpError } from '../utils/http.js';
import { runInTransaction } from '../utils/transaction.js';
import {
  isRecord,
  parseObjectId,
  readDate,
  readInteger,
  readString,
} from '../utils/request.js';

/** Generates a 4-character random uppercase alphanumeric string */
function generateCodeSuffix(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // omit ambiguous 0, O, 1, I
  let result = '';
  for (let i = 0; i < 4; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}

const DEFAULT_MAX_VIOLATIONS = 3;
const RESUMABLE_SESSION_STATUSES = new Set([
  'AUTO_SUBMITTED_VIOLATION',
  'AUTO_SUBMITTED_PAGE_RELOAD',
  'TIMED_OUT',
]);

function computeEffectiveMaxViolations(
  baseMaxViolations?: number | null,
  bonusStrikes?: number | null
): number {
  const base =
    typeof baseMaxViolations === 'number' && Number.isFinite(baseMaxViolations) && baseMaxViolations >= 0
      ? Math.floor(baseMaxViolations)
      : DEFAULT_MAX_VIOLATIONS;
  if (base === 0) {
    return 0; // 0 represents warning-only / unlimited strikes without auto-submit
  }
  const bonus =
    typeof bonusStrikes === 'number' && Number.isFinite(bonusStrikes) && bonusStrikes > 0
      ? Math.floor(bonusStrikes)
      : 0;
  return base + bonus;
}

function computeSessionDeadline(
  assessment: Pick<IAssessment, 'durationMinutes' | 'endTime'>,
  session: Pick<IAssessmentSession, 'startedAt' | 'extraMinutes' | 'customDeadline'>
): Date {
  const sessionStartMs = new Date(session.startedAt).getTime();
  const maxSessionEndMs = sessionStartMs + assessment.durationMinutes * 60_000;
  const assessmentEndMs = new Date(assessment.endTime).getTime();
  const baseDeadlineMs = Math.min(maxSessionEndMs, assessmentEndMs);

  if (session.customDeadline) {
    return new Date(Math.max(baseDeadlineMs, new Date(session.customDeadline).getTime()));
  }

  const extra = typeof session.extraMinutes === 'number' && session.extraMinutes > 0 ? session.extraMinutes : 0;
  if (extra > 0) {
    return new Date(baseDeadlineMs + extra * 60_000);
  }

  return new Date(baseDeadlineMs);
}

async function resolveAssessmentBaseMaxViolations(assessmentId: Types.ObjectId): Promise<number> {
  const queryOrDoc = Assessment.findById(assessmentId);
  let doc: Pick<IAssessment, 'maxViolations'> | null = null;
  if (queryOrDoc && typeof (queryOrDoc as { lean?: unknown }).lean === 'function') {
    const leaned = (
      queryOrDoc as { lean: () => { exec?: () => Promise<Pick<IAssessment, 'maxViolations'> | null> } }
    ).lean();
    doc =
      leaned && typeof leaned.exec === 'function'
        ? await leaned.exec()
        : await (leaned as unknown as Promise<Pick<IAssessment, 'maxViolations'> | null>);
  } else {
    doc = await (queryOrDoc as unknown as Promise<Pick<IAssessment, 'maxViolations'> | null>);
  }
  if (!doc || typeof doc.maxViolations !== 'number') {
    return DEFAULT_MAX_VIOLATIONS;
  }
  return doc.maxViolations;
}

function applyViolationStrike(
  session: Pick<IAssessmentSession, 'strikes' | 'status' | 'submittedAt'>,
  effectiveMaxViolations: number,
  now = new Date()
): boolean {
  if (effectiveMaxViolations === 0) {
    session.strikes += 1;
    return false;
  }
  session.strikes = Math.min(effectiveMaxViolations, session.strikes + 1);
  if (session.strikes >= effectiveMaxViolations) {
    session.status = 'AUTO_SUBMITTED_VIOLATION';
    session.submittedAt = now;
    return true;
  }
  return false;
}

/** Admin: Create new assessment with optional on-the-fly custom problem creation */
export async function createAssessment(req: Request, res: Response): Promise<void> {
  const authUser = getAuthUser(req);
  const body = req.body;

  if (!isRecord(body)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Request body must be an object.');
  }

  const title = readString(body.title, 'title', { min: 3, max: 150 });
  const description = typeof body.description === 'string' ? body.description.trim() : '';
  const durationMinutes = readInteger(body.durationMinutes, 'durationMinutes', 5, 1440);
  const maxViolations =
    body.maxViolations !== undefined
      ? readInteger(body.maxViolations, 'maxViolations', 0, 50)
      : DEFAULT_MAX_VIOLATIONS;
  const startTime = readDate(body.startTime, 'startTime');
  const endTime = readDate(body.endTime, 'endTime');

  if (endTime.getTime() <= startTime.getTime()) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'endTime must be strictly after startTime.');
  }

  // Handle unique code generation or custom code
  let code = typeof body.code === 'string' && body.code.trim().length > 0
    ? body.code.trim().toUpperCase()
    : '';

  if (!code) {
    let attempts = 0;
    while (attempts < 10) {
      const candidate = `MOCK-${generateCodeSuffix()}`;
      const existing = await Assessment.findOne({ code: candidate }).lean();
      if (!existing) {
        code = candidate;
        break;
      }
      attempts++;
    }
    if (!code) {
      code = `MOCK-${Date.now().toString(36).slice(-4).toUpperCase()}`;
    }
  }

  const problemIds: Types.ObjectId[] = [];

  // Existing selected problems
  if (Array.isArray(body.problemIds)) {
    for (const pid of body.problemIds) {
      if (typeof pid === 'string' && Types.ObjectId.isValid(pid)) {
        problemIds.push(new Types.ObjectId(pid));
      }
    }
  }

  // Handle on-the-fly custom private problems
  if (Array.isArray(body.customProblems) && body.customProblems.length > 0) {
    for (const custom of body.customProblems) {
      if (isRecord(custom) && typeof custom.title === 'string' && custom.title.trim().length >= 3) {
        const serialNo = await getNextProblemSerialNo();
        const createdProblem = await Problem.create({
          serialNo,
          title: custom.title.trim(),
          statement: typeof custom.statement === 'string' ? custom.statement.trim() : 'Problem statement',
          difficulty: custom.difficulty === 'Hard' ? 'Hard' : custom.difficulty === 'Medium' ? 'Medium' : 'Easy',
          constraints: typeof custom.constraints === 'string' ? custom.constraints.trim() : 'Standard constraints',
          supportedLanguages: ['python', 'cpp', 'java', 'javascript'],
          starterCode: isRecord(custom.starterCode) ? custom.starterCode : {
            python: 'def solution():\n    pass',
            javascript: 'function solution() {\n}',
          },
          createdBy: new Types.ObjectId(authUser.id),
          isPublished: false, // private problem created for this assessment
        });

        if (Array.isArray(custom.testCases) && custom.testCases.length > 0) {
          try {
            const parsedCases = parseTestCases(custom.testCases, {
              autoAssignOrder: true,
              startOrder: 1,
            });
            await insertTestCases(createdProblem._id as Types.ObjectId, parsedCases);
          } catch (err) {
            await Problem.findByIdAndDelete(createdProblem._id).exec();
            throw err;
          }
        }

        problemIds.push(createdProblem._id as Types.ObjectId);
      }
    }
  }

  const assessment = await Assessment.create({
    title,
    description,
    code,
    durationMinutes,
    maxViolations,
    startTime,
    endTime,
    problems: problemIds,
    allowCustomProblems: Boolean(body.allowCustomProblems),
    createdBy: new Types.ObjectId(authUser.id),
    status: 'ACTIVE',
  });

  res.status(201).json({
    data: assessment,
  });
}

/** Admin: List all assessments with candidate counts */
export async function getAdminAssessments(req: Request, res: Response): Promise<void> {
  const authUser = getAuthUser(req);

  const assessments = await Assessment.find(
    authUser.role === 'superadmin' ? {} : { createdBy: new Types.ObjectId(authUser.id) },
  )
    .sort({ createdAt: -1 })
    .lean();

  const assessmentIds = assessments.map((a) => a._id);
  const sessionCounts = await AssessmentSession.aggregate([
    { $match: { assessmentId: { $in: assessmentIds } } },
    { $group: { _id: '$assessmentId', totalCandidates: { $sum: 1 } } },
  ]);

  const countMap = new Map<string, number>();
  for (const item of sessionCounts) {
    countMap.set(item._id.toString(), item.totalCandidates);
  }

  const enriched = assessments.map((a) => ({
    ...a,
    id: a._id.toString(),
    maxViolations: a.maxViolations ?? DEFAULT_MAX_VIOLATIONS,
    candidateCount: countMap.get(a._id.toString()) || 0,
  }));

  res.status(200).json({
    data: enriched,
  });
}

export async function updateAssessment(req: Request, res: Response): Promise<void> {
  const authUser = getAuthUser(req);
  const assessmentId = parseObjectId(req.params.id, 'id');
  if (!isRecord(req.body)) throw new HttpError(400, 'VALIDATION_ERROR', 'Request body must be an object.');
  const assessment = await Assessment.findById(assessmentId);
  if (!assessment) throw new HttpError(404, 'NOT_FOUND', 'Assessment not found.');
  if (assessment.createdBy.toString() !== authUser.id && authUser.role !== 'superadmin') throw new HttpError(403, 'FORBIDDEN', 'Only the assessment owner or a superadmin can edit this assessment.');
  if (typeof req.body.title === 'string') assessment.title = readString(req.body.title, 'title', { min: 3, max: 150 });
  if (typeof req.body.description === 'string') assessment.description = req.body.description.trim();
  if (req.body.durationMinutes !== undefined) assessment.durationMinutes = readInteger(req.body.durationMinutes, 'durationMinutes', 5, 1440);
  if (req.body.maxViolations !== undefined) assessment.maxViolations = readInteger(req.body.maxViolations, 'maxViolations', 0, 50);
  if (req.body.startTime !== undefined) assessment.startTime = readDate(req.body.startTime, 'startTime');
  if (req.body.endTime !== undefined) assessment.endTime = readDate(req.body.endTime, 'endTime');
  if (assessment.endTime.getTime() <= assessment.startTime.getTime()) throw new HttpError(400, 'VALIDATION_ERROR', 'endTime must be strictly after startTime.');
  if (typeof req.body.code === 'string') {
    const code = req.body.code.trim().toUpperCase();
    if (!/^[-A-Z0-9]{4,24}$/.test(code)) throw new HttpError(400, 'VALIDATION_ERROR', 'Code must use 4 to 24 letters, numbers, or hyphens.');
    const existing = await Assessment.exists({ code, _id: { $ne: assessment._id } });
    if (existing) throw new HttpError(409, 'CODE_TAKEN', 'That assessment code is already in use.');
    assessment.code = code;
  }
  await assessment.save();
  res.status(200).json({ data: assessment });
}

export async function deleteAssessment(req: Request, res: Response): Promise<void> {
  const authUser = getAuthUser(req);
  const assessmentId = parseObjectId(req.params.id, 'id');
  const assessment = await Assessment.findById(assessmentId).exec();
  if (!assessment) throw new HttpError(404, 'NOT_FOUND', 'Assessment not found.');
  if (assessment.createdBy.toString() !== authUser.id && authUser.role !== 'superadmin') throw new HttpError(403, 'FORBIDDEN', 'Only the assessment owner or a superadmin can delete this assessment.');
  await runInTransaction(
    async (session) => {
      await AssessmentSession.deleteMany({ assessmentId: assessment._id }).session(session ?? null);
      await Assessment.deleteOne({ _id: assessment._id }).session(session ?? null);
    },
    async () => {
      await AssessmentSession.deleteMany({ assessmentId: assessment._id });
      await Assessment.deleteOne({ _id: assessment._id });
    },
  );
  res.status(204).send();
}

/** Candidate: Join / Validate code and view instructions */
export async function joinAssessment(req: Request, res: Response): Promise<void> {
  const authUser = getAuthUser(req);
  const rawParam = req.params.code;
  const rawCode = (typeof rawParam === 'string' ? rawParam : Array.isArray(rawParam) ? rawParam[0] : '')?.trim().toUpperCase();

  if (!rawCode) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Access code is required.');
  }

  const assessment = await Assessment.findOne({ code: rawCode })
    .populate({
      path: 'problems',
      select: 'title statement difficulty constraints starterCode supportedLanguages',
    })
    .lean();

  if (!assessment) {
    throw new HttpError(404, 'NOT_FOUND', `Assessment with code "${rawCode}" was not found.`);
  }

  const now = Date.now();
  const startMs = new Date(assessment.startTime).getTime();
  const endMs = new Date(assessment.endTime).getTime();

  let windowState: 'UPCOMING' | 'OPEN' | 'EXPIRED' = 'OPEN';
  if (now < startMs) {
    windowState = 'UPCOMING';
  } else if (now > endMs) {
    windowState = 'EXPIRED';
  }

  // Look up existing session for candidate if present
  const existingSession = await AssessmentSession.findOne({
    assessmentId: assessment._id,
    userId: new Types.ObjectId(authUser.id),
  }).lean();

  const baseMaxViolations = assessment.maxViolations ?? DEFAULT_MAX_VIOLATIONS;
  const effectiveMaxViolations = existingSession
    ? computeEffectiveMaxViolations(baseMaxViolations, existingSession.bonusStrikes)
    : baseMaxViolations;
  const existingDeadline = existingSession
    ? computeSessionDeadline(assessment, existingSession)
    : null;
  const hasActiveResumedWindow = Boolean(
    existingSession &&
      existingSession.status === 'IN_PROGRESS' &&
      existingDeadline &&
      existingDeadline.getTime() > now
  );

  res.status(200).json({
    data: {
      id: assessment._id.toString(),
      title: assessment.title,
      description: assessment.description,
      code: assessment.code,
      durationMinutes: assessment.durationMinutes,
      maxViolations: baseMaxViolations,
      effectiveMaxViolations,
      startTime: assessment.startTime,
      endTime: assessment.endTime,
      windowState,
      canResumeActiveSession: hasActiveResumedWindow,
      problemCount: assessment.problems?.length || 0,
      problems: windowState === 'OPEN' || hasActiveResumedWindow ? assessment.problems : [],
      existingSession: existingSession
        ? {
            id: existingSession._id.toString(),
            status: existingSession.status,
            strikes: existingSession.strikes,
            bonusStrikes: existingSession.bonusStrikes ?? 0,
            extraMinutes: existingSession.extraMinutes ?? 0,
            resumeCount: existingSession.resumeCount ?? 0,
            effectiveMaxViolations,
            deadline: existingDeadline?.toISOString(),
            startedAt: existingSession.startedAt,
            submittedAt: existingSession.submittedAt,
            codeSubmissions: existingSession.codeSubmissions,
          }
        : null,
    },
  });
}

/** Candidate: Start assessment session (lock in server timer) */
export async function startSession(req: Request, res: Response): Promise<void> {
  const authUser = getAuthUser(req);
  const assessmentId = parseObjectId(req.params.id, 'id');

  const assessment = await Assessment.findById(assessmentId)
    .populate({
      path: 'problems',
      select: 'title statement difficulty constraints starterCode supportedLanguages',
    })
    .lean();

  if (!assessment) {
    throw new HttpError(404, 'NOT_FOUND', 'Assessment not found.');
  }

  const now = new Date();

  // Check if session already exists
  let session = await AssessmentSession.findOne({
    assessmentId: assessment._id,
    userId: new Types.ObjectId(authUser.id),
  });

  if (!session && now.getTime() > new Date(assessment.endTime).getTime()) {
    throw new HttpError(400, 'ASSESSMENT_EXPIRED', 'Assessment window has already concluded.');
  }

  if (session) {
    if (session.status !== 'IN_PROGRESS') {
      throw new HttpError(
        400,
        'SESSION_FINALIZED',
        `This assessment has already been finalized (${session.status}).`
      );
    }
  } else {
    session = await AssessmentSession.create({
      assessmentId: assessment._id,
      userId: new Types.ObjectId(authUser.id),
      status: 'IN_PROGRESS',
      startedAt: now,
      strikes: 0,
      bonusStrikes: 0,
      extraMinutes: 0,
      resumeCount: 0,
      codeSubmissions: new Map(),
      violationLogs: [],
    });
  }

  const deadline = computeSessionDeadline(assessment, session);
  if (now.getTime() > new Date(assessment.endTime).getTime() && now.getTime() > deadline.getTime()) {
    throw new HttpError(400, 'ASSESSMENT_EXPIRED', 'Assessment window has already concluded.');
  }

  const baseMaxViolations = assessment.maxViolations ?? DEFAULT_MAX_VIOLATIONS;
  const maxViolations = computeEffectiveMaxViolations(baseMaxViolations, session.bonusStrikes);

  res.status(200).json({
    data: {
      session: {
        id: session._id.toString(),
        assessmentId: assessment._id.toString(),
        status: session.status,
        strikes: session.strikes,
        bonusStrikes: session.bonusStrikes ?? 0,
        extraMinutes: session.extraMinutes ?? 0,
        resumeCount: session.resumeCount ?? 0,
        startedAt: session.startedAt,
        codeSubmissions: session.codeSubmissions,
        violationLogs: session.violationLogs,
      },
      deadline: deadline.toISOString(),
      durationMinutes: assessment.durationMinutes,
      maxViolations,
      baseMaxViolations,
      problems: assessment.problems,
    },
  });
}

/** Candidate: Record a strike (e.g. fullscreen exit, tab switch) */
export async function recordStrike(req: Request, res: Response): Promise<void> {
  const authUser = getAuthUser(req);
  const assessmentId = parseObjectId(req.params.id, 'id');
  const body = req.body;

  const type = typeof body?.type === 'string' ? body.type : 'FOCUS_LOSS';
  const reason = typeof body?.reason === 'string' ? body.reason : 'Candidate switched tab or left fullscreen.';

  const [session, baseMaxViolations] = await Promise.all([
    AssessmentSession.findOne({
      assessmentId,
      userId: new Types.ObjectId(authUser.id),
    }),
    resolveAssessmentBaseMaxViolations(assessmentId),
  ]);

  if (!session) {
    throw new HttpError(404, 'NOT_FOUND', 'Active assessment session not found.');
  }

  const maxViolations = computeEffectiveMaxViolations(baseMaxViolations, session.bonusStrikes);

  if (session.status !== 'IN_PROGRESS') {
    res.status(200).json({
      data: {
        strikes: session.strikes,
        maxViolations,
        status: session.status,
        autoSubmitted: true,
      },
    });
    return;
  }

  session.violationLogs.push({
    timestamp: new Date(),
    type,
    reason,
    confidence: 100,
  });

  const autoSubmitted = applyViolationStrike(session, maxViolations);

  await session.save();

  res.status(200).json({
    data: {
      strikes: session.strikes,
      maxViolations,
      status: session.status,
      autoSubmitted,
      violationLogs: session.violationLogs,
    },
  });
}

/**
 * Fallback auto-submit compatible with navigator.sendBeacon.
 * Supports text/plain or JSON bodies, with or without Bearer headers.
 */
export async function autoSubmit(req: Request, res: Response): Promise<void> {
  const assessmentId = parseObjectId(req.params.id, 'id');

  let parsedBody: Record<string, unknown> = {};
  if (typeof req.body === 'string') {
    try {
      parsedBody = JSON.parse(req.body);
    } catch {
      parsedBody = {};
    }
  } else if (isRecord(req.body)) {
    parsedBody = req.body;
  }

  const reqAuth = (req as AuthenticatedRequest).authUser;
  let userIdStr = reqAuth?.id;

  if (!userIdStr && typeof parsedBody.userId === 'string' && Types.ObjectId.isValid(parsedBody.userId)) {
    userIdStr = parsedBody.userId;
  }

  let session: AssessmentSessionDocument | null = null;

  if (typeof parsedBody.sessionId === 'string' && Types.ObjectId.isValid(parsedBody.sessionId)) {
    session = await AssessmentSession.findById(parsedBody.sessionId);
  } else if (userIdStr) {
    session = await AssessmentSession.findOne({
      assessmentId,
      userId: new Types.ObjectId(userIdStr),
    });
  }

  if (!session) {
    res.status(200).json({ ok: false, message: 'Session not located' });
    return;
  }

  if (session.status === 'IN_PROGRESS') {
    const statusVal =
      parsedBody.status === 'AUTO_SUBMITTED_VIOLATION'
        ? 'AUTO_SUBMITTED_VIOLATION'
        : 'AUTO_SUBMITTED_PAGE_RELOAD';

    session.status = statusVal;
    session.submittedAt = new Date();

    const reason = typeof parsedBody.reason === 'string'
      ? parsedBody.reason
      : 'Candidate reloaded page, navigated away, or closed window.';

    session.violationLogs.push({
      timestamp: new Date(),
      type: 'PAGE_RELOAD_OR_CLOSE',
      reason,
      confidence: 100,
    });

    if (isRecord(parsedBody.codeSubmissions)) {
      for (const [probId, subData] of Object.entries(parsedBody.codeSubmissions)) {
        if (isRecord(subData) && typeof subData.code === 'string') {
          session.codeSubmissions.set(probId, {
            code: subData.code,
            language: typeof subData.language === 'string' ? subData.language : 'python',
            submittedAt: new Date(),
          });
        }
      }
    }

    await session.save();
  }

  res.status(200).json({ ok: true, status: session.status });
}

/** Candidate: Manual submit of assessment */
export async function submitAssessment(req: Request, res: Response): Promise<void> {
  const authUser = getAuthUser(req);
  const assessmentId = parseObjectId(req.params.id, 'id');
  const body = req.body;

  const session = await AssessmentSession.findOne({
    assessmentId,
    userId: new Types.ObjectId(authUser.id),
  });

  if (!session) {
    throw new HttpError(404, 'NOT_FOUND', 'Assessment session not found.');
  }

  if (session.status !== 'IN_PROGRESS') {
    throw new HttpError(400, 'SESSION_ALREADY_SUBMITTED', `Assessment is already finalized with status ${session.status}.`);
  }

  if (isRecord(body?.codeSubmissions)) {
    for (const [probId, subData] of Object.entries(body.codeSubmissions)) {
      if (isRecord(subData) && typeof subData.code === 'string') {
        session.codeSubmissions.set(probId, {
          code: subData.code,
          language: typeof subData.language === 'string' ? subData.language : 'python',
          submittedAt: new Date(),
          testCasesPassed: typeof subData.testCasesPassed === 'number' ? subData.testCasesPassed : 0,
          totalTestCases: typeof subData.totalTestCases === 'number' ? subData.totalTestCases : 0,
        });
      }
    }
  }

  session.status = 'SUBMITTED';
  session.submittedAt = new Date();

  // Calculate scores
  let totalPassed = 0;
  let totalCases = 0;
  for (const [, item] of session.codeSubmissions) {
    totalPassed += item.testCasesPassed || 0;
    totalCases += item.totalTestCases || 0;
  }
  session.testCasesPassed = totalPassed;
  session.totalTestCases = totalCases;
  session.score = totalCases > 0 ? Math.round((totalPassed / totalCases) * 100) : 100;

  await session.save();

  res.status(200).json({
    data: {
      id: session._id.toString(),
      status: session.status,
      score: session.score,
      testCasesPassed: session.testCasesPassed,
      totalTestCases: session.totalTestCases,
      submittedAt: session.submittedAt,
    },
  });
}

const ALLOWED_PROCTOR_EVENT_TYPES = new Set([
  'no_face_detected',
  'multiple_faces_detected',
  'multiple_people_detected',
  'electronic_device_present',
  'book_detected',
  'suspicious_gaze',
  'audio_detected',
  'camera_disabled',
]);

const CRITICAL_PROCTOR_TYPES = new Set([
  'electronic_device_present',
  'multiple_faces_detected',
  'multiple_people_detected',
  'camera_disabled',
]);

/** Candidate: Record client-side AI proctoring violation event (MediaPipe / COCO-SSD / Web Audio) */
export async function recordProctorEvent(req: Request, res: Response): Promise<void> {
  const authUser = getAuthUser(req);
  const assessmentId = parseObjectId(req.params.id, 'id');
  const body = req.body;

  if (!isRecord(body) || typeof body.type !== 'string') {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Proctor event type is required.');
  }

  const type = body.type.trim();
  if (!ALLOWED_PROCTOR_EVENT_TYPES.has(type)) {
    throw new HttpError(400, 'VALIDATION_ERROR', `Unsupported proctor event type "${type}".`);
  }

  const reason = readString(
    typeof body.reason === 'string' && body.reason.trim().length > 0
      ? body.reason
      : `Proctoring alert: ${type}`,
    'reason',
    { min: 1, max: 500 }
  );

  const rawConfidence = typeof body.confidence === 'number' ? body.confidence : 85;
  const confidence = Math.min(100, Math.max(0, Math.round(rawConfidence)));

  const rawSuspicion = typeof body.suspicionScore === 'number' ? body.suspicionScore : 75;
  const suspicionScore = Math.min(100, Math.max(0, Math.round(rawSuspicion)));

  const gazeDirection =
    typeof body.gazeDirection === 'string' &&
    ['center', 'left', 'right', 'up', 'down'].includes(body.gazeDirection)
      ? body.gazeDirection
      : 'center';
  const details = typeof body.details === 'string' ? body.details.trim().slice(0, 500) : '';

  const [session, baseMaxViolations] = await Promise.all([
    AssessmentSession.findOne({
      assessmentId,
      userId: new Types.ObjectId(authUser.id),
    }),
    resolveAssessmentBaseMaxViolations(assessmentId),
  ]);

  const maxViolations = computeEffectiveMaxViolations(baseMaxViolations, session?.bonusStrikes);

  if (!session || session.status !== 'IN_PROGRESS') {
    res.status(200).json({
      data: {
        flagged: false,
        type: 'clean',
        reason: 'Session completed or inactive',
        confidence: 100,
        suspicionScore: 0,
        gazeDirection: 'center',
        details: '',
        currentStrikes: session?.strikes ?? 0,
        maxViolations,
        sessionStatus: session?.status ?? 'INACTIVE',
      },
    });
    return;
  }

  const now = Date.now();
  const lastSameType = [...session.violationLogs]
    .reverse()
    .find((entry) => entry.type === type);

  // Deduplicate rapid bursts of the same violation type within 8 seconds
  if (!lastSameType || now - new Date(lastSameType.timestamp).getTime() >= 8000) {
    session.violationLogs.push({
      timestamp: new Date(now),
      type,
      reason,
      confidence,
    });

    // Escalate critical detections to a strike with a 15-second strike cooldown
    if (CRITICAL_PROCTOR_TYPES.has(type) || suspicionScore >= 85) {
      const lastStrikeLog = [...session.violationLogs]
        .slice(0, -1)
        .reverse()
        .find((entry) => CRITICAL_PROCTOR_TYPES.has(entry.type));

      const strikeCooldownElapsed =
        !lastStrikeLog || now - new Date(lastStrikeLog.timestamp).getTime() >= 15000;

      if (strikeCooldownElapsed) {
        applyViolationStrike(session, maxViolations, new Date(now));
      }
    }

    await session.save();
  }

  res.status(200).json({
    data: {
      flagged: true,
      type,
      reason,
      confidence,
      suspicionScore,
      gazeDirection,
      details,
      currentStrikes: session.strikes,
      maxViolations,
      sessionStatus: session.status,
    },
  });
}

/** Admin: Resume an auto-submitted or timed-out candidate assessment session */
export async function resumeAssessmentSession(req: Request, res: Response): Promise<void> {
  const authUser = getAuthUser(req);
  const assessmentId = parseObjectId(req.params.id, 'id');
  const sessionId = parseObjectId(req.params.sessionId, 'sessionId');
  const body = isRecord(req.body) ? req.body : {};

  const strikeActionRaw = typeof body.strikeAction === 'string' ? body.strikeAction.trim() : 'reset';
  if (!['reset', 'final_chance', 'grant_bonus'].includes(strikeActionRaw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'strikeAction must be one of: reset, final_chance, grant_bonus.'
    );
  }
  const strikeAction = strikeActionRaw as 'reset' | 'final_chance' | 'grant_bonus';

  const bonusStrikes =
    strikeAction === 'grant_bonus'
      ? body.bonusStrikes !== undefined
        ? readInteger(body.bonusStrikes, 'bonusStrikes', 1, 20)
        : 1
      : 0;

  const extraMinutes =
    body.extraMinutes !== undefined
      ? readInteger(body.extraMinutes, 'extraMinutes', 0, 180)
      : 0;

  const reason =
    typeof body.reason === 'string' && body.reason.trim().length > 0
      ? body.reason.trim().slice(0, 300)
      : 'Candidate session resumed by administrator.';

  const assessment = await Assessment.findById(assessmentId).lean();
  if (!assessment) {
    throw new HttpError(404, 'NOT_FOUND', 'Assessment not found.');
  }

  if (assessment.createdBy.toString() !== authUser.id && authUser.role !== 'superadmin') {
    throw new HttpError(
      403,
      'FORBIDDEN',
      'Only the assessment owner or a superadmin can resume candidate sessions.'
    );
  }

  const session = await AssessmentSession.findOne({
    _id: sessionId,
    assessmentId: assessment._id,
  });

  if (!session) {
    throw new HttpError(404, 'NOT_FOUND', 'Candidate assessment session not found.');
  }

  if (!RESUMABLE_SESSION_STATUSES.has(session.status)) {
    throw new HttpError(
      400,
      'SESSION_NOT_RESUMABLE',
      `Sessions with status "${session.status}" cannot be resumed.`
    );
  }

  const now = new Date();
  const currentDeadline = computeSessionDeadline(assessment, session);
  if (currentDeadline.getTime() <= now.getTime() && extraMinutes <= 0) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Candidate deadline has already passed. Grant extraMinutes (> 0) to resume this session.'
    );
  }

  const baseMaxViolations = assessment.maxViolations ?? DEFAULT_MAX_VIOLATIONS;

  if (extraMinutes > 0) {
    const anchorMs = Math.max(now.getTime(), currentDeadline.getTime());
    session.customDeadline = new Date(anchorMs + extraMinutes * 60_000);
    session.extraMinutes = (session.extraMinutes ?? 0) + extraMinutes;
  }

  if (strikeAction === 'reset') {
    session.strikes = 0;
  } else if (strikeAction === 'final_chance') {
    const currentEffective = computeEffectiveMaxViolations(baseMaxViolations, session.bonusStrikes);
    if (currentEffective > 0) {
      session.strikes = Math.max(0, currentEffective - 1);
    }
  } else if (baseMaxViolations > 0) {
    session.bonusStrikes = (session.bonusStrikes ?? 0) + bonusStrikes;
  }

  const prevStatus = session.status;
  session.status = 'IN_PROGRESS';
  session.submittedAt = undefined;
  session.resumeCount = (session.resumeCount ?? 0) + 1;
  session.lastResumedAt = now;
  session.resumedBy = new Types.ObjectId(authUser.id);

  session.violationLogs.push({
    timestamp: now,
    type: 'ADMIN_RESUME',
    reason: `${reason} (from ${prevStatus}; mode=${strikeAction}${
      strikeAction === 'grant_bonus' ? `:+${bonusStrikes}` : ''
    }${extraMinutes > 0 ? `; +${extraMinutes}m` : ''})`,
    confidence: 100,
  });

  await session.save();

  const effectiveMaxViolations = computeEffectiveMaxViolations(
    baseMaxViolations,
    session.bonusStrikes
  );
  const nextDeadline = computeSessionDeadline(assessment, session);

  res.status(200).json({
    data: {
      id: session._id.toString(),
      status: session.status,
      strikes: session.strikes,
      bonusStrikes: session.bonusStrikes ?? 0,
      extraMinutes: session.extraMinutes ?? 0,
      effectiveMaxViolations,
      resumeCount: session.resumeCount,
      lastResumedAt: session.lastResumedAt,
      deadline: nextDeadline.toISOString(),
    },
  });
}

/** Admin: Get full report of all candidate sessions for an assessment */
export async function getAssessmentReport(req: Request, res: Response): Promise<void> {
  const assessmentId = parseObjectId(req.params.id, 'id');

  const assessment = await Assessment.findById(assessmentId)
    .populate('problems', 'title difficulty')
    .lean();

  if (!assessment) {
    throw new HttpError(404, 'NOT_FOUND', 'Assessment not found.');
  }

  const baseMaxViolations = assessment.maxViolations ?? DEFAULT_MAX_VIOLATIONS;

  const sessions = await AssessmentSession.find({ assessmentId: assessment._id })
    .populate('userId', 'name email')
    .sort({ startedAt: -1 })
    .lean();

  const formattedSessions = sessions.map((s) => {
    const userDoc = s.userId as unknown as { name?: string; email?: string } | null;
    const bonusStrikes = s.bonusStrikes ?? 0;
    const effectiveMaxViolations = computeEffectiveMaxViolations(baseMaxViolations, bonusStrikes);
    return {
      id: s._id.toString(),
      candidateName: userDoc?.name || 'Anonymous',
      candidateEmail: userDoc?.email || 'N/A',
      status: s.status,
      score: s.score,
      testCasesPassed: s.testCasesPassed,
      totalTestCases: s.totalTestCases,
      strikes: s.strikes,
      bonusStrikes,
      extraMinutes: s.extraMinutes ?? 0,
      resumeCount: s.resumeCount ?? 0,
      lastResumedAt: s.lastResumedAt,
      effectiveMaxViolations,
      canResume: RESUMABLE_SESSION_STATUSES.has(s.status),
      violationsCount: s.violationLogs?.length || 0,
      violationLogs: s.violationLogs || [],
      startedAt: s.startedAt,
      submittedAt: s.submittedAt,
    };
  });

  res.status(200).json({
    data: {
      assessment: {
        id: assessment._id.toString(),
        title: assessment.title,
        code: assessment.code,
        startTime: assessment.startTime,
        endTime: assessment.endTime,
        durationMinutes: assessment.durationMinutes,
        maxViolations: baseMaxViolations,
        problems: assessment.problems,
      },
      sessions: formattedSessions,
    },
  });
}

/** Admin: Download CSV report of assessment candidates and proctor logs */
export async function exportAssessmentReport(req: Request, res: Response): Promise<void> {
  const assessmentId = parseObjectId(req.params.id, 'id');

  const assessment = await Assessment.findById(assessmentId).lean();
  if (!assessment) {
    throw new HttpError(404, 'NOT_FOUND', 'Assessment not found.');
  }

  const baseMaxViolations = assessment.maxViolations ?? DEFAULT_MAX_VIOLATIONS;

  const sessions = await AssessmentSession.find({ assessmentId: assessment._id })
    .populate('userId', 'name email')
    .sort({ startedAt: -1 })
    .lean();

  // Construct CSV content
  const headers = [
    'Candidate Name',
    'Candidate Email',
    'Status',
    'Score',
    'Test Cases Passed',
    'Total Test Cases',
    'Strikes Limit',
    'Bonus Strikes',
    'Extra Minutes',
    'Resume Count',
    'Total Violations Logged',
    'Violation Types Breakdown',
    'Started At',
    'Submitted At',
  ];

  const escapeCsv = (val: string | number | undefined | null) => {
    if (val === undefined || val === null) return '""';
    const str = String(val).replace(/"/g, '""');
    return `"${str}"`;
  };

  const rows: string[] = [headers.join(',')];

  for (const s of sessions) {
    const userDoc = s.userId as unknown as { name?: string; email?: string } | null;
    const bonusStrikes = s.bonusStrikes ?? 0;
    const effectiveMax = computeEffectiveMaxViolations(baseMaxViolations, bonusStrikes);
    const strikeDisplay =
      effectiveMax === 0 ? `${s.strikes}/Unlimited` : `${s.strikes}/${effectiveMax}`;
    const violationTypes = (s.violationLogs || [])
      .map((v) => `${v.type} (${v.reason})`)
      .join('; ');

    rows.push(
      [
        escapeCsv(userDoc?.name || 'Anonymous'),
        escapeCsv(userDoc?.email || 'N/A'),
        escapeCsv(s.status),
        escapeCsv(s.score),
        escapeCsv(s.testCasesPassed),
        escapeCsv(s.totalTestCases),
        escapeCsv(strikeDisplay),
        escapeCsv(bonusStrikes),
        escapeCsv(s.extraMinutes ?? 0),
        escapeCsv(s.resumeCount ?? 0),
        escapeCsv(s.violationLogs?.length || 0),
        escapeCsv(violationTypes || 'None (Clean)'),
        escapeCsv(s.startedAt ? new Date(s.startedAt).toISOString() : ''),
        escapeCsv(s.submittedAt ? new Date(s.submittedAt).toISOString() : ''),
      ].join(',')
    );
  }

  const csvString = rows.join('\r\n');

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="assessment-${assessment.code}-report.csv"`
  );
  res.status(200).send(csvString);
}
