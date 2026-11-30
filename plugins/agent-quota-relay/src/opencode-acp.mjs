import { runAcp } from './acp-client.mjs';

export function runOpenCodeAcp(options) {
  return runAcp({
    ...options,
    acpOptions: {
      modelOptionId: 'model',
      effortOptionId: 'effort',
      modeOptionId: 'mode',
      modeValue: 'executor',
    },
  });
}
