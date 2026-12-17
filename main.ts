// Harbor Lantern entrypoint. The grader runs `node main.ts`; the strategy lives in
// strategy.ts and the wire shim is the kit SDK vendored under vendor/.

import { runBot } from './vendor/makefun-bot.ts';
import { createBot, DEFAULT_KNOBS } from './strategy.ts';

await runBot(createBot(DEFAULT_KNOBS));
