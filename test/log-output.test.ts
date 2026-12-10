import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { PassThrough, Writable } from 'node:stream';
import { createLinePrinter, prefixStream } from '../src/process/logs.ts';

function collector(): { output: NodeJS.WritableStream; printed: () => string } {
  let printed = '';
  const output = { write: (chunk: string) => ((printed += chunk), true) } as NodeJS.WritableStream;
  return { output, printed: () => printed };
}

// A reader that takes nothing until `release` is called, as `up | less` does, and then reads everything.
function stalledOutput(): { output: NodeJS.WriteStream; release: () => void; received: () => string } {
  let received = '';
  let pending: (() => void) | undefined;
  let stalled = true;
  const output = new Writable({
    highWaterMark: 16,
    write(chunk: Buffer, _encoding, callback) {
      received += chunk.toString();
      if (stalled) pending = callback;
      else callback();
    },
  });
  const release = (): void => {
    stalled = false;
    pending?.();
    pending = undefined;
  };
  return { output: output as unknown as NodeJS.WriteStream, release, received: () => received };
}

describe('log line printer', () => {
  it('ends a line at a lone carriage return and skips an empty redraw', () => {
    const { output, printed } = collector();
    const printer = createLinePrinter('bar', output);
    printer.write('\r10%\r50%\r100%\ndone\n');
    printer.flush();
    assert.equal(printed(), '[bar] 10%\n[bar] 50%\n[bar] 100%\n[bar] done\n');
  });

  it('keeps a CRLF split across two chunks as one line end', () => {
    const { output, printed } = collector();
    const printer = createLinePrinter('crlf', output);
    printer.write('first\r');
    printer.write('\nsecond\r');
    printer.flush();
    assert.equal(printed(), '[crlf] first\n[crlf] second\n');
  });

  it('prints a line longer than 64 KiB in pieces instead of buffering it', () => {
    const { output, printed } = collector();
    const printer = createLinePrinter('long', output);
    const piece = 'x'.repeat(40 * 1024);
    printer.write(piece);
    assert.equal(printed(), '');
    printer.write(piece);
    assert.equal(printed(), `[long] ${piece}${piece}\n`);
    printer.write('end\n');
    assert.equal(printed(), `[long] ${piece}${piece}\n[long] end\n`);
  });

  it('takes a run of carriage returns before a newline as one line end, also split across chunks', () => {
    const { output, printed } = collector();
    const printer = createLinePrinter('tty', output);
    printer.write('foo\r\r\nbar\r');
    printer.write('\r');
    printer.write('\nbaz\r\rqux\n');
    assert.equal(printed(), '[tty] foo\n[tty] bar\n[tty] baz\n[tty] qux\n');
  });

  it('prints no empty line when a long line ends after its last piece', () => {
    const { output, printed } = collector();
    const printer = createLinePrinter('long', output);
    const piece = 'x'.repeat(64 * 1024 + 1);
    printer.write(piece);
    printer.write('\r');
    printer.write('\nnext\n');
    assert.equal(printed(), `[long] ${piece}\n[long] next\n`);
  });

  it('keeps lines whole when they arrive one character at a time', () => {
    const { output, printed } = collector();
    const printer = createLinePrinter('slow', output);
    for (const character of 'ab\r\ncd\re\n') printer.write(character);
    assert.equal(printed(), '[slow] ab\n[slow] cd\n[slow] e\n');
  });

  it('reports when the output asks the writer to wait', () => {
    const printer = createLinePrinter('slow', { write: () => false } as unknown as NodeJS.WritableStream);
    assert.equal(printer.write('partial'), true);
    assert.equal(printer.write(' line\n'), false);
  });
});

describe('prefixStream', () => {
  it('pauses the source while the reader is behind and resumes it on drain', async () => {
    const { output, release, received } = stalledOutput();
    const source = new PassThrough();
    prefixStream('api', source, output);
    source.write('a line long enough to fill the buffer\n');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(source.isPaused(), true);

    release();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(source.isPaused(), false);
    source.end('last\n');
    await new Promise((resolve) => source.once('end', resolve));
    assert.equal(received(), '[api] a line long enough to fill the buffer\n[api] last\n');
  });

  it('shares one drain listener per output between services', async () => {
    const { output, release } = stalledOutput();
    const sources = Array.from({ length: 12 }, (_, index) => {
      const source = new PassThrough();
      prefixStream(`s${index}`, source, output);
      source.write('a line long enough to fill the buffer\n');
      return source;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(sources.every((source) => source.isPaused()));
    assert.equal(output.listenerCount('drain'), 1);
    release();
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(sources.every((source) => !source.isPaused()));
  });

  it('drops output after a write error that leaves the output undestroyed, as stdout does on EPIPE', async () => {
    const writes: string[] = [];
    const output = Object.assign(new EventEmitter(), {
      destroyed: false,
      write: (chunk: string) => (writes.push(chunk), false),
    }) as unknown as NodeJS.WriteStream;
    const source = new PassThrough();
    prefixStream('api', source, output);
    source.write('first\n');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(source.isPaused(), true);

    output.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    assert.equal(source.isPaused(), false);
    source.end('dropped\n');
    await new Promise((resolve) => source.once('end', resolve));
    assert.deepEqual(writes, ['[api] first\n']);
  });

  it('stops waiting for a stalled reader once its signal aborts, so the stopped command can close', async () => {
    const { output, received } = stalledOutput();
    const source = new PassThrough();
    const abort = new AbortController();
    prefixStream('build', source, output, abort.signal);
    source.write('a line long enough to fill the buffer\n');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(source.isPaused(), true);

    abort.abort();
    assert.equal(source.isPaused(), false);
    source.end('dropped while the reader is behind\n');
    await new Promise((resolve) => source.once('end', resolve));
    assert.equal(received(), '[build] a line long enough to fill the buffer\n');
  });

  it('stops waiting and drops output once the output is destroyed', async () => {
    const { output, received } = stalledOutput();
    output.on('error', () => {});
    const source = new PassThrough();
    prefixStream('api', source, output);
    source.write('a line long enough to fill the buffer\n');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(source.isPaused(), true);

    output.destroy(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    await new Promise((resolve) => output.once('close', resolve));
    assert.equal(source.isPaused(), false);
    source.end('dropped\n');
    await new Promise((resolve) => source.once('end', resolve));
    assert.equal(received(), '[api] a line long enough to fill the buffer\n');
  });
});
