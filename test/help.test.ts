import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { helpText, HELP_COMMANDS, HELP_WIDTH } from '../src/cli/help.ts';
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

  it('fits every line of every help in 80 columns', () => {
    assert.equal(HELP_WIDTH, 80);
    for (const words of [[], ...HELP_COMMANDS.map((name) => name.split(' '))]) {
      for (const line of helpText(words).text.split('\n')) {
        assert.ok(line.length <= HELP_WIDTH, `"portler help ${words.join(' ')}" has a line of ${line.length} characters: ${line}`);
      }
    }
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

  it('exits 2 with the usage error of an unknown command for help on words that name no command', () => {
    const run = (...args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', 'bin/portler.ts', ...args], { encoding: 'utf8' });
    const unknown = '[portler] error: unknown command "upp" (did you mean "up"?). Run "portler --help" to see the commands.\n';
    for (const args of [['upp'], ['help', 'upp'], ['upp', '--help'], ['--help', 'upp']]) {
      const result = run(...args);
      assert.deepEqual([result.status, result.stdout, result.stderr], [2, '', unknown], args.join(' '));
    }
    assert.equal(run('compose', 'nope', '--help').stderr, '[portler] error: unknown compose subcommand "nope". Run "portler compose --help" to see its usage.\n');
    assert.match(run('verison').stderr, /\(did you mean "version"\?\)/);
    assert.deepEqual([run('volumes', 'nope', '--help').status, run('volumes', 'nope', '--help').stderr], [2, '[portler] error: unknown volumes subcommand "nope". Run "portler volumes --help" to see its usage.\n']);
    // help and version have no page of their own: their help is the main help.
    for (const args of [['help'], ['help', 'help'], ['help', 'version'], ['version', '--help'], ['--help', 'help'], ['-v', '--help']]) {
      const result = run(...args);
      assert.deepEqual([result.status, result.stdout, result.stderr], [0, helpText().text, ''], args.join(' '));
    }
  });

  it('shows the volumes help for each volumes subcommand', () => {
    const run = (...args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', 'bin/portler.ts', ...args], { encoding: 'utf8' });
    for (const sub of ['list', 'fork', 'fork-set', 'remove', 'rm', 'remove-set', 'prune']) {
      const result = run('volumes', sub, '--help');
      assert.deepEqual([result.status, result.stderr], [0, ''], sub);
      assert.match(result.stdout, /^portler volumes: /, sub);
      assert.match(result.stdout, new RegExp(`^  portler volumes \\[?${sub === 'rm' ? 'remove' : sub}[\\] ]`, 'm'), sub);
    }
  });

  it('gives every usage error exit 2 and points to the help that has the answer', () => {
    const run = (...args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', 'bin/portler.ts', ...args], { encoding: 'utf8' });
    const cases: Array<[string[], string]> = [
      [['up', '--bogus'], 'unknown flag "--bogus". Run "portler up --help" to see the available flags.'],
      [['--help', '--bogus'], 'unknown flag "--bogus". Run "portler --help" to see the available flags.'],
      [['upp', '--bogus'], 'unknown command "upp" (did you mean "up"?). Run "portler --help" to see the commands.'],
      [['-f', 'other.yml', 'ps'], '"-f" goes after the command: portler ps --file other.yml'],
      [['--file', 'my file.yml', 'logs', 'web'], `"--file" goes after the command: portler logs --file 'my file.yml' web`],
      // `x` is a command too, but here the value of --file.
      [['--file', 'x', 'ps'], '"--file" goes after the command: portler ps --file x'],
      [['--no-restricted', 'web', 'k8s', 'render'], '"--no-restricted" goes after the command: portler k8s --no-restricted web render'],
      [['-f', 'a.yml', 'upp'], '"-f" goes after the command: portler <command> --file a.yml. Run "portler --help" to see the commands.'],
      [['-v', 'extra'], '-v takes no arguments or flags'],
      [['-v', '--json'], '-v takes no arguments or flags'],
      [['version', '--file', 'x'], 'version takes no arguments or flags'],
    ];
    for (const [args, message] of cases) {
      const result = run(...args);
      assert.deepEqual([result.status, result.stderr], [2, `[portler] error: ${message}\n`], args.join(' '));
    }
  });
});
