import type { PanelContext } from '../../../application';
import { type ActivityEvent, type ActivityRecord, activityOf, type LogName, LOGS, sinceOpened, slow, type StreamSummary, summary } from '../activity.ts';
import { text } from '../text.ts';
import { watchStore } from '../watching.ts';
import { ds, h, icon, info, type paths } from './dom.ts';
import { activityCss } from './styles.ts';

// How near the bottom the person must be for new events to keep it there.
const AT_BOTTOM_PX = 24;
const FAILING = new Set(['error', 'failed']);

type Translate = (token: string, values?: Record<string, string | number>) => string;

// What one log's panel shows that the other's does not.
interface Shown {
  log: LogName;
  // Its panel's icon, shown with the heading before there is anything to show.
  icon: keyof typeof paths;
  // The tokens it says these in: before there is anything to show, and what
  // Clear does.
  emptyHeading: string;
  clears: string;
  sums(latest: StreamSummary, t: Translate): string[];
}

// The Transcription activity panel: what happened to what was said on each
// Worker, and to the engine, with how long a final took from speech ending.
export const mountActivity = (context: PanelContext): void => mountLog(context, {
  log: 'speech',
  icon: 'activity',
  emptyHeading: 'activity.empty_heading',
  clears: 'info.clear',
  sums: (latest, t) => [latest.medianFinalMs === null ? t('activity.summary_no_final') : t('activity.summary_final', { ms: latest.medianFinalMs })],
});

// The Transcription decoding panel: the audio arriving on each Worker and
// every decode of it, with its timing.
export const mountDecoding = (context: PanelContext): void => mountLog(context, {
  log: 'decoding',
  icon: 'decoding',
  emptyHeading: 'decoding.empty_heading',
  clears: 'info.clear_decoding',
  sums: (latest, t) => [
    latest.medianDecodeMs === null ? t('decoding.summary_no_decode') : t('decoding.summary_decode', { ms: latest.medianDecodeMs, count: latest.decodes }),
    ...(latest.arrival === null ? [] : [t('decoding.summary_arrival', { rate: latest.arrival.toFixed(2) })]),
  ],
});

// A panel of one log: what it holds of each Worker, oldest first, kept
// scrolled to the newest unless the person scrolled up, with the latest live
// transcription summed up.
function mountLog(context: PanelContext, shown: Shown): void {
  const { prefix } = LOGS[shown.log];
  const t: Translate = (token, values = {}) => text(context, token, values);
  const language = context.currentSurface.language();
  const records = new Map<string, ActivityRecord>();
  const alert = h('p', { role: 'alert' });
  const list = ds('frontier-stack', { gap: '0', padding: '3' });
  const scroller = ds('frontier-scroll', { class: 'scroller' }, list);
  let pinned = true;
  let queued = false;
  let loaded = false;

  scroller.addEventListener('scroll', () => {
    pinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= AT_BOTTOM_PX;
  });
  // What is drawn can grow after it is drawn, as its fonts load or the panel
  // narrows; the newest stays in view all the same.
  const resized = new ResizeObserver(() => {
    if (pinned) scroller.scrollTop = scroller.scrollHeight;
  });
  resized.observe(list);
  resized.observe(scroller);

  const clock = (at: number): string => new Date(at).toLocaleTimeString(language, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  const seconds = (ms: number): string => t('activity.seconds', { seconds: (ms / 1000).toFixed(2) });

  const row = (key: string, event: ActivityEvent, since: number | null): HTMLTableRowElement => {
    const late = slow(event);
    const tone = FAILING.has(event.kind) ? 'danger' : late ? 'warning' : undefined;
    const when = since === null ? clock(event.at) : `${event.stream} +${seconds(since)}`;
    const took = event.ms === undefined ? '' : t('activity.ms', { ms: event.ms });
    return h('tr', { 'data-row': `${key} ${event.at} ${event.stream} ${event.kind}`, 'data-kind': event.kind, 'data-stream': event.stream, 'data-slow': late },
      h('td', { class: 'when', title: clock(event.at) }, when),
      h('td', { class: 'kind' }, ds('frontier-badge', { 'data-tone': tone }, event.kind)),
      h('td', { class: 'detail' }, event.detail),
      h('td', { class: 'took' }, took),
    );
  };

  const summed = (record: ActivityRecord): string => {
    const latest = summary(record.events, record.model);
    if (latest === null) return record.model === '' ? t('activity.no_stream') : t('activity.no_stream_model', { model: record.model });
    return [t('activity.summary_model', { stream: latest.stream, model: latest.model }), ...shown.sums(latest, t)].join(' · ');
  };

  const clear = async (key: string, button: HTMLButtonElement): Promise<void> => {
    button.disabled = true;
    const deleted = await context.store.delete(key);
    button.disabled = false;
    if (!deleted.ok) {
      alert.textContent = t('activity.not_cleared', { message: deleted.message });
      return;
    }
    alert.textContent = '';
    records.delete(key);
    draw();
  };

  const section = (key: string, record: ActivityRecord): HTMLElement => {
    const button = h('button', { type: 'button', 'data-variant': 'outline', 'data-size': 'small', ...info(t('activity.clear'), t(shown.clears, { worker: record.workerName })) }, t('activity.clear'));
    button.addEventListener('click', () => void clear(key, button));
    const since = sinceOpened(record.events);
    return h('section', { class: 'worker', 'aria-label': record.workerName, 'data-worker': record.workerId },
      ds('frontier-row', { class: 'worker-head', align: 'start' },
        h('div', { class: 'titles' }, h('h2', {}, record.workerName), h('p', { class: 'summary' }, summed(record))),
        button,
      ),
      record.events.length === 0
        ? h('p', { class: 'summary' }, t('activity.none'))
        : h('table', { class: 'events' },
          h('thead', {}, h('tr', {}, h('th', {}, t('activity.when')), h('th', {}, t('activity.kind')), h('th', {}, t('activity.detail')), h('th', {}, t('activity.took')))),
          h('tbody', {}, record.events.map((event) => row(key, event, since(event)))),
        ),
    );
  };

  // Drawing replaces every row, and the oldest go once a log is full, so for
  // someone who scrolled up the row they are reading is put back where it was.
  const rows = (): HTMLElement[] => [...list.querySelectorAll<HTMLElement>('tr[data-row]')];
  const reading = (): (() => void) => {
    const top = scroller.getBoundingClientRect().top;
    const visible = rows().filter((each) => each.getBoundingClientRect().bottom > top).map((each) => ({ id: each.dataset.row, from: each.getBoundingClientRect().top }));
    return () => {
      const drawn = new Map(rows().map((each) => [each.dataset.row, each]));
      const kept = visible.find(({ id }) => drawn.has(id));
      if (kept !== undefined) scroller.scrollTop += (drawn.get(kept.id) as HTMLElement).getBoundingClientRect().top - kept.from;
    };
  };

  const draw = (): void => {
    queued = false;
    const stick = pinned;
    const stay = stick ? null : reading();
    const workers = [...records.entries()].sort(([, a], [, b]) => a.updatedAt - b.updatedAt);
    if (workers.length === 0) {
      list.replaceChildren(loaded ? ds('frontier-empty', {}, icon(shown.icon), h('h2', {}, t(shown.emptyHeading))) : h('p', { class: 'summary' }, t('activity.loading')));
    } else list.replaceChildren(...workers.map(([key, record]) => section(key, record)));
    if (stay === null) scroller.scrollTop = scroller.scrollHeight;
    else stay();
  };
  const redraw = (): void => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(draw);
  };

  const read = async (key: string): Promise<void> => {
    const got = await context.store.getJson(key);
    if (!got.ok) {
      alert.textContent = t('activity.not_read', { message: got.message });
      return;
    }
    const record = activityOf(got.value, shown.log);
    if (record === null) records.delete(key);
    else records.set(key, record);
    redraw();
  };

  document.body.append(h('style', {}, activityCss), ds('frontier-stack', { class: 'activity', fill: true, gap: '0' }, alert, scroller));
  const readAll = async (): Promise<void> => {
    const keys = await context.store.list(prefix);
    if (!keys.ok) alert.textContent = t('activity.not_read', { message: keys.message });
    else {
      for (const key of [...records.keys()]) if (!keys.value.includes(key)) records.delete(key);
      await Promise.all(keys.value.map((key) => read(key)));
    }
    loaded = true;
    redraw();
  };
  const watching = watchStore(context.store, prefix, (change) => {
    if (change.kind === 'deleted') {
      records.delete(change.key);
      redraw();
    } else void read(change.key);
  }, () => void readAll());
  context.lifecycle.onUnmount(() => {
    watching.unsubscribe();
    resized.disconnect();
  });
  draw();
  void readAll();
}
