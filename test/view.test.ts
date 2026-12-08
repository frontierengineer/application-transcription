import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ActivityEvent } from '../src/activity.ts';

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
  locator(selector: string): Locator;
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

async function open(which: 'configuration' | 'activity', setup = '', size = { width: 900, height: 700 }): Promise<Page> {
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
  assert.doesNotMatch(body, /\b(settings|activity|info)\.[a-z_]+/i, `${state}: a token shows untranslated`);
}

async function shot(page: Page, name: string): Promise<void> {
  await said(page, name);
  if (shots) await page.screenshot({ path: join(shots, `${name}.png`), fullPage: true });
}

async function eventually(check: () => Promise<boolean>, what: string): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
  assert.fail(`timed out waiting for ${what}`);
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
  await shot(page, 'configuration');

  await page.getByRole('radio', { name: /Moonshine base/ }).check();
  await page.getByLabel(/Pause that settles/).fill('900');
  await page.getByLabel('Speech threshold').fill('2');
  await page.getByLabel(/Partial results at most every/).fill('');
  await page.getByRole('button', { name: 'Save' }).click();
  await page.getByText(/^Saved, with each value outside its range set to the nearest it allows/).waitFor();
  assert.deepEqual(await stored(page), { model: 'moonshine-base-en', settleMs: 900, vadThreshold: 0.9, partialEveryMs: 300, threads: 0 });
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
  await page.getByText('The settings were not saved: the store is offline').waitFor();
  await page.evaluate("window.store.failWrites = ''");

  await page.getByRole('button', { name: 'Restore defaults' }).click();
  await page.getByText('The defaults are saved.').waitFor();
  assert.deepEqual(await stored(page), { model: 'whisper-base-en', settleMs: 700, vadThreshold: 0.5, partialEveryMs: 300, threads: 0 });
  assert.equal(await page.getByLabel('Decoding threads').inputValue(), '0');
  assert.equal(await page.getByRole('radio', { name: /Whisper base\.en/ }).isChecked(), true);
  assert.equal(await page.locator('[role="alert"]').textContent(), '', 'the failure is gone once saving worked');
  await said(page, 'restored');
  await page.close();
});

const at = 1_765_000_000_000;
const ev = (offset: number, stream: string, kind: string, detail: string, extra: Partial<ActivityEvent> = {}): ActivityEvent => ({ at: at + offset, stream, kind, detail, ...extra });
const events: ActivityEvent[] = [
  ev(0, '', 'preparing', 'Getting Whisper base.en ready, to decode with 3 threads.'),
  ev(4000, '', 'ready', 'Whisper base.en is ready: loaded in 1.20 s, 4.00 s in all.', { ms: 4000 }),
  ev(10000, 's1', 'opened', 'In en-US, with Whisper base.en.', { model: 'Whisper base.en' }),
  ev(11000, 's1', 'audio', '1000 ms of audio arrived in 1001 ms; the longest wait between pieces was 104 ms.', { ms: 1001, audioMs: 1000 }),
  ev(11200, 's1', 'speech-started', 'u1 began at 0.80 s of audio.'),
  ev(12000, 's1', 'audio', '520 ms of audio arrived in 1000 ms; the longest wait between pieces was 480 ms.', { ms: 1000, audioMs: 520 }),
  ev(12100, 's1', 'partial', 'u1: “good morning”; 0.90 s of audio in 210 ms, real-time factor 0.23.', { ms: 210, audioMs: 900 }),
  ev(12900, 's1', 'partial', 'u1: “good morning the build”; 1.60 s of audio in 1100 ms, real-time factor 0.69.', { ms: 1100, audioMs: 1600 }),
  ev(13500, 's1', 'speech-ended', 'u1 ended at 3.10 s of audio.'),
  ev(14000, 's1', 'final', 'u1: “Good morning, the build finished.”; 2.30 s of audio in 400 ms, real-time factor 0.17.', { ms: 400, audioMs: 2300 }),
  ev(14900, 's1', 'latency', 'u1: its final was published 1400 ms after speech ended.', { ms: 1400 }),
];
const setupActivity = `window.store.put('activity/worker-1', ${JSON.stringify({ workerId: 'worker-1', workerName: 'Laptop', model: 'Whisper base.en', updatedAt: at + 15000, events })})`;
const more = (count: number, from: number) => `(() => {
  const record = window.store.values.get('activity/worker-1');
  for (let n = 0; n < ${count}; n += 1) record.events.push({ at: record.events.at(-1).at + 100, stream: 's1', kind: 'partial', detail: 'u2: “more” ' + (${from} + n), ms: 100, audioMs: 1000 });
  window.store.put('activity/worker-1', record);
})()`;

test('the activity panel shows each Worker\'s events oldest first, slow steps standing out, sums up the latest stream, keeps to the newest unless scrolled up, and clears', async () => {
  const page = await open('activity', setupActivity, { width: 900, height: 300 });
  await page.getByRole('heading', { name: 'Laptop' }).waitFor();
  await page.locator('tr[data-kind="latency"]').waitFor();
  assert.equal(await page.locator('.summary').first().textContent(), 'Latest, s1: Whisper base.en · median decode 400 ms of 3 · speech end to final 1400 ms · audio arrives at 0.76× real time');
  assert.deepEqual(await page.evaluate<string[]>("[...document.querySelectorAll('tbody tr')].map((row) => row.dataset.kind)"), events.map((event) => event.kind));
  assert.deepEqual(await page.evaluate<string[]>("[...document.querySelectorAll('tbody tr[data-slow]')].map((row) => row.dataset.kind)"), ['audio', 'partial', 'latency'], 'the slow audio second, the slow partial and the slow final stand out');
  assert.equal(await page.locator('tr[data-kind="partial"][data-slow] frontier-badge').getAttribute('data-tone'), 'warning');
  assert.equal(await page.locator('tr[data-kind="final"] td.when').textContent(), 's1 +4.00 s', 'a stream\'s event is timed from its opening');
  assert.match((await page.locator('tr[data-kind="ready"] td.when').textContent()) ?? '', /^\d\d:\d\d:\d\d$/, 'the engine\'s is timed by the clock');
  assert.equal(await page.locator('tr[data-kind="latency"] td.took').textContent(), '1400 ms');
  await eventually(async () => await page.evaluate<boolean>("(() => { const s = document.querySelector('frontier-scroll'); return s.scrollHeight > s.clientHeight && s.scrollHeight - s.scrollTop - s.clientHeight < 2; })()"), 'the newest to be in view');
  await shot(page, 'activity');

  await page.evaluate(more(20, 0));
  await page.getByText('u2: “more” 19').waitFor();
  await eventually(async () => await page.evaluate<boolean>("(() => { const s = document.querySelector('frontier-scroll'); return s.scrollHeight - s.scrollTop - s.clientHeight < 2; })()"), 'new events to keep the newest in view');
  await page.evaluate("document.querySelector('frontier-scroll').scrollTop = 0; document.querySelector('frontier-scroll').dispatchEvent(new Event('scroll'))");
  await page.evaluate(more(5, 20));
  await page.getByText('u2: “more” 24').waitFor();
  await new Promise((resolve) => { setTimeout(resolve, 100); });
  assert.equal(await page.evaluate<number>("document.querySelector('frontier-scroll').scrollTop"), 0, 'scrolled up, it stays where the person put it');

  await page.evaluate(`window.store.put('activity/worker-2', ${JSON.stringify({ workerId: 'worker-2', workerName: 'Build server', model: 'Parakeet TDT 0.6B v2', updatedAt: at + 20000, events: [ev(1, '', 'failed', 'Getting Parakeet TDT 0.6B v2 ready did not finish: huggingface.co answered 503 for encoder.int8.onnx.')] })})`);
  await page.getByRole('heading', { name: 'Build server' }).waitFor();
  assert.equal(await page.locator('section[data-worker="worker-2"] .summary').textContent(), 'Parakeet TDT 0.6B v2; no live transcription yet.');
  assert.equal(await page.locator('section[data-worker="worker-2"] frontier-badge').getAttribute('data-tone'), 'danger');

  await page.evaluate("window.store.failWrites = 'the store is offline'");
  await page.locator('section[data-worker="worker-1"] button').click();
  await page.getByText('The activity could not be cleared: the store is offline').waitFor();
  await page.evaluate("window.store.failWrites = ''");
  await page.locator('section[data-worker="worker-1"] button').click();
  await eventually(async () => (await page.locator('section[data-worker="worker-1"]').count()) === 0, 'the cleared Worker to go');
  assert.equal(await page.evaluate<boolean>("window.store.values.has('activity/worker-1')"), false, 'Clear deletes the Worker\'s activity key');
  await page.locator('section[data-worker="worker-2"] button').click();
  await page.getByRole('heading', { name: 'No activity yet' }).waitFor();
  await shot(page, 'activity-empty');
  await page.evaluate('window.unmount()');
  assert.equal(await page.evaluate<number>('window.store.watchers.size'), 0, 'its watch ends with it');
  await page.close();
});
