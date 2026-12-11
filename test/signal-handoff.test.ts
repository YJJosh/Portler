/** Foreground `up` hands Ctrl-C from its startup handlers to the supervisor's. */
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { listenForStartupCancellation } from '../src/cli/commands/up.ts';

it('never leaves SIGINT without a handler of its own while handing over to the supervisor', async () => {
  const others = process.listenerCount('SIGINT');
  const cancellation = listenForStartupCancellation(false);
  // With none at all, even for a moment, a Ctrl-C would kill the process with the default action, skipping the teardown.
  let lowest = Infinity;
  const watch = (event: string | symbol): void => {
    if (event === 'SIGINT') lowest = Math.min(lowest, process.listenerCount('SIGINT'));
  };
  const supervisor = (): void => {};
  process.on('removeListener', watch);
  try {
    const code = await cancellation.handOff(async () => {
      process.on('SIGINT', supervisor);
      return 0;
    });
    assert.equal(code, 0);
    assert.ok(lowest > others, 'a handler of its own was there at every removal');
    assert.equal(process.listenerCount('SIGINT'), others + 1, 'only the supervisor\'s is left');
  } finally {
    process.off('removeListener', watch);
    process.off('SIGINT', supervisor);
    cancellation.unlisten();
  }
});
