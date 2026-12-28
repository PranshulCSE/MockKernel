import { client } from './client'
import { useAuthStore } from '../store/authStore'

const BASE_URL =
  (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/+$/, '') || 'http://localhost:3000'

export interface AssessmentProblem {
  _id: string
  title: string
  statement: string
  difficulty: 'Easy' | 'Medium' | 'Hard'
  constraints: string
  starterCode?: Record<string, string>
  supportedLanguages: string[]
}

export interface AssessmentSummary {
  id: string
  title: string
  description?: string
  code: string
  durationMinutes: number
  maxViolations?: number
  effectiveMaxViolations?: number
  startTime: string
  endTime: string
  windowState: 'UPCOMING' | 'OPEN' | 'EXPIRED'
  canResumeActiveSession?: boolean
  problemCount: number
  problems: AssessmentProblem[]
  existingSession: {
    id: string
    status: string
    strikes: number
    bonusStrikes?: number
    extraMinutes?: number
    resumeCount?: number
    effectiveMaxViolations?: number
    deadline?: string
    startedAt: string
    submittedAt?: string
    codeSubmissions?: Record<string, unknown>
  } | null
}

export interface AssessmentSessionState {
  id: string
  assessmentId: string
  status:
    | 'IN_PROGRESS'
    | 'SUBMITTED'
    | 'AUTO_SUBMITTED_VIOLATION'
    | 'AUTO_SUBMITTED_PAGE_RELOAD'
    | 'TIMED_OUT'
  strikes: number
  bonusStrikes?: number
  extraMinutes?: number
  resumeCount?: number
  startedAt: string
  submittedAt?: string
  score?: number
  testCasesPassed?: number
  totalTestCases?: number
  codeSubmissions?: Record<string, { code: string; language: string; submittedAt?: string }>
  violationLogs?: Array<{
    timestamp: string
    type: string
    reason: string
    confidence: number
  }>
}

export interface ProctorAnalysisResult {
  flagged: boolean
  type: string
  reason: string
  confidence: number
  suspicionScore: number
  gazeDirection: string
  details: string
  currentStrikes?: number
  maxViolations?: number
  sessionStatus?: string
}

export interface AdminAssessmentItem {
  id: string
  _id: string
  title: string
  code: string
  description?: string
  durationMinutes: number
  maxViolations?: number
  startTime: string
  endTime: string
  status: 'DRAFT' | 'ACTIVE' | 'COMPLETED'
  candidateCount: number
  createdAt: string
}

export interface CandidateReportItem {
  id: string
  candidateName: string
  candidateEmail: string
  status: string
  score: number
  testCasesPassed: number
  totalTestCases: number
  strikes: number
  bonusStrikes?: number
  extraMinutes?: number
  resumeCount?: number
  lastResumedAt?: string
  effectiveMaxViolations?: number
  canResume?: boolean
  violationsCount: number
  violationLogs: Array<{
    timestamp: string
    type: string
    reason: string
    confidence: number
  }>
  startedAt: string
  submittedAt?: string
}

export interface AssessmentReportData {
  assessment: {
    id: string
    title: string
    code: string
    startTime: string
    endTime: string
    durationMinutes: number
    maxViolations?: number
    problems: Array<{ _id: string; title: string; difficulty: string }>
  }
  sessions: CandidateReportItem[]
}

export interface ResumeSessionPayload {
  strikeAction: 'reset' | 'final_chance' | 'grant_bonus'
  bonusStrikes?: number
  extraMinutes?: number
  reason?: string
}

export interface ResumeSessionResponse {
  id: string
  status: string
  strikes: number
  bonusStrikes: number
  extraMinutes: number
  effectiveMaxViolations: number
  resumeCount: number
  lastResumedAt: string
  deadline: string
}

export interface AssessmentCodeSubmission {
  code: string
  language: string
  testCasesPassed?: number
  totalTestCases?: number
}

/** Extracts a backend error message without relying on `any`. */
export function getApiErrorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === 'object') {
    const candidate = err as {
      response?: { data?: { error?: { message?: string } } }
      message?: string
    }
    const message = candidate.response?.data?.error?.message ?? candidate.message
    if (typeof message === 'string' && message.length > 0) {
      return message
    }
  }
  return fallback
}

export interface CreateAssessmentPayload {
  title: string
  description?: string
  code?: string
  durationMinutes: number
  maxViolations?: number
  startTime: string
  endTime: string
  problemIds?: string[]
  allowCustomProblems?: boolean
  customProblems?: Array<{
    title: string
    statement: string
    difficulty: 'Easy' | 'Medium' | 'Hard'
    constraints: string
    starterCode?: Record<string, string>
    testCases?: Array<{
      input: string
      expectedOutput: string
      isSample: boolean
      explanation?: string
    }>
  }>
}

export const assessmentsApi = {
  // Candidate: Check code and fetch assessment instructions
  join: async (code: string): Promise<AssessmentSummary> => {
    const res = await client.get<{ data: AssessmentSummary }>(`/api/assessments/join/${code.toUpperCase()}`)
    return res.data
  },

  // Candidate: Start session and begin timed countdown
  start: async (
    assessmentId: string
  ): Promise<{
    session: AssessmentSessionState
    deadline: string
    durationMinutes: number
    maxViolations?: number
    baseMaxViolations?: number
    problems: AssessmentProblem[]
  }> => {
    const res = await client.post<{
      data: {
        session: AssessmentSessionState
        deadline: string
        durationMinutes: number
        maxViolations?: number
        baseMaxViolations?: number
        problems: AssessmentProblem[]
      }
    }>(`/api/assessments/${assessmentId}/start`)
    return res.data
  },

  // Candidate: Record a strike for blur/fullscreen exit
  strike: async (
    assessmentId: string,
    payload: { type: string; reason: string }
  ): Promise<{
    strikes: number
    maxViolations?: number
    status: string
    autoSubmitted: boolean
    violationLogs: Array<{ timestamp: string; type: string; reason: string; confidence: number }>
  }> => {
    const res = await client.post<{
      data: {
        strikes: number
        maxViolations?: number
        status: string
        autoSubmitted: boolean
        violationLogs: Array<{ timestamp: string; type: string; reason: string; confidence: number }>
      }
    }>(`/api/assessments/${assessmentId}/strike`, payload)
    return res.data
  },

  // Candidate: Manual submission
  submit: async (
    assessmentId: string,
    codeSubmissions: Record<string, AssessmentCodeSubmission>
  ): Promise<{
    id: string
    status: string
    score: number
    testCasesPassed: number
    totalTestCases: number
    submittedAt: string
  }> => {
    const res = await client.post<{
      data: {
        id: string
        status: string
        score: number
        testCasesPassed: number
        totalTestCases: number
        submittedAt: string
      }
    }>(`/api/assessments/${assessmentId}/submit`, { codeSubmissions })
    return res.data
  },

  // Candidate: Report client-side AI proctoring event (MediaPipe / COCO-SSD / Web Audio)
  reportProctorEvent: async (
    assessmentId: string,
    payload: {
      type: string
      reason: string
      confidence: number
      suspicionScore: number
      gazeDirection?: string
      details?: string
    }
  ): Promise<ProctorAnalysisResult> => {
    const res = await client.post<{ data: ProctorAnalysisResult }>(
      `/api/assessments/${assessmentId}/proctor-event`,
      payload
    )
    return res.data
  },

  // Beacon fallback auto-submit for page close or refresh
  sendBeaconAutoSubmit: (
    assessmentId: string,
    data: {
      userId?: string
      sessionId?: string
      reason: string
      status?: string
      codeSubmissions?: Record<string, unknown>
    }
  ): boolean => {
    const url = `${BASE_URL}/api/assessments/${assessmentId}/auto-submit`
    const blob = new Blob([JSON.stringify(data)], { type: 'text/plain' })
    if (navigator.sendBeacon) {
      return navigator.sendBeacon(url, blob)
    }
    // Fallback synchronous fetch
    void fetch(url, {
      method: 'POST',
      body: JSON.stringify(data),
      headers: { 'Content-Type': 'application/json' },
      keepalive: true,
    }).catch(() => {})
    return true
  },

  // Admin: List assessments
  listAdmin: async (): Promise<AdminAssessmentItem[]> => {
    const res = await client.get<{ data: AdminAssessmentItem[] }>('/api/admin/assessments')
    return res.data
  },

  // Admin: Create assessment
  create: async (payload: CreateAssessmentPayload): Promise<AdminAssessmentItem> => {
    const res = await client.post<{ data: AdminAssessmentItem }>('/api/admin/assessments', payload)
    return res.data
  },

  update: async (id: string, payload: Partial<Pick<CreateAssessmentPayload, 'title' | 'description' | 'code' | 'durationMinutes' | 'maxViolations' | 'startTime' | 'endTime'>>): Promise<AdminAssessmentItem> => {
    const res = await client.patch<{ data: AdminAssessmentItem }>(`/api/admin/assessments/${id}`, payload)
    return res.data
  },

  remove: async (id: string): Promise<void> => {
    await client.delete(`/api/admin/assessments/${id}`)
  },

  // Admin: View report
  getReport: async (assessmentId: string): Promise<AssessmentReportData> => {
    const res = await client.get<{ data: AssessmentReportData }>(
      `/api/admin/assessments/${assessmentId}/report`
    )
    return res.data
  },

  // Admin: Resume an auto-submitted or timed-out candidate session
  resumeSession: async (
    assessmentId: string,
    sessionId: string,
    payload: ResumeSessionPayload
  ): Promise<ResumeSessionResponse> => {
    const res = await client.post<{ data: ResumeSessionResponse }>(
      `/api/admin/assessments/${assessmentId}/sessions/${sessionId}/resume`,
      payload
    )
    return res.data
  },

  // Admin: Download CSV
  downloadCsvReport: async (assessmentId: string, code: string): Promise<void> => {
    const token = useAuthStore.getState().accessToken
    const res = await fetch(`${BASE_URL}/api/admin/assessments/${assessmentId}/export`, {
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    })
    if (!res.ok) {
      throw new Error('Failed to download assessment report CSV')
    }
    const blob = await res.blob()
    const downloadUrl = window.URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = downloadUrl
    a.download = `assessment-${code}-report.csv`
    document.body.appendChild(a)
    a.click()
    a.remove()
    window.URL.revokeObjectURL(downloadUrl)
  },
}
