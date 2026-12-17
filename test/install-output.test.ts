import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Writable } from 'node:stream';
import { describe, it } from 'node:test';
import { downloadFailure, installScriptNote } from '../src/k8s/build.ts';
import { createLinePrinter } from '../src/process/logs.ts';

// What Docker 29.8.1 (BuildKit, --progress=plain) printed for a runtime: image whose download failed through a proxy
// on this machine: the install script is in it 5 times, each time on one line.
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'docker', 'install-download-failed.txt');
const DOCKERFILE = '.portler/build/app.Dockerfile';

function printed(text: string, rewrite?: (line: string) => string, chunk = 7): string {
  let out = '';
  const sink = new Writable({
    write(data, _encoding, done) {
      out += data.toString();
      done();
    },
  });
  const printer = createLinePrinter('app', sink, rewrite);
  // Small chunks, as a pipe delivers them: the rewrite sees whole lines only.
  for (let at = 0; at < text.length; at += chunk) printer.write(Buffer.from(text.slice(at, at + chunk)));
  printer.flush();
  return out;
}

describe('the install script in a failed image build', () => {
  it('prints each copy Docker repeats as one short note, and keeps the rest of the line', async () => {
    const raw = await fs.readFile(FIXTURE, 'utf8');
    assert.equal(raw.match(/# portler:install /g)?.length, 5, 'the fixture holds the script 5 times');
    const out = printed(raw, (line) => installScriptNote(line, DOCKERFILE));
    assert.equal(out.match(/\[install script for github:jqlang\/jq 1\.8\.0, see \.portler\/build\/app\.Dockerfile\]/g)?.length, 5, out);
    assert.doesNotMatch(out, /set -eu|speed-limit|portler:end|dpkg --print-architecture/, 'no script text is left');
    assert.match(out, /^\[app\] #7 0\.\d+ curl: \(7\) Failed to connect to 127\.0\.0\.1 port 47914/m, 'curl says why');
    assert.match(out, /^\[app\] #7 \[4\/7\] RUN \["sh","-c","\[install script for /m, 'the step line stays');
    assert.match(out, /^\[app\] #7 ERROR: process "sh -c \[install script for [^"]*" did not complete successfully: exit code: 1$/m);
    assert.match(out, /^\[app\] ERROR: failed to build: failed to solve: .*exit code: 1$/m);
    assert.ok(out.length < raw.length / 2, `${out.length} of ${raw.length}`);
    // The final error reads the output as Docker wrote it.
    assert.equal(
      downloadFailure(raw, 'app', undefined),
      'the image build for app could not download github:jqlang/jq 1.8.0 from https://github.com/jqlang/jq/releases/download/jq-1.8.0/jq-linux-amd64: curl: (7) Failed to connect to 127.0.0.1 port 47914 after 0 ms: Could not connect to server',
    );
  });

  it('leaves a line without both markers as it is, and a build without the rewrite as Docker printed it', async () => {
    const half = 'RUN ["sh","-c","# portler:install jq 1.8.0\\nset -eu\\ncurl … (cut by the terminal)';
    assert.equal(installScriptNote(half, DOCKERFILE), half);
    assert.equal(installScriptNote('#5 [2/7] RUN apt-get update', DOCKERFILE), '#5 [2/7] RUN apt-get update');
    const two = 'a # portler:install node 24.2.0\\nset -eu\\n# portler:end b # portler:install go 1.27.1\\nx\\n# portler:end c';
    assert.equal(installScriptNote(two, DOCKERFILE), `a [install script for node 24.2.0, see ${DOCKERFILE}] b [install script for go 1.27.1, see ${DOCKERFILE}] c`);
    const cut = 'a # portler:install node 24.2.0\\nset -eu b ERROR: real # portler:install go 1.27.1\\nx\\n# portler:end c';
    assert.equal(installScriptNote(cut, DOCKERFILE), `a # portler:install node 24.2.0\\nset -eu b ERROR: real [install script for go 1.27.1, see ${DOCKERFILE}] c`, 'a cut-off script keeps what follows it');
    const raw = await fs.readFile(FIXTURE, 'utf8');
    assert.equal(printed(raw), raw.split('\n').filter((line, index, all) => index < all.length - 1 || line.length > 0).map((line) => `[app] ${line}\n`).join(''), 'a plain build prints every line');
  });

  it('names the URL without its query, and no login', () => {
    const output = '#7 0.2 curl: (22) The requested URL returned error: 404\n#7 0.2 portler: could not download jq 1.8.0 from https://user:pw@mirror.example/jq/1.8.0/jq-linux-amd64\n';
    assert.equal(downloadFailure(output, 'app', undefined), 'the image build for app could not download jq 1.8.0 from https://user:***@mirror.example/jq/1.8.0/jq-linux-amd64: curl: (22) The requested URL returned error: 404');
  });
});
