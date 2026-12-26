# Vercel Deployment & CI/CD Setup (Interim before Oracle Cloud VM)

MockKernel is configured with GitHub Actions CI/CD (`.github/workflows/ci.yml` and `.github/workflows/deploy-vercel.yml`) plus Vercel configs for both `Client/` and `Server/`.

## 1. Automated CI (`ci.yml`)

Every push or pull request targeting `main` or `dev` runs three parallel quality gates:
- **Client**: `npm ci` → `npm run lint` → `npm run build` (automatically syncs MediaPipe WASM binaries to `public/mediapipe/wasm`)
- **Server**: `npm ci` → `npm run typecheck` → `npm test` → `npm run build`
- **Worker**: `npm ci` → `npm run typecheck` → `npm test` → `npm run build`

## 2. Vercel Deployment Setup

### Frontend (`Client` Project on Vercel)
- **Root Directory**: `Client`
- **Framework Preset**: Vite (`Client/vercel.json` handles SPA rewrites, Google OAuth COOP header, and MediaPipe `.wasm` `Content-Type: application/wasm`)
- **Environment Variables**:
  - `VITE_API_URL` = Your deployed Server URL (e.g. `https://mock-kernel-api.vercel.app`)
  - `VITE_GOOGLE_CLIENT_ID` = Google OAuth Client ID

### Backend API (`Server` Project on Vercel)
- **Root Directory**: `Server`
- **Entrypoint**: `Server/server.ts` (Vercel Express framework integration, configured via `Server/vercel.json`)
- **Environment Variables**:
  - `NODE_ENV=production`
  - `MONGODB_URI` = MongoDB Atlas connection string
  - `JWT_SECRET` = Long random secret (16+ chars)
  - `CORS_ORIGINS` = Deployed Client URL (no trailing slash)
  - `REDIS_ENABLED=false` (Vercel Serverless Functions are stateless; `Client/src/hooks/useSocket.ts` automatically falls back to HTTP polling)
  - `GROQ_API_KEY` (optional, for AI Mock Interviews)
  - `GOOGLE_CLIENT_ID` (optional, for Google Sign-In)
  - `JUDGE0_API_URL` (external Judge0 URL when executing code from serverless)

> Note: AI Proctoring (`@mediapipe/tasks-vision`, `@tensorflow-models/coco-ssd`, and Web Audio API) runs 100% inside the candidate's browser, requiring zero server GPU/API keys.

### GitHub Actions Auto-Deploy (`deploy-vercel.yml`)
Add these repository Secrets in GitHub (`Settings -> Secrets and variables -> Actions`) to enable automated deployment on pushes to `main`:
- `VERCEL_TOKEN`
- `VERCEL_ORG_ID`
- `VERCEL_PROJECT_ID` (Client Vercel Project ID)
- `VERCEL_SERVER_PROJECT_ID` (Optional: Server Vercel Project ID)
- `VITE_API_URL` (Secret or Variable)
- `VITE_GOOGLE_CLIENT_ID` (Secret or Variable)

## 3. Manual CLI Deploy (Vercel)

```bash
# Deploy Client
cd Client && npx vercel --prod

# Deploy Server
cd Server && npx vercel --prod
```

## 4. Future Migration to Oracle Cloud VM

When migrating to Oracle Cloud Infrastructure (OCI):
1. Point `Server` and `Worker` to Redis (`REDIS_ENABLED=true`, `REDIS_URL=...`) and local/Docker Judge0.
2. Run `Server` (`npm start`) and `Worker` (`npm start`) behind Nginx/Caddy with WebSocket (`Socket.io`) proxying enabled.
3. Point `Client`'s `VITE_API_URL` to the Oracle API domain (or host `Client/dist` directly on Nginx or keep `Client` on Vercel).
