import {
  FaceLandmarker,
  FilesetResolver,
  type FaceLandmarkerResult,
} from '@mediapipe/tasks-vision'
import type { ObjectDetection } from '@tensorflow-models/coco-ssd'

export type ProctorViolationType =
  | 'clean'
  | 'no_face_detected'
  | 'multiple_faces_detected'
  | 'multiple_people_detected'
  | 'electronic_device_present'
  | 'book_detected'
  | 'suspicious_gaze'
  | 'audio_detected'
  | 'camera_disabled'

export type GazeDirection = 'center' | 'left' | 'right' | 'up' | 'down'

export interface FaceGazeEvaluation {
  facesCount: number
  gazeDirection: GazeDirection
  flagged: boolean
  type: 'clean' | 'no_face_detected' | 'multiple_faces_detected' | 'suspicious_gaze'
  reason: string
  confidence: number
  suspicionScore: number
  details: string
}

export interface ObjectScanEvaluation {
  detectedObjects: string[]
  personCount: number
  flagged: boolean
  type: 'clean' | 'electronic_device_present' | 'book_detected' | 'multiple_people_detected'
  reason: string
  confidence: number
  suspicionScore: number
  details: string
}

const FACE_LANDMARKER_MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task'

export type ModelLoadState = 'idle' | 'loading' | 'ready' | 'failed'

export interface ProctorModelsSnapshot {
  faceState: ModelLoadState
  cocoState: ModelLoadState
  faceError?: string
  cocoError?: string
  overall: 'idle' | 'loading' | 'ready' | 'partial' | 'failed'
}

type SnapshotListener = (snapshot: ProctorModelsSnapshot) => void

let cachedFaceLandmarker: FaceLandmarker | null = null
let cachedCocoDetector: ObjectDetection | null = null
let faceLandmarkerPromise: Promise<FaceLandmarker> | null = null
let cocoDetectorPromise: Promise<ObjectDetection> | null = null
let preloadAllPromise: Promise<{
  faceLandmarker: FaceLandmarker | null
  cocoDetector: ObjectDetection | null
}> | null = null

let faceState: ModelLoadState = 'idle'
let cocoState: ModelLoadState = 'idle'
let faceError: string | undefined
let cocoError: string | undefined
let lastMonotonicTimestamp = 0

const listeners = new Set<SnapshotListener>()

function computeOverallState(): ProctorModelsSnapshot['overall'] {
  if (faceState === 'loading' || cocoState === 'loading') return 'loading'
  if (faceState === 'ready' && cocoState === 'ready') return 'ready'
  if (faceState === 'ready' || cocoState === 'ready') return 'partial'
  if (faceState === 'failed' && cocoState === 'failed') return 'failed'
  return 'idle'
}

export function getProctorModelsSnapshot(): ProctorModelsSnapshot {
  return {
    faceState,
    cocoState,
    faceError,
    cocoError,
    overall: computeOverallState(),
  }
}

function notifyModelListeners(): void {
  const snap = getProctorModelsSnapshot()
  listeners.forEach((listener) => {
    try {
      listener(snap)
    } catch {
      // Ignore subscriber UI cleanup errors
    }
  })
}

/** Subscribes to AI model preload progress changes and returns an unsubscribe function. */
export function subscribeProctorModels(listener: SnapshotListener): () => void {
  listeners.add(listener)
  listener(getProctorModelsSnapshot())
  return () => {
    listeners.delete(listener)
  }
}

export function getCachedFaceLandmarker(): FaceLandmarker | null {
  return cachedFaceLandmarker
}

export function getCachedCocoSsdDetector(): ObjectDetection | null {
  return cachedCocoDetector
}

/** Ensures strictly monotonic frame timestamps across singleton FaceLandmarker reuse. */
export function nextMonotonicVideoTimestamp(): number {
  const now = performance.now()
  const next = now > lastMonotonicTimestamp ? now : lastMonotonicTimestamp + 1
  lastMonotonicTimestamp = next
  return next
}

/**
 * Loads Google MediaPipe FaceLandmarker using local WASM assets first,
 * falling back to MediaPipe's CDN if local assets are unavailable.
 */
export async function createMediaPipeFaceLandmarker(): Promise<FaceLandmarker> {
  let vision
  try {
    const probe = await fetch('/mediapipe/wasm/vision_wasm_internal.wasm', { method: 'HEAD' })
    const contentType = probe.headers.get('content-type') || ''
    if (probe.ok && !contentType.includes('text/html')) {
      vision = await FilesetResolver.forVisionTasks('/mediapipe/wasm')
    } else {
      vision = await FilesetResolver.forVisionTasks()
    }
  } catch {
    vision = await FilesetResolver.forVisionTasks()
  }

  const baseOptions = {
    modelAssetPath: FACE_LANDMARKER_MODEL_URL,
  }

  try {
    return await FaceLandmarker.createFromOptions(vision, {
      baseOptions: { ...baseOptions, delegate: 'GPU' },
      runningMode: 'VIDEO',
      numFaces: 3,
      minFaceDetectionConfidence: 0.5,
      minFacePresenceConfidence: 0.5,
      minTrackingConfidence: 0.5,
      outputFaceBlendshapes: true,
      outputFacialTransformationMatrixes: true,
    })
  } catch {
    return await FaceLandmarker.createFromOptions(vision, {
      baseOptions: { ...baseOptions, delegate: 'CPU' },
      runningMode: 'VIDEO',
      numFaces: 3,
      minFaceDetectionConfidence: 0.5,
      minFacePresenceConfidence: 0.5,
      minTrackingConfidence: 0.5,
      outputFaceBlendshapes: true,
      outputFacialTransformationMatrixes: true,
    })
  }
}

/**
 * Lazily loads TensorFlow.js and the lightweight COCO-SSD model for periodic
 * object detection (cell phone, book, second person).
 */
export async function createCocoSsdDetector(): Promise<ObjectDetection> {
  const tf = await import('@tensorflow/tfjs')
  await tf.ready()
  const cocoSsd = await import('@tensorflow-models/coco-ssd')
  return await cocoSsd.load({ base: 'lite_mobilenet_v2' })
}

/**
 * Preloads and caches both MediaPipe FaceLandmarker and TensorFlow COCO-SSD
 * as singletons so navigating from Pre-Flight into the Arena starts immediately.
 */
export function preloadProctoringModels(options?: {
  forceRetry?: boolean
}): Promise<{ faceLandmarker: FaceLandmarker | null; cocoDetector: ObjectDetection | null }> {
  const forceRetry = Boolean(options?.forceRetry)

  if (forceRetry) {
    if (faceState === 'failed') {
      faceLandmarkerPromise = null
      faceError = undefined
    }
    if (cocoState === 'failed') {
      cocoDetectorPromise = null
      cocoError = undefined
    }
    preloadAllPromise = null
  }

  if (preloadAllPromise) {
    return preloadAllPromise
  }

  if (!faceLandmarkerPromise) {
    faceState = cachedFaceLandmarker ? 'ready' : 'loading'
    faceError = undefined
    faceLandmarkerPromise = cachedFaceLandmarker
      ? Promise.resolve(cachedFaceLandmarker)
      : createMediaPipeFaceLandmarker()
          .then((model) => {
            cachedFaceLandmarker = model
            faceState = 'ready'
            notifyModelListeners()
            return model
          })
          .catch((err) => {
            faceState = 'failed'
            faceError = err instanceof Error ? err.message : 'Failed to load MediaPipe FaceLandmarker'
            notifyModelListeners()
            throw err
          })
  }

  if (!cocoDetectorPromise) {
    cocoState = cachedCocoDetector ? 'ready' : 'loading'
    cocoError = undefined
    cocoDetectorPromise = cachedCocoDetector
      ? Promise.resolve(cachedCocoDetector)
      : createCocoSsdDetector()
          .then((model) => {
            cachedCocoDetector = model
            cocoState = 'ready'
            notifyModelListeners()
            return model
          })
          .catch((err) => {
            cocoState = 'failed'
            cocoError = err instanceof Error ? err.message : 'Failed to load TensorFlow COCO-SSD'
            notifyModelListeners()
            throw err
          })
  }

  notifyModelListeners()

  preloadAllPromise = Promise.allSettled([faceLandmarkerPromise, cocoDetectorPromise]).then(
    ([faceRes, cocoRes]) => {
      notifyModelListeners()
      return {
        faceLandmarker: faceRes.status === 'fulfilled' ? faceRes.value : null,
        cocoDetector: cocoRes.status === 'fulfilled' ? cocoRes.value : null,
      }
    },
  )

  return preloadAllPromise
}

function getBlendshapeScore(
  categories: Array<{ categoryName: string; score: number }> | undefined,
  name: string,
): number {
  if (!categories) return 0
  const found = categories.find((c) => c.categoryName === name)
  return found ? found.score : 0
}

/**
 * Evaluates a single MediaPipe FaceLandmarkerResult for missing face,
 * multiple faces, head pose turns, and eye gaze deviations.
 */
export function evaluateFaceLandmarks(result: FaceLandmarkerResult): FaceGazeEvaluation {
  const facesCount = result.faceLandmarks?.length ?? 0

  if (facesCount === 0) {
    return {
      facesCount: 0,
      gazeDirection: 'center',
      flagged: true,
      type: 'no_face_detected',
      reason: 'No face detected in camera frame',
      confidence: 95,
      suspicionScore: 75,
      details: 'Candidate appears to have stepped away or camera view is obstructed.',
    }
  }

  if (facesCount > 1) {
    return {
      facesCount,
      gazeDirection: 'center',
      flagged: true,
      type: 'multiple_faces_detected',
      reason: `Multiple faces detected (${facesCount} people in frame)`,
      confidence: 95,
      suspicionScore: 92,
      details: `${facesCount} faces detected simultaneously in the webcam stream.`,
    }
  }

  const landmarks = result.faceLandmarks[0]!
  const nose = landmarks[1]
  const leftCheek = landmarks[234]
  const rightCheek = landmarks[454]
  const forehead = landmarks[10]
  const chin = landmarks[152]
  const leftEyeOuter = landmarks[33]
  const rightEyeOuter = landmarks[263]

  let gazeDirection: GazeDirection = 'center'
  let headScore = 0

  if (nose && leftCheek && rightCheek && forehead && chin && leftEyeOuter && rightEyeOuter) {
    const leftDist = Math.abs(nose.x - leftCheek.x)
    const rightDist = Math.abs(rightCheek.x - nose.x)
    const yawRatio = (leftDist - rightDist) / Math.max(0.001, leftDist + rightDist)

    const midEyeY = (leftEyeOuter.y + rightEyeOuter.y) / 2
    const faceHeight = Math.max(0.01, chin.y - forehead.y)
    const noseRelativeY = (nose.y - midEyeY) / faceHeight

    if (yawRatio > 0.34) {
      gazeDirection = 'left'
      headScore = Math.min(100, Math.round((yawRatio - 0.2) * 140))
    } else if (yawRatio < -0.34) {
      gazeDirection = 'right'
      headScore = Math.min(100, Math.round((Math.abs(yawRatio) - 0.2) * 140))
    } else if (noseRelativeY > 0.42) {
      gazeDirection = 'down'
      headScore = Math.min(100, Math.round((noseRelativeY - 0.32) * 260))
    } else if (noseRelativeY < 0.13) {
      gazeDirection = 'up'
      headScore = Math.min(100, Math.round((0.2 - noseRelativeY) * 240))
    }
  }

  // Augment with eye-gaze blendshapes when available
  const blendshapes = result.faceBlendshapes?.[0]?.categories
  const eyeLookDown =
    (getBlendshapeScore(blendshapes, 'eyeLookDownLeft') +
      getBlendshapeScore(blendshapes, 'eyeLookDownRight')) /
    2
  const eyeLookLeft =
    (getBlendshapeScore(blendshapes, 'eyeLookOutLeft') +
      getBlendshapeScore(blendshapes, 'eyeLookInRight')) /
    2
  const eyeLookRight =
    (getBlendshapeScore(blendshapes, 'eyeLookInLeft') +
      getBlendshapeScore(blendshapes, 'eyeLookOutRight')) /
    2

  let eyeScore = 0
  if (gazeDirection === 'center') {
    if (eyeLookDown > 0.62) {
      gazeDirection = 'down'
      eyeScore = Math.round(eyeLookDown * 95)
    } else if (eyeLookLeft > 0.64) {
      gazeDirection = 'left'
      eyeScore = Math.round(eyeLookLeft * 90)
    } else if (eyeLookRight > 0.64) {
      gazeDirection = 'right'
      eyeScore = Math.round(eyeLookRight * 90)
    }
  }

  if (gazeDirection !== 'center' && gazeDirection !== 'up') {
    const suspicionScore = Math.max(55, Math.min(90, Math.max(headScore, eyeScore)))
    return {
      facesCount: 1,
      gazeDirection,
      flagged: true,
      type: 'suspicious_gaze',
      reason: `Candidate looking ${gazeDirection} away from screen`,
      confidence: Math.max(70, suspicionScore),
      suspicionScore,
      details: `Sustained head movement or eye gaze detected toward ${gazeDirection}.`,
    }
  }

  return {
    facesCount: 1,
    gazeDirection,
    flagged: false,
    type: 'clean',
    reason: 'Candidate verified and focused on screen',
    confidence: 98,
    suspicionScore: 0,
    details: 'Single face centered and attentive.',
  }
}

/**
 * Runs COCO-SSD object detection on a video element and checks for phones,
 * books/notes, or more than one person.
 */
export async function scanObjectsWithCocoSsd(
  model: ObjectDetection,
  video: HTMLVideoElement,
): Promise<ObjectScanEvaluation> {
  const predictions = await model.detect(video, 10, 0.42)
  const detectedObjects = Array.from(
    new Set(predictions.map((p) => `${p.class} (${Math.round(p.score * 100)}%)`)),
  )

  const phone = predictions.find((p) => p.class === 'cell phone' && p.score >= 0.45)
  if (phone) {
    const confidence = Math.round(phone.score * 100)
    return {
      detectedObjects,
      personCount: predictions.filter((p) => p.class === 'person' && p.score >= 0.5).length,
      flagged: true,
      type: 'electronic_device_present',
      reason: `Cell phone detected in camera frame (${confidence}% confidence)`,
      confidence,
      suspicionScore: Math.max(88, confidence),
      details: `COCO-SSD detected unauthorized mobile device ("cell phone").`,
    }
  }

  const persons = predictions.filter((p) => p.class === 'person' && p.score >= 0.5)
  if (persons.length > 1) {
    const avgScore = Math.round(
      (persons.reduce((sum, p) => sum + p.score, 0) / persons.length) * 100,
    )
    return {
      detectedObjects,
      personCount: persons.length,
      flagged: true,
      type: 'multiple_people_detected',
      reason: `${persons.length} people detected in camera frame`,
      confidence: avgScore,
      suspicionScore: 90,
      details: `COCO-SSD detected ${persons.length} people in view.`,
    }
  }

  const book = predictions.find((p) => p.class === 'book' && p.score >= 0.48)
  if (book) {
    const confidence = Math.round(book.score * 100)
    return {
      detectedObjects,
      personCount: persons.length,
      flagged: true,
      type: 'book_detected',
      reason: `Book or printed material detected in frame (${confidence}% confidence)`,
      confidence,
      suspicionScore: Math.max(75, confidence),
      details: 'COCO-SSD detected a book or study notes in the workspace.',
    }
  }

  return {
    detectedObjects,
    personCount: persons.length,
    flagged: false,
    type: 'clean',
    reason: 'No unauthorized objects detected',
    confidence: 95,
    suspicionScore: 0,
    details: 'Workspace clear of phones, books, and extra people.',
  }
}

export interface AudioSample {
  volume: number // 0..100
  voiceEnergy: number // 0..100
  isSpeaking: boolean
}

/**
 * Monitors microphone audio levels using the browser's native Web Audio API
 * (AudioContext + AnalyserNode) to detect talking or whispering.
 */
export class WebAudioProctorMonitor {
  private audioCtx: AudioContext | null = null
  private analyser: AnalyserNode | null = null
  private source: MediaStreamAudioSourceNode | null = null
  private timeData: Uint8Array<ArrayBuffer> | null = null
  private freqData: Uint8Array<ArrayBuffer> | null = null

  constructor(stream: MediaStream) {
    const audioTracks = stream.getAudioTracks()
    if (audioTracks.length === 0) return

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AudioCtx) return

    const ctx = new AudioCtx()
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {})
    }

    const analyser = ctx.createAnalyser()
    analyser.fftSize = 1024
    analyser.smoothingTimeConstant = 0.45

    const source = ctx.createMediaStreamSource(stream)
    source.connect(analyser)

    this.audioCtx = ctx
    this.analyser = analyser
    this.source = source
    this.timeData = new Uint8Array(new ArrayBuffer(analyser.fftSize))
    this.freqData = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount))
  }

  isReady(): boolean {
    return Boolean(this.audioCtx && this.analyser && this.timeData && this.freqData)
  }

  sampleLevel(): AudioSample {
    if (!this.audioCtx || !this.analyser || !this.timeData || !this.freqData) {
      return { volume: 0, voiceEnergy: 0, isSpeaking: false }
    }

    if (this.audioCtx.state === 'suspended') {
      void this.audioCtx.resume().catch(() => {})
    }

    this.analyser.getByteTimeDomainData(this.timeData)
    let sumSquares = 0
    for (let i = 0; i < this.timeData.length; i++) {
      const normalized = ((this.timeData[i] ?? 128) - 128) / 128
      sumSquares += normalized * normalized
    }
    const rms = Math.sqrt(sumSquares / this.timeData.length)
    const volume = Math.min(100, Math.round(rms * 280))

    // Focus on human speech frequencies (~100 Hz to 3500 Hz)
    this.analyser.getByteFrequencyData(this.freqData)
    const nyquist = this.audioCtx.sampleRate / 2
    const binHz = nyquist / this.freqData.length
    const startBin = Math.max(1, Math.floor(100 / binHz))
    const endBin = Math.min(this.freqData.length - 1, Math.ceil(3500 / binHz))

    let bandSum = 0
    let bandCount = 0
    for (let i = startBin; i <= endBin; i++) {
      bandSum += this.freqData[i] ?? 0
      bandCount++
    }
    const avgBand = bandCount > 0 ? bandSum / bandCount : 0
    const voiceEnergy = Math.min(100, Math.round((avgBand / 255) * 180))

    // Detect speaking or whispering while ignoring minor ambient noise
    const isSpeaking = volume >= 16 || (voiceEnergy >= 26 && volume >= 10)

    return { volume, voiceEnergy, isSpeaking }
  }

  dispose(): void {
    try {
      this.source?.disconnect()
      this.analyser?.disconnect()
      if (this.audioCtx && this.audioCtx.state !== 'closed') {
        void this.audioCtx.close().catch(() => {})
      }
    } catch {
      // ignore teardown errors
    } finally {
      this.source = null
      this.analyser = null
      this.audioCtx = null
      this.timeData = null
      this.freqData = null
    }
  }
}
