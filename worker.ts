import type { WorkerRegistration } from '../application';
import { realMachine } from './src/machine.ts';
import { whisper } from './src/transcriber.ts';

export const registration = {
  speechTranscriber: {
    mount(context) {
      return whisper(context, realMachine);
    },
  },
} satisfies WorkerRegistration;
