import { AsyncLocalStorage } from 'async_hooks';

/**
 * ES-1040: a short-lived memo for one RD/CD preview batch. The year-closing preview works out each member from the same
 * few queries over and over (the RD rules were read about 40 times per member, the year bounds and the ledger inputs several
 * times each). Inside withRdMemo() the same key is read once and shared by every call that runs in that batch; outside it
 * nothing is cached, so closing, posting and every single-member screen still read fresh data.
 */
const store = new AsyncLocalStorage<Map<string, Promise<unknown>>>();

/** Runs fn with a fresh memo (or inside the memo already active). */
export function withRdMemo<T>(fn: () => Promise<T>): Promise<T> {
    return store.getStore() ? fn() : store.run(new Map(), fn);
}

/** The value for `key`, computed once per active memo; computed every time when no memo is active. */
export function rdMemo<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const s = store.getStore();
    if (!s) return fn();
    let p = s.get(key);
    if (!p) { p = fn(); s.set(key, p); }
    return p as Promise<T>;
}

/** Puts a value into the active memo (a page prefetch); does nothing outside a memo. */
export function rdMemoSet(key: string, value: unknown): void {
    store.getStore()?.set(key, Promise.resolve(value));
}
