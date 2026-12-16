import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Contributions } from '../../application';
import { RANGES } from '../src/settings.ts';
import { registration as host } from '../host.ts';
import { registration as surface } from '../surface.ts';
import { registration as worker } from '../worker.ts';

const root = new URL('..', import.meta.url).pathname;
const contributions = JSON.parse(readFileSync(join(root, 'contributions.json'), 'utf8')) as Contributions;
const translations = JSON.parse(readFileSync(join(root, 'translations.json'), 'utf8')) as Record<string, Record<string, string>>;

test('the panels and the configuration view declared are registered, and so are the transcriber and the methods, and nothing else', () => {
  const panels = contributions.surface?.panels ?? [];
  assert.deepEqual(Object.keys(surface.panels), panels.map((panel) => panel.id));
  assert.deepEqual(panels.map((panel) => [panel.id, panel.title]), [['activity', 'Transcription activity'], ['decoding', 'Transcription decoding']], 'a deck holds a panel by its id, so activity keeps its own');
  assert.equal(new Set(panels.map((panel) => JSON.stringify(panel.icon))).size, 2, 'each has an icon of its own');
  assert.equal(new Set(panels.map((panel) => panel.description)).size, 2);
  assert.deepEqual(contributions.surface?.configuration, {});
  assert.deepEqual(Object.keys(surface).sort(), ['configuration', 'panels']);
  assert.ok(contributions.worker?.speechTranscriber !== undefined);
  assert.deepEqual(Object.keys(worker), ['speechTranscriber']);
  assert.deepEqual(Object.keys(host.methods), (contributions.host?.methods ?? []).map((method) => method.id));
});

test('every word the views ask for is translated, and every translation is asked for', () => {
  const source = ['src/text.ts', 'src/view/activity.ts', 'src/view/settings.ts', 'src/view/trial.ts'].map((file) => readFileSync(join(root, file), 'utf8')).join('\n');
  const tuned = Object.keys(RANGES).flatMap((key) => [`settings.${key}`, `settings.${key}_help`, `info.${key}`]);
  const asked = new Set([...[...source.matchAll(/'((?:activity|decoding|info|settings|toast|trial)\.[a-z_]+)'/g)].map((match) => match[1]!), ...tuned]);
  const known = Object.keys(translations.en ?? {});
  assert.deepEqual([...asked].filter((token) => !known.includes(token)), [], 'asked for and not translated');
  assert.deepEqual(known.filter((token) => !asked.has(token)), [], 'translated and never asked for');
});
