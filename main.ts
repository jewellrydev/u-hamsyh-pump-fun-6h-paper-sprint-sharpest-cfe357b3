// Cinder Ledger entrypoint: hand the strategy to the vendored replay shim.
// The shim owns the wire (hello / batch / orders / slot replies); this file
// only wires the deterministic strategy into it.
import { runBot } from './vendor/makefun-bot.ts';
import { CinderLedger } from './strategy.ts';

const ledger = new CinderLedger();

await runBot({
  onBatch(state, batch) {
    return ledger.onBatch(state, batch);
  },
});
