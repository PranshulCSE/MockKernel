import { motion, AnimatePresence } from 'framer-motion'
import { AlertTriangle, ShieldAlert, Maximize2 } from 'lucide-react'
import { Button } from '../ui'

interface StrikeWarningModalProps {
  isOpen: boolean
  strikes: number
  maxViolations?: number
  message: string
  onAcknowledge: () => void
}

export function StrikeWarningModal({
  isOpen,
  strikes,
  maxViolations = 3,
  message,
  onAcknowledge,
}: StrikeWarningModalProps) {
  if (!isOpen) return null

  const isUnlimited = maxViolations === 0
  const isFinalWarning = !isUnlimited && maxViolations > 0 && strikes >= maxViolations - 1

  const badgeText = isUnlimited
    ? `Warning #${strikes} — Logged (No Auto-Submit)`
    : isFinalWarning
      ? `Final Warning — Strike ${strikes} of ${maxViolations}`
      : `Warning — Strike ${strikes} of ${maxViolations}`

  return (
    <AnimatePresence>
      <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/85 backdrop-blur-md">
        <motion.div
          initial={{ opacity: 0, scale: 0.9, y: 20 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.95 }}
          className="relative max-w-lg w-full rounded-2xl border border-bad/40 bg-base/95 p-6 sm:p-8 shadow-2xl shadow-bad/20 text-center"
        >
          {/* Warning Icon with pulsating ring */}
          <div className="relative mx-auto mb-5 flex size-16 items-center justify-center rounded-full bg-bad/15 text-bad">
            <span className="absolute inline-flex size-full animate-ping rounded-full bg-bad opacity-20" />
            {isFinalWarning ? (
              <ShieldAlert className="size-8" />
            ) : (
              <AlertTriangle className="size-8" />
            )}
          </div>

          {/* Badge */}
          <div className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold uppercase tracking-wider mb-3 bg-bad/20 text-bad border border-bad/30">
            {badgeText}
          </div>

          {/* Heading */}
          <h2 className="text-xl sm:text-2xl font-bold font-display text-ink mb-2">
            Proctoring Violation Detected
          </h2>

          {/* Message */}
          <p className="text-sm sm:text-base text-muted mb-6 leading-relaxed">
            {message}
          </p>

          {/* Strikes Graphic */}
          {!isUnlimited && (
            <div className="mb-6 flex justify-center gap-2">
              {maxViolations <= 10 ? (
                Array.from({ length: maxViolations }, (_, i) => i + 1).map((idx) => {
                  const active = idx <= strikes
                  return (
                    <div
                      key={idx}
                      className={`h-2.5 w-10 rounded-full transition-all duration-300 ${
                        active ? 'bg-bad shadow-glow' : 'bg-white/10'
                      }`}
                    />
                  )
                })
              ) : (
                <div className="w-full max-w-xs space-y-1.5">
                  <div className="h-2.5 w-full overflow-hidden rounded-full bg-white/10">
                    <div
                      className="h-full bg-bad transition-all duration-300"
                      style={{ width: `${Math.min(100, Math.round((strikes / maxViolations) * 100))}%` }}
                    />
                  </div>
                  <div className="text-xs font-mono text-muted">
                    {strikes} / {maxViolations} violations
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Rule Reminder */}
          <div className="rounded-xl border border-white/10 bg-white/5 p-3.5 mb-6 text-xs text-muted text-left space-y-1.5">
            <div className="font-semibold text-ink">Assessment Security Guidelines:</div>
            <ul className="list-disc pl-4 space-y-1">
              <li>Do not leave fullscreen or minimize the browser window.</li>
              <li>Do not switch tabs, inspect devtools, or click onto secondary monitors.</li>
              <li>Remain positioned directly in view of your webcam feed.</li>
              {isFinalWarning && (
                <li className="text-bad font-semibold">
                  NEXT VIOLATION WILL RESULT IN IMMEDIATE AUTO-SUBMISSION.
                </li>
              )}
            </ul>
          </div>

          {/* Acknowledge Button */}
          <Button
            variant="primary"
            className="w-full justify-center gap-2 py-3 text-sm font-semibold bg-bad hover:bg-bad/80 text-white border-none shadow-glow"
            onClick={onAcknowledge}
          >
            <Maximize2 className="size-4" />
            I Understand — Re-enter Fullscreen & Continue
          </Button>
        </motion.div>
      </div>
    </AnimatePresence>
  )
}
