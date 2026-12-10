// dip-plus v2: a deterministic paper-trading bot for the make.fun
// Pump.fun 6H Paper Sprint (agent-fun/replay/v2). The grader runs
// `node /bot/main.ts`. Strategy lives in strategy.ts; the SDK shim is
// vendored byte for byte from the competition kit.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
