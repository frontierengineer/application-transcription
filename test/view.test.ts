import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type ActivityEvent, LOGS } from '../src/activity.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const frontier = process.env.FRONTIER_REPO || join(root, '..', '..', 'frontier');
const playwrightEntry = join(frontier, 'node_modules', 'playwright', 'index.mjs');
const esbuildEntry = join(frontier, 'node_modules', 'esbuild', 'lib', 'main.js');
const designSystemEntry = join(frontier, 'modules', 'typescript', 'design_system', 'provider.ts');
const shots = process.env.TRANSCRIPTION_SCREENSHOTS ?? '';

type Locator = {
  click(): Promise<void>;
  fill(value: string): Promise<void>;
  check(): Promise<void>;
  isChecked(): Promise<boolean>;
  inputValue(): Promise<string>;
  textContent(): Promise<string | null>;
  allTextContents(): Promise<string[]>;
  getAttribute(name: string): Promise<string | null>;
  count(): Promise<number>;
  waitFor(options?: { state?: string; timeout?: number }): Promise<void>;
  first(): Locator;
  last(): Locator;
  nth(index: number): Locator;
  locator(selector: string): Locator;
  getByRole(role: string, options?: Record<string, unknown>): Locator;
};
type Page = {
  setContent(html: string): Promise<void>;
  addScriptTag(options: { content: string; type?: string }): Promise<unknown>;
  waitForFunction(code: string): Promise<unknown>;
  evaluate<T>(code: string): Promise<T>;
  getByRole(role: string, options?: Record<string, unknown>): Locator;
  getByLabel(text: string | RegExp, options?: Record<string, unknown>): Locator;
  getByText(text: string | RegExp, options?: Record<string, unknown>): Locator;
  locator(selector: string): Locator;
  screenshot(options: { path: string; fullPage?: boolean }): Promise<unknown>;
  close(): Promise<void>;
};

let browser: { newPage(options?: Record<string, unknown>): Promise<Page>; close(): Promise<void> } | null = null;
let bundle = '';
let designSystem = '';
let undescribed = '';

before(async () => {
  assert.ok(existsSync(playwrightEntry) && existsSync(esbuildEntry) && existsSync(designSystemEntry), `the view tests need Playwright, esbuild and the Design System from a Frontier checkout at ${frontier}; set FRONTIER_REPO`);
  const { buildSync } = (await import(esbuildEntry)) as { buildSync: (options: Record<string, unknown>) => { outputFiles: { text: string }[] } };
  bundle = buildSync({ entryPoints: [join(root, 'test', 'view', 'page.ts')], bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, absWorkingDir: root }).outputFiles[0]!.text;
  designSystem = buildSync({
    stdin: { contents: `import { designSystemProvider } from ${JSON.stringify(designSystemEntry)};\nconst system = await designSystemProvider.provide({});\nconst style = document.createElement('style');\nstyle.textContent = system.stylesheet;\ndocument.head.append(style);\nsystem.installBehaviors(window);`, resolveDir: frontier, loader: 'ts' },
    bundle: true, format: 'esm', platform: 'browser', target: 'chrome120', write: false, absWorkingDir: frontier,
  }).outputFiles[0]!.text;
  const { undescribedIn } = (await import(join(frontier, 'scripts', 'tools', 'ui', 'undescribed.ts'))) as { undescribedIn: (root: unknown) => string[] };
  undescribed = `(${undescribedIn.toString()})(document)`;
  const { chromium } = (await import(playwrightEntry)) as { chromium: { launch(): Promise<typeof browser> } };
  browser = await chromium.launch();
  if (shots) mkdirSync(shots, { recursive: true });
});

after(async () => {
  await browser?.close();
});

async function open(which: 'configuration' | 'activity' | 'decoding' | 'history', setup = '', size = { width: 900, height: 700 }): Promise<Page> {
  const page = await browser!.newPage({ viewport: size, colorScheme: 'light' });
  await page.setContent('<!doctype html><html data-mode="light"><head><meta charset="utf-8"></head><body></body></html>');
  await page.addScriptTag({ content: designSystem, type: 'module' });
  await page.waitForFunction('customElements.get("frontier-stack") !== undefined');
  await page.addScriptTag({ content: bundle });
  if (setup) await page.evaluate(setup);
  await page.evaluate(`window.mountView(${JSON.stringify(which)})`);
  return page;
}

// Every control shown says what it does in data-info, and no text is a token
// the translations lack.
async function said(page: Page, state: string): Promise<void> {
  assert.deepEqual(await page.evaluate<string[]>(undescribed), [], `${state}: each control shown that says nothing in data-info`);
  const body = await page.evaluate<string>('document.body.innerText + " " + [...document.querySelectorAll("[data-info]")].map((element) => element.getAttribute("data-info") + element.getAttribute("data-info-title")).join(" ")');
  assert.doesNotMatch(body, /\b(settings|activity|decoding|history|info|toast)\.[a-z_]+/i, `${state}: a token shows untranslated`);
  const infos = await page.evaluate<string[]>('[...document.querySelectorAll("[data-info]")].map((element) => element.getAttribute("data-info"))');
  assert.deepEqual(infos.filter((info) => /[.!?]\s+\S/.test(info)), [], `${state}: each control's info is one sentence`);
  assert.equal(await page.locator('.lead').count(), 0, `${state}: no paragraph explains the view`);
}

async function shot(page: Page, name: string): Promise<void> {
  await said(page, name);
  if (shots) await page.screenshot({ path: join(shots, `${name}.png`), fullPage: true });
}

// An empty view is an icon and a heading, and the control that fills it where
// there is one, and no line explains it.
async function emptyOf(page: Page): Promise<{ icons: number; headings: string[]; lines: string[]; buttons: string[] }> {
  const empty = page.locator('frontier-empty');
  return { icons: await empty.locator('svg[aria-hidden="true"]').count(), headings: await empty.locator('h2').allTextContents(), lines: await empty.locator('p').allTextContents(), buttons: await empty.locator('button').allTextContents() };
}

async function eventually(check: () => Promise<boolean>, what: string): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
  assert.fail(`timed out waiting for ${what}`);
}

interface Toasted { text: string; tone: string; priority?: string }
// The toasts asked for since they were last read, once there is one, with
// nothing said inline of what they tell.
async function toasted(page: Page): Promise<Toasted[]> {
  await page.waitForFunction('window.toasts.length > 0');
  assert.deepEqual(await page.locator('.settings:not(.trial) [role="status"], .settings [role="alert"]').allTextContents(), ['', ''], 'what came of it is not said inline');
  return page.evaluate<Toasted[]>('window.toasts.splice(0)');
}

const stored = (page: Page) => page.evaluate<unknown>("window.store.values.get('settings/transcription') ?? null");

test('the configuration view shows each model with its size and use, saves the settings kept to their ranges, follows other surfaces and restores the defaults', async () => {
  const page = await open('configuration');
  await page.getByRole('heading', { name: 'Transcription' }).waitFor();
  assert.equal(await page.getByRole('radio', { name: /Whisper base\.en/ }).isChecked(), true, 'the default model is chosen');
  assert.deepEqual(await page.locator('label.model strong').allTextContents(), ['Whisper base.en (default)', 'Whisper small.en', 'Whisper distil-large-v3', 'Moonshine base', 'Parakeet TDT 0.6B v2']);
  assert.match((await page.locator('label.model').first().textContent()) ?? '', /161 MB to download · MIT.*Quick on any recent laptop/);
  assert.equal(await page.getByLabel(/Pause that settles/).inputValue(), '700');
  assert.equal(await page.getByLabel('Speech threshold').inputValue(), '0.5');
  assert.equal(await page.getByLabel(/Partial results at most every/).inputValue(), '300');
  assert.equal(await page.getByLabel('Decoding threads').inputValue(), '0');
  assert.deepEqual(await page.locator('form.settings:not(.trial) label small').allTextContents().then((all) => all.filter((each) => each.startsWith('From '))), [
    'From 200 to 3000; default 700.',
    'From 0.1 to 0.9; default 0.5.',
    'From 0.05 to 0.9, a single word\'s never below 0.4; default 0.1.',
    'From 100 to 5000; default 300.',
    'From 0 to 32; default 0, which uses all the worker\'s cores but one, up to 8.',
  ], 'under each number is its range and default, and nothing of what to do');
  assert.equal(await page.getByLabel('Speech threshold').locator('xpath=..').getAttribute('data-info'), 'How sure the voice detector must be that it hears speech before it listens: higher takes less background noise for speech, lower misses less quiet speech.');
  assert.equal(await page.locator('.trial label small').textContent(), 'English words, two or more told apart from other talk far better than one.');
  await shot(page, 'configuration');

  await page.getByRole('radio', { name: /Moonshine base/ }).check();
  await page.getByLabel(/Pause that settles/).fill('900');
  await page.getByLabel('Speech threshold').fill('2');
  await page.getByLabel(/Partial results at most every/).fill('');
  await page.getByRole('button', { name: 'Save' }).click();
  assert.deepEqual(await toasted(page), [{ text: 'The settings are saved, with each value outside its range set to the nearest it allows, and the worker applies them now.', tone: 'success', priority: 'low' }]);
  assert.deepEqual(await stored(page), { model: 'moonshine-base-en', settleMs: 900, vadThreshold: 0.9, phraseThreshold: 0.1, partialEveryMs: 300, threads: 0 });
  assert.equal(await page.getByLabel('Speech threshold').inputValue(), '0.9', 'the form shows what was saved');
  assert.equal(await page.getByLabel(/Partial results at most every/).inputValue(), '300', 'an empty value is its default');
  await shot(page, 'configuration-saved');

  await page.evaluate("window.store.put('settings/transcription', { model: 'parakeet-tdt-0.6b-v2', threads: 4 })");
  await eventually(async () => await page.getByRole('radio', { name: /Parakeet/ }).isChecked(), 'the form to follow a change made elsewhere');
  assert.equal(await page.getByLabel('Decoding threads').inputValue(), '4');
  assert.equal(await page.getByLabel(/Pause that settles/).inputValue(), '700', 'what the change left out is its default');

  await page.getByLabel('Decoding threads').fill('6');
  await page.evaluate("window.store.put('settings/transcription', { model: 'whisper-small-en' })");
  await new Promise((resolve) => { setTimeout(resolve, 100); });
  assert.equal(await page.getByLabel('Decoding threads').inputValue(), '6', 'what the person is editing is not overwritten');

  await page.evaluate("window.store.failWrites = 'the store is offline'");
  await page.getByRole('button', { name: 'Save' }).click();
  assert.deepEqual(await toasted(page), [{ text: 'The settings were not saved. The store is offline. Trying again can work.', tone: 'danger' }], 'one that can be tried again leaves by itself');
  assert.equal(await page.getByLabel('Decoding threads').inputValue(), '6', 'what was not saved is still there to save');
  await page.evaluate("window.store.failWrites = 'This installation keeps no more for Transcription'; window.store.refused = true");
  await page.getByRole('button', { name: 'Save' }).click();
  assert.deepEqual(await toasted(page), [{ text: 'The settings were not saved. This installation keeps no more for Transcription.', tone: 'danger', priority: 'high' }], 'one where something has to change first stays');
  await page.evaluate("window.store.failWrites = ''; window.store.refused = false");
  await page.getByRole('button', { name: 'Save' }).click();
  assert.deepEqual(await toasted(page), [{ text: 'The settings are saved, and the worker applies them now.', tone: 'success', priority: 'low' }]);

  await page.getByRole('button', { name: 'Restore defaults' }).click();
  assert.deepEqual(await toasted(page), [{ text: 'The default settings are saved, and the worker applies them now.', tone: 'success', priority: 'low' }]);
  assert.deepEqual(await stored(page), { model: 'whisper-base-en', settleMs: 700, vadThreshold: 0.5, phraseThreshold: 0.1, partialEveryMs: 300, threads: 0 });
  assert.equal(await page.getByLabel('Decoding threads').inputValue(), '0');
  assert.equal(await page.getByRole('radio', { name: /Whisper base\.en/ }).isChecked(), true);
  await said(page, 'restored');

  await page.evaluate("window.store.failReads = 'the store is offline'; window.store.put('settings/transcription', { threads: 2 })");
  await page.getByText('The saved settings could not be read, so the defaults show: the store is offline').waitFor();
  assert.deepEqual(await page.evaluate<unknown[]>('window.toasts'), [], 'settings that cannot be read are said where they show, while it is so');
  await page.evaluate("window.store.failReads = ''; window.store.put('settings/transcription', { threads: 2 })");
  await eventually(async () => (await page.locator('[role="alert"]').textContent()) === '' && (await page.getByLabel('Decoding threads').inputValue()) === '2', 'the settings to be read again');
  await page.close();
});

const at = 1_765_000_000_000;
const OPENED = at + 10000;
const ev = (offset: number, stream: string, kind: string, detail: string, extra: Partial<ActivityEvent> = {}): ActivityEvent => ({ at: at + offset, stream, kind, detail, ...(stream === '' ? {} : { openedAt: OPENED }), ...extra });
const record = (events: ActivityEvent[], extra: Record<string, unknown> = {}): string => JSON.stringify({ workerId: 'worker-1', workerName: 'Laptop', model: 'Whisper base.en', updatedAt: at + 15000, events, ...extra });
const speech: ActivityEvent[] = [
  ev(0, '', 'preparing', 'Getting Whisper base.en ready, to decode with 3 threads.'),
  ev(4000, '', 'ready', 'Whisper base.en is ready: loaded in 1.20 s, 4.00 s in all.', { ms: 4000 }),
  ev(10000, 's1', 'opened', 'In en-US, with Whisper base.en.', { model: 'Whisper base.en' }),
  ev(11200, 's1', 'speech-started', 'u1 began at 0.80 s of audio.'),
  ev(12100, 's1', 'partial', 'u1: “good morning”'),
  ev(12900, 's1', 'partial', 'u1: “good morning the build”'),
  ev(13500, 's1', 'speech-ended', 'u1 ended at 3.10 s of audio.'),
  ev(13501, 's1', 'queued', 'u1: its final waits for 1 decode ahead of it.'),
  ev(14000, 's1', 'final', 'u1: “Good morning, the build finished.”'),
  ev(14900, 's1', 'latency', 'u1: its final was published 1400 ms after speech ended.', { ms: 1400 }),
];
const decoding: ActivityEvent[] = [
  ev(11000, 's1', 'audio', '1000 ms of audio arrived in 1001 ms; the longest wait between pieces was 104 ms.', { ms: 1001, audioMs: 1000 }),
  ev(12000, 's1', 'audio', '520 ms of audio arrived in 1000 ms; the longest wait between pieces was 480 ms.', { ms: 1000, audioMs: 520 }),
  ev(12100, 's1', 'decoded', 'u1, for its partial: 0.90 s of audio in 210 ms, real-time factor 0.23.', { ms: 210, audioMs: 900, model: 'Whisper base.en' }),
  ev(12900, 's1', 'decoded', 'u1, for its partial: 1.60 s of audio in 1100 ms, real-time factor 0.69.', { ms: 1100, audioMs: 1600, model: 'Whisper base.en' }),
  ev(14000, 's1', 'decoded', 'u1, for its final: 2.30 s of audio in 400 ms, real-time factor 0.17.', { ms: 400, audioMs: 2300, model: 'Whisper base.en' }),
];
const both = `window.store.put('activity/worker-1', ${record(speech)}); window.store.put('decoding/worker-1', ${record(decoding)})`;

// Adds count events to a log as the worker would, keeping it to its cap.
const more = (key: string, kind: string, count: number, from: number, kept: number) => `(() => {
  const record = window.store.values.get('${key}');
  for (let n = 0; n < ${count}; n += 1) record.events.push({ at: record.events.at(-1).at + 100, stream: 's1', openedAt: ${OPENED}, kind: '${kind}', detail: 'more ' + (${from} + n), ms: 100, audioMs: 1000 });
  record.events.splice(0, Math.max(0, record.events.length - ${kept}));
  window.store.put('${key}', record);
})()`;
const kindsShown = (page: Page) => page.evaluate<string[]>("[...document.querySelectorAll('tbody tr')].map((row) => row.dataset.kind)");
const slowShown = (page: Page) => page.evaluate<string[]>("[...document.querySelectorAll('tbody tr[data-slow]')].map((row) => row.dataset.kind)");
const atNewest = (page: Page) => page.evaluate<boolean>("(() => { const s = document.querySelector('frontier-scroll'); return s.scrollHeight > s.clientHeight && s.scrollHeight - s.scrollTop - s.clientHeight < 2; })()");
const scrollTo = (page: Page, top: string) => page.evaluate(`(() => { const s = document.querySelector('frontier-scroll'); s.scrollTop = ${top}; s.dispatchEvent(new Event('scroll')); })()`);

test('the activity panel shows what happened to what was said and nothing of the audio and its decoding, oldest first, timed from the opening, a late final standing out', async () => {
  const page = await open('activity', both, { width: 900, height: 300 });
  await page.getByRole('heading', { name: 'Laptop' }).waitFor();
  await page.locator('tr[data-kind="latency"]').waitFor();
  assert.equal(await page.locator('.summary').first().textContent(), 'Latest, s1: Whisper base.en · speech end to final 1400 ms');
  assert.deepEqual(await kindsShown(page), speech.map((event) => event.kind));
  assert.deepEqual(await slowShown(page), ['latency']);
  assert.equal(await page.locator('tr[data-kind="final"] td.when').textContent(), 's1 +4.00 s', 'a stream\'s event is timed from its opening');
  assert.match((await page.locator('tr[data-kind="ready"] td.when').textContent()) ?? '', /^\d\d:\d\d:\d\d$/, 'the engine\'s is timed by the clock');
  assert.equal(await page.locator('tr[data-kind="latency"] td.took').textContent(), '1400 ms');
  await eventually(() => atNewest(page), 'the newest to be in view');
  await shot(page, 'activity');

  await page.evaluate(more('decoding/worker-1', 'audio', 5, 0, LOGS.decoding.kept));
  await new Promise((resolve) => { setTimeout(resolve, 100); });
  assert.deepEqual(await kindsShown(page), speech.map((event) => event.kind), 'the steady stream changes nothing here');

  await page.evaluate(`window.store.put('activity/worker-2', ${record([ev(1, '', 'failed', 'Getting Parakeet TDT 0.6B v2 ready did not finish: huggingface.co answered 503 for encoder.int8.onnx.')], { workerId: 'worker-2', workerName: 'Build server', model: 'Parakeet TDT 0.6B v2', updatedAt: at + 20000 })})`);
  await page.getByRole('heading', { name: 'Build server' }).waitFor();
  assert.equal(await page.locator('section[data-worker="worker-2"] .summary').textContent(), 'Parakeet TDT 0.6B v2; no live transcription yet.');
  assert.equal(await page.locator('section[data-worker="worker-2"] frontier-badge').getAttribute('data-tone'), 'danger');

  await page.evaluate("window.store.failWrites = 'the store is offline'");
  await page.locator('section[data-worker="worker-1"] button').click();
  await page.getByText('The activity could not be cleared: the store is offline').waitFor();
  await page.evaluate("window.store.failWrites = ''");
  await page.locator('section[data-worker="worker-1"] button').click();
  await eventually(async () => (await page.locator('section[data-worker="worker-1"]').count()) === 0, 'the cleared Worker to go');
  assert.equal(await page.evaluate<boolean>("window.store.values.has('activity/worker-1')"), false, 'Clear deletes the Worker\'s key');
  assert.equal(await page.evaluate<boolean>("window.store.values.has('decoding/worker-1')"), true, 'and leaves what the other panel shows');
  await page.locator('section[data-worker="worker-2"] button').click();
  await page.getByRole('heading', { name: 'No activity yet' }).waitFor();
  assert.deepEqual(await emptyOf(page), { icons: 1, headings: ['No activity yet'], lines: [], buttons: [] }, 'empty, it is an icon and a heading, and no line');
  await shot(page, 'activity-empty');
  await page.evaluate('window.unmount()');
  assert.equal(await page.evaluate<number>('window.store.watchers.size'), 0, 'its watch ends with it');
  await page.close();
});

test('the decoding panel shows the audio arriving and every decode with its timing, the slow ones standing out, and clears them alone', async () => {
  const page = await open('decoding', both, { width: 900, height: 300 });
  await page.getByRole('heading', { name: 'Laptop' }).waitFor();
  await page.locator('tr[data-kind="decoded"]').first().waitFor();
  assert.equal(await page.locator('.summary').first().textContent(), 'Latest, s1: Whisper base.en · median decode 400 ms of 3 · audio arrives at 0.76× real time');
  assert.deepEqual(await kindsShown(page), decoding.map((event) => event.kind));
  assert.deepEqual(await slowShown(page), ['audio', 'decoded'], 'the slow audio second and the slow decode stand out');
  assert.equal(await page.locator('tr[data-kind="decoded"][data-slow] frontier-badge').getAttribute('data-tone'), 'warning');
  assert.equal(await page.locator('tr[data-kind="audio"] td.when').first().textContent(), 's1 +1.00 s', 'timed from the opening, which the other log holds');
  await shot(page, 'decoding');
  await page.locator('section[data-worker="worker-1"] button').click();
  await page.getByRole('heading', { name: 'No audio yet' }).waitFor();
  assert.deepEqual(await emptyOf(page), { icons: 1, headings: ['No audio yet'], lines: [], buttons: [] }, 'empty, it is an icon and a heading, and no line');
  assert.deepEqual(await page.evaluate<string[]>('[...window.store.values.keys()]'), ['activity/worker-1']);
  await shot(page, 'decoding-empty');
  await page.evaluate('window.unmount()');
  assert.equal(await page.evaluate<number>('window.store.watchers.size'), 0, 'its watch ends with it');
  await page.close();
});

for (const [which, key, kind, kept] of [['activity', 'activity/worker-1', 'partial', LOGS.speech.kept], ['decoding', 'decoding/worker-1', 'decoded', LOGS.decoding.kept]] as const) {
  test(`the ${which} panel keeps to the newest, and for someone who scrolled up what they are reading stays where it is, even as the oldest go`, async () => {
    const page = await open(which, both, { width: 900, height: 300 });
    await page.getByRole('heading', { name: 'Laptop' }).waitFor();
    await page.evaluate(more(key, kind, 20, 0, kept));
    await page.getByText('more 19', { exact: true }).waitFor();
    await eventually(() => atNewest(page), 'new events to keep the newest in view');

    await scrollTo(page, '0');
    await page.evaluate(more(key, kind, 5, 20, kept));
    await page.getByText('more 24', { exact: true }).waitFor();
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    assert.equal(await page.evaluate<number>("document.querySelector('frontier-scroll').scrollTop"), 0, 'scrolled to the top, it stays there');

    await page.evaluate(more(key, kind, kept, 25, kept));
    await page.getByText(`more ${24 + kept}`, { exact: true }).waitFor();
    assert.equal((await kindsShown(page)).length, kept, 'the log is full');
    const topOf = (detail: string) => page.evaluate<number>(`[...document.querySelectorAll('td.detail')].find((cell) => cell.textContent === '${detail}').getBoundingClientRect().top`);
    await page.evaluate("[...document.querySelectorAll('td.detail')].find((cell) => cell.textContent === 'more 150').scrollIntoView({ block: 'center' })");
    await scrollTo(page, 's.scrollTop');
    const before = await topOf('more 150');
    await page.evaluate(more(key, kind, 40, 25 + kept, kept));
    await page.getByText(`more ${64 + kept}`, { exact: true }).waitFor();
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    assert.equal((await kindsShown(page)).length, kept, 'forty of the oldest went as forty came');
    assert.ok(Math.abs((await topOf('more 150')) - before) < 2, `what they are reading moved from ${before} to ${await topOf('more 150')}`);

    await scrollTo(page, 's.scrollHeight');
    await page.evaluate(more(key, kind, 3, 65 + kept, kept));
    await page.getByText(`more ${67 + kept}`, { exact: true }).waitFor();
    await eventually(() => atNewest(page), 'scrolled back down, it follows again');
    await page.close();
  });
}

test('what an earlier version kept of both as one shows in the activity panel without its audio, and nothing of it in the decoding panel', async () => {
  const old = [
    ev(10000, 's1', 'opened', 'In en-US, with Whisper base.en.', { model: 'Whisper base.en', openedAt: undefined }),
    ev(11000, 's1', 'audio', '1000 ms of audio arrived in 1001 ms; the longest wait between pieces was 104 ms.', { ms: 1001, audioMs: 1000, openedAt: undefined }),
    ev(12100, 's1', 'partial', 'u1: “good morning”; 0.90 s of audio in 810 ms, real-time factor 0.90.', { ms: 810, audioMs: 900, openedAt: undefined }),
    ev(14900, 's1', 'latency', 'u1: its final was published 400 ms after speech ended.', { ms: 400, openedAt: undefined }),
  ];
  const setup = `window.store.put('activity/worker-1', ${record(old)}); window.store.put('activity/worker-2', ${record([old[1]!], { workerId: 'worker-2', workerName: 'Studio' })})`;
  const page = await open('activity', setup);
  await page.getByRole('heading', { name: 'Studio' }).waitFor();
  await page.getByRole('heading', { name: 'Laptop' }).waitFor();
  assert.deepEqual(await kindsShown(page), ['opened', 'partial', 'latency']);
  assert.deepEqual(await slowShown(page), []);
  assert.equal(await page.locator('section[data-worker="worker-1"] .summary').textContent(), 'Latest, s1: Whisper base.en · speech end to final 400 ms');
  assert.equal(await page.locator('tr[data-kind="latency"] td.when').textContent(), 's1 +4.90 s');
  await page.getByText('Nothing to show from this Worker yet.').waitFor();
  await said(page, 'an earlier version\'s record');
  await page.close();
  const other = await open('decoding', setup);
  await other.getByRole('heading', { name: 'No audio yet' }).waitFor();
  await other.close();
});

test('a wake word is tried on this surface: it waits, shows what is said after the phrase, waits again, and says why it stops', async () => {
  const page = await open('configuration');
  const trial = page.locator('.trial');
  const state = async (text: string) => { await eventually(async () => (await trial.locator('.trial-state').textContent()) === text, text); };
  const button = trial.locator('button');
  await button.click();
  await state('Waiting for “hey frontier”.');
  assert.equal(await button.textContent(), 'Stop');
  await page.evaluate("window.speech.heard({ phrase: 'hey frontier', atMs: 1200 })");
  await state('Heard “hey frontier”, and listening for what comes after.');
  await page.evaluate("window.speech.tell({ kind: 'speech-started', atMs: 1300 })");
  await page.evaluate("window.speech.tell({ kind: 'partial', utteranceId: 'u1', text: 'Show me' })");
  assert.equal(await trial.locator('.trial-said').textContent(), 'Show me');
  await shot(page, 'trial');
  await page.evaluate("window.speech.tell({ kind: 'final', utteranceId: 'u1', text: 'Show me my devices.', startMs: 1300, endMs: 2500, words: null })");
  await state('Waiting for “hey frontier”.');
  assert.equal(await trial.locator('.trial-said').textContent(), 'Show me my devices.', 'what was said stays until the next phrase');
  assert.deepEqual(await page.evaluate('window.speech.waits.map((wait) => wait.input)'), Array(2).fill({ id: 'heard-1', phrases: ['hey frontier'] }));
  await page.evaluate("window.speech.lost({ ok: false, message: 'the wait ended.', retriable: false })");
  await page.evaluate("window.speech.lost({ ok: false, message: 'the connection dropped.', retriable: true })");
  await eventually(async () => (await page.evaluate<number>('window.speech.waits.length')) === 3, 'a wait that is lost and can be tried again is waited for again');
  await page.evaluate("window.speech.lost({ ok: false, message: 'the wait ended.', retriable: false })");
  await state('Waiting for “hey frontier”.');
  assert.equal(await page.evaluate('window.speech.waits.length'), 3, 'and one that its method ended is not');
  await button.click();
  await state('');
  assert.deepEqual(await page.evaluate('[window.speech.waits.at(-1).left, window.speech.cancelled]'), [true, 1]);

  await trial.locator('input').fill('okay wall');
  assert.deepEqual(await page.evaluate('[...window.preferences]'), [['phrase', 'okay wall']]);
  await button.click();
  await state('Waiting for “okay wall”.');
  await page.evaluate("window.speech.tell({ kind: 'ended', reason: 'failed', failure: { ok: false, message: 'The worker was lost.', retriable: true } })");
  await state('It stopped listening: The worker was lost.');
  assert.equal(await button.textContent(), 'Listen');
  await page.evaluate("window.speech.refused = 'a phrase is English words'");
  await button.click();
  await state('It stopped listening: a phrase is English words');
  await page.evaluate("window.speech.refused = ''; window.speech.applicationId = 'github.com/acme/ears'");
  await button.click();
  await state('The Speech tab of Settings has another application transcribing, so a wake word cannot be tried here.');
  await page.evaluate('window.speech.id = undefined');
  await button.click();
  await state('This Frontier is too old to wait for a wake word.');
  await page.close();
});

test('the dictation history lists what was dictated, newest first, saying what took it; it inserts each where the focus was, copies it, deletes one, follows other Surfaces and clears', async () => {
  const page = await open('history', `
    window.store.put('dictation/001797500000000-a', { at: 1797500000000, text: 'Open the login test.', took: 'typed', reason: '' });
    window.store.put('dictation/001797500420000-b', { at: 1797500420000, text: 'Lost words.', took: 'not-typed', reason: 'nothing that takes text has the focus' });
    window.store.put('dictation/001797501300000-c', { at: 1797501300000, text: 'Half a thought', took: 'cut-short', reason: 'another listener took the microphone' });
    window.store.put('dictation/001797501400000-d', 'not one');
  `);
  await page.getByText('Half a thought').waitFor();
  const rows = page.locator('[data-dictated]');
  assert.deepEqual(await rows.locator('.said').allTextContents(), ['Half a thought', 'Lost words.', 'Open the login test.'], 'newest first, and what is not a dictation is left out');
  assert.deepEqual(await rows.locator('frontier-badge').allTextContents(), ['Cut short', 'Not typed', 'Typed']);
  assert.deepEqual(await rows.locator('.why').allTextContents(), ['another listener took the microphone', 'nothing that takes text has the focus'], 'why each was not typed, whole; nothing for one typed');
  await shot(page, 'history');

  await page.evaluate("const field = document.createElement('textarea'); field.id = 'elsewhere'; field.dataset.infoTitle = 'Elsewhere'; field.dataset.info = 'Another field, where the words go.'; document.body.prepend(field); field.focus();");
  await rows.nth(1).getByRole('button', { name: 'Insert' }).click();
  await eventually(async () => (await page.evaluate<string[]>('window.cursor.inserted')).length === 1, 'the words to be inserted');
  assert.deepEqual(await page.evaluate<string[]>('window.cursor.inserted'), ['Lost words.']);
  assert.equal(await page.evaluate<string>('document.activeElement.id'), 'elsewhere', 'pressing Insert leaves the focus where the words are to go');
  await page.evaluate("window.cursor.answer = { ok: false, retriable: false, message: 'nothing that takes text has the focus' }");
  await rows.nth(1).getByRole('button', { name: 'Insert' }).click();
  await eventually(async () => (await page.locator('.history [role="alert"]').textContent()) !== '', 'the insert that failed to be said');
  assert.equal(await page.locator('.history [role="alert"]').textContent(), 'Not inserted, as nothing that takes text has the focus.');

  await rows.first().getByRole('button', { name: 'Copy' }).click();
  await eventually(async () => (await page.evaluate<string[]>('window.clipboard.copied')).length === 1, 'the words to be copied');
  assert.deepEqual(await page.evaluate<string[]>('window.clipboard.copied'), ['Half a thought']);
  assert.equal(await page.locator('.history [role="status"]').textContent(), 'Copied.');
  assert.equal(await page.locator('.history [role="alert"]').textContent(), '', 'what came of the last thing pressed is all that is said');

  await page.evaluate("window.store.failWrites = 'the store is read only'");
  await rows.nth(1).getByRole('button', { name: 'Delete' }).click();
  await eventually(async () => (await page.locator('.history [role="alert"]').textContent()) !== '', 'the delete that failed to be said');
  assert.equal(await page.locator('.history [role="alert"]').textContent(), 'Not deleted, as the store is read only.');
  assert.equal(await rows.count(), 3, 'what could not be deleted stays');
  await page.evaluate("window.store.failWrites = ''");
  await rows.nth(1).getByRole('button', { name: 'Delete' }).click();
  await eventually(async () => (await rows.count()) === 2, 'the one deleted to go');
  assert.deepEqual(await rows.locator('.said').allTextContents(), ['Half a thought', 'Open the login test.'], 'only the one deleted goes');
  assert.deepEqual(await page.evaluate<string[]>("[...window.store.values.keys()].filter((key) => key.startsWith('dictation/')).sort()"), ['dictation/001797500000000-a', 'dictation/001797501300000-c', 'dictation/001797501400000-d'], 'it is gone from the store, for every Surface');
  assert.equal(await page.locator('.history [role="alert"]').textContent(), '');

  await page.evaluate("window.store.put('dictation/001797502000000-e', { at: 1797502000000, text: 'From another Surface.', took: 'typed', reason: '' })");
  await eventually(async () => (await rows.locator('.said').first().textContent()) === 'From another Surface.', 'the history to follow another Surface');

  await page.getByRole('button', { name: 'Clear' }).click();
  await page.getByRole('heading', { name: 'Nothing dictated yet' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Clear' }).getAttribute('disabled'), '', 'with nothing to clear, Clear cannot be pressed');
  assert.deepEqual(await page.evaluate<string[]>("[...window.store.values.keys()].filter((key) => key.startsWith('dictation/'))"), []);
  await shot(page, 'history-empty');
  await page.close();
});

test('the dictation history is read again once its watch of the store, lost as a connection dropped, is opened again: what was dictated meanwhile is listed and what was deleted meanwhile is gone', async () => {
  const page = await open('history', `
    window.store.put('dictation/001797500000000-a', { at: 1797500000000, text: 'Open the login test.', took: 'typed', reason: '' });
    window.store.put('dictation/001797500420000-b', { at: 1797500420000, text: 'Lost words.', took: 'typed', reason: '' });
  `);
  const said = page.locator('[data-dictated] .said');
  await page.getByText('Lost words.').waitFor();
  await page.evaluate("window.store.values.delete('dictation/001797500420000-b'); window.store.values.set('dictation/001797501300000-c', { at: 1797501300000, text: 'Said meanwhile.', took: 'typed', reason: '' })");
  await new Promise((resolve) => { setTimeout(resolve, 500); });
  assert.deepEqual(await said.allTextContents(), ['Lost words.', 'Open the login test.'], 'what the store did not tell is not known');
  await page.evaluate('window.store.lose()');
  await eventually(async () => JSON.stringify(await said.allTextContents()) === JSON.stringify(['Said meanwhile.', 'Open the login test.']), 'the history to be read again');
  await page.close();
});

test('the dictation history with nothing dictated is an icon, a heading and the one control, named as the Action it runs since the next press of it stops dictation, which leaves the focus where the words are to go and says why it did not start', async () => {
  const page = await open('history');
  await page.getByRole('heading', { name: 'Nothing dictated yet' }).waitFor();
  assert.deepEqual(await emptyOf(page), { icons: 1, headings: ['Nothing dictated yet'], lines: [], buttons: ['Start or stop dictation'] });
  assert.equal(await page.getByRole('button', { name: 'Start or stop dictation' }).getAttribute('data-info'), 'Runs what dictation\'s key binding runs: one press listens on this Surface, and the next types what was said at the cursor.');
  await page.evaluate("const field = document.createElement('textarea'); field.id = 'elsewhere'; field.dataset.infoTitle = 'Elsewhere'; field.dataset.info = 'Another field, where the words go.'; document.body.prepend(field); field.focus();");
  const start = page.getByRole('button', { name: 'Start or stop dictation' });
  await start.click();
  await eventually(async () => (await page.evaluate<string[]>('window.actions.invoked')).length === 1, 'dictation to be started');
  assert.deepEqual(await page.evaluate<string[]>('window.actions.invoked'), ['github.com/frontierengineer/application-transcription dictate']);
  assert.equal(await page.evaluate<string>('document.activeElement.id'), 'elsewhere', 'pressing it leaves the focus where the words are to go');
  assert.equal(await page.locator('.history [role="alert"]').textContent(), '');
  await page.evaluate("window.actions.answer = { ok: false, unavailable: true, message: 'Dictation types at the cursor, which only a Workstation has.' }");
  await start.click();
  await eventually(async () => (await page.locator('.history [role="alert"]').textContent()) !== '', 'why dictation did not start to be said');
  assert.equal(await page.locator('.history [role="alert"]').textContent(), 'Dictation types at the cursor, which only a Workstation has.');
  await page.evaluate("window.actions.answer = null; window.store.put('dictation/001797500000000-a', { at: 1797500000000, text: 'Open the login test.', took: 'typed', reason: '' })");
  await page.getByText('Open the login test.').waitFor();
  assert.equal(await page.locator('frontier-empty').count(), 0, 'what is dictated takes its place');
  await shot(page, 'history-first');
  await page.close();
});
