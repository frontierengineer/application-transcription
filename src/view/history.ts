import type { PanelContext } from '../../../application';
import { type Dictated, dictatedOf, HISTORY_PREFIX, type Took } from '../history.ts';
import { text } from '../text.ts';
import { watchStore } from '../watching.ts';
import { ds, h, icon, info } from './dom.ts';
import { historyCss } from './styles.ts';

type Translate = (token: string, values?: Record<string, string | number>) => string;

const TOOK: Record<Took, { token: string; tone?: string }> = {
  typed: { token: 'history.typed' },
  'not-typed': { token: 'history.not_typed', tone: 'danger' },
  'cut-short': { token: 'history.cut_short', tone: 'warning' },
};

// The Dictation history panel: everything dictated on any Surface, newest
// first, with what took it, each to insert at the cursor, copy or delete, as
// kept in the Application's store, which every Surface shares.
export function mountHistory(context: PanelContext): void {
  const t: Translate = (token, values = {}) => text(context, token, values);
  const language = context.currentSurface.language();
  const entries = new Map<string, Dictated>();
  const alert = h('p', { role: 'alert' });
  const status = h('p', { role: 'status' });
  const list = ds('frontier-stack', { gap: '2' });
  let loaded = false;
  let queued = false;

  const said = (failed: string, done = ''): void => {
    alert.textContent = failed;
    status.textContent = done;
  };

  const when = (at: number): string => new Date(at).toLocaleString(language, { dateStyle: 'medium', timeStyle: 'short' });

  // A press here must not take the focus from where the words are to go.
  const keepFocus = (event: Event): void => event.preventDefault();

  const insert = async (dictated: Dictated): Promise<void> => {
    const inserted = await context.cursor.insertText(dictated.text);
    said(inserted.ok ? '' : t('history.not_inserted', { reason: inserted.message }));
  };

  // Runs the Action the key binding runs, so what stops it is the same press:
  // the control is named as the Action is, since the Panel is not told
  // whether dictation listens.
  const start = async (): Promise<void> => {
    const started = await context.actions.invoke(context.applicationId, 'dictate');
    said(started.ok ? '' : started.message);
  };

  const copy = async (dictated: Dictated): Promise<void> => {
    const copied = await context.clipboard.copy(dictated.text);
    said(copied.ok ? '' : t('history.not_copied', { reason: copied.message }), copied.ok ? t('history.copied') : '');
  };

  // Deleted from the store every Surface shares; the store's watch takes the
  // row away here and on every other Surface.
  const remove = async (key: string, button: HTMLButtonElement): Promise<void> => {
    button.disabled = true;
    const deleted = await context.store.delete(key);
    button.disabled = false;
    said(deleted.ok ? '' : t('history.not_deleted', { message: deleted.message }));
  };

  const row = (key: string, dictated: Dictated): HTMLElement => {
    const took = TOOK[dictated.took];
    return h('article', { class: 'dictated', 'data-dictated': key, 'data-took': dictated.took },
      ds('frontier-row', { class: 'head' },
        ds('frontier-badge', { 'data-tone': took.tone }, t(took.token)),
        h('time', { class: 'when', datetime: new Date(dictated.at).toISOString() }, when(dictated.at)),
      ),
      dictated.reason === '' ? null : h('p', { class: 'why' }, dictated.reason),
      h('p', { class: 'said' }, dictated.text),
      ds('frontier-row', { class: 'controls' },
        h('button', { type: 'button', 'data-variant': 'outline', 'data-size': 'small', ...info(t('history.insert'), t('history.insert_info')), onmousedown: keepFocus, onclick: () => void insert(dictated) }, t('history.insert')),
        h('button', { type: 'button', 'data-variant': 'outline', 'data-size': 'small', ...info(t('history.copy'), t('history.copy_info')), onclick: () => void copy(dictated) }, t('history.copy')),
        h('button', { type: 'button', 'data-variant': 'outline', 'data-size': 'small', ...info(t('history.delete'), t('history.delete_info')), onclick: (event: Event) => void remove(key, event.currentTarget as HTMLButtonElement) }, t('history.delete')),
      ),
    );
  };

  const clearing = h('button', { type: 'button', 'data-variant': 'outline', 'data-size': 'small', ...info(t('history.clear'), t('history.clear_info')) }, t('history.clear'));

  const empty = (): HTMLElement => ds('frontier-empty', {},
    icon('history'),
    h('h2', {}, t('history.empty_heading')),
    h('button', { type: 'button', 'data-variant': 'primary', ...info(t('history.start'), t('history.start_info')), onmousedown: keepFocus, onclick: () => void start() }, t('history.start')),
  );

  const draw = (): void => {
    queued = false;
    const newest = [...entries.entries()].sort(([a], [b]) => b.localeCompare(a));
    clearing.disabled = newest.length === 0;
    if (newest.length > 0) list.replaceChildren(...newest.map(([key, dictated]) => row(key, dictated)));
    else list.replaceChildren(loaded ? empty() : h('p', { class: 'muted' }, t('history.loading')));
  };
  const redraw = (): void => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(draw);
  };

  const read = async (key: string): Promise<void> => {
    const got = await context.store.getJson(key);
    if (!got.ok) {
      said(t('history.not_read', { message: got.message }));
      return;
    }
    const dictated = dictatedOf(got.value);
    if (dictated === null) entries.delete(key);
    else entries.set(key, dictated);
    redraw();
  };

  const clear = async (button: HTMLButtonElement): Promise<void> => {
    button.disabled = true;
    const keys = await context.store.list(HISTORY_PREFIX);
    const deleted = keys.ok ? await Promise.all(keys.value.map((key) => context.store.delete(key))) : [keys];
    button.disabled = entries.size === 0;
    const failed = deleted.find((each) => !each.ok);
    said(failed === undefined || failed.ok ? '' : t('history.not_cleared', { message: failed.message }));
  };

  clearing.addEventListener('click', () => void clear(clearing));
  document.body.append(h('style', {}, historyCss), ds('frontier-stack', { class: 'history', gap: '3' },
    ds('frontier-row', { class: 'top' }, h('h1', {}, t('history.heading')), clearing),
    alert, status, list,
  ));
  const readAll = async (): Promise<void> => {
    const keys = await context.store.list(HISTORY_PREFIX);
    if (!keys.ok) said(t('history.not_read', { message: keys.message }));
    else {
      for (const key of [...entries.keys()]) if (!keys.value.includes(key)) entries.delete(key);
      await Promise.all(keys.value.map((key) => read(key)));
    }
    loaded = true;
    redraw();
  };
  const watching = watchStore(context.store, HISTORY_PREFIX, (change) => {
    if (change.kind === 'deleted') {
      entries.delete(change.key);
      redraw();
    } else void read(change.key);
  }, () => void readAll());
  context.lifecycle.onUnmount(() => watching.unsubscribe());
  draw();
  void readAll();
}
