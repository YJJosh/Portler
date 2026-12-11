/** Foreground `up` hands Ctrl-C from its startup handlers to the supervisor's. */
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { listenForStartupCancellation } from '../src/cli/commands/up.ts';
import { waitForForegroundServices } from '../src/process/supervise.ts';

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

it('never leaves a signal without a handler of its own while handing over to the supervisor', async () => {
  const others = Object.fromEntries(SIGNALS.map((name) => [name, process.listenerCount(name)]));
  const cancellation = listenForStartupCancellation(false);
  // With none at all, even for a moment, a Ctrl-C would kill the process with the default action, skipping the teardown.
  const lowest: Record<string, number> = { SIGINT: Infinity, SIGTERM: Infinity, SIGHUP: Infinity };
  const watch = (event: string | symbol): void => {
    if (typeof event === 'string' && event in lowest) lowest[event] = Math.min(lowest[event]!, process.listenerCount(event));
  };
  let teardowns = 0;
  process.on('removeListener', watch);
  try {
    // The real supervisor: it must add its handlers at once, before any await.
    const supervising = cancellation.handOff(() =>
      waitForForegroundServices(new Map(), async () => {
        teardowns += 1;
        return [];
      }),
    );
    process.off('removeListener', watch);
    const counts = SIGNALS.map((name) => process.listenerCount(name));
    // Emitted, not sent: no real signal reaches the test process. Ends the supervisor before any assertion can fail.
    process.emit('SIGINT');
    assert.equal(await supervising, 130);
    assert.equal(teardowns, 1);
    SIGNALS.forEach((name, index) => {
      assert.ok(lowest[name]! > others[name]!, `${name}: a handler of its own was there at every removal`);
      assert.equal(counts[index], others[name]! + 1, `${name}: only the supervisor's was left`);
    });
  } finally {
    process.off('removeListener', watch);
    cancellation.unlisten();
  }
});
