import { useState, useEffect, useCallback } from 'react'
import { useParams, Link } from 'react-router'
import {
  ShieldAlert,
  ArrowLeft,
  Download,
  AlertTriangle,
  CheckCircle2,
  Users,
  Award,
  ChevronDown,
  ChevronRight,
  RefreshCw,
  ShieldCheck,
  RotateCcw,
} from 'lucide-react'
import {
  assessmentsApi,
  getApiErrorMessage,
  type AssessmentReportData,
  type CandidateReportItem,
  type ResumeSessionPayload,
} from '../../api/assessments'
import { Button, GlassCard, Badge, Modal, Input, useToast } from '../../components/ui'

export default function AdminAssessmentReportPage() {
  const { id } = useParams<{ id: string }>()
  const toast = useToast()

  const [loading, setLoading] = useState<boolean>(true)
  const [reportData, setReportData] = useState<AssessmentReportData | null>(null)
  const [errorMessage, setErrorMessage] = useState<string>('')
  const [downloadingCsv, setDownloadingCsv] = useState<boolean>(false)

  // Admin Resume Modal state
  const [resumeTarget, setResumeTarget] = useState<CandidateReportItem | null>(null)
  const [strikeAction, setStrikeAction] = useState<ResumeSessionPayload['strikeAction']>('reset')
  const [bonusStrikes, setBonusStrikes] = useState<string>('1')
  const [extraMinutes, setExtraMinutes] = useState<string>('10')
  const [resumeReason, setResumeReason] = useState<string>('Accidental focus loss / first-time onboarding mistake')
  const [resuming, setResuming] = useState<boolean>(false)

  // Expandable candidate violation breakdown rows
  const [expandedCandidates, setExpandedCandidates] = useState<Record<string, boolean>>({})

  const fetchReport = useCallback(async () => {
    if (!id) return
    try {
      setLoading(true)
      setErrorMessage('')
      const data = await assessmentsApi.getReport(id)
      setReportData(data)
    } catch (err) {
      setErrorMessage(getApiErrorMessage(err, 'Failed to load report.'))
    } finally {
      setLoading(false)
    }
  }, [id])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void fetchReport()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [fetchReport])

  const toggleExpand = (candidateId: string) => {
    setExpandedCandidates((prev) => ({
      ...prev,
      [candidateId]: !prev[candidateId],
    }))
  }

  const handleDownloadCsv = async () => {
    if (!reportData || !id) return
    try {
      setDownloadingCsv(true)
      await assessmentsApi.downloadCsvReport(id, reportData.assessment.code)
    } catch (err) {
      alert(getApiErrorMessage(err, 'Download failed.'))
    } finally {
      setDownloadingCsv(false)
    }
  }

  const openResumeModal = (session: CandidateReportItem) => {
    setResumeTarget(session)
    setStrikeAction('reset')
    setBonusStrikes('1')
    setExtraMinutes(session.status === 'TIMED_OUT' ? '15' : '5')
    setResumeReason('Accidental focus loss / first-time candidate mistake')
  }

  const handleConfirmResume = async () => {
    if (!id || !resumeTarget) return
    try {
      setResuming(true)
      const parsedBonus = Math.min(20, Math.max(1, parseInt(bonusStrikes, 10) || 1))
      const parsedExtra = Math.min(180, Math.max(0, parseInt(extraMinutes, 10) || 0))
      await assessmentsApi.resumeSession(id, resumeTarget.id, {
        strikeAction,
        ...(strikeAction === 'grant_bonus' ? { bonusStrikes: parsedBonus } : {}),
        extraMinutes: parsedExtra,
        reason: resumeReason.trim() || undefined,
      })
      toast.success(`Resumed ${resumeTarget.candidateName}'s assessment session.`)
      setResumeTarget(null)
      await fetchReport()
    } catch (err) {
      toast.error(getApiErrorMessage(err, 'Could not resume candidate session.'))
    } finally {
      setResuming(false)
    }
  }

  if (loading) {
    return (
      <div className="flex h-96 items-center justify-center">
        <div className="flex flex-col items-center gap-3 text-muted">
          <RefreshCw className="size-8 animate-spin text-cyan" />
          <p className="font-mono text-sm">Generating proctoring audit report...</p>
        </div>
      </div>
    )
  }

  if (errorMessage || !reportData) {
    return (
      <div className="mx-auto max-w-xl p-8">
        <GlassCard className="p-8 text-center space-y-4">
          <AlertTriangle className="size-10 text-bad mx-auto" />
          <h2 className="text-xl font-bold font-display text-ink">Unable to Load Report</h2>
          <p className="text-sm text-muted">{errorMessage || 'Report not found'}</p>
          <Link to="/admin/assessments">
            <Button variant="primary">Back to Assessments</Button>
          </Link>
        </GlassCard>
      </div>
    )
  }

  const { assessment, sessions } = reportData

  // Summary Metrics
  const totalCandidates = sessions.length
  const completedCandidates = sessions.filter(
    (s) => s.status === 'SUBMITTED'
  ).length
  const disqualifiedCandidates = sessions.filter(
    (s) =>
      s.status === 'AUTO_SUBMITTED_VIOLATION' ||
      s.status === 'AUTO_SUBMITTED_PAGE_RELOAD'
  ).length
  const avgScore =
    totalCandidates > 0
      ? Math.round(
          sessions.reduce((acc, s) => acc + (s.score || 0), 0) / totalCandidates
        )
      : 0

  return (
    <div className="space-y-6">
      {/* Top Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-white/10 pb-6">
        <div className="space-y-1">
          <Link
            to="/admin/assessments"
            className="inline-flex items-center gap-1.5 text-xs text-muted hover:text-ink transition-colors mb-2"
          >
            <ArrowLeft className="size-3.5" />
            <span>Back to Assessments</span>
          </Link>

          <div className="flex flex-wrap items-center gap-2.5">
            <ShieldAlert className="size-6 text-cyan" />
            <h1 className="font-display text-2xl sm:text-3xl font-bold text-ink">
              {assessment.title}
            </h1>
            <span className="font-mono text-xs font-semibold uppercase text-cyan px-2 py-0.5 rounded bg-cyan/10 border border-cyan/20">
              {assessment.code}
            </span>
            <span className="font-mono text-xs font-medium text-muted px-2 py-0.5 rounded bg-white/5 border border-white/10">
              {(assessment.maxViolations ?? 3) === 0
                ? 'Warning-only mode'
                : `Limit: ${assessment.maxViolations ?? 3} strikes`}
            </span>
          </div>
          <p className="text-xs text-muted">
            Live proctoring logs, anti-cheat violation tallies, and candidate test pass rates.
          </p>
        </div>

        {/* Export Button */}
        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void fetchReport()}
            className="text-xs text-muted hover:text-ink"
          >
            <RefreshCw className="size-3.5 mr-1.5" />
            Refresh
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={downloadingCsv}
            onClick={() => void handleDownloadCsv()}
            className="text-xs font-semibold bg-cyan hover:bg-cyan/80 text-black border-none shadow-glow-cyan"
          >
            <Download className="size-3.5 mr-1.5" />
            {downloadingCsv ? 'Downloading...' : 'Export to CSV / Excel'}
          </Button>
        </div>
      </div>

      {/* Metrics Row */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
        <GlassCard className="p-4">
          <div className="flex items-center gap-2 text-xs text-muted mb-1">
            <Users className="size-4 text-cyan" />
            <span>Total Candidates</span>
          </div>
          <div className="text-2xl font-bold font-mono text-ink">{totalCandidates}</div>
        </GlassCard>

        <GlassCard className="p-4">
          <div className="flex items-center gap-2 text-xs text-muted mb-1">
            <CheckCircle2 className="size-4 text-good" />
            <span>Completed Sessions</span>
          </div>
          <div className="text-2xl font-bold font-mono text-good">{completedCandidates}</div>
        </GlassCard>

        <GlassCard className="p-4">
          <div className="flex items-center gap-2 text-xs text-muted mb-1">
            <Award className="size-4 text-cyan" />
            <span>Average Score</span>
          </div>
          <div className="text-2xl font-bold font-mono text-cyan">{avgScore}%</div>
        </GlassCard>

        <GlassCard className="p-4">
          <div className="flex items-center gap-2 text-xs text-muted mb-1">
            <AlertTriangle className="size-4 text-bad" />
            <span>Disqualified / Flagged</span>
          </div>
          <div className="text-2xl font-bold font-mono text-bad">
            {disqualifiedCandidates}
          </div>
        </GlassCard>
      </div>

      {/* Candidates Table */}
      <GlassCard className="p-0 overflow-hidden">
        <div className="px-6 py-4 border-b border-white/10 flex items-center justify-between">
          <h2 className="text-base font-bold font-display text-ink">
            Candidate Submissions & Proctoring Audits ({sessions.length})
          </h2>
          <span className="text-xs text-muted">Click row to expand incident logs</span>
        </div>

        {sessions.length === 0 ? (
          <div className="p-8 text-center text-xs text-muted">
            No candidates have attempted this assessment yet.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-white/10 bg-white/5 uppercase tracking-wider text-muted font-mono">
                <tr>
                  <th className="p-3.5 pl-6">Candidate</th>
                  <th className="p-3.5">Status</th>
                  <th className="p-3.5">Score</th>
                  <th className="p-3.5">Test Cases</th>
                  <th className="p-3.5">Strikes</th>
                  <th className="p-3.5">Integrity Badge</th>
                  <th className="p-3.5 pr-6 text-right">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {sessions.map((session) => {
                  const isExpanded = Boolean(expandedCandidates[session.id])
                  const effectiveLimit =
                    session.effectiveMaxViolations ?? assessment.maxViolations ?? 3
                  const isUnlimited = effectiveLimit === 0
                  const isClean = session.violationsCount === 0 && session.strikes === 0
                  const isDisqualified =
                    session.status === 'AUTO_SUBMITTED_VIOLATION' ||
                    session.status === 'AUTO_SUBMITTED_PAGE_RELOAD' ||
                    (!isUnlimited && session.strikes >= effectiveLimit)
                  const canResume =
                    session.canResume ??
                    (session.status === 'AUTO_SUBMITTED_VIOLATION' ||
                      session.status === 'AUTO_SUBMITTED_PAGE_RELOAD' ||
                      session.status === 'TIMED_OUT')

                  return (
                    <tr
                      key={session.id}
                      className="group hover:bg-white/5 transition-colors cursor-pointer"
                      onClick={() => toggleExpand(session.id)}
                    >
                      <td colSpan={7} className="p-0">
                        {/* Main row cells */}
                        <div className="flex items-center justify-between gap-2 p-3.5 pl-6 pr-6">
                          <div className="w-1/4">
                            <div className="font-semibold text-ink">{session.candidateName}</div>
                            <div className="text-[11px] text-muted">{session.candidateEmail}</div>
                            {(session.resumeCount ?? 0) > 0 && (
                              <span className="inline-block mt-1 rounded bg-cyan/10 border border-cyan/25 px-1.5 py-0.5 text-[10px] font-mono text-cyan">
                                Resumed ×{session.resumeCount}
                                {(session.extraMinutes ?? 0) > 0 ? ` (+${session.extraMinutes}m)` : ''}
                              </span>
                            )}
                          </div>

                          <div className="w-1/6">
                            <Badge
                              tone={
                                session.status === 'SUBMITTED'
                                  ? 'run'
                                  : session.status === 'IN_PROGRESS'
                                  ? 'flag'
                                  : 'bad'
                              }
                            >
                              {session.status}
                            </Badge>
                          </div>

                          <div className="w-1/12 font-mono font-bold text-ink">
                            {session.score}%
                          </div>

                          <div className="w-1/8 font-mono text-muted">
                            {session.testCasesPassed} / {session.totalTestCases}
                          </div>

                          <div className="w-1/12 font-mono">
                            <span
                              className={`font-bold ${
                                !isUnlimited && session.strikes >= effectiveLimit
                                  ? 'text-bad'
                                  : session.strikes > 0
                                  ? 'text-flag'
                                  : 'text-good'
                              }`}
                            >
                              {isUnlimited ? `${session.strikes} warn` : `${session.strikes}/${effectiveLimit}`}
                            </span>
                            {(session.bonusStrikes ?? 0) > 0 && (
                              <div className="text-[10px] text-cyan">+{session.bonusStrikes} bonus</div>
                            )}
                          </div>

                          <div className="w-1/5 flex items-center gap-2">
                            {isClean ? (
                              <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-good">
                                <ShieldCheck className="size-3.5" /> Clean (0 Violations)
                              </span>
                            ) : isDisqualified ? (
                              <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-bad">
                                <ShieldAlert className="size-3.5" /> Disqualified
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-flag">
                                <AlertTriangle className="size-3.5" /> Flagged ({session.violationsCount})
                              </span>
                            )}
                            {canResume && (
                              <Button
                                type="button"
                                variant="secondary"
                                size="sm"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  openResumeModal(session)
                                }}
                                className="ml-auto text-[11px] px-2.5 py-1 border-cyan/30 text-cyan hover:bg-cyan/15"
                              >
                                <RotateCcw className="size-3 mr-1" />
                                Resume
                              </Button>
                            )}
                          </div>

                          <div className="w-8 text-right text-muted group-hover:text-ink">
                            {isExpanded ? (
                              <ChevronDown className="size-4 ml-auto" />
                            ) : (
                              <ChevronRight className="size-4 ml-auto" />
                            )}
                          </div>
                        </div>

                        {/* Expandable AI Proctoring Violation Logs Drawer */}
                        {isExpanded && (
                          <div
                            className="bg-black/30 border-t border-white/10 p-4 pl-8 pr-8 space-y-3"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <div className="flex items-center justify-between text-xs">
                              <span className="font-semibold text-ink">
                                AI Proctoring & Anti-Cheat Incident Logs ({session.violationLogs.length})
                              </span>
                              <span className="text-muted">
                                Started: {new Date(session.startedAt).toLocaleString()}
                              </span>
                            </div>

                            {session.violationLogs.length === 0 ? (
                              <div className="text-xs text-good py-2">
                                ✓ No proctoring violations recorded for this candidate. Candidate remained focused and compliant throughout.
                              </div>
                            ) : (
                              <div className="space-y-1.5 max-h-48 overflow-y-auto">
                                {session.violationLogs.map((v, vIdx) => (
                                  <div
                                    key={vIdx}
                                    className="flex items-center justify-between p-2 rounded-lg bg-white/5 border border-white/5 text-xs"
                                  >
                                    <div className="flex items-center gap-2">
                                      <span className="font-mono text-muted text-[10px]">
                                        {new Date(v.timestamp).toLocaleTimeString()}
                                      </span>
                                      <span className="font-semibold text-bad uppercase text-[10px] px-1.5 py-0.5 rounded bg-bad/15 border border-bad/30">
                                        {v.type}
                                      </span>
                                      <span className="text-ink">{v.reason}</span>
                                    </div>
                                    <span className="font-mono text-[11px] text-muted">
                                      {v.confidence}% confidence
                                    </span>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </GlassCard>

      {/* Admin Resume Candidate Modal */}
      <Modal
        isOpen={Boolean(resumeTarget)}
        onClose={() => !resuming && setResumeTarget(null)}
        title="Resume Candidate Assessment"
        description={
          resumeTarget
            ? `Unlock ${resumeTarget.candidateName}'s session (${resumeTarget.status}) while keeping audit logs intact.`
            : undefined
        }
        footer={
          <>
            <Button variant="ghost" disabled={resuming} onClick={() => setResumeTarget(null)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              loading={resuming}
              onClick={() => void handleConfirmResume()}
            >
              <RotateCcw className="size-3.5 mr-1.5" />
              Confirm Resume
            </Button>
          </>
        }
      >
        {resumeTarget && (
          <div className="space-y-4 text-xs">
            <div className="rounded-xl border border-white/10 bg-white/5 p-3 flex items-center justify-between">
              <div>
                <div className="font-semibold text-ink">{resumeTarget.candidateName}</div>
                <div className="text-muted">{resumeTarget.candidateEmail}</div>
              </div>
              <div className="text-right font-mono">
                <div className="text-bad font-bold">
                  Strikes: {resumeTarget.strikes}/
                  {(resumeTarget.effectiveMaxViolations ?? assessment.maxViolations ?? 3) === 0
                    ? '∞'
                    : (resumeTarget.effectiveMaxViolations ?? assessment.maxViolations ?? 3)}
                </div>
                <div className="text-[11px] text-muted">{resumeTarget.status}</div>
              </div>
            </div>

            <div className="space-y-2">
              <div className="font-semibold text-ink uppercase tracking-wider text-[11px]">
                Strike Policy on Resume
              </div>
              <div className="space-y-2">
                {[
                  {
                    value: 'reset' as const,
                    title: 'Reset Strikes to 0',
                    desc: 'Clean slate for accidental triggers; full audit logs remain visible.',
                  },
                  {
                    value: 'final_chance' as const,
                    title: 'Final Warning (1 Last Chance)',
                    desc: 'Set strikes to 1 below limit so one more violation will auto-submit.',
                  },
                  {
                    value: 'grant_bonus' as const,
                    title: 'Keep Strikes & Grant Bonus Allowance (+N)',
                    desc: 'Preserve current strike tally and raise only this candidate’s personal limit.',
                  },
                ].map((opt) => (
                  <label
                    key={opt.value}
                    className={`flex items-start gap-2.5 rounded-xl border p-3 cursor-pointer transition-colors ${
                      strikeAction === opt.value
                        ? 'border-cyan/50 bg-cyan/10'
                        : 'border-white/10 bg-white/5 hover:bg-white/10'
                    }`}
                  >
                    <input
                      type="radio"
                      name="strikeAction"
                      checked={strikeAction === opt.value}
                      onChange={() => setStrikeAction(opt.value)}
                      className="mt-0.5 text-cyan focus:ring-cyan"
                    />
                    <div>
                      <div className="font-semibold text-ink">{opt.title}</div>
                      <div className="text-[11px] text-muted">{opt.desc}</div>
                    </div>
                  </label>
                ))}
              </div>
            </div>

            {strikeAction === 'grant_bonus' && (
              <Input
                label="Bonus extra strikes (+N)"
                type="number"
                min={1}
                max={20}
                value={bonusStrikes}
                onChange={(e) => setBonusStrikes(e.target.value)}
              />
            )}

            <Input
              label="Extra grace time (minutes, 0 = keep current deadline)"
              type="number"
              min={0}
              max={180}
              value={extraMinutes}
              onChange={(e) => setExtraMinutes(e.target.value)}
            />

            <label className="flex flex-col gap-1.5 text-xs font-medium text-ink">
              Audit Note / Reason
              <textarea
                rows={2}
                value={resumeReason}
                onChange={(e) => setResumeReason(e.target.value)}
                placeholder="Reason for resuming candidate session..."
                className="rounded-ctl border border-white/10 bg-white/5 p-2.5 text-xs text-ink"
              />
            </label>
          </div>
        )}
      </Modal>
    </div>
  )
}
