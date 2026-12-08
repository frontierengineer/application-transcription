import type { WorkerRegistration } from '../application';
import { realMachine } from './src/machine.ts';
import { transcriber } from './src/transcriber.ts';

export const registration = {
  speechTranscriber: {
    mount(context) {
      return transcriber(context, realMachine);
    },
  },
} satisfies WorkerRegistration;
