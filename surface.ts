import type { SurfaceRegistration } from '../application';
import { Dictation } from './src/dictation.ts';
import { mountActivity, mountDecoding } from './src/view/activity.ts';
import { mountHistory } from './src/view/history.ts';
import { mountSettings } from './src/view/settings.ts';

// The realm that runs Actions lasts while Transcription is installed, one to a
// Surface, so this one dictation is that Surface's.
const dictation = new Dictation({
  now: () => Date.now(),
  suffix: () => Math.random().toString(36).slice(2, 8),
});

export const registration = {
  actions: {
    dictate: { run: (context) => dictation.press(context) },
  },
  panels: {
    activity: { mount: (context) => mountActivity(context) },
    decoding: { mount: (context) => mountDecoding(context) },
    history: { mount: (context) => mountHistory(context) },
  },
  configuration: { mount: (context) => mountSettings(context) },
} satisfies SurfaceRegistration;
