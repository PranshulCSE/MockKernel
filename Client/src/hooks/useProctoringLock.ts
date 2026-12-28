import { useEffect, useRef, useState, useCallback } from 'react'
import { assessmentsApi } from '../api/assessments'

export interface ProctoringLockOptions {
  assessmentId: string
  userId?: string
  sessionId?: string
  isActive: boolean
  initialStrikes?: number
  maxViolations?: number
  getCodeSubmissions?: () => Record<string, unknown>
  onAutoSubmitted?: (reason: string) => void
}

export function useProctoringLock({
  assessmentId,
  userId,
  sessionId,
  isActive,
  initialStrikes = 0,
  maxViolations = 3,
  getCodeSubmissions,
  onAutoSubmitted,
}: ProctoringLockOptions) {
  const syncKey = `${sessionId ?? ''}:${initialStrikes}:${maxViolations}:${isActive}`

  const [isFullscreen, setIsFullscreen] = useState<boolean>(false)
  const [strikeState, setStrikeState] = useState<{ key: string; value: number } | null>(null)
  const [limitState, setLimitState] = useState<{ key: string; value: number } | null>(null)
  const [warningModalOpen, setWarningModalOpen] = useState<boolean>(false)
  const [warningMessage, setWarningMessage] = useState<string>('')
  const [terminatedKey, setTerminatedKey] = useState<string | null>(null)

  const strikes = strikeState?.key === syncKey ? strikeState.value : initialStrikes
  const effectiveLimit = limitState?.key === syncKey ? limitState.value : maxViolations
  const isTerminated = terminatedKey === syncKey

  const strikesRef = useRef(strikes)
  const effectiveLimitRef = useRef(effectiveLimit)
  const isTerminatedRef = useRef(isTerminated)
  const lastViolationTimeRef = useRef<number>(0)

  useEffect(() => {
    strikesRef.current = strikes
  }, [strikes])

  useEffect(() => {
    effectiveLimitRef.current = effectiveLimit
  }, [effectiveLimit])

  useEffect(() => {
    isTerminatedRef.current = isTerminated
  }, [isTerminated])

  // Request fullscreen
  const requestFullscreen = useCallback(async () => {
    try {
      const docEl = document.documentElement as HTMLElement & {
        webkitRequestFullscreen?: () => Promise<void>
        msRequestFullscreen?: () => Promise<void>
      }

      if (docEl.requestFullscreen) {
        await docEl.requestFullscreen()
      } else if (docEl.webkitRequestFullscreen) {
        await docEl.webkitRequestFullscreen()
      } else if (docEl.msRequestFullscreen) {
        await docEl.msRequestFullscreen()
      }
      setIsFullscreen(true)
    } catch (err) {
      console.warn('[ProctoringLock] Fullscreen request rejected:', err)
    }
  }, [])

  // Process a violation (strike)
  const handleViolation = useCallback(
    async (type: string, reason: string) => {
      if (!isActive || isTerminatedRef.current) return

      const now = Date.now()
      // Throttle violation events within 2.5 seconds to avoid double-firing (e.g. blur + visibilitychange)
      if (now - lastViolationTimeRef.current < 2500) {
        return
      }
      lastViolationTimeRef.current = now

      let limit = effectiveLimitRef.current
      let nextStrikes = limit === 0 ? strikesRef.current + 1 : Math.min(limit, strikesRef.current + 1)
      setStrikeState({ key: syncKey, value: nextStrikes })
      strikesRef.current = nextStrikes

      try {
        const response = await assessmentsApi.strike(assessmentId, { type, reason })
        if (typeof response.maxViolations === 'number') {
          limit = response.maxViolations
          setLimitState({ key: syncKey, value: limit })
          effectiveLimitRef.current = limit
        }
        nextStrikes = response.strikes
        setStrikeState({ key: syncKey, value: nextStrikes })
        strikesRef.current = nextStrikes

        if (response.autoSubmitted || (limit > 0 && nextStrikes >= limit)) {
          setTerminatedKey(syncKey)
          isTerminatedRef.current = true
          setWarningModalOpen(false)
          onAutoSubmitted?.(
            `Assessment auto-submitted after reaching the limit of ${limit} proctoring violation${limit === 1 ? '' : 's'}.`
          )
          return
        }
      } catch (err) {
        console.error('[ProctoringLock] Failed to log strike to backend:', err)
      }

      if (limit === 0) {
        setWarningMessage(
          `Focus loss or fullscreen exit detected (Warning #${nextStrikes}). Warnings are logged for administrator review.`
        )
        setWarningModalOpen(true)
      } else if (nextStrikes >= limit) {
        setTerminatedKey(syncKey)
        isTerminatedRef.current = true
        setWarningModalOpen(false)
        onAutoSubmitted?.('Assessment auto-submitted due to maximum strikes exceeded.')
      } else if (nextStrikes === limit - 1) {
        setWarningMessage(
          `FINAL WARNING (Strike ${nextStrikes} of ${limit}): Another focus loss or fullscreen exit will automatically terminate and submit your assessment.`
        )
        setWarningModalOpen(true)
      } else {
        setWarningMessage(
          `Focus loss or tab switch detected! Strike ${nextStrikes} of ${limit}.`
        )
        setWarningModalOpen(true)
      }
    },
    [assessmentId, isActive, onAutoSubmitted, syncKey]
  )

  // Fullscreen event listener
  useEffect(() => {
    const handleFullscreenChange = () => {
      const doc = document as Document & {
        webkitFullscreenElement?: Element | null
        msFullscreenElement?: Element | null
      }
      const isCurrentlyFullscreen = Boolean(
        document.fullscreenElement ||
          doc.webkitFullscreenElement ||
          doc.msFullscreenElement
      )

      setIsFullscreen(isCurrentlyFullscreen)

      if (isActive && !isCurrentlyFullscreen && !isTerminatedRef.current) {
        void handleViolation(
          'FULLSCREEN_EXIT',
          'Candidate exited fullscreen mode during the proctored test.'
        )
      }
    }

    document.addEventListener('fullscreenchange', handleFullscreenChange)
    document.addEventListener('webkitfullscreenchange', handleFullscreenChange)

    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange)
      document.removeEventListener('webkitfullscreenchange', handleFullscreenChange)
    }
  }, [isActive, handleViolation])

  // Window blur & visibility change listeners
  useEffect(() => {
    if (!isActive || isTerminated) return

    const handleVisibilityChange = () => {
      if (document.hidden) {
        void handleViolation(
          'TAB_SWITCH_OR_HIDDEN',
          'Candidate navigated away or switched browser tabs.'
        )
      }
    }

    const handleBlur = () => {
      void handleViolation(
        'WINDOW_BLUR',
        'Candidate lost window focus or clicked outside test window.'
      )
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)
    window.addEventListener('blur', handleBlur)

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      window.removeEventListener('blur', handleBlur)
    }
  }, [isActive, isTerminated, handleViolation])

  // Beforeunload & Beacon fallback auto-submit
  useEffect(() => {
    if (!isActive || isTerminated) return

    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      // Show native browser warning dialog
      e.preventDefault()
      e.returnValue = 'Assessment in progress. Leaving or reloading will auto-submit your test.'

      // Fire sendBeacon immediately in case user confirms reload
      const codeSubmissions = getCodeSubmissions ? getCodeSubmissions() : undefined
      assessmentsApi.sendBeaconAutoSubmit(assessmentId, {
        userId,
        sessionId,
        reason: 'Candidate reloaded page, navigated away, or closed browser tab.',
        status: 'AUTO_SUBMITTED_PAGE_RELOAD',
        codeSubmissions,
      })
    }

    window.addEventListener('beforeunload', handleBeforeUnload)

    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload)
    }
  }, [assessmentId, userId, sessionId, isActive, isTerminated, getCodeSubmissions])

  // Context menu and keyboard lockdown
  useEffect(() => {
    if (!isActive) return

    const handleContextMenu = (e: MouseEvent) => {
      e.preventDefault()
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      // F12
      if (e.key === 'F12' || e.keyCode === 123) {
        e.preventDefault()
        e.stopPropagation()
        return false
      }

      // Ctrl+Shift+I / Cmd+Option+I (Inspect)
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'I' || e.key === 'i')) {
        e.preventDefault()
        e.stopPropagation()
        return false
      }

      // Ctrl+Shift+J / Cmd+Option+J (Console)
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'J' || e.key === 'j')) {
        e.preventDefault()
        e.stopPropagation()
        return false
      }

      // Ctrl+Shift+C (Inspect element)
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'C' || e.key === 'c')) {
        e.preventDefault()
        e.stopPropagation()
        return false
      }

      // Ctrl+U / Cmd+U (View source)
      if ((e.ctrlKey || e.metaKey) && (e.key === 'u' || e.key === 'U')) {
        e.preventDefault()
        e.stopPropagation()
        return false
      }

      // Block Ctrl+C / Ctrl+V in candidate arena (outside Monaco will be caught here)
      if (
        (e.ctrlKey || e.metaKey) &&
        (e.key === 'c' || e.key === 'C' || e.key === 'v' || e.key === 'V')
      ) {
        e.preventDefault()
        e.stopPropagation()
        return false
      }
    }

    window.addEventListener('contextmenu', handleContextMenu)
    window.addEventListener('keydown', handleKeyDown, true)

    return () => {
      window.removeEventListener('contextmenu', handleContextMenu)
      window.removeEventListener('keydown', handleKeyDown, true)
    }
  }, [isActive])

  const dismissWarningModal = useCallback(() => {
    setWarningModalOpen(false)
    // Re-request fullscreen on modal dismiss if it was lost
    if (!isFullscreen) {
      void requestFullscreen()
    }
  }, [isFullscreen, requestFullscreen])

  const syncStrikes = useCallback((nextStrikes: number, nextLimit?: number) => {
    const activeLimit = typeof nextLimit === 'number' ? nextLimit : effectiveLimitRef.current
    if (typeof nextLimit === 'number') {
      setLimitState({ key: syncKey, value: nextLimit })
      effectiveLimitRef.current = nextLimit
    }
    setStrikeState((prev) => {
      const prevVal = prev?.key === syncKey ? prev.value : strikesRef.current
      const clamped = activeLimit === 0 ? nextStrikes : Math.min(activeLimit, nextStrikes)
      return { key: syncKey, value: Math.max(prevVal, clamped) }
    })
  }, [syncKey])

  return {
    isFullscreen,
    strikes,
    effectiveLimit,
    warningModalOpen,
    warningMessage,
    isTerminated,
    requestFullscreen,
    dismissWarningModal,
    syncStrikes,
  }
}
