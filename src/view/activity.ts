import type { PanelContext } from '../../../application';
import { ACTIVITY_PREFIX, type ActivityEvent, type ActivityRecord, activityOf, sinceOpened, slow, summary } from '../activity.ts';
import { text } from '../text.ts';
import { ds, h, info } from './dom.ts';
import { activityCss } from './styles.ts';

// How near the bottom the person must be for new events to keep it there.
const AT_BOTTOM_PX = 24;
const FAILING = new Set(['error', 'failed']);

// The Transcription activity panel: what the engine did on each Worker, its
// events oldest first, kept scrolled to the newest unless the person scrolled
// up, with the latest live transcription summed up.
export function mountActivity(context: PanelContext): void {
  const t = (token: string, values: Record<string, string | number> = {}): string => text(context, token, values);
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

  const row = (event: ActivityEvent, since: number | null): HTMLTableRowElement => {
    const late = slow(event);
    const tone = FAILING.has(event.kind) ? 'danger' : late ? 'warning' : undefined;
    const when = since === null ? clock(event.at) : `${event.stream} +${seconds(since)}`;
    const took = event.ms === undefined ? '' : t('activity.ms', { ms: event.ms });
    return h('tr', { 'data-kind': event.kind, 'data-stream': event.stream, 'data-slow': late },
      h('td', { class: 'when', title: clock(event.at) }, when),
      h('td', { class: 'kind' }, ds('frontier-badge', { 'data-tone': tone }, event.kind)),
      h('td', { class: 'detail' }, event.detail),
      h('td', { class: 'took' }, took),
    );
  };

  const summed = (record: ActivityRecord): string => {
    const latest = summary(record.events, record.model);
    if (latest === null) return record.model === '' ? t('activity.no_stream') : t('activity.no_stream_model', { model: record.model });
    const parts = [t('activity.summary_model', { stream: latest.stream, model: latest.model || record.model })];
    parts.push(latest.medianDecodeMs === null ? t('activity.summary_no_decode') : t('activity.summary_decode', { ms: latest.medianDecodeMs, count: latest.decodes }));
    if (latest.medianFinalMs !== null) parts.push(t('activity.summary_final', { ms: latest.medianFinalMs }));
    if (latest.arrival !== null) parts.push(t('activity.summary_arrival', { rate: latest.arrival.toFixed(2) }));
    return parts.join(' · ');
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
    const button = h('button', { type: 'button', 'data-variant': 'outline', 'data-size': 'small', ...info(t('activity.clear'), t('info.clear', { worker: record.workerName })) }, t('activity.clear'));
    button.addEventListener('click', () => void clear(key, button));
    const since = sinceOpened(record.events);
    return h('section', { class: 'worker', 'aria-label': record.workerName, 'data-worker': record.workerId },
      ds('frontier-row', { class: 'worker-head', align: 'start' },
        h('div', { class: 'titles' }, h('h2', {}, record.workerName), h('p', { class: 'summary' }, summed(record))),
        button,
      ),
      record.events.length === 0
        ? h('p', { class: 'summary' }, t('activity.cleared'))
        : h('table', { class: 'events' },
          h('thead', {}, h('tr', {}, h('th', {}, t('activity.when')), h('th', {}, t('activity.kind')), h('th', {}, t('activity.detail')), h('th', {}, t('activity.took')))),
          h('tbody', {}, record.events.map((event) => row(event, since(event)))),
        ),
    );
  };

  const draw = (): void => {
    queued = false;
    const stick = pinned;
    const workers = [...records.entries()].sort(([, a], [, b]) => a.updatedAt - b.updatedAt);
    if (workers.length === 0) {
      list.replaceChildren(loaded ? ds('frontier-empty', {}, h('h2', {}, t('activity.empty_heading')), h('p', {}, t('activity.empty'))) : h('p', { class: 'summary' }, t('activity.loading')));
    } else list.replaceChildren(...workers.map(([key, record]) => section(key, record)));
    if (stick) scroller.scrollTop = scroller.scrollHeight;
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
    const record = activityOf(got.value);
    if (record === null) records.delete(key);
    else records.set(key, record);
    redraw();
  };

  document.body.append(h('style', {}, activityCss), ds('frontier-stack', { class: 'activity', fill: true, gap: '0' }, alert, scroller));
  const watching = context.store.watch(ACTIVITY_PREFIX, (change) => {
    if (change.kind === 'deleted') {
      records.delete(change.key);
      redraw();
    } else void read(change.key);
  });
  context.lifecycle.onUnmount(() => {
    watching.unsubscribe();
    resized.disconnect();
  });
  draw();
  void (async () => {
    const keys = await context.store.list(ACTIVITY_PREFIX);
    if (!keys.ok) alert.textContent = t('activity.not_read', { message: keys.message });
    else await Promise.all(keys.value.map((key) => read(key)));
    loaded = true;
    redraw();
  })();
}
