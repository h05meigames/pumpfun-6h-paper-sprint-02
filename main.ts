// Dip-plus v2: pullback + survivor paper bot for the Pump.fun 6H replay.
// Entrypoint: wires the strategy in ./strategy.ts to the replay harness
// through the vendored SDK shim in ./vendor/makefun-bot.ts. Run as
// `node main.ts` (Node 22.18+ runs the TypeScript as it is).

import { runBot } from './vendor/makefun-bot.ts';
import { createPaperBot } from './strategy.ts';

const bot = createPaperBot();

await runBot({
  onBatch(state, batch) {
    return bot.onBatch(state, batch);
  },
});
