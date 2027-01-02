/** One state build per user at a time. Requests made meanwhile share one more build, so an older state never lands last. */
export function createPushQueue(build: (userId: string, chatId: string | null) => Promise<void>, debounceMs: number) {
  interface Queue { chatId: string | null; waiting: Array<() => void>; timer?: ReturnType<typeof setTimeout>; running: boolean }
  const queues = new Map<string, Queue>();

  async function flush(userId: string, queue: Queue): Promise<void> {
    queue.timer = undefined;
    if (queue.running) return;
    queue.running = true;
    try {
      while (queue.waiting.length && !queue.timer) {
        const waiting = queue.waiting.splice(0);
        try { await build(userId, queue.chatId); }
        finally { for (const done of waiting) done(); }
      }
    } finally {
      queue.running = false;
      if (!queue.waiting.length) queues.delete(userId);
    }
  }

  return (userId: string, chatId?: string | null): Promise<void> => new Promise((resolve) => {
    const queue = queues.get(userId) ?? { chatId: null, waiting: [], running: false };
    queues.set(userId, queue);
    queue.chatId = chatId ?? null;
    queue.waiting.push(resolve);
    clearTimeout(queue.timer);
    queue.timer = setTimeout(() => void flush(userId, queue), debounceMs);
  });
}
