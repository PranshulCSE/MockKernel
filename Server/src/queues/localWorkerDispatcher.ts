import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { SubmissionJobData } from './submissionQueue.js';

function resolveWorkerDirectory(): string | null {
  if (process.env.WORKER_DIR) {
    const configured = resolve(process.cwd(), process.env.WORKER_DIR);
    if (existsSync(resolve(configured, 'package.json'))) {
      return configured;
    }
    return null;
  }

  const candidates = [
    resolve(process.cwd(), '..', 'Worker'),
    resolve(process.cwd(), 'Worker'),
  ];
  return candidates.find((dir) => existsSync(resolve(dir, 'package.json'))) ?? null;
}

/**
 * Runs a submission through the Worker package directly when Redis is not
 * available. The Worker uses Judge0 when JUDGE0_API_URL is configured,
 * otherwise it falls back to its local runner. The Worker writes the verdict
 * to MongoDB; the server's verdict watcher emits the result to the client.
 */
function startLocalSubmission(jobData: SubmissionJobData, workerDir: string): void {
  const compiledScript = resolve(workerDir, 'dist', 'scripts', 'processSubmission.js');
  const tsxCli = resolve(workerDir, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const sourceScript = resolve(workerDir, 'src', 'scripts', 'processSubmission.ts');

  let command: string;
  let args: string[];
  let useShell = false;

  if (existsSync(compiledScript)) {
    command = process.execPath;
    args = [compiledScript, jobData.submissionId];
  } else if (existsSync(tsxCli) && existsSync(sourceScript)) {
    command = process.execPath;
    args = [tsxCli, sourceScript, jobData.submissionId];
  } else {
    command = 'npm';
    args = ['run', 'process-submission', '--', jobData.submissionId];
    useShell = process.platform === 'win32';
  }

  const judge0ApiUrl = process.env.JUDGE0_API_URL?.trim();
  const useLocalRunner = !judge0ApiUrl || judge0ApiUrl === 'local';
  const childEnv = { ...process.env };
  if (useLocalRunner) {
    childEnv.USE_LOCAL_RUNNER = 'true';
  } else {
    delete childEnv.USE_LOCAL_RUNNER;
  }

  const child = spawn(command, args, {
    cwd: workerDir,
    env: childEnv,
    stdio: 'ignore',
    shell: useShell,
  });

  child.once('error', (err) => {
    console.error('[Server] Local submission runner failed to start:', err.message);
  });
  child.once('exit', (code) => {
    if (code !== null && code !== 0) {
      console.warn(
        `[Server] Local submission runner exited with code ${code} for ${jobData.submissionId}.`
      );
    }
  });
}

/** Dispatches a submission job to the sibling Worker package when available locally. */
export function dispatchToLocalWorker(jobData: SubmissionJobData): boolean {
  const workerDir = resolveWorkerDirectory();
  if (!workerDir) {
    return false;
  }
  startLocalSubmission(jobData, workerDir);
  return true;
}
