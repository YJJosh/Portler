import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { helpText, HELP_COMMANDS } from '../src/cli/help.ts';
import { COMMAND_FLAGS } from '../src/cli/index.ts';

// Flags help names under another spelling.
const SPELLED: Record<string, string> = { '--detach': '-d, --detach', '--follow': '-f, --follow', '--all': '-a, --all' };

describe('help', () => {
  it('keeps the main help short and names every command once', () => {
    const { text } = helpText();
    assert.ok(text.split('\n').length <= 45, `main help has ${text.split('\n').length} lines`);
    for (const name of HELP_COMMANDS) assert.match(text, new RegExp(`^  ${name} `, 'm'), name);
    for (const group of ['Run', 'Inspect', 'Data', 'Deploy']) assert.match(text, new RegExp(`^${group}$`, 'm'));
  });

  it('has a help for every command, which lists each flag the command takes', () => {
    for (const [command, flags] of Object.entries(COMMAND_FLAGS)) {
      const words = command === 'compose' || command === 'k8s' ? [command, 'render'] : [command];
      const { text, found } = helpText(words);
      assert.ok(found, `no help for ${command}`);
      for (const flag of flags) {
        if (flag === '--file') continue;
        assert.ok(text.includes(SPELLED[flag] ?? flag), `"portler ${words.join(' ')} --help" does not list ${flag}`);
      }
    }
  });

  it('prints the same command help for "help <command>", "<command> --help" and a subcommand', () => {
    const run = (...args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', 'bin/portler.ts', ...args], { encoding: 'utf8' });
    const byHelp = run('help', 'up');
    assert.equal(byHelp.status, 0);
    assert.match(byHelp.stdout, /^portler up: /);
    assert.equal(run('up', '--help').stdout, byHelp.stdout);
    assert.equal(run('up', 'k8s', '-h').stdout, byHelp.stdout);
    assert.match(run('compose', 'render', '--help').stdout, /^portler compose render: /);
    assert.match(run('help', 'volumes', 'fork').stdout, /^portler volumes: /);
    const exec = run('exec', '--help').stdout;
    assert.match(exec, /^portler exec: /);
    assert.equal(run('x', '--help').stdout, exec);
    assert.equal(run('help', 'x').stdout, exec);
    assert.equal(run('help', 'up', '--help').stdout, byHelp.stdout);
    const helpHelp = run('help', '--help');
    assert.equal(helpHelp.stdout, helpText().text);
    assert.equal(helpHelp.stderr, '');
  });

  it('prints the main help and exits 0 for words that name no command', () => {
    const result = spawnSync(process.execPath, ['--experimental-strip-types', 'bin/portler.ts', 'help', 'nope'], { encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, helpText().text);
    assert.match(result.stderr, /no help for "nope"/);
  });
});
