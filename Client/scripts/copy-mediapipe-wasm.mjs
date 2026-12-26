import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const clientRoot = resolve(__dirname, '..')
const wasmSourceDir = resolve(clientRoot, 'node_modules/@mediapipe/tasks-vision/wasm')
const wasmTargetDir = resolve(clientRoot, 'public/mediapipe/wasm')

const wasmFiles = [
  'vision_wasm_internal.js',
  'vision_wasm_internal.wasm',
  'vision_wasm_module_internal.js',
  'vision_wasm_module_internal.wasm',
]

if (!existsSync(wasmSourceDir)) {
  console.warn('[copy-mediapipe-wasm] @mediapipe/tasks-vision/wasm not found; skipping copy.')
  process.exit(0)
}

mkdirSync(wasmTargetDir, { recursive: true })

for (const file of wasmFiles) {
  const src = resolve(wasmSourceDir, file)
  const dest = resolve(wasmTargetDir, file)
  if (existsSync(src)) {
    copyFileSync(src, dest)
  }
}

console.log('[copy-mediapipe-wasm] Synced MediaPipe vision WASM assets to public/mediapipe/wasm')
