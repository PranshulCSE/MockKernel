import { Types } from 'mongoose';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Assessment } from '../src/models/Assessment.js';
import { AssessmentSession } from '../src/models/AssessmentSession.js';
import { User } from '../src/models/User.js';
import { createTestApp, makeToken, mockMongooseQuery, setupTestEnv } from './helpers.js';

describe('AI-Proctored Assessment System Endpoints', () => {
  const adminId = new Types.ObjectId();
  const studentId = new Types.ObjectId();
  let adminToken: string;
  let studentToken: string;

  beforeEach(() => {
    setupTestEnv();
    adminToken = makeToken(adminId.toString(), 'admin');
    studentToken = makeToken(studentId.toString(), 'user');

    vi.spyOn(User, 'findById').mockImplementation(((id: unknown) => {
      const idStr = String(id);
      if (idStr === adminId.toString()) {
        return mockMongooseQuery({
          _id: adminId,
          name: 'Admin User',
          email: 'admin@example.com',
          role: 'admin',
        }) as never;
      }
      return mockMongooseQuery({
        _id: studentId,
        name: 'Jane Candidate',
        email: 'candidate@example.com',
        role: 'user',
      }) as never;
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('admin creates an assessment with custom access code and duration', async () => {
    const app = createTestApp();
    const assessmentId = new Types.ObjectId();

    vi.spyOn(Assessment, 'findOne').mockReturnValue({
      lean: vi.fn().mockResolvedValue(null),
    } as never);

    const createSpy = vi.spyOn(Assessment, 'create').mockImplementation(async (doc: unknown) => {
      const input = doc as Record<string, unknown>;
      return {
        _id: assessmentId,
        id: assessmentId.toString(),
        ...input,
      } as never;
    });

    const res = await request(app)
      .post('/api/admin/assessments')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'Algorithms Final Assessment',
        description: 'Proctored test on graphs and dynamic programming.',
        code: 'MOCK-7X9A',
        durationMinutes: 60,
        startTime: new Date().toISOString(),
        endTime: new Date(Date.now() + 86400000).toISOString(),
        problemIds: [],
        allowCustomProblems: false,
      });

    expect(res.status).toBe(201);
    expect(res.body.data.code).toBe('MOCK-7X9A');
    expect(res.body.data.durationMinutes).toBe(60);
    expect(createSpy).toHaveBeenCalled();
  });

  it('candidate joins assessment by code and retrieves instruction payload', async () => {
    const app = createTestApp();
    const assessmentId = new Types.ObjectId();

    const mockAssessment = {
      _id: assessmentId,
      title: 'Operating Systems Proctored Midterm',
      description: 'Strict proctoring enforced.',
      code: 'MOCK-OS1',
      startTime: new Date(Date.now() - 10000), // currently OPEN
      endTime: new Date(Date.now() + 3600000),
      durationMinutes: 45,
      problems: [
        {
          _id: new Types.ObjectId(),
          title: 'LRU Cache Design',
          statement: 'Implement an LRU Cache',
          difficulty: 'Medium',
          constraints: '1 <= capacity <= 3000',
        },
      ],
    };

    vi.spyOn(Assessment, 'findOne').mockReturnValue({
      populate: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue(mockAssessment),
      }),
    } as never);

    vi.spyOn(AssessmentSession, 'findOne').mockReturnValue({
      lean: vi.fn().mockResolvedValue(null),
    } as never);

    const res = await request(app)
      .get('/api/assessments/join/MOCK-OS1')
      .set('Authorization', `Bearer ${studentToken}`);

    expect(res.status).toBe(200);
    expect(res.body.data.title).toBe('Operating Systems Proctored Midterm');
    expect(res.body.data.windowState).toBe('OPEN');
    expect(res.body.data.problemCount).toBe(1);
  });

  it('candidate starts session and receives server deadline', async () => {
    const app = createTestApp();
    const assessmentId = new Types.ObjectId();
    const sessionId = new Types.ObjectId();

    const mockAssessment = {
      _id: assessmentId,
      durationMinutes: 30,
      startTime: new Date(Date.now() - 5000),
      endTime: new Date(Date.now() + 7200000),
      problems: [],
    };

    vi.spyOn(Assessment, 'findById').mockReturnValue({
      populate: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue(mockAssessment),
      }),
    } as never);

    vi.spyOn(AssessmentSession, 'findOne').mockResolvedValue(null);

    vi.spyOn(AssessmentSession, 'create').mockImplementation(async (doc: unknown) => {
      const input = doc as Record<string, unknown>;
      return {
        _id: sessionId,
        id: sessionId.toString(),
        ...input,
        save: vi.fn(),
      } as never;
    });

    const res = await request(app)
      .post(`/api/assessments/${assessmentId.toString()}/start`)
      .set('Authorization', `Bearer ${studentToken}`);

    expect(res.status).toBe(200);
    expect(res.body.data.session.status).toBe('IN_PROGRESS');
    expect(res.body.data.durationMinutes).toBe(30);
    expect(typeof res.body.data.deadline).toBe('string');
  });

  it('records strikes and auto-submits on the 3rd strike with AUTO_SUBMITTED_VIOLATION', async () => {
    const app = createTestApp();
    const assessmentId = new Types.ObjectId();

    const mockSession = {
      _id: new Types.ObjectId(),
      assessmentId,
      userId: studentId,
      status: 'IN_PROGRESS',
      strikes: 2, // 2 strikes currently
      violationLogs: [] as any[],
      save: vi.fn().mockResolvedValue(true),
    };

    vi.spyOn(AssessmentSession, 'findOne').mockResolvedValue(mockSession as never);
    vi.spyOn(Assessment, 'findById').mockReturnValue(
      mockMongooseQuery({ _id: assessmentId, maxViolations: 3 }) as never
    );

    const res = await request(app)
      .post(`/api/assessments/${assessmentId.toString()}/strike`)
      .set('Authorization', `Bearer ${studentToken}`)
      .send({
        type: 'TAB_SWITCH',
        reason: 'Candidate left fullscreen.',
      });

    expect(res.status).toBe(200);
    expect(res.body.data.strikes).toBe(3);
    expect(res.body.data.status).toBe('AUTO_SUBMITTED_VIOLATION');
    expect(res.body.data.autoSubmitted).toBe(true);
    expect(mockSession.save).toHaveBeenCalled();
  });

  it('supports beacon fallback auto-submit on page reload / tab close', async () => {
    const app = createTestApp();
    const assessmentId = new Types.ObjectId();
    const sessionId = new Types.ObjectId();

    const mockSession = {
      _id: sessionId,
      assessmentId,
      userId: studentId,
      status: 'IN_PROGRESS',
      violationLogs: [] as any[],
      codeSubmissions: new Map(),
      save: vi.fn().mockResolvedValue(true),
    };

    vi.spyOn(AssessmentSession, 'findById').mockResolvedValue(mockSession as never);

    const res = await request(app)
      .post(`/api/assessments/${assessmentId.toString()}/auto-submit`)
      .send({
        sessionId: sessionId.toString(),
        userId: studentId.toString(),
        reason: 'Candidate navigated away or closed browser tab.',
        status: 'AUTO_SUBMITTED_PAGE_RELOAD',
      });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(mockSession.status).toBe('AUTO_SUBMITTED_PAGE_RELOAD');
    expect(mockSession.save).toHaveBeenCalled();
  });

  it('candidate manually submits solutions and computes total score', async () => {
    const app = createTestApp();
    const assessmentId = new Types.ObjectId();
    const problemId = new Types.ObjectId().toString();

    const mockSession = {
      _id: new Types.ObjectId(),
      assessmentId,
      userId: studentId,
      status: 'IN_PROGRESS',
      codeSubmissions: new Map(),
      save: vi.fn().mockResolvedValue(true),
    };

    vi.spyOn(AssessmentSession, 'findOne').mockResolvedValue(mockSession as never);
    vi.spyOn(Assessment, 'findById').mockReturnValue(
      mockMongooseQuery({ _id: assessmentId, maxViolations: 3 }) as never
    );

    const res = await request(app)
      .post(`/api/assessments/${assessmentId.toString()}/submit`)
      .set('Authorization', `Bearer ${studentToken}`)
      .send({
        codeSubmissions: {
          [problemId]: {
            code: 'def solution(): return True',
            language: 'python',
            testCasesPassed: 5,
            totalTestCases: 5,
          },
        },
      });

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('SUBMITTED');
    expect(res.body.data.testCasesPassed).toBe(5);
    expect(res.body.data.totalTestCases).toBe(5);
    expect(res.body.data.score).toBe(100);
  });

  it('admin downloads CSV report with candidate metrics and proctor logs', async () => {
    const app = createTestApp();
    const assessmentId = new Types.ObjectId();
    const candidateUserId = new Types.ObjectId();

    const mockAssessment = {
      _id: assessmentId,
      title: 'Web Engineering Midterm',
      code: 'MOCK-WEB1',
    };

    const mockSessions = [
      {
        _id: new Types.ObjectId(),
        userId: {
          _id: candidateUserId,
          name: 'Jane Doe',
          email: 'jane@example.com',
        },
        status: 'SUBMITTED',
        score: 90,
        testCasesPassed: 9,
        totalTestCases: 10,
        strikes: 0,
        violationLogs: [],
        startedAt: new Date(),
        submittedAt: new Date(),
      },
    ];

    vi.spyOn(Assessment, 'findById').mockReturnValue({
      lean: vi.fn().mockResolvedValue(mockAssessment),
    } as never);

    vi.spyOn(AssessmentSession, 'find').mockReturnValue({
      populate: vi.fn().mockReturnValue({
        sort: vi.fn().mockReturnValue({
          lean: vi.fn().mockResolvedValue(mockSessions),
        }),
      }),
    } as never);

    const res = await request(app)
      .get(`/api/admin/assessments/${assessmentId.toString()}/export`)
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.text).toContain('Candidate Name,Candidate Email,Status,Score');
    expect(res.text).toContain('"Jane Doe","jane@example.com","SUBMITTED"');
  });

  it('logs client-side proctor events (MediaPipe/COCO-SSD/Audio) and escalates critical violations', async () => {
    const app = createTestApp();
    const assessmentId = new Types.ObjectId();

    const mockSession = {
      _id: new Types.ObjectId(),
      assessmentId,
      userId: studentId,
      status: 'IN_PROGRESS',
      strikes: 2,
      violationLogs: [] as Array<{ timestamp: Date; type: string; reason: string; confidence: number }>,
      save: vi.fn().mockResolvedValue(true),
    };

    vi.spyOn(AssessmentSession, 'findOne').mockResolvedValue(mockSession as never);
    vi.spyOn(Assessment, 'findById').mockReturnValue(
      mockMongooseQuery({ _id: assessmentId, maxViolations: 3 }) as never
    );

    // 1. Audio warning logs violation without immediately burning a strike
    const audioRes = await request(app)
      .post(`/api/assessments/${assessmentId.toString()}/proctor-event`)
      .set('Authorization', `Bearer ${studentToken}`)
      .send({
        type: 'audio_detected',
        reason: 'Voice or whispering detected (level 32%)',
        confidence: 82,
        suspicionScore: 68,
      });

    expect(audioRes.status).toBe(200);
    expect(audioRes.body.data.flagged).toBe(true);
    expect(audioRes.body.data.currentStrikes).toBe(2);
    expect(audioRes.body.data.sessionStatus).toBe('IN_PROGRESS');
    expect(mockSession.violationLogs).toHaveLength(1);

    // 2. Critical electronic device detection increments strike -> 3 -> auto-submit
    const phoneRes = await request(app)
      .post(`/api/assessments/${assessmentId.toString()}/proctor-event`)
      .set('Authorization', `Bearer ${studentToken}`)
      .send({
        type: 'electronic_device_present',
        reason: 'Cell phone detected in camera frame (91% confidence)',
        confidence: 91,
        suspicionScore: 91,
      });

    expect(phoneRes.status).toBe(200);
    expect(phoneRes.body.data.currentStrikes).toBe(3);
    expect(phoneRes.body.data.sessionStatus).toBe('AUTO_SUBMITTED_VIOLATION');
    expect(mockSession.violationLogs).toHaveLength(2);
  });

  it('rejects unsupported client-side proctor event types', async () => {
    const app = createTestApp();
    const assessmentId = new Types.ObjectId();

    const badRes = await request(app)
      .post(`/api/assessments/${assessmentId.toString()}/proctor-event`)
      .set('Authorization', `Bearer ${studentToken}`)
      .send({
        type: 'unknown_event',
        reason: 'Invalid',
      });

    expect(badRes.status).toBe(400);
    expect(badRes.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('respects custom admin-configured maxViolations including warning-only mode (0)', async () => {
    const app = createTestApp();
    const assessmentId = new Types.ObjectId();

    const createSpy = vi.spyOn(Assessment, 'create').mockImplementation(async (doc: unknown) => {
      const input = doc as Record<string, unknown>;
      return {
        _id: assessmentId,
        id: assessmentId.toString(),
        ...input,
      } as never;
    });
    vi.spyOn(Assessment, 'findOne').mockReturnValue({
      lean: vi.fn().mockResolvedValue(null),
    } as never);

    const createRes = await request(app)
      .post('/api/admin/assessments')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'Custom Limit Assessment',
        code: 'MOCK-5STR',
        durationMinutes: 45,
        maxViolations: 5,
        startTime: new Date().toISOString(),
        endTime: new Date(Date.now() + 86400000).toISOString(),
      });

    expect(createRes.status).toBe(201);
    expect(createRes.body.data.maxViolations).toBe(5);
    expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({ maxViolations: 5 }));

    const mockSession = {
      _id: new Types.ObjectId(),
      assessmentId,
      userId: studentId,
      status: 'IN_PROGRESS',
      strikes: 2,
      bonusStrikes: 0,
      violationLogs: [] as Array<{ timestamp: Date; type: string; reason: string; confidence: number }>,
      save: vi.fn().mockResolvedValue(true),
    };

    vi.spyOn(AssessmentSession, 'findOne').mockResolvedValue(mockSession as never);
    vi.spyOn(Assessment, 'findById').mockReturnValue(
      mockMongooseQuery({ _id: assessmentId, maxViolations: 5 }) as never
    );

    const strike3 = await request(app)
      .post(`/api/assessments/${assessmentId.toString()}/strike`)
      .set('Authorization', `Bearer ${studentToken}`)
      .send({ type: 'TAB_SWITCH', reason: 'Switched tab' });

    expect(strike3.status).toBe(200);
    expect(strike3.body.data.strikes).toBe(3);
    expect(strike3.body.data.maxViolations).toBe(5);
    expect(strike3.body.data.status).toBe('IN_PROGRESS');
    expect(strike3.body.data.autoSubmitted).toBe(false);

    // Warning-only mode (maxViolations: 0) never auto-submits
    vi.spyOn(Assessment, 'findById').mockReturnValue(
      mockMongooseQuery({ _id: assessmentId, maxViolations: 0 }) as never
    );

    const warnStrike = await request(app)
      .post(`/api/assessments/${assessmentId.toString()}/strike`)
      .set('Authorization', `Bearer ${studentToken}`)
      .send({ type: 'FULLSCREEN_EXIT', reason: 'Esc pressed' });

    expect(warnStrike.status).toBe(200);
    expect(warnStrike.body.data.strikes).toBe(4);
    expect(warnStrike.body.data.maxViolations).toBe(0);
    expect(warnStrike.body.data.status).toBe('IN_PROGRESS');
    expect(warnStrike.body.data.autoSubmitted).toBe(false);
  });

  it('allows admin to resume disqualified sessions across reset, final_chance, and grant_bonus modes', async () => {
    const app = createTestApp();
    const assessmentId = new Types.ObjectId();
    const sessionId = new Types.ObjectId();

    const mockAssessment = {
      _id: assessmentId,
      createdBy: adminId,
      durationMinutes: 60,
      maxViolations: 3,
      startTime: new Date(Date.now() - 600_000),
      endTime: new Date(Date.now() + 3_600_000),
    };

    vi.spyOn(Assessment, 'findById').mockReturnValue({
      lean: vi.fn().mockResolvedValue(mockAssessment),
    } as never);

    // 1. Reset strikes to 0 + add 10 extra minutes
    const sessionReset = {
      _id: sessionId,
      assessmentId,
      userId: studentId,
      status: 'AUTO_SUBMITTED_VIOLATION',
      strikes: 3,
      bonusStrikes: 0,
      extraMinutes: 0,
      resumeCount: 0,
      startedAt: new Date(Date.now() - 600_000),
      submittedAt: new Date(),
      violationLogs: [
        { timestamp: new Date(), type: 'TAB_SWITCH', reason: 'Focus lost', confidence: 100 },
      ],
      save: vi.fn().mockResolvedValue(true),
    };

    vi.spyOn(AssessmentSession, 'findOne').mockResolvedValue(sessionReset as never);

    const resetRes = await request(app)
      .post(`/api/admin/assessments/${assessmentId.toString()}/sessions/${sessionId.toString()}/resume`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        strikeAction: 'reset',
        extraMinutes: 10,
        reason: 'New student pressed Esc by accident',
      });

    expect(resetRes.status).toBe(200);
    expect(resetRes.body.data.status).toBe('IN_PROGRESS');
    expect(resetRes.body.data.strikes).toBe(0);
    expect(resetRes.body.data.extraMinutes).toBe(10);
    expect(resetRes.body.data.resumeCount).toBe(1);
    expect(sessionReset.violationLogs).toHaveLength(2);
    expect(sessionReset.violationLogs[1]?.type).toBe('ADMIN_RESUME');

    // 2. Final chance mode sets strikes = maxViolations - 1
    const sessionFinalChance = {
      ...sessionReset,
      status: 'AUTO_SUBMITTED_PAGE_RELOAD',
      strikes: 3,
      bonusStrikes: 0,
      violationLogs: [...sessionReset.violationLogs],
      save: vi.fn().mockResolvedValue(true),
    };
    vi.spyOn(AssessmentSession, 'findOne').mockResolvedValue(sessionFinalChance as never);

    const finalRes = await request(app)
      .post(`/api/admin/assessments/${assessmentId.toString()}/sessions/${sessionId.toString()}/resume`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ strikeAction: 'final_chance', extraMinutes: 5 });

    expect(finalRes.status).toBe(200);
    expect(finalRes.body.data.strikes).toBe(2);
    expect(finalRes.body.data.effectiveMaxViolations).toBe(3);

    // 3. Grant bonus mode keeps existing strikes and increases effectiveMaxViolations
    const sessionBonus = {
      ...sessionReset,
      status: 'AUTO_SUBMITTED_VIOLATION',
      strikes: 3,
      bonusStrikes: 0,
      violationLogs: [...sessionReset.violationLogs],
      save: vi.fn().mockResolvedValue(true),
    };
    vi.spyOn(AssessmentSession, 'findOne').mockResolvedValue(sessionBonus as never);

    const bonusRes = await request(app)
      .post(`/api/admin/assessments/${assessmentId.toString()}/sessions/${sessionId.toString()}/resume`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ strikeAction: 'grant_bonus', bonusStrikes: 2, extraMinutes: 0 });

    expect(bonusRes.status).toBe(200);
    expect(bonusRes.body.data.strikes).toBe(3);
    expect(bonusRes.body.data.bonusStrikes).toBe(2);
    expect(bonusRes.body.data.effectiveMaxViolations).toBe(5);
  });

  it('rejects resuming manually submitted sessions or unauthorized admin overrides', async () => {
    const app = createTestApp();
    const assessmentId = new Types.ObjectId();
    const sessionId = new Types.ObjectId();
    const otherAdminId = new Types.ObjectId();

    vi.spyOn(Assessment, 'findById').mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        _id: assessmentId,
        createdBy: otherAdminId,
        durationMinutes: 60,
        maxViolations: 3,
        endTime: new Date(Date.now() + 3_600_000),
      }),
    } as never);

    const forbiddenRes = await request(app)
      .post(`/api/admin/assessments/${assessmentId.toString()}/sessions/${sessionId.toString()}/resume`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ strikeAction: 'reset' });

    expect(forbiddenRes.status).toBe(403);

    vi.spyOn(Assessment, 'findById').mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        _id: assessmentId,
        createdBy: adminId,
        durationMinutes: 60,
        maxViolations: 3,
        endTime: new Date(Date.now() + 3_600_000),
      }),
    } as never);

    vi.spyOn(AssessmentSession, 'findOne').mockResolvedValue({
      _id: sessionId,
      assessmentId,
      status: 'SUBMITTED',
      startedAt: new Date(),
    } as never);

    const badStatusRes = await request(app)
      .post(`/api/admin/assessments/${assessmentId.toString()}/sessions/${sessionId.toString()}/resume`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ strikeAction: 'reset' });

    expect(badStatusRes.status).toBe(400);
    expect(badStatusRes.body.error.code).toBe('SESSION_NOT_RESUMABLE');
  });
});
