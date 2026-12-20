import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCommitPrompt, cleanCommitMessage } from '../src/backend/commit-message.ts';

const fileDiff = (path: string, body: string) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${body}\n`;

test('prompt: stat for every file, recent subjects, lockfile content left out', () => {
  const diff =
    fileDiff('src/app.ts', '-const a = 1;\n+const a = 2;') +
    fileDiff('package-lock.json', '-"x": "1"\n+"x": "2"') +
    'diff --git a/logo.png b/logo.png\nBinary files a/logo.png and b/logo.png differ\n';
  const { system, prompt } = buildCommitPrompt({
    diff,
    branch: 'main',
    recent: ['fix(ui): 修复按钮', 'feat(panel): 新增变更面板'],
  });
  assert.match(system, /Match the style and language of the recent commits/);
  assert.match(prompt, /Branch: main/);
  assert.match(prompt, /- fix\(ui\): 修复按钮/);
  assert.match(prompt, /src\/app\.ts \| \+1 -1/);
  assert.match(prompt, /package-lock\.json \| \+1 -1/);
  assert.match(prompt, /logo\.png \| binary/);
  assert.match(prompt, /\+const a = 2;/);
  assert.doesNotMatch(prompt, /"x": "2"/);
});

test('prompt: stays under the host cap however large the change', () => {
  const big = Array.from({ length: 40 }, (_, i) =>
    fileDiff(`src/f${i}.ts`, Array.from({ length: 400 }, (_, j) => `+line ${j} of file ${i}`).join('\n')),
  ).join('');
  const { system, prompt } = buildCommitPrompt({ diff: big });
  assert.ok(system.length + prompt.length < 20_000, `prompt is ${prompt.length} chars`);
  assert.match(prompt, /src\/f39\.ts \| \+400 -0/);
  assert.match(prompt, /more file\(s\) not shown/);
  assert.match(system, /no earlier commits/);
});

test('cleanup: fences, labels and wrapping quotes go; a body stays', () => {
  assert.equal(cleanCommitMessage('```\nfeat: add x\n```'), 'feat: add x');
  assert.equal(cleanCommitMessage('提交信息：fix: 修复 y'), 'fix: 修复 y');
  assert.equal(cleanCommitMessage('"chore: bump"'), 'chore: bump');
  assert.equal(cleanCommitMessage('feat: a\n\n- one\n- two'), 'feat: a\n\n- one\n- two');
});
