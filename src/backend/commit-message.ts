/**
 * Prompt for "generate a commit message" (`ai.complete`, permission `ai`).
 * Pure, so `node --test` covers it.
 *
 * Like Cursor's and Copilot's, it shows the model the change and the latest
 * commit subjects, so the message follows the repository's own style
 * (Conventional Commits or not, Chinese or English).
 */

/** The host caps a prompt at 20k characters; stay well under it. */
const DIFF_BUDGET = 14_000;
const PER_FILE_BUDGET = 3_000;

/** Files whose content says nothing a commit message needs. */
const NOISE = [
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|go\.sum)$/,
  /\.min\.(js|css)$/,
  /(^|\/)(dist|build|out)\//,
  /\.map$/,
];

interface FileDiff {
  path: string;
  added: number;
  removed: number;
  text: string;
  binary: boolean;
}

function splitFiles(diff: string): FileDiff[] {
  const files: FileDiff[] = [];
  let current: FileDiff | null = null;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const match = /^diff --git a\/(.*?) b\/(.*)$/.exec(line);
      current = { path: match ? match[2] : line.slice(11), added: 0, removed: 0, text: '', binary: false };
      files.push(current);
    }
    if (!current) continue;
    current.text += `${line}\n`;
    if (line.startsWith('Binary files ')) current.binary = true;
    else if (line.startsWith('+') && !line.startsWith('+++')) current.added += 1;
    else if (line.startsWith('-') && !line.startsWith('---')) current.removed += 1;
  }
  return files;
}

export interface CommitPromptInput {
  diff: string;
  branch?: string | null;
  recent?: string[];
}

export function buildCommitPrompt(input: CommitPromptInput): { system: string; prompt: string } {
  const files = splitFiles(input.diff);
  const stat = files
    .map((file) => `${file.path} | ${file.binary ? 'binary' : `+${file.added} -${file.removed}`}`)
    .join('\n');

  let budget = DIFF_BUDGET;
  const bodies: string[] = [];
  let left = 0;
  for (const file of files) {
    if (file.binary || NOISE.some((pattern) => pattern.test(file.path))) continue;
    if (budget <= 0) {
      left += 1;
      continue;
    }
    let text = file.text;
    if (text.length > PER_FILE_BUDGET) text = `${text.slice(0, PER_FILE_BUDGET)}\n… (truncated)\n`;
    if (text.length > budget) text = `${text.slice(0, budget)}\n… (truncated)\n`;
    budget -= text.length;
    bodies.push(text);
  }
  if (left > 0) bodies.push(`… ${left} more file(s) not shown\n`);

  const recent = (input.recent ?? []).filter(Boolean).slice(0, 10);
  const system = [
    'You write git commit messages.',
    'Output only the commit message: no code fences, quotes, or commentary.',
    'First line: a concise summary of the change, under 72 characters.',
    'Prefer a single line; add a blank line and a short bullet list only when the change has several distinct parts.',
    recent.length > 0
      ? 'Match the style and language of the recent commits shown (prefix format, scope, language, capitalization).'
      : 'There are no earlier commits: write in the language most comments and docs in the diff use, in Conventional Commits style (e.g. "feat(scope): ...").',
  ].join('\n');

  const prompt = [
    input.branch ? `Branch: ${input.branch}` : '',
    recent.length > 0 ? `Recent commits:\n${recent.map((subject) => `- ${subject}`).join('\n')}` : '',
    `Changed files:\n${stat}`,
    `Diff:\n${bodies.join('')}`,
  ]
    .filter(Boolean)
    .join('\n\n');
  return { system, prompt };
}

/** Strip what models add around the message anyway. */
export function cleanCommitMessage(text: string): string {
  let message = text.trim();
  const fenced = /^```[\w-]*\n([\s\S]*?)\n?```$/.exec(message);
  if (fenced) message = fenced[1].trim();
  message = message.replace(/^(commit message|提交信息)\s*[:：]\s*/i, '');
  if (/^["'`“].*["'`”]$/s.test(message) && !message.includes('\n')) message = message.slice(1, -1).trim();
  return message;
}
