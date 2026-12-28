import { useEffect, useRef, useState, useCallback } from 'react'
import {
  Camera,
  CameraOff,
  AlertTriangle,
  ShieldCheck,
  Smartphone,
  Users,
  Eye,
  Mic,
  MicOff,
  BookOpen,
  Minimize2,
  Maximize2,
  RefreshCw,
} from 'lucide-react'
import type { FaceLandmarker } from '@mediapipe/tasks-vision'
import type { ObjectDetection } from '@tensorflow-models/coco-ssd'
import { assessmentsApi, type ProctorAnalysisResult } from '../../api/assessments'
import {
  evaluateFaceLandmarks,
  getCachedCocoSsdDetector,
  getCachedFaceLandmarker,
  nextMonotonicVideoTimestamp,
  preloadProctoringModels,
  scanObjectsWithCocoSsd,
  subscribeProctorModels,
  WebAudioProctorMonitor,
  type ProctorViolationType,
} from '../../lib/proctoringEngine'

interface ProctorCameraProps {
  assessmentId: string
  isActive: boolean
  onAnalysisUpdate?: (result: ProctorAnalysisResult) => void
  onViolationAlert?: (result: ProctorAnalysisResult) => void
  onStrikeUpdate?: (strikes: number, sessionStatus?: string, maxViolations?: number) => void
}

interface ActiveAlert {
  type: ProctorViolationType
  reason: string
  suspicionScore: number
  timestamp: number
}

const REPORT_COOLDOWN_MS = 15_000
const FACE_INTERVAL_MS = 85 // ~12 FPS for smooth low-CPU face & gaze tracking
const COCO_INTERVAL_MS = 2500 // Run TensorFlow.js COCO-SSD every 2.5 seconds
const AUDIO_POLL_MS = 250

export function ProctorCamera({
  assessmentId,
  isActive,
  onAnalysisUpdate,
  onViolationAlert,
  onStrikeUpdate,
}: ProctorCameraProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const faceLandmarkerRef = useRef<FaceLandmarker | null>(null)
  const cocoModelRef = useRef<ObjectDetection | null>(null)
  const audioMonitorRef = useRef<WebAudioProctorMonitor | null>(null)
  const lastReportTimesRef = useRef<Map<string, number>>(new Map())

  const [hasPermission, setHasPermission] = useState<boolean | null>(null)
  const [hasMicPermission, setHasMicPermission] = useState<boolean>(false)
  const [errorMessage, setErrorMessage] = useState<string>('')
  const [isMinimized, setIsMinimized] = useState<boolean>(false)
  const [modelsStatus, setModelsStatus] = useState<'loading' | 'ready' | 'partial'>('loading')
  const [audioLevel, setAudioLevel] = useState<number>(0)
  const [activeAlert, setActiveAlert] = useState<ActiveAlert | null>(null)

  const onAnalysisUpdateRef = useRef(onAnalysisUpdate)
  const onViolationAlertRef = useRef(onViolationAlert)
  const onStrikeUpdateRef = useRef(onStrikeUpdate)

  useEffect(() => {
    onAnalysisUpdateRef.current = onAnalysisUpdate
  }, [onAnalysisUpdate])

  useEffect(() => {
    onViolationAlertRef.current = onViolationAlert
  }, [onViolationAlert])

  useEffect(() => {
    onStrikeUpdateRef.current = onStrikeUpdate
  }, [onStrikeUpdate])

  const reportViolation = useCallback(
    async (payload: {
      type: ProctorViolationType
      reason: string
      confidence: number
      suspicionScore: number
      gazeDirection?: string
      details?: string
    }) => {
      if (!isActive || payload.type === 'clean') return

      const now = Date.now()
      setActiveAlert({
        type: payload.type,
        reason: payload.reason,
        suspicionScore: payload.suspicionScore,
        timestamp: now,
      })

      const lastSent = lastReportTimesRef.current.get(payload.type) ?? 0
      if (now - lastSent < REPORT_COOLDOWN_MS) {
        return
      }
      lastReportTimesRef.current.set(payload.type, now)

      try {
        const result = await assessmentsApi.reportProctorEvent(assessmentId, payload)
        onAnalysisUpdateRef.current?.(result)
        if (result.flagged) {
          onViolationAlertRef.current?.(result)
        }
        if (typeof result.currentStrikes === 'number') {
          onStrikeUpdateRef.current?.(result.currentStrikes, result.sessionStatus, result.maxViolations)
        }
      } catch (err) {
        console.warn('[ProctorCamera] Failed to log proctor event:', err)
      }
    },
    [assessmentId, isActive],
  )

  const stopCamera = useCallback(() => {
    audioMonitorRef.current?.dispose()
    audioMonitorRef.current = null
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop())
      streamRef.current = null
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null
    }
  }, [])

  const startCamera = useCallback(async () => {
    try {
      setErrorMessage('')
      stopCamera()

      let stream: MediaStream
      let micReady = false
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            width: { ideal: 640 },
            height: { ideal: 480 },
            facingMode: 'user',
          },
          audio: true,
        })
        micReady = stream.getAudioTracks().length > 0
      } catch {
        // Fallback to video-only if mic is missing or blocked while keeping camera active
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            width: { ideal: 640 },
            height: { ideal: 480 },
            facingMode: 'user',
          },
          audio: false,
        })
        micReady = false
      }

      streamRef.current = stream
      setHasMicPermission(micReady)

      if (micReady) {
        const monitor = new WebAudioProctorMonitor(stream)
        if (monitor.isReady()) {
          audioMonitorRef.current = monitor
        }
      }

      if (videoRef.current) {
        videoRef.current.srcObject = stream
        void videoRef.current.play().catch(() => {})
      }
      setHasPermission(true)
    } catch (err: unknown) {
      console.error('[ProctorCamera] Error accessing camera:', err)
      setHasPermission(false)
      setHasMicPermission(false)
      const errName = (err as Error)?.name
      if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError') {
        setErrorMessage('Camera access was denied. Please grant webcam permissions.')
      } else if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
        setErrorMessage('No camera device found. A working webcam is required.')
      } else {
        setErrorMessage('Unable to connect to camera. Please check your browser settings.')
      }
    }
  }, [stopCamera])

  // Start / stop media devices
  useEffect(() => {
    let cancelled = false
    const timer = window.setTimeout(() => {
      if (!cancelled && isActive) {
        void startCamera()
      }
    }, 0)
    if (!isActive) {
      stopCamera()
    }

    return () => {
      cancelled = true
      window.clearTimeout(timer)
      stopCamera()
    }
  }, [isActive, startCamera, stopCamera])

  // Attach cached/preloaded MediaPipe FaceLandmarker + TensorFlow.js COCO-SSD models immediately
  useEffect(() => {
    if (!isActive) return
    let cancelled = false

    const syncFromCache = () => {
      const cachedFace = getCachedFaceLandmarker()
      const cachedCoco = getCachedCocoSsdDetector()
      if (cachedFace) faceLandmarkerRef.current = cachedFace
      if (cachedCoco) cocoModelRef.current = cachedCoco
    }

    syncFromCache()

    const unsubscribe = subscribeProctorModels((snap) => {
      if (cancelled) return
      syncFromCache()
      if (snap.overall === 'ready') {
        setModelsStatus('ready')
      } else if (snap.overall === 'partial' || snap.faceState === 'ready' || snap.cocoState === 'ready') {
        setModelsStatus(snap.faceState === 'loading' || snap.cocoState === 'loading' ? 'loading' : 'partial')
      } else if (snap.overall === 'loading') {
        setModelsStatus('loading')
      } else {
        setModelsStatus('partial')
      }
    })

    void preloadProctoringModels().then(({ faceLandmarker, cocoDetector }) => {
      if (cancelled) return
      if (faceLandmarker) faceLandmarkerRef.current = faceLandmarker
      if (cocoDetector) cocoModelRef.current = cocoDetector
      setModelsStatus(faceLandmarker && cocoDetector ? 'ready' : 'partial')
    })

    return () => {
      cancelled = true
      unsubscribe()
      // Keep singleton models cached in memory for zero-delay resume / re-entry
      faceLandmarkerRef.current = null
      cocoModelRef.current = null
    }
  }, [isActive])

  // Loop 1: MediaPipe Face Landmarker & Eye Gaze (~12 FPS)
  useEffect(() => {
    if (!isActive || hasPermission !== true) return

    let rafId = 0
    let lastInferenceMs = 0
    let lastVideoTime = -1
    let noFaceSince: number | null = null
    let multiFaceSince: number | null = null
    let badGazeSince: number | null = null

    const tick = (nowMs: number) => {
      rafId = window.requestAnimationFrame(tick)

      const landmarker = faceLandmarkerRef.current
      const video = videoRef.current
      if (!landmarker || !video || video.readyState < 2 || video.videoWidth === 0) {
        return
      }

      if (nowMs - lastInferenceMs < FACE_INTERVAL_MS || video.currentTime === lastVideoTime) {
        return
      }
      lastInferenceMs = nowMs
      lastVideoTime = video.currentTime

      try {
        const result = landmarker.detectForVideo(video, nextMonotonicVideoTimestamp())
        const evaluation = evaluateFaceLandmarks(result)
        const wallNow = Date.now()

        if (evaluation.type === 'no_face_detected') {
          multiFaceSince = null
          badGazeSince = null
          if (noFaceSince === null) noFaceSince = wallNow
          if (wallNow - noFaceSince >= 2000) {
            void reportViolation({
              type: 'no_face_detected',
              reason: evaluation.reason,
              confidence: evaluation.confidence,
              suspicionScore: evaluation.suspicionScore,
              gazeDirection: evaluation.gazeDirection,
              details: evaluation.details,
            })
          }
          return
        }
        noFaceSince = null

        if (evaluation.type === 'multiple_faces_detected') {
          badGazeSince = null
          if (multiFaceSince === null) multiFaceSince = wallNow
          if (wallNow - multiFaceSince >= 1000) {
            void reportViolation({
              type: 'multiple_faces_detected',
              reason: evaluation.reason,
              confidence: evaluation.confidence,
              suspicionScore: evaluation.suspicionScore,
              gazeDirection: evaluation.gazeDirection,
              details: evaluation.details,
            })
          }
          return
        }
        multiFaceSince = null

        if (evaluation.type === 'suspicious_gaze') {
          if (badGazeSince === null) badGazeSince = wallNow
          if (wallNow - badGazeSince >= 2500) {
            void reportViolation({
              type: 'suspicious_gaze',
              reason: evaluation.reason,
              confidence: evaluation.confidence,
              suspicionScore: evaluation.suspicionScore,
              gazeDirection: evaluation.gazeDirection,
              details: evaluation.details,
            })
          }
          return
        }
        badGazeSince = null

        // Clear transient alert banner after 4s of clean focus
        setActiveAlert((prev) =>
          prev && wallNow - prev.timestamp > 4000 ? null : prev,
        )
      } catch {
        // Ignore single-frame WASM timing glitches
      }
    }

    rafId = window.requestAnimationFrame(tick)
    return () => window.cancelAnimationFrame(rafId)
  }, [isActive, hasPermission, reportViolation])

  // Loop 2: TensorFlow.js COCO-SSD Object Detection (runs immediately once ready, then every 2.5s)
  useEffect(() => {
    if (!isActive || hasPermission !== true) return

    let running = false
    const runScan = () => {
      if (running) return
      const detector = cocoModelRef.current
      const video = videoRef.current
      if (!detector || !video || video.readyState < 2 || video.videoWidth === 0) {
        return
      }

      running = true
      void scanObjectsWithCocoSsd(detector, video)
        .then((scan) => {
          if (scan.flagged && scan.type !== 'clean') {
            void reportViolation({
              type: scan.type,
              reason: scan.reason,
              confidence: scan.confidence,
              suspicionScore: scan.suspicionScore,
              details: scan.details,
            })
          }
        })
        .catch(() => {})
        .finally(() => {
          running = false
        })
    }

    const immediateTimer = window.setTimeout(runScan, 150)
    const interval = window.setInterval(runScan, COCO_INTERVAL_MS)

    return () => {
      window.clearTimeout(immediateTimer)
      window.clearInterval(interval)
    }
  }, [isActive, hasPermission, reportViolation])

  // Loop 3: Web Audio API Talking / Whispering Monitor (every 250ms)
  useEffect(() => {
    if (!isActive || !hasMicPermission) return

    let speakingSince: number | null = null
    const interval = window.setInterval(() => {
      const monitor = audioMonitorRef.current
      if (!monitor) return

      const sample = monitor.sampleLevel()
      setAudioLevel(sample.volume)

      const now = Date.now()
      if (sample.isSpeaking) {
        if (speakingSince === null) speakingSince = now
        if (now - speakingSince >= 1000) {
          void reportViolation({
            type: 'audio_detected',
            reason: `Voice or whispering detected (level ${sample.volume}%)`,
            confidence: Math.min(98, 70 + Math.round(sample.voiceEnergy / 3)),
            suspicionScore: 68,
            details: `AudioContext energy peaked at volume=${sample.volume}, voiceBand=${sample.voiceEnergy}.`,
          })
          speakingSince = now
        }
      } else {
        speakingSince = null
      }
    }, AUDIO_POLL_MS)

    return () => window.clearInterval(interval)
  }, [isActive, hasMicPermission, reportViolation])

  const getStatusBadge = () => {
    if (hasPermission === false) {
      return {
        label: 'Camera Blocked',
        tone: 'bg-bad/20 text-bad border-bad/40',
        icon: CameraOff,
      }
    }

    if (!activeAlert) {
      return {
        label: modelsStatus === 'loading' ? 'Loading AI Models...' : 'Verified & Focused',
        tone: 'bg-good/20 text-good border-good/40',
        icon: ShieldCheck,
      }
    }

    switch (activeAlert.type) {
      case 'no_face_detected':
        return {
          label: 'No Face Detected',
          tone: 'bg-flag/20 text-flag border-flag/40',
          icon: AlertTriangle,
        }
      case 'multiple_faces_detected':
      case 'multiple_people_detected':
        return {
          label: 'Multiple People',
          tone: 'bg-bad/20 text-bad border-bad/40',
          icon: Users,
        }
      case 'electronic_device_present':
        return {
          label: 'Phone Detected',
          tone: 'bg-bad/20 text-bad border-bad/40',
          icon: Smartphone,
        }
      case 'book_detected':
        return {
          label: 'Book Detected',
          tone: 'bg-bad/20 text-bad border-bad/40',
          icon: BookOpen,
        }
      case 'suspicious_gaze':
        return {
          label: 'Looking Away',
          tone: 'bg-flag/20 text-flag border-flag/40',
          icon: Eye,
        }
      case 'audio_detected':
        return {
          label: 'Voice Detected',
          tone: 'bg-flag/20 text-flag border-flag/40',
          icon: Mic,
        }
      default:
        return {
          label: 'Flagged Activity',
          tone: 'bg-bad/20 text-bad border-bad/40',
          icon: AlertTriangle,
        }
    }
  }

  const status = getStatusBadge()
  const StatusIcon = status.icon

  return (
    <div
      className={`fixed bottom-4 right-4 z-40 transition-all duration-300 ${
        isMinimized ? 'w-44' : 'w-64 sm:w-72'
      } rounded-2xl border border-white/15 bg-base/90 p-2 shadow-2xl backdrop-blur-xl`}
    >
      {/* Header bar */}
      <div className="flex items-center justify-between px-2 py-1 mb-1.5">
        <div className="flex items-center gap-1.5">
          <span className="relative flex size-2">
            <span
              className={`absolute inline-flex size-full animate-ping rounded-full ${
                hasPermission ? 'bg-good opacity-75' : 'bg-bad opacity-75'
              }`}
            />
            <span
              className={`relative inline-flex size-2 rounded-full ${
                hasPermission ? 'bg-good' : 'bg-bad'
              }`}
            />
          </span>
          <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
            Local AI Proctor
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <span
            className="inline-flex items-center gap-1 text-[10px] text-muted"
            title={hasMicPermission ? 'Audio monitoring active' : 'Microphone unavailable'}
          >
            {hasMicPermission ? (
              <Mic className="size-3 text-good" />
            ) : (
              <MicOff className="size-3 text-flag" />
            )}
          </span>
          <button
            type="button"
            onClick={() => setIsMinimized((prev) => !prev)}
            className="text-muted hover:text-ink p-1 rounded transition-colors"
            title={isMinimized ? 'Expand Camera' : 'Minimize Camera'}
          >
            {isMinimized ? <Maximize2 className="size-3.5" /> : <Minimize2 className="size-3.5" />}
          </button>
        </div>
      </div>

      {/* Video stream container */}
      <div
        className={`relative overflow-hidden rounded-xl bg-black border border-white/10 ${
          isMinimized ? 'h-24' : 'h-36 sm:h-40'
        }`}
      >
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted
          className={`size-full object-cover -scale-x-100 ${
            hasPermission ? 'opacity-100' : 'opacity-0'
          }`}
        />

        {/* Permission Denied / Error state */}
        {hasPermission === false && (
          <div className="absolute inset-0 flex flex-col items-center justify-center p-3 text-center bg-black/90">
            <CameraOff className="size-6 text-bad mb-1.5" />
            <p className="text-[11px] text-bad font-medium mb-2 leading-tight">
              {errorMessage || 'Camera required'}
            </p>
            <button
              type="button"
              onClick={() => void startCamera()}
              className="inline-flex items-center gap-1 rounded bg-white/10 px-2 py-1 text-[11px] text-ink hover:bg-white/20 transition-colors"
            >
              <RefreshCw className="size-3" /> Retry
            </button>
          </div>
        )}

        {/* Loading / Connecting state */}
        {hasPermission === null && (
          <div className="absolute inset-0 flex flex-col items-center justify-center p-3 text-center bg-black/80">
            <Camera className="size-6 text-cyan animate-pulse mb-1" />
            <p className="text-[11px] text-muted">Connecting camera & mic...</p>
          </div>
        )}

        {/* Live Status overlay pill */}
        {hasPermission && (
          <div className="absolute bottom-2 left-2 right-2 flex items-center justify-between pointer-events-none gap-1.5">
            <div
              className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[10px] font-medium border backdrop-blur-md ${status.tone}`}
            >
              <StatusIcon className="size-3 shrink-0" />
              <span className="truncate max-w-[130px]">{status.label}</span>
            </div>

            {hasMicPermission && (
              <div
                className="flex items-center gap-1 rounded-full bg-black/60 px-2 py-1 backdrop-blur-md"
                title={`Mic level: ${audioLevel}%`}
              >
                <div className="h-1.5 w-8 overflow-hidden rounded-full bg-white/20">
                  <div
                    className={`h-full transition-all duration-150 ${
                      audioLevel >= 16 ? 'bg-flag' : 'bg-good'
                    }`}
                    style={{ width: `${Math.min(100, audioLevel)}%` }}
                  />
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Warning banner underneath if flagged */}
      {!isMinimized && activeAlert && (
        <div className="mt-2 rounded-lg bg-bad/10 border border-bad/30 p-1.5 text-left">
          <p className="text-[11px] text-bad font-medium flex items-center gap-1 leading-tight">
            <AlertTriangle className="size-3 shrink-0" />
            <span>{activeAlert.reason}</span>
          </p>
        </div>
      )}
    </div>
  )
}
