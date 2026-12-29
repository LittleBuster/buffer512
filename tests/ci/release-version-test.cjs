'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {spawnSync} = require('node:child_process');
const {resolve} = require('node:path');
const {releaseVersion} = require('../../scripts/release-version.cjs');

const sha = 'a1'.repeat(20);
const noGit = () => assert.fail('Unexpected Git invocation');

// Never inspect the checkout's actual branches or tags in a unit test.
function merge(current, {before = sha, previous = '1.4.0', tags = []} = {}) {
  let reads = 0;
  const value = releaseVersion(current, {AUTO_MERGE: 'true', BEFORE_SHA: before}, (...args) => {
    if (args[0] === 'show') {
      assert.deepEqual(args, ['show', before + ':VERSION']);
      assert.notEqual(previous, null, 'Invalid BEFORE_SHA reached git show');
      reads++;
      return previous;
    }
    assert.deepEqual(args, ['tag', '--list', 'v*']);
    return tags.join('\n') + '\n';
  });
  assert.equal(reads, previous === null ? 0 : 1);
  return value;
}

test('ordinary runs validate one version and never consult Git', () => {
  assert.equal(releaseVersion('1.5.0\n', {}, noGit), '1.5.0');
  assert.equal(releaseVersion('0.0.0\r\n', {AUTO_MERGE:'false', BEFORE_SHA:sha}, noGit), '0.0.0');
  for (const bad of ['', '01.2.3', '1.2', '1.2.3.4', 'v1.0.0', '1.2.3-beta', '1.2.3+1',
    '1.2.3\n2.3.4', '1.2.3\n\n', ' 1.2.3', '1.2.3 ', '100000000.0.0']) {
    assert.throws(() => releaseVersion(bad, {}, noGit), /VERSION/);
  }
});

test('release tags match exactly and never cause a second increment', () => {
  const env = {GITHUB_REF_TYPE:'tag', AUTO_MERGE:'true', BEFORE_SHA:sha};
  assert.equal(releaseVersion('1.5.0', {...env, GITHUB_REF_NAME:'v1.5.0'}, noGit), '1.5.0');
  for (const name of [undefined, '1.5.0', 'v1.5.1', 'v1.5.0-rc.1', 'V1.5.0']) {
    assert.throws(() => releaseVersion('1.5.0', {...env, GITHUB_REF_NAME:name}, noGit), /tag/);
  }
});

test('numeric maximum includes the previous main version and only canonical stable tags', () => {
  const tags = ['v1.10.10', 'v1.9.99', 'v1.10.8', 'v1.10.10', 'v5.0.0-rc.1', 'v3.0.0+build',
    'v02.0.0', 'v4.0', 'V6.0.0', '9.0.0'];
  assert.equal(merge('1.4.0', {tags}), '1.10.11');
  assert.equal(merge('1.10.10', {tags}), '1.10.11');
  assert.equal(merge('1.10.10', {tags, previous:'2.0.9\n'}), '2.0.10');
  assert.equal(merge('1.4.0'), '1.4.1');
});

test('a manual patch, minor or major increase in the merged branch wins exactly once', () => {
  for (const current of ['1.4.8', '1.5.0', '2.0.0']) {
    assert.equal(merge(current, {tags:['v1.4.7']}), current);
  }
  assert.equal(merge('1.4.1', {tags:['v1.4.7']}), '1.4.8');
});

test('only full nonzero commit hashes can select the previous VERSION', () => {
  for (const before of ['', '0'.repeat(40), '0'.repeat(64), 'abc123', 'main', '--help', sha+':other']) {
    assert.equal(merge('1.5.0', {before, previous:null, tags:['v1.5.0']}), '1.5.1');
  }
  assert.equal(merge('0.0.0', {before:'', previous:null}), '0.0.0');
  assert.equal(merge('1.4.0', {before:'AB'.repeat(32)}), '1.4.1');
  assert.throws(() => merge('1.4.0', {previous:'bad'}), /Previous VERSION/);
  assert.throws(() => releaseVersion('1.4.0', {BEFORE_SHA:sha, AUTO_MERGE:'true'},
    () => { throw Error('missing history'); }), /missing history/);
});

test('patch overflow is explicit and a higher minor version still works', () => {
  const previous = '1.0.99999999';
  assert.equal(merge('1.0.99999998', {previous:'1.0.99999998'}), previous);
  assert.throws(() => merge(previous, {previous}), /Patch limit/);
  assert.equal(merge('1.1.0', {previous}), '1.1.0');
});

test('CLI emits only the version or fails with empty stdout', () => {
  const cwd = resolve(__dirname, '../..');
  const version = readFileSync(resolve(cwd, 'VERSION'), 'utf8').trim();
  const run = name => spawnSync(process.execPath, ['scripts/release-version.cjs'], {
    cwd, encoding:'utf8', env:{GITHUB_REF_TYPE:'tag', GITHUB_REF_NAME:name}
  });
  const ok = run('v' + version);
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout, version + '\n');
  assert.equal(ok.stderr, '');
  const failure = run('v' + version + '-rc');
  assert.equal(failure.status, 1);
  assert.equal(failure.stdout, '');
  assert.match(failure.stderr, /tag/);
});
