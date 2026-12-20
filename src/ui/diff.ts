import { diffWordsWithSpace, structuredPatch } from 'diff';

/**
 * Diff text → display rows. Pure (no DOM), so it runs under `node --test`.
 */

export type Kind = 'added' | 'modified' | 'deleted' | 'renamed';

export interface DiffRow {
  kind: 'added' | 'removed' | 'context' | 'hunk';
  text: string;
  /** Line in the current file a click should land on. */
  line?: number;
  /** Line numbers for the gutters: old side, new side. */
  oldNo?: number;
  newNo?: number;
  /** The changed words of a paired removed/added line, as [start, end) offsets. */
  marks?: [number, number][];
  /** Syntax tokens, filled in once the file's language has loaded. */
  tokens?: Token[];
}

/** A syntax token on one line: [start, end) and its class. */
export type Token = [number, number, string];

export interface Item {
  /** Absolute when known (review), workspace-relative for git. */
  path: string;
  /** Where a renamed file came from. */
  oldPath?: string;
  kind: Kind;
  added: number;
  removed: number;
  rows: DiffRow[];
  /** Why there is no diff to show. */
  note?: string;
  /** Syntax highlighting was attempted (it may have found no language). */
  highlighted?: boolean;
}

export interface PendingFile {
  path: string;
  baseline: string | null;
  current: string | null;
  omitted?: 'too-large' | 'binary';
}

const CONTEXT_LINES = 3;
/** Word highlights are for edits within a line, not for long or rewritten ones. */
const MAX_MARK_LINE = 400;
const MIN_SHARED_RATIO = 0.3;

/**
 * Highlight the words that changed between each removed line and the added
 * line that replaced it (GitHub and VS Code pair them by position within a
 * run of removals followed by additions).
 */
export function markWordChanges(rows: DiffRow[]): void {
  let i = 0;
  while (i < rows.length) {
    if (rows[i].kind !== 'removed') {
      i += 1;
      continue;
    }
    const removedStart = i;
    while (i < rows.length && rows[i].kind === 'removed') i += 1;
    const addedStart = i;
    while (i < rows.length && rows[i].kind === 'added') i += 1;
    const pairs = Math.min(addedStart - removedStart, i - addedStart);
    for (let k = 0; k < pairs; k++) markPair(rows[removedStart + k], rows[addedStart + k]);
  }
}

function markPair(removed: DiffRow, added: DiffRow): void {
  if (removed.text.length > MAX_MARK_LINE || added.text.length > MAX_MARK_LINE) return;
  if (removed.text === added.text) return;
  const parts = diffWordsWithSpace(removed.text, added.text);
  const oldMarks: [number, number][] = [];
  const newMarks: [number, number][] = [];
  let oldAt = 0;
  let newAt = 0;
  let shared = 0;
  for (const part of parts) {
    const length = part.value.length;
    if (part.added) {
      newMarks.push([newAt, newAt + length]);
      newAt += length;
    } else if (part.removed) {
      oldMarks.push([oldAt, oldAt + length]);
      oldAt += length;
    } else {
      shared += part.value.trim().length;
      oldAt += length;
      newAt += length;
    }
  }
  // Mostly rewritten: highlighting nearly every word only adds noise.
  const longest = Math.max(removed.text.trim().length, added.text.trim().length);
  if (longest === 0 || shared / longest < MIN_SHARED_RATIO) return;
  if (oldMarks.length > 0) removed.marks = oldMarks;
  if (newMarks.length > 0) added.marks = newMarks;
}

/** Baseline → current as display rows, with the counts Cursor shows per file. */
export function reviewItem(file: PendingFile): Item {
  const kind: Kind =
    file.omitted === undefined && file.baseline === null
      ? 'added'
      : file.omitted === undefined && file.current === null
        ? 'deleted'
        : 'modified';
  if (file.omitted) {
    return {
      path: file.path,
      kind,
      added: 0,
      removed: 0,
      rows: [],
      note: file.omitted === 'binary' ? '二进制文件' : '文件过大，不显示差异',
    };
  }
  const patch = structuredPatch('a', 'b', file.baseline ?? '', file.current ?? '', '', '', {
    context: CONTEXT_LINES,
  });
  const rows: DiffRow[] = [];
  let added = 0;
  let removed = 0;
  for (const hunk of patch.hunks) {
    rows.push({
      kind: 'hunk',
      text: `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
      line: hunk.newStart,
    });
    let oldNo = hunk.oldStart;
    let newNo = hunk.newStart;
    for (const line of hunk.lines) {
      const marker = line.charAt(0);
      if (marker === '\\') continue;
      if (marker === '+') {
        added += 1;
        rows.push({ kind: 'added', text: line.slice(1), line: newNo, newNo });
        newNo += 1;
      } else if (marker === '-') {
        removed += 1;
        rows.push({ kind: 'removed', text: line.slice(1), line: newNo, oldNo });
        oldNo += 1;
      } else {
        rows.push({ kind: 'context', text: line.slice(1), line: newNo, oldNo, newNo });
        oldNo += 1;
        newNo += 1;
      }
    }
  }
  markWordChanges(rows);
  return { path: file.path, kind, added, removed, rows };
}

const ESCAPES: Record<string, number> = {
  a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92,
};

/**
 * A path as git prints it. Names with unusual characters come C-quoted
 * (`"a/tab\there"`, and non-ASCII as octal bytes unless `core.quotePath` is
 * off) — decode back to the real name.
 */
export function unquotePath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const body = raw.slice(1, -1);
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  for (let i = 0; i < body.length; i++) {
    const char = body[i];
    if (char !== '\\') {
      bytes.push(...encoder.encode(char));
      continue;
    }
    const next = body[i + 1] ?? '';
    if (/[0-7]/.test(next)) {
      const octal = /^[0-7]{1,3}/.exec(body.slice(i + 1))![0];
      bytes.push(parseInt(octal, 8));
      i += octal.length;
    } else {
      bytes.push(ESCAPES[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function stripSide(path: string): string {
  return path.replace(/^[ab]\//, '');
}

/** The file named by a `diff --git a/X b/X` header. */
function headerPath(rest: string): string {
  if (rest.startsWith('"')) {
    const second = rest.lastIndexOf(' "');
    if (second > 0) return stripSide(unquotePath(rest.slice(second + 1)));
  }
  // Same name on both sides (anything but a rename): the halves match, which
  // also copes with spaces in the name.
  const half = (rest.length - 5) / 2;
  if (Number.isInteger(half) && half > 0) {
    const name = rest.slice(2, 2 + half);
    if (rest === `a/${name} b/${name}`) return name;
  }
  const match = /^a\/(.*?) b\/(.*)$/.exec(rest);
  return match ? match[2] : rest;
}

/** A path from a `--- a/X` / `+++ b/X` line, or null for /dev/null. */
function sidePath(rest: string): string | null {
  const value = unquotePath(rest.replace(/\t$/, ''));
  return value === '/dev/null' ? null : stripSide(value);
}

/** `git diff --no-color` output → one item per file. */
export function parseUnifiedDiff(diff: string): Item[] {
  const items: Item[] = [];
  let current: Item | null = null;
  let oldNo = 0;
  let newNo = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      current = {
        path: headerPath(line.slice('diff --git '.length)),
        kind: 'modified',
        added: 0,
        removed: 0,
        rows: [],
      };
      items.push(current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith('@@')) {
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
      oldNo = Number(match?.[1] ?? 1);
      newNo = Number(match?.[2] ?? 1);
      current.rows.push({ kind: 'hunk', text: line, line: newNo });
      continue;
    }
    if (current.rows.length === 0) {
      // Extended header lines, before the first hunk.
      if (line.startsWith('new file mode')) current.kind = 'added';
      else if (line.startsWith('deleted file mode')) current.kind = 'deleted';
      else if (line.startsWith('Binary files ')) current.note = '二进制文件';
      else if (line.startsWith('rename from ')) {
        current.oldPath = unquotePath(line.slice('rename from '.length));
        current.kind = 'renamed';
      } else if (line.startsWith('rename to ')) {
        current.path = unquotePath(line.slice('rename to '.length));
      } else if (line.startsWith('--- ')) {
        const path = sidePath(line.slice(4));
        if (path && current.kind === 'deleted') current.path = path;
      } else if (line.startsWith('+++ ')) {
        const path = sidePath(line.slice(4));
        if (path) current.path = path;
      }
      continue;
    }
    if (line.startsWith('+')) {
      current.added += 1;
      current.rows.push({ kind: 'added', text: line.slice(1), line: newNo, newNo });
      newNo += 1;
    } else if (line.startsWith('-')) {
      current.removed += 1;
      current.rows.push({ kind: 'removed', text: line.slice(1), line: newNo, oldNo });
      oldNo += 1;
    } else if (line.startsWith(' ')) {
      current.rows.push({ kind: 'context', text: line.slice(1), line: newNo, oldNo, newNo });
      oldNo += 1;
      newNo += 1;
    }
  }
  for (const item of items) markWordChanges(item.rows);
  return items;
}

/** A run of a line with one syntax class and one changed-word state. */
export interface Segment {
  text: string;
  cls?: string;
  word: boolean;
}

/** Cut a line where syntax tokens or changed-word marks begin or end. */
export function segments(text: string, tokens: Token[] = [], marks: [number, number][] = []): Segment[] {
  const cuts = new Set([0, text.length]);
  for (const [start, end] of tokens) cuts.add(start).add(end);
  for (const [start, end] of marks) cuts.add(start).add(end);
  const points = [...cuts].filter((at) => at >= 0 && at <= text.length).sort((a, b) => a - b);
  const out: Segment[] = [];
  for (let i = 0; i + 1 < points.length; i += 1) {
    const from = points[i];
    const to = points[i + 1];
    const cls = tokens.find(([start, end]) => start <= from && to <= end)?.[2];
    const word = marks.some(([start, end]) => start <= from && to <= end);
    const last = out[out.length - 1];
    if (last && last.cls === cls && last.word === word) last.text += text.slice(from, to);
    else out.push({ text: text.slice(from, to), ...(cls ? { cls } : {}), word });
  }
  return out;
}

/**
 * The code a highlighter parses: per hunk, the old side (context and removed
 * lines) and the new side (context and added lines), each read as contiguous
 * source. `owns` are the rows a side colours — context once, from the new side.
 */
export function sideBlocks(rows: DiffRow[]): { rows: DiffRow[]; owns: Set<DiffRow> }[] {
  const blocks: { rows: DiffRow[]; owns: Set<DiffRow> }[] = [];
  let hunk: DiffRow[] = [];
  const flush = () => {
    if (hunk.length === 0) return;
    const before = hunk.filter((row) => row.kind !== 'added');
    const after = hunk.filter((row) => row.kind !== 'removed');
    if (before.some((row) => row.kind === 'removed')) {
      blocks.push({ rows: before, owns: new Set(before.filter((row) => row.kind === 'removed')) });
    }
    blocks.push({ rows: after, owns: new Set(after) });
    hunk = [];
  };
  for (const row of rows) {
    if (row.kind === 'hunk') flush();
    else hunk.push(row);
  }
  flush();
  return blocks;
}
