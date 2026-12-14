// Main-thread handle to the search worker. Correlates request/response
// by an incrementing id so callers get plain promises. Degrades to a
// no-op (empty results) if Worker construction fails — search then just
// falls back to the in-memory item filter in App.

export interface MessageDoc {
  id: string;
  roomId: string;
  roomName: string;
  sender: string;
  body: string;
  ts: number;
}

export type MessageHit = MessageDoc;

const REQUEST_TIMEOUT_MS = 15_000;

export class SearchIndex {
  private worker: Worker | null = null;
  private nextId = 1;
  private pending = new Map<number, {
    resolve: (v: unknown) => void;
    reject: (e: unknown) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  readonly dbName: string;

  constructor(dbName = 'wukkiemail-search') {
    this.dbName = dbName;
    try {
      this.worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
      this.worker.onmessage = (e: MessageEvent) => {
        const { reqId, hits, error } = e.data ?? {};
        const p = this.pending.get(reqId);
        if (!p) return;
        clearTimeout(p.timer);
        this.pending.delete(reqId);
        if (error) p.reject(new Error(error));
        else p.resolve(hits ?? true);
      };
      this.worker.onerror = (ev: ErrorEvent) => {
        const err = new Error(ev.message || 'Search worker failed');
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(err);
        }
        this.pending.clear();
      };
      // Configure the per-account IndexedDB name before any read/write.
      // Worker postMessage is FIFO so this always runs first.
      this.worker.postMessage({ type: 'init', reqId: 0, dbName: this.dbName });
    } catch {
      this.worker = null;
    }
  }

  private call<T>(payload: Record<string, unknown>): Promise<T> {
    if (!this.worker) return Promise.resolve(([] as unknown) as T);
    const reqId = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(reqId)) {
          reject(new Error('Search worker timed out'));
        }
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(reqId, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.worker!.postMessage({ ...payload, reqId });
    });
  }

  addMessages(docs: MessageDoc[]): Promise<void> {
    if (!docs.length) return Promise.resolve();
    return this.call<void>({ type: 'put', docs });
  }

  // Structured search: text terms match body/room (AND), from terms match
  // sender (AND). Room-level predicates are applied by the caller.
  search(parts: { text: string[]; from: string[] }, limit = 50): Promise<MessageHit[]> {
    return this.call<MessageHit[]>({ type: 'search', text: parts.text, from: parts.from, limit });
  }

  clear(): Promise<void> {
    return this.call<void>({ type: 'clear' });
  }

  async deleteDatabase(): Promise<void> {
    try {
      // call() no-ops when the worker is gone (destroy() during sign-out),
      // which would silently skip the deletion — go direct in that case.
      if (!this.worker) throw new Error('search worker destroyed');
      await this.call<void>({ type: 'delete' });
    } catch {
      // Fallback: delete directly if worker already died
      try {
        await new Promise<void>((resolve) => {
          const req = window.indexedDB.deleteDatabase(this.dbName);
          req.onsuccess = req.onerror = req.onblocked = () => resolve();
        });
      } catch { /* ignore */ }
    }
  }

  destroy(): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('SearchIndex destroyed'));
    }
    this.pending.clear();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }
}
