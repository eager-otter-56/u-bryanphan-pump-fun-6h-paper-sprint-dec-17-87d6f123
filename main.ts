// Entry point: node main.ts (grader runs `node /bot/main.ts`).
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strat = createStrategy();
await runBot({ onBatch: (state, batch) => strat.onBatch(state, batch) });
