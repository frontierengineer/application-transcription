import type { Result, StoreChange, Subscription } from '../../../application';
import { registration } from '../../surface.ts';
import translations from '../../translations.json';

const texts: Record<string, string> = translations.en;

// The application's store, as a view sees it, in the page: JSON only. A test
// sets failWrites to make the next writes answer that Failure.
const store = {
  values: new Map<string, unknown>(),
  watchers: new Set<{ prefix: string; handler: (change: StoreChange) => void }>(),
  failWrites: '',
  tell(change: StoreChange): void {
    for (const { prefix, handler } of [...store.watchers]) if (change.key.startsWith(prefix)) handler(change);
  },
  async getJson(key: string): Promise<Result<unknown>> {
    return { ok: true, value: store.values.has(key) ? structuredClone(store.values.get(key)) : null };
  },
  async putJson(options: { key: string; value: unknown }): Promise<Result> {
    if (store.failWrites !== '') return { ok: false, message: store.failWrites, retriable: true };
    store.values.set(options.key, structuredClone(options.value));
    store.tell({ key: options.key, kind: 'written' });
    return { ok: true, value: undefined };
  },
  async delete(key: string): Promise<Result> {
    if (store.failWrites !== '') return { ok: false, message: store.failWrites, retriable: true };
    store.values.delete(key);
    store.tell({ key, kind: 'deleted' });
    return { ok: true, value: undefined };
  },
  async list(prefix: string): Promise<Result<string[]>> {
    return { ok: true, value: [...store.values.keys()].filter((key) => key.startsWith(prefix)).sort() };
  },
  watch(prefix: string, handler: (change: StoreChange) => void): Subscription {
    const watcher = { prefix, handler };
    store.watchers.add(watcher);
    return { unsubscribe: () => { store.watchers.delete(watcher); } };
  },
  // Writes as another surface or the worker would: straight to the store.
  put(key: string, value: unknown): void {
    store.values.set(key, structuredClone(value));
    store.tell({ key, kind: 'written' });
  },
};

const unmounts: (() => void)[] = [];
const context = () => ({
  applicationId: 'github.com/frontierengineer/application-transcription',
  store,
  translate: (token: string) => texts[token] ?? token,
  currentSurface: { language: () => 'en-GB' },
  lifecycle: { onFocus: () => ({ unsubscribe() {} }), onBlur: () => ({ unsubscribe() {} }), isFocused: () => true, onUnmount: (callback: () => void) => { unmounts.push(callback); return { unsubscribe() {} }; } },
}) as never;

Object.assign(window, {
  store,
  mountView(which: 'configuration' | keyof typeof registration.panels) {
    return which === 'configuration' ? registration.configuration.mount(context()) : registration.panels[which].mount(context());
  },
  unmount() {
    for (const callback of unmounts.splice(0)) callback();
  },
});
