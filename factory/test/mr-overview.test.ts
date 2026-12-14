// The host reads' pure rules (src/mr-overview.ts): the bot rule, SonarQube's comment as a bot's, the
// pipeline in four words, GitHub's check runs summed, and only http(s) links.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkSummary, countOf, gitlabPipeline, httpUrl, isBotAuthor, isBotComment, isSonarComment } from '../src/mr-overview.js';

test('the bot rule: flagged by the host, a [bot] login, the word bot, sonar; a SonarQube body makes any author\'s comment a bot\'s', () => {
  assert.deepEqual(['deployer', 'sonarcloud[bot]', 'project_12_bot_ab12', 'ci-bot', 'Bot', 'SonarQube', 'abbott', 'robot', 'bottle', 'alice'].map((name) => isBotAuthor(name, false)),
    [false, true, true, true, true, true, false, false, false, false]);
  assert.equal(isBotAuthor('deployer', true), true);
  assert.equal(isBotComment('carol', false, 'Quality Gate failed, see SonarQube'), true);
  assert.equal(isBotComment('carol', false, 'The quality gate passed.'), false);
  assert.equal(isBotComment('carol', false, 'Sonar is down'), false);
  // A human's comment quoting the gate is no SonarQube comment; a bot's is.
  assert.equal(isSonarComment('Quality Gate failed, I saw it', false), false);
  assert.equal(isSonarComment('Quality Gate failed', true), true);
});

test('the pipeline: GitLab\'s status in four words, GitHub\'s check runs summed, only an http(s) page; counts from 0', () => {
  assert.deepEqual(gitlabPipeline('success', 'https://git.example/p/1'), { state: 'passed', text: 'success', url: 'https://git.example/p/1' });
  assert.deepEqual(gitlabPipeline('failed', 'javascript:alert(1)'), { state: 'failed', text: 'failed', url: null });
  assert.deepEqual(['pending', 'running', 'scheduled', 'canceled'].map((status) => gitlabPipeline(status, null).state), ['running', 'running', 'running', 'other']);
  assert.equal(checkSummary([], 'https://github.com/acme/app/pull/4'), undefined);
  const runs = [{ status: 'completed', conclusion: 'success' }, { status: 'completed', conclusion: 'success' }, { status: 'completed', conclusion: 'failure' }, { status: 'in_progress' }, { status: 'completed', conclusion: 'neutral' }];
  assert.deepEqual(checkSummary(runs, 'https://github.com/acme/app/pull/4'), {
    checks: '2 passed, 1 failed, 1 running, 1 skipped', pipeline: { state: 'failed', text: '2 passed, 1 failed, 1 running, 1 skipped', url: 'https://github.com/acme/app/pull/4/checks' },
  });
  assert.equal(checkSummary([{ status: 'completed', conclusion: 'skipped' }], 'https://github.com/acme/app/pull/4')?.pipeline.state, 'other');
  assert.deepEqual([httpUrl('http://x.example'), httpUrl('data:text/html,x'), httpUrl(3)], ['http://x.example', null, null]);
  assert.deepEqual([countOf(0), countOf(4), countOf(-1), countOf(1.5), countOf('2')], [0, 4, undefined, undefined, undefined]);
});
