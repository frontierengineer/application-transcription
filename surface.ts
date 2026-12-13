import type { SurfaceRegistration } from '../application';
import { mountActivity, mountDecoding } from './src/view/activity.ts';
import { mountSettings } from './src/view/settings.ts';

export const registration = {
  panels: {
    activity: { mount: (context) => mountActivity(context) },
    decoding: { mount: (context) => mountDecoding(context) },
  },
  configuration: { mount: (context) => mountSettings(context) },
} satisfies SurfaceRegistration;
