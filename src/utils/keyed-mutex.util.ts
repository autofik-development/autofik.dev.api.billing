/**
 * Runs async tasks one at a time per key, in arrival order.
 *
 * The billing flows are read-check-write sequences (e.g. "no pending request
 * exists" -> create one, "request is pending" -> approve it). Without
 * serialisation two concurrent callers both pass the check and both write.
 *
 * Scope: this serialises callers inside ONE process. It does not protect
 * against two service instances racing each other; that needs an atomic
 * conditional write / unique index in MongoDB (see the TODO on
 * BillingEntity.sourceEventId).
 */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const result = previous.then(task);
    // The tail must never reject, otherwise one failed task would poison the key.
    const tail = (async (): Promise<void> => {
      try {
        await result;
      } catch {
        // surfaced to the caller through `result`; the queue itself carries on
      }
    })();
    this.tails.set(key, tail);

    try {
      return await result;
    } finally {
      if (this.tails.get(key) === tail) {
        this.tails.delete(key);
      }
    }
  }
}

export const billingLocks = new KeyedMutex();
