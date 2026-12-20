/**
 * Syntax colours for diff previews, loaded lazily: this module and each
 * language's parser are separate chunks, fetched the first time a file of
 * that language is shown. Once a language is in, highlighting is synchronous,
 * so a reload repaints coloured at once instead of flashing plain text.
 */
import { LanguageDescription, type Language } from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import { highlightTree, tagHighlighter, tags as t } from '@lezer/highlight';
import { sideBlocks, type Item } from './diff';

const highlighter = tagHighlighter([
  { tag: t.keyword, class: 'tk-kw' },
  { tag: [t.string, t.special(t.string), t.regexp, t.escape, t.character], class: 'tk-str' },
  { tag: t.comment, class: 'tk-com' },
  { tag: [t.number, t.bool, t.null, t.atom, t.self, t.special(t.variableName)], class: 'tk-num' },
  {
    tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName],
    class: 'tk-fn',
  },
  { tag: [t.typeName, t.className, t.namespace], class: 'tk-type' },
  { tag: t.tagName, class: 'tk-tag' },
  { tag: [t.attributeName, t.definition(t.propertyName), t.labelName], class: 'tk-attr' },
  { tag: [t.heading, t.strong], class: 'tk-head' },
  { tag: [t.meta, t.processingInstruction, t.annotation], class: 'tk-meta' },
  { tag: [t.link, t.url], class: 'tk-link' },
]);

/** Past these a file stays plain: colours are not worth a stalled page. */
const MAX_ROWS = 4000;
const MAX_CHARS = 300_000;

const ready = new Map<LanguageDescription, Language | null>();
const loading = new Set<LanguageDescription>();

function describe(path: string): LanguageDescription | null {
  const name = path.split('/').pop() ?? path;
  return LanguageDescription.matchFilename(languages, name);
}

/**
 * Fill the rows' tokens if the item's language is loaded. Otherwise start
 * loading it and call `onReady` when it arrives (the caller re-renders).
 */
export function highlightItem(item: Item, onReady: () => void): void {
  if (item.highlighted || item.note || item.rows.length === 0) return;
  const description = describe(item.path);
  if (!description) {
    item.highlighted = true;
    return;
  }
  if (!ready.has(description)) {
    if (!loading.has(description)) {
      loading.add(description);
      description.load().then(
        (support) => ready.set(description, support.language),
        () => ready.set(description, null),
      ).finally(() => {
        loading.delete(description);
        onReady();
      });
    }
    return;
  }
  item.highlighted = true;
  const language = ready.get(description);
  if (!language || item.rows.length > MAX_ROWS) return;
  let chars = 0;
  for (const row of item.rows) chars += row.text.length;
  if (chars > MAX_CHARS) return;

  for (const block of sideBlocks(item.rows)) {
    const starts: number[] = [];
    let at = 0;
    for (const row of block.rows) {
      starts.push(at);
      at += row.text.length + 1;
    }
    const tree = language.parser.parse(block.rows.map((row) => row.text).join('\n'));
    let index = 0;
    highlightTree(tree, highlighter, (from, to, cls) => {
      while (index + 1 < starts.length && starts[index + 1] <= from) index += 1;
      // A token can run over several lines (block comments, template strings).
      for (let line = index; line < block.rows.length && starts[line] < to; line += 1) {
        const row = block.rows[line];
        if (!block.owns.has(row)) continue;
        const start = Math.max(from, starts[line]) - starts[line];
        const end = Math.min(to, starts[line] + row.text.length) - starts[line];
        if (end > start) (row.tokens ??= []).push([start, end, cls]);
      }
    });
  }
}
