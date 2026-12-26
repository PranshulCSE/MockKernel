import { Types } from 'mongoose';
import { getEnvConfig } from '../config/env.js';
import { type SupportedLanguage } from '../models/Problem.js';
import {
  Submission,
  type ITestCaseResult,
  type SubmissionVerdict,
} from '../models/Submission.js';
import { handleSubmissionCompleted } from '../services/verdictEmitter.js';
import type { SubmissionJobData } from '../queues/submissionQueue.js';

const LANGUAGE_ID_MAP: Record<SupportedLanguage, number> = {
  python: 71,
  cpp: 54,
  java: 62,
  javascript: 63,
};

interface Judge0ApiResponse {
  token?: string;
  stdout?: string | null;
  stderr?: string | null;
  compile_output?: string | null;
  message?: string | null;
  time?: string | null;
  memory?: number | null;
  status?: { id?: number; description?: string };
}

function decodeBase64Field(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined || value === '') {
    return undefined;
  }
  const compact = value.replace(/\s/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 !== 0) {
    return value;
  }
  const decoded = Buffer.from(compact, 'base64').toString('utf8');
  return decoded.includes('\uFFFD') ? value : decoded;
}

function mapStatusIdToVerdict(statusId: number | undefined): SubmissionVerdict {
  switch (statusId) {
    case 3:
      return 'ACCEPTED';
    case 4:
      return 'WRONG_ANSWER';
    case 5:
      return 'TLE';
    case 6:
      return 'COMPILE_ERROR';
    case 7:
    case 8:
    case 9:
    case 10:
    case 11:
    case 12:
      return 'RUNTIME_ERROR';
    default:
      return 'INTERNAL_ERROR';
  }
}

/**
 * Executes a submission directly against the configured Judge0 HTTP API when
 * Redis and the standalone Worker directory are unavailable (e.g. Vercel serverless).
 */
export async function executeInlineJudge0(jobData: SubmissionJobData): Promise<void> {
  const env = getEnvConfig();
  const baseUrl = env.judge0ApiUrl;
  if (!baseUrl || baseUrl === 'local') {
    throw new Error('JUDGE0_API_URL is not configured for serverless execution.');
  }

  const submission = await Submission.findById(jobData.submissionId).exec();
  if (!submission) {
    throw new Error(`Submission ${jobData.submissionId} was not found.`);
  }

  const languageId = LANGUAGE_ID_MAP[submission.language];
  if (!languageId) {
    throw new Error(`Unsupported language: ${submission.language}`);
  }

  await Submission.findByIdAndUpdate(jobData.submissionId, {
    $set: { verdict: 'RUNNING' },
  }).exec();

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (env.judge0ApiKey) {
    headers['X-Auth-Token'] = env.judge0ApiKey;
  }

  const results: ITestCaseResult[] = [];
  let overallVerdict: SubmissionVerdict = 'ACCEPTED';
  let maxRuntime = 0;
  let maxMemory = 0;
  let compileOutput: string | undefined;
  let lastToken: string | undefined;

  for (const tc of jobData.testCases) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);

    try {
      const response = await fetch(`${baseUrl}/submissions?base64_encoded=true&wait=true`, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          source_code: Buffer.from(submission.sourceCode, 'utf8').toString('base64'),
          language_id: languageId,
          stdin: Buffer.from(tc.input ?? '', 'utf8').toString('base64'),
          expected_output: Buffer.from(tc.expectedOutput ?? '', 'utf8').toString('base64'),
          ...(jobData.cpuTimeLimit !== undefined ? { cpu_time_limit: jobData.cpuTimeLimit } : {}),
          ...(jobData.memoryLimit !== undefined ? { memory_limit: jobData.memoryLimit } : {}),
        }),
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`Judge0 returned HTTP ${response.status}: ${text.slice(0, 200)}`);
      }

      const data = (await response.json()) as Judge0ApiResponse;
      lastToken = data.token ?? lastToken;

      const verdict = mapStatusIdToVerdict(data.status?.id);
      const passed = verdict === 'ACCEPTED';
      const parsedTime =
        data.time !== undefined && data.time !== null ? Number.parseFloat(data.time) : Number.NaN;
      const runtimeMs = Number.isFinite(parsedTime) ? Math.round(parsedTime * 1000) : undefined;
      const memoryKb = data.memory ?? undefined;
      const stdout = decodeBase64Field(data.stdout);
      const stderr = decodeBase64Field(data.stderr);
      const tcCompileOutput = decodeBase64Field(data.compile_output);

      if (tcCompileOutput !== undefined) {
        compileOutput = tcCompileOutput;
      }
      if (runtimeMs !== undefined && runtimeMs > maxRuntime) {
        maxRuntime = runtimeMs;
      }
      if (memoryKb !== undefined && memoryKb > maxMemory) {
        maxMemory = memoryKb;
      }

      if (verdict === 'COMPILE_ERROR') {
        overallVerdict = 'COMPILE_ERROR';
      } else if (!passed && overallVerdict === 'ACCEPTED') {
        overallVerdict = verdict;
      }

      results.push({
        testCase: new Types.ObjectId(tc.testCaseId),
        passed,
        verdict,
        ...(runtimeMs !== undefined ? { runtime: runtimeMs } : {}),
        ...(memoryKb !== undefined ? { memory: memoryKb } : {}),
        ...(stdout !== undefined ? { stdout } : {}),
        ...(stderr !== undefined ? { stderr } : {}),
      });

      if (verdict === 'COMPILE_ERROR' || verdict === 'TLE') {
        break;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  await Submission.findByIdAndUpdate(jobData.submissionId, {
    $set: {
      verdict: overallVerdict,
      runtime: maxRuntime,
      memory: maxMemory,
      testCaseResults: results,
      ...(lastToken ? { judge0Token: lastToken } : {}),
      ...(compileOutput !== undefined ? { compileOutput } : {}),
    },
  }).exec();

  await handleSubmissionCompleted(jobData.submissionId);
}
