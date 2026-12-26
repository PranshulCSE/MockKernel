import { Queue } from 'bullmq';
import { getEnvConfig } from '../config/env.js';
import { getRedisClient, isRedisReady } from '../config/redis.js';
import { executeInlineJudge0 } from '../services/inlineJudge0Executor.js';
import { HttpError } from '../utils/http.js';

export interface SubmissionJobTestCase {
  testCaseId: string;
  input: string;
  expectedOutput: string;
}

export interface SubmissionJobData {
  submissionId: string;
  testCases: SubmissionJobTestCase[];
  cpuTimeLimit?: number;
  memoryLimit?: number;
}

let submissionQueue: Queue<SubmissionJobData> | null = null;

function getSubmissionQueue(): Queue<SubmissionJobData> {
  if (!submissionQueue) {
    const { submissionQueueName } = getEnvConfig();
    submissionQueue = new Queue<SubmissionJobData>(submissionQueueName, {
      connection: getRedisClient(),
      defaultJobOptions: {
        attempts: 3,
        backoff: {
          type: 'exponential',
          delay: 2000,
        },
        removeOnComplete: 100,
        removeOnFail: 500,
      },
    });
  }
  return submissionQueue;
}

export type LocalWorkerDispatcher = (jobData: SubmissionJobData) => boolean;

let localWorkerDispatcher: LocalWorkerDispatcher | null = null;

/** Registers an optional local child-process worker dispatcher for non-Redis local dev. */
export function registerLocalWorkerDispatcher(
  dispatcher: LocalWorkerDispatcher | null
): void {
  localWorkerDispatcher = dispatcher;
}

/** Enqueues a code execution job, or falls back to direct local/inline execution. */
export async function enqueueSubmission(jobData: SubmissionJobData): Promise<string> {
  if (!isRedisReady()) {
    if (localWorkerDispatcher) {
      let dispatched = false;
      try {
        dispatched = localWorkerDispatcher(jobData);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new HttpError(
          503,
          'QUEUE_UNAVAILABLE',
          `Submission execution queue is unavailable: ${message}`
        );
      }
      if (dispatched) {
        return `local-${jobData.submissionId}`;
      }
    }

    // Serverless fallback (e.g., Vercel) when standalone Worker package is absent
    try {
      await executeInlineJudge0(jobData);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new HttpError(
        503,
        'QUEUE_UNAVAILABLE',
        `Inline Judge0 execution failed: ${message}`
      );
    }
    return `inline-${jobData.submissionId}`;
  }

  const client = getRedisClient();
  if (client.status !== 'ready') {
    try {
      if (client.status === 'wait') {
        await client.connect();
      }
    } catch {
      throw new HttpError(
        503,
        'QUEUE_UNAVAILABLE',
        'Submission execution queue is temporarily unavailable.'
      );
    }
    if ((client.status as string) !== 'ready') {
      throw new HttpError(
        503,
        'QUEUE_UNAVAILABLE',
        'Submission execution queue is temporarily unavailable.'
      );
    }
  }

  try {
    const queue = getSubmissionQueue();
    const job = await queue.add('execute-submission', jobData, {
      jobId: jobData.submissionId,
    });
    return job.id ?? jobData.submissionId;
  } catch (err) {
    if (err instanceof HttpError) {
      throw err;
    }
    throw new HttpError(
      503,
      'QUEUE_UNAVAILABLE',
      'Failed to enqueue submission for execution.'
    );
  }
}

export async function closeSubmissionQueue(): Promise<void> {
  if (submissionQueue) {
    await submissionQueue.close();
    submissionQueue = null;
  }
}
