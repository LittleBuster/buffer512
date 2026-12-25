#!/usr/bin/env node
'use strict';
const {execFileSync} = require('node:child_process');
const {readFileSync} = require('node:fs');

// Match the stable release numbers supported by the in-app updater.
const version = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/;
const commit = /^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/;
const gitOutput = (...args) => execFileSync('git', args, {encoding: 'utf8'});
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

function parseFile(contents, name) {
  const value = contents.replace(/\r?\n$/, '');
  if (!version.test(value)) throw Error(`${name} must contain a single stable X.Y.Z version`);
  return value.split('.').map(Number);
}

function releaseVersion(contents, env = process.env, git = gitOutput) {
  const current = parseFile(contents, 'VERSION');
  const value = current.join('.');
  if (env.GITHUB_REF_TYPE === 'tag') {
    if (env.GITHUB_REF_NAME !== 'v' + value) throw Error(`The release tag must match VERSION (v${value})`);
    return value;
  }
  if (env.AUTO_MERGE !== 'true') return value;

  const before = env.BEFORE_SHA || '';
  let latest = null;
  if (commit.test(before) && !/^0+$/.test(before)) {
    latest = parseFile(git('show', before + ':VERSION'), 'Previous VERSION');
  }
  for (const tag of git('tag', '--list', 'v*').split(/\r?\n/)) {
    if (!tag.startsWith('v') || !version.test(tag.slice(1))) continue;
    const candidate = tag.slice(1).split('.').map(Number);
    if (!latest || compare(candidate, latest) > 0) latest = candidate;
  }
  // Keep the first release or a version already raised in the merged branch.
  if (!latest || compare(current, latest) > 0) return value;
  if (latest[2] === 99999999) throw Error('Patch limit reached. Raise the minor or major version.');
  latest[2]++;
  return latest.join('.');
}

if (require.main === module) {
  try {
    process.stdout.write(releaseVersion(readFileSync('VERSION', 'utf8')) + '\n');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = {releaseVersion};
