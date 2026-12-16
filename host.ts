import type { HostRegistration } from '../application';
import { Waiting } from './src/phrases/waiting.ts';

const waiting = new Waiting();

export const registration = {
  methods: {
    'wait-for-phrase': {
      subscribe: (context, input) => waiting.wait(input, context.subscription),
    },
    'serve-phrases': {
      async subscribe(context, { id }) {
        return waiting.serve(id, context.subscription);
      },
    },
    'report-phrase': {
      async call(_context, input) {
        return waiting.report(input);
      },
    },
  },
} satisfies HostRegistration;
