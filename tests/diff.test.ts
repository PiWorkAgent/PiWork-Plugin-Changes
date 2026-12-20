import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseUnifiedDiff, reviewItem, segments, sideBlocks, unquotePath } from '../src/ui/diff.ts';

test('paths: verbatim, with spaces, and C-quoted octal from older git config', () => {
  const diff = [
    'diff --git a/说明.md b/说明.md',
    '--- a/说明.md',
    '+++ b/说明.md',
    '@@ -1 +1 @@',
    '-one',
    '+two',
    'diff --git a/my file.ts b/my file.ts',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/my file.ts',
    '@@ -0,0 +1 @@',
    '+x',
    'diff --git "a/\\346\\226\\207.txt" "b/\\346\\226\\207.txt"',
    'deleted file mode 100644',
    '--- "a/\\346\\226\\207.txt"',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-gone',
  ].join('\n');
  const items = parseUnifiedDiff(diff);
  assert.deepEqual(
    items.map((item) => [item.path, item.kind, item.added, item.removed]),
    [
      ['说明.md', 'modified', 1, 1],
      ['my file.ts', 'added', 1, 0],
      ['文.txt', 'deleted', 0, 1],
    ],
  );
  assert.equal(unquotePath('"tab\\there"'), 'tab\there');
});

test('a new empty file and a binary file, with no hunk at all', () => {
  const items = parseUnifiedDiff(
    [
      'diff --git a/empty.txt b/empty.txt',
      'new file mode 100644',
      'diff --git a/logo.png b/logo.png',
      'new file mode 100644',
      'Binary files /dev/null and b/logo.png differ',
    ].join('\n'),
  );
  assert.deepEqual(
    items.map((item) => [item.path, item.kind, item.note]),
    [
      ['empty.txt', 'added', undefined],
      ['logo.png', 'added', '二进制文件'],
    ],
  );
});

test('renames keep where the file came from', () => {
  const [item] = parseUnifiedDiff(
    [
      'diff --git a/src/old.ts b/src/new.ts',
      'similarity index 90%',
      'rename from src/old.ts',
      'rename to src/new.ts',
      'index 1..2 100644',
      '--- a/src/old.ts',
      '+++ b/src/new.ts',
      '@@ -1,2 +1,2 @@',
      ' keep',
      '-a',
      '+b',
    ].join('\n'),
  );
  assert.equal(item.path, 'src/new.ts');
  assert.equal(item.oldPath, 'src/old.ts');
  assert.equal(item.kind, 'renamed');
});

test('line numbers follow both sides; a "---" line inside a hunk is content', () => {
  const [item] = parseUnifiedDiff(
    [
      'diff --git a/a.md b/a.md',
      '--- a/a.md',
      '+++ b/a.md',
      '@@ -10,3 +10,3 @@ heading',
      ' ctx',
      '--- old rule',
      '+++ new rule',
      ' end',
      '\\ No newline at end of file',
    ].join('\n'),
  );
  assert.deepEqual(
    item.rows.map((row) => [row.kind, row.oldNo, row.newNo]),
    [
      ['hunk', undefined, undefined],
      ['context', 10, 10],
      ['removed', 11, undefined],
      ['added', undefined, 11],
      ['context', 12, 12],
    ],
  );
  assert.equal(item.rows[2].text, '-- old rule');
});

test('word changes are marked on paired lines, not on rewritten ones', () => {
  const item = reviewItem({
    path: '/w/a.ts',
    baseline: 'const total = items.reduce(add, 0);\nalpha beta gamma\n',
    current: 'const total = items.reduce(add, 1);\nsomething else entirely\n',
  });
  const removed = item.rows.filter((row) => row.kind === 'removed');
  const added = item.rows.filter((row) => row.kind === 'added');
  const marked = (row: (typeof removed)[number]) =>
    (row.marks ?? []).map(([start, end]) => row.text.slice(start, end));
  assert.deepEqual(marked(removed[0]), ['0']);
  assert.deepEqual(marked(added[0]), ['1']);
  assert.equal(removed[1].marks, undefined);
  assert.equal(added[1].marks, undefined);
  assert.deepEqual(
    item.rows.filter((row) => row.kind !== 'hunk').map((row) => [row.kind, row.oldNo, row.newNo]),
    [
      ['removed', 1, undefined],
      ['removed', 2, undefined],
      ['added', undefined, 1],
      ['added', undefined, 2],
    ],
  );
});

test('review: created and deleted files, and omitted ones', () => {
  assert.equal(reviewItem({ path: 'n', baseline: null, current: 'x\n' }).kind, 'added');
  assert.equal(reviewItem({ path: 'd', baseline: 'x\n', current: null }).kind, 'deleted');
  const big = reviewItem({ path: 'b', baseline: null, current: null, omitted: 'too-large' });
  assert.equal(big.note, '文件过大，不显示差异');
  assert.equal(big.rows.length, 0);
});

test('segments: syntax tokens and changed words cut one line together', () => {
  const text = 'const a = "x";';
  const out = segments(text, [[0, 5, 'tk-kw'], [10, 13, 'tk-str']], [[6, 7]]);
  assert.deepEqual(out, [
    { text: 'const', cls: 'tk-kw', word: false },
    { text: ' ', word: false },
    { text: 'a', word: true },
    { text: ' = ', word: false },
    { text: '"x"', cls: 'tk-str', word: false },
    { text: ';', word: false },
  ]);
  assert.equal(out.map((segment) => segment.text).join(''), text);
  assert.deepEqual(segments('plain'), [{ text: 'plain', word: false }]);
});

test('side blocks: each hunk read as its old and new source', () => {
  const [item] = parseUnifiedDiff(
    'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,3 +1,3 @@\n keep\n-old\n+new\n@@ -9 +9,2 @@\n tail\n+more\n',
  );
  const blocks = sideBlocks(item.rows);
  assert.deepEqual(
    blocks.map((block) => block.rows.map((row) => row.text)),
    [['keep', 'old'], ['keep', 'new'], ['tail', 'more']],
  );
  assert.deepEqual([...blocks[0].owns].map((row) => row.text), ['old']);
  assert.deepEqual([...blocks[1].owns].map((row) => row.text), ['keep', 'new']);
});
