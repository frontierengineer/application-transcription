import type { Failure, Result, StoreChange, Subscription, ToastInput } from '../../../application';
import { registration } from '../../surface.ts';
import translations from '../../translations.json';

const texts: Record<string, string> = translations.en;

// The application's store, as a view sees it, in the page: JSON only. A test
// sets failWrites to make the next writes answer that Failure, and refused to
// make one that can be tried again one that cannot.
const store = {
  values: new Map<string, unknown>(),
  watchers: new Set<{ prefix: string; handler: (change: StoreChange) => void; lost?: (failure: Failure) => void }>(),
  failWrites: '',
  refused: false,
  failReads: '',
  tell(change: StoreChange): void {
    for (const { prefix, handler } of [...store.watchers]) if (change.key.startsWith(prefix)) handler(change);
  },
  failure: (message: string): Failure => ({ ok: false, message, retriable: !store.refused }),
  async getJson(key: string): Promise<Result<unknown>> {
    if (store.failReads !== '') return store.failure(store.failReads);
    return { ok: true, value: store.values.has(key) ? structuredClone(store.values.get(key)) : null };
  },
  async putJson(options: { key: string; value: unknown }): Promise<Result> {
    if (store.failWrites !== '') return store.failure(store.failWrites);
    store.values.set(options.key, structuredClone(options.value));
    store.tell({ key: options.key, kind: 'written' });
    return { ok: true, value: undefined };
  },
  async delete(key: string): Promise<Result> {
    if (store.failWrites !== '') return store.failure(store.failWrites);
    store.values.delete(key);
    store.tell({ key, kind: 'deleted' });
    return { ok: true, value: undefined };
  },
  async list(prefix: string): Promise<Result<string[]>> {
    return { ok: true, value: [...store.values.keys()].filter((key) => key.startsWith(prefix)).sort() };
  },
  watch(prefix: string, handler: (change: StoreChange) => void): Subscription {
    const watcher: { prefix: string; handler: (change: StoreChange) => void; lost?: (failure: Failure) => void } = { prefix, handler };
    store.watchers.add(watcher);
    return { unsubscribe: () => { store.watchers.delete(watcher); }, onLost: (lost) => { watcher.lost = lost; } };
  },
  // The connection drops: each watch that asked to be told is told so and hears no more.
  lose(): void {
    for (const watcher of [...store.watchers]) {
      if (watcher.lost === undefined) continue;
      store.watchers.delete(watcher);
      watcher.lost({ ok: false, message: 'The connection dropped.', retriable: true });
    }
  },
  // Writes as another surface or the worker would: straight to the store.
  put(key: string, value: unknown): void {
    store.values.set(key, structuredClone(value));
    store.tell({ key, kind: 'written' });
  },
};

const toasts: ToastInput[] = [];
const unmounts: (() => void)[] = [];
// What the trial of a wake word asks of this surface, and what answers it: a
// test sets live's answer and tells its events, and the phrase heard.
const speech = {
  id: 'heard-1' as string | undefined,
  applicationId: 'github.com/frontierengineer/application-transcription',
  refused: '',
  waits: [] as { input: unknown; left: boolean }[],
  cancelled: 0,
  tell: (_event: unknown): void => undefined,
  heard: (_message: unknown): void => undefined,
  lost: (_failure: Failure): void => undefined,
};
const preferences = new Map<string, unknown>();
// What the history's Insert and Copy hand the cursor and the clipboard; a test
// sets an answer to make the next ones fail.
const cursor = { inserted: [] as string[], answer: null as Failure | null };
const clipboard = { copied: [] as string[], answer: null as Failure | null };
// The Actions a view invoked, as application and action; a test sets an answer
// to make the next ones fail.
const actions = { invoked: [] as string[], answer: null as Failure | null };
const context = () => ({
  applicationId: 'github.com/frontierengineer/application-transcription',
  store,
  surfacePreferences: { get: (key: string) => preferences.get(key) ?? null, set: (key: string, value: unknown) => void preferences.set(key, value), delete: (key: string) => void preferences.delete(key) },
  speechTranscription: {
    live: async (_options: unknown, handler: (event: unknown) => void) => {
      speech.tell = handler;
      return { ok: true, value: { id: speech.id, applicationId: speech.applicationId, cancel: () => { speech.cancelled += 1; } } };
    },
  },
  methods: {
    subscribe: async (_application: string, method: string, input: unknown, handler: (message: unknown) => void) => {
      if (method !== 'wait-for-phrase') throw new Error(`no method ${method}`);
      if (speech.refused !== '') return { ok: false, message: speech.refused, retriable: false };
      const wait = { input, left: false };
      speech.waits.push(wait);
      speech.heard = handler;
      return { ok: true, value: { unsubscribe: () => { wait.left = true; }, onLost: (lost: (failure: Failure) => void) => { speech.lost = lost; } } };
    },
  },
  toasts: { show: async (toast: ToastInput) => { toasts.push(toast); return { ok: true, value: undefined }; } },
  cursor: { insertText: async (text: string): Promise<Result> => { if (cursor.answer !== null) return cursor.answer; cursor.inserted.push(text); return { ok: true, value: undefined }; } },
  actions: { invoke: async (applicationId: string, actionId: string): Promise<Result> => { actions.invoked.push(`${applicationId} ${actionId}`); return actions.answer ?? { ok: true, value: undefined }; } },
  clipboard: { copy: async (text: string): Promise<Result> => { if (clipboard.answer !== null) return clipboard.answer; clipboard.copied.push(text); return { ok: true, value: undefined }; } },
  translate: (token: string, values: Record<string, string | number> = {}) => (texts[token] ?? token).replace(/\{([a-z]\w*)\}/g, (whole: string, name: string) => (name in values ? String(values[name]) : whole)),
  currentSurface: { language: () => 'en-GB' },
  lifecycle: { onFocus: () => ({ unsubscribe() {} }), onBlur: () => ({ unsubscribe() {} }), isFocused: () => true, onUnmount: (callback: () => void) => { unmounts.push(callback); return { unsubscribe() {} }; } },
}) as never;

Object.assign(window, {
  store,
  speech,
  preferences,
  toasts,
  cursor,
  clipboard,
  actions,
  mountView(which: 'configuration' | keyof typeof registration.panels) {
    return which === 'configuration' ? registration.configuration.mount(context()) : registration.panels[which].mount(context());
  },
  unmount() {
    for (const callback of unmounts.splice(0)) callback();
  },
});
