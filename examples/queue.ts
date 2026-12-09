import { createApp, type AppOptions, type AppRequestHandler, type WebhookJob } from 'forge-core/github';
import { createMemoryQueue, type MemoryQueue } from 'forge-core/queue';

/**
 * A webhook server whose handler work runs on an in-memory queue: two jobs at a
 * time, three attempts with backoff, then the dead-letter list. A full or closed
 * queue answers 503 so GitHub can redeliver; the delivery ID as the job key keeps
 * a redelivery from running alongside a job that is still retrying.
 */
export function createQueuedApp(options: Omit<AppOptions, 'schedule'>): { app: AppRequestHandler; queue: MemoryQueue<WebhookJob> } {
  const queue = createMemoryQueue<WebhookJob>({ handler: (job) => job.run(), concurrency: 2, maxAttempts: 3 });
  const app = createApp({
    ...options,
    schedule: (job) => {
      const queued = queue.enqueue(job, { key: job.deliveryId });
      if (!queued.ok) throw queued.error;
    },
  });
  return { app, queue };
}
