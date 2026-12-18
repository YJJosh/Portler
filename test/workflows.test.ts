/** Rules for the GitHub Actions workflows, above all those that build and publish a release, checked on the workflow files. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parseYaml } from '../src/parse/yaml.ts';

const workflowDir = path.resolve(import.meta.dirname, '..', '.github', 'workflows');
// prepare-release and npm-publish make the release; binaries.yml builds the files it ships.
const releaseWorkflows = ['binaries.yml', 'prepare-release.yml', 'npm-publish.yml'];

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}
interface Job {
  uses?: string;
  permissions?: Record<string, string>;
  steps?: Step[];
}
interface Workflow {
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
}

function read(file: string): string {
  return fs.readFileSync(path.join(workflowDir, file), 'utf8');
}

function load(file: string): Workflow {
  return parseYaml(read(file), file) as unknown as Workflow;
}

function jobs(file: string): { id: string; job: Job; permissions: Record<string, string> }[] {
  const workflow = load(file);
  return Object.entries(workflow.jobs).map(([id, job]) => ({ id: `${file} ${id}`, job, permissions: job.permissions ?? workflow.permissions ?? {} }));
}

describe('every workflow', () => {
  it('pins every action to a full commit SHA, with its version in a comment', () => {
    const files = fs.readdirSync(workflowDir).filter((file) => /\.ya?ml$/.test(file));
    for (const release of releaseWorkflows) assert.ok(files.includes(release), release);
    for (const file of files) {
      const uses = read(file).split('\n').filter((line) => /^\s*(- )?uses:/.test(line));
      if (releaseWorkflows.includes(file)) assert.ok(uses.length > 0, file);
      for (const line of uses) {
        if (/uses: \.\/\.github\/workflows\/[\w-]+\.ya?ml$/.test(line)) continue;
        assert.match(line, /uses: [\w-]+\/[\w-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, `${file}: ${line.trim()}`);
      }
    }
  });
});

describe('release workflows', () => {
  it('hand values to scripts through env, never as ${{ }} text inside the script', () => {
    for (const file of releaseWorkflows) {
      for (const { id, job } of jobs(file)) {
        for (const step of job.steps ?? []) {
          assert.equal(step.run?.includes('${{') ?? false, false, `${id}: ${step.name}`);
        }
      }
    }
  });

  it('give no write permission and no OIDC token to a job that runs code from npm packages', () => {
    // A command that makes npm install packages or run a package's or the repository's scripts. Publishing a packed
    // tarball does not.
    const runsPackageCode = /(^|[;&|(])\s*(npx\b|npm (ci|run|test|exec|pack|start|install|i)\b|npm publish(?! "[^" ]*portler-[^" ]*\.tgz"))/m;
    for (const command of ['npm ci', 'x && npm run build', 'npm publish --access public', 'npm install -g npm@11', '$(npm test)']) {
      assert.match(command, runsPackageCode);
    }
    let privileged = 0;
    for (const file of releaseWorkflows) {
      assert.deepEqual(load(file).permissions, { contents: 'read' }, file);
      for (const { id, job, permissions } of jobs(file)) {
        if (!Object.values(permissions).includes('write')) continue;
        privileged += 1;
        assert.equal(job.uses, undefined, id);
        for (const step of job.steps ?? []) {
          assert.doesNotMatch(step.run ?? '', runsPackageCode, `${id}: ${step.name}`);
        }
      }
    }
    assert.equal(privileged, 3);
  });

  it('install dependencies without their install scripts', () => {
    for (const file of releaseWorkflows) {
      for (const { id, job } of jobs(file)) {
        for (const step of job.steps ?? []) {
          if (/\bnpm (ci|install|i)\b/.test(step.run ?? '')) assert.equal(step.run, 'npm ci --ignore-scripts', `${id}: ${step.name}`);
        }
      }
    }
  });

  it('restore no dependency cache, which less trusted jobs on main can write', () => {
    for (const file of releaseWorkflows) {
      for (const { id, job } of jobs(file)) {
        for (const step of job.steps ?? []) {
          assert.doesNotMatch(step.uses ?? '', /^actions\/cache/, id);
          assert.equal(step.with?.cache, undefined, `${id}: ${step.name}`);
        }
      }
    }
  });

  it('build, attest and tag the commit the run started on, never one that a job reports', () => {
    assert.doesNotMatch(read('prepare-release.yml'), /needs\.[\w-]+\.outputs/);
    assert.doesNotMatch(read('binaries.yml'), /inputs\./);
    const refs = jobs('prepare-release.yml').flatMap(({ job }) => (job.steps ?? []).filter((step) => step.uses?.startsWith('actions/checkout@')).map((step) => step.with?.ref));
    assert.deepEqual(refs, ['${{ github.sha }}', '${{ github.sha }}', '${{ github.sha }}']);
  });

  it('take the release files from the five expected artifacts by full path', () => {
    const text = read('prepare-release.yml');
    assert.doesNotMatch(text, /merge-multiple/);
    assert.match(text, /cp "artifacts\/portler-\$\{target\}\/portler-\$\{target\}\.tar\.gz" "artifacts\/portler-\$\{target\}\/portler-\$\{target\}\.cdx\.json" release\//);
    assert.match(text, /sha256sum portler-\*\.tar\.gz portler-\*\.cdx\.json portler-interactive\.js install\.sh > SHA256SUMS/);
    assert.match(text, /cp artifacts\/portler-interactive\/portler-interactive\.js install\.sh release\//);
  });

  it('publish only a tarball whose manifest names portler at the release version, for the public registry', () => {
    const steps = load('npm-publish.yml').jobs.publish?.steps ?? [];
    const checked = steps.findIndex(
      (step) => step.run?.includes('npm/node_modules/pacote') && step.run.includes(`.name == "portler" and .version == $version and .publishConfig == { access: "public" }`),
    );
    const published = steps.findIndex((step) => step.run?.startsWith('npm publish '));
    assert.ok(checked >= 0 && published > checked, `manifest check at step ${checked}, publish at step ${published}`);
  });

  it('check the release files against their build provenance before anything is packed for npm', () => {
    const steps = load('npm-publish.yml').jobs.verify?.steps ?? [];
    const checked = steps.findIndex((step) => step.run?.includes('scripts/verify-release-assets.sh "$RUNNER_TEMP/assets" "$GITHUB_REPOSITORY"'));
    const installed = steps.findIndex((step) => step.run === 'npm ci --ignore-scripts');
    assert.ok(checked >= 0 && installed > checked, `verify-release-assets.sh at step ${checked}, npm ci at step ${installed}`);
  });
});
