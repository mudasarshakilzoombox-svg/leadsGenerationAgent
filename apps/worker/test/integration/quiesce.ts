import type { INestApplicationContext } from '@nestjs/common';
import type { QueueName } from '@lga/contracts';
import { QueueRegistry } from '@lga/core';
import { sleep } from '@lga/shared';

/**
 * Runs a suite's cleanup while the worker in this process is idle: a job still running could write
 * a row (a message event, say) between two deletes and break the cleanup.
 */
export async function whileQuiet(
  app: INestApplicationContext,
  names: readonly QueueName[],
  cleanup: () => Promise<void>,
): Promise<void> {
  const queues = names.map((name) => app.get(QueueRegistry).get(name));
  for (const queue of queues) {
    await queue.pause();
    await queue.drain(true);
  }
  try {
    for (let i = 0; i < 120; i++) {
      const active = await Promise.all(queues.map((q) => q.getActiveCount()));
      if (active.every((n) => n === 0)) break;
      await sleep(250);
    }
    await cleanup();
  } finally {
    for (const queue of queues) await queue.resume();
  }
}
