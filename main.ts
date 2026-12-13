// Pump.fun Paper Sprint entry (agent-fun/replay/v2). The grader runs `node /bot/main.ts`;
// the strategy lives in strategy.ts and the wire shim is the kit SDK vendored byte for byte
// at vendor/makefun-bot.ts. No clock, no randomness, no network: the same batch stream
// always produces the same orders.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
