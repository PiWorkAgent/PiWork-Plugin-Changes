import './style.css';
import {
  parseUnifiedDiff,
  reviewItem,
  segments,
  type DiffRow,
  type Item,
  type Kind,
  type PendingFile,
} from './diff';
import { installTooltips, setTip } from './tooltip';

/**
 * The 变更 panel. A dropdown picks what it lists:
 *
 * Git 变更 (default): everything uncommitted in the workspace — the agent's
 * edits, the user's, a script's — new files included. Rows the agent changed
 * in this conversation carry an "AI" tag and keep their 撤销 / 保留 actions,
 * so the default view loses nothing of the review.
 *
 * AI 变更: only the agent's changes the user has not kept or undone yet
 * (protocol 15), with 全部保留 / 全部撤销. It is also where a workspace that
 * is not a git repository lands.
 *
 * Clicking a file opens it in the editor, which shows the agent's change
 * inline with keep/undo per block; the chevron previews the diff here.
 */

interface PiMessage {
  event?: string;
  data?: unknown;
}

interface PiSDK {
  readonly tabId: string;
  readonly workspace: string | null;
  request(method: string, params?: Record<string, unknown>): Promise<any>;
  onMessage(callback: (message: PiMessage) => void): void;
}

declare global {
  interface Window {
    piSDK: PiSDK;
  }
}

const sdk = window.piSDK;
const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const listEl = byId<HTMLElement>('list');
const filesToggle = byId<HTMLButtonElement>('files-toggle');
const filesSide = byId<HTMLElement>('files-side');
const sideTitle = byId<HTMLSpanElement>('side-title');
const fileTree = byId<HTMLElement>('file-tree');
const statusEl = byId<HTMLSpanElement>('status');
const scopeEl = byId<HTMLSelectElement>('scope');
const summaryEl = byId<HTMLElement>('summary');
const summaryTextEl = byId<HTMLSpanElement>('summary-text');
const undoAllBtn = byId<HTMLButtonElement>('undo-all');
const keepAllBtn = byId<HTMLButtonElement>('keep-all');
const gitActionsEl = byId<HTMLElement>('git-actions');
const sideSpacer = byId<HTMLElement>('side-spacer');
const sideCommit = byId<HTMLElement>('side-commit');
const branchPicker = byId<HTMLElement>('branch-picker');
const branchToggle = byId<HTMLButtonElement>('branch-toggle');
const branchNameEl = byId<HTMLSpanElement>('branch-name');
const branchSyncEl = byId<HTMLSpanElement>('branch-sync');
const branchMenu = byId<HTMLElement>('branch-menu');
const branchFilter = byId<HTMLInputElement>('branch-filter');
const branchList = byId<HTMLElement>('branch-list');
const commitInput = byId<HTMLTextAreaElement>('commit-message');
const foldAllBtn = byId<HTMLButtonElement>('fold-all');
const gitRunBtn = byId<HTMLButtonElement>('git-run');
const gitMenuToggle = byId<HTMLButtonElement>('git-menu-toggle');
const gitMenuEl = byId<HTMLElement>('git-menu');
const aiMessageBtn = byId<HTMLButtonElement>('ai-message');

type Scope = 'git' | 'review';
const SCOPES: readonly Scope[] = ['git', 'review'];
const SCOPE_KEY = 'changes.scope';
/** The user's explicit pick survives reloads; without one, git with a fallback. */
const storedScope = ((): Scope | null => {
  try {
    const value = localStorage.getItem(SCOPE_KEY);
    return SCOPES.includes(value as Scope) ? (value as Scope) : null;
  } catch {
    return null;
  }
})();
let scope: Scope = storedScope ?? 'git';
let scopeChosen = storedScope !== null;
let reviewItems: Item[] = [];
let gitItems: Item[] = [];
let gitError: string | undefined;
let gitTruncated = false;
let sessionId: string | null = null;
let root: string | null = null;
let requestedFile: string | null = null;
// ── Quick git actions ──

type GitAction = 'commit' | 'commitPush' | 'push' | 'pull' | 'sync';
const GIT_ACTIONS: readonly GitAction[] = ['commit', 'commitPush', 'push', 'pull', 'sync'];
const GIT_ACTION_LABEL: Record<GitAction, string> = {
  commit: '提交',
  commitPush: '提交并推送',
  push: '推送',
  pull: '拉取',
  sync: '同步',
};
const GIT_ACTION_BUSY: Record<GitAction, string> = {
  commit: '提交中…',
  commitPush: '处理中…',
  push: '推送中…',
  pull: '拉取中…',
  sync: '同步中…',
};
const needsMessage = (action: GitAction): boolean => action === 'commit' || action === 'commitPush';
const GIT_ACTION_KEY = 'changes.gitAction';

interface GitStatus {
  ok: boolean;
  branch?: string | null;
  upstream?: string | null;
  ahead?: number;
  behind?: number;
  changed?: number;
  hasRemote?: boolean;
}

let gitAction: GitAction = ((): GitAction => {
  try {
    const value = localStorage.getItem(GIT_ACTION_KEY);
    return GIT_ACTIONS.includes(value as GitAction) ? (value as GitAction) : 'commit';
  } catch {
    return 'commit';
  }
})();
let gitStatus: GitStatus | null = null;
let gitBusy = false;
let aiBusy = false;

/** Expand and scroll to the file a caller asked for, once per request. */
let focusRequested = false;
/**
 * Diffs start expanded, so the panel reads like a pull request: every changed
 * file with its change in view. Big ones start folded (GitHub's rule of thumb)
 * so a large change set does not stall the page; the chevron overrides either.
 */
const AUTO_EXPAND_MAX_ROWS = 300;
const AUTO_EXPAND_TOTAL_ROWS = 2000;
const toggled = new Map<string, boolean>();
const busy = new Set<string>();
let bulkBusy = false;
let loading = false;
/** A reload asked for while one was in flight (session switch, file event). */
let pendingReload = false;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function setStatus(text: string | null): void {
  statusEl.textContent = text ?? '';
}

function normalize(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/$/, '');
}

function samePath(a: string, b: string): boolean {
  const left = normalize(a);
  const right = normalize(b);
  return left === right || left.endsWith(`/${right}`) || right.endsWith(`/${left}`);
}

function isAbsolute(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('/') || path.startsWith('\\\\');
}

function relativePath(path: string): string {
  if (!root) return path;
  const base = normalize(root);
  const value = normalize(path);
  return value.startsWith(`${base}/`) ? value.slice(base.length + 1) : value;
}

function absolutePath(path: string): string | null {
  if (isAbsolute(path)) return path;
  if (!root) return null;
  const sep = !root.includes('/') && root.includes('\\') ? '\\' : '/';
  return `${root.replace(/[\\/]+$/, '')}${sep}${path.replace(/^[\\/]+/, '')}`;
}

// ── Rendering ──

const KIND_BADGE: Record<Kind, [string, string]> = {
  added: ['A', '新建'],
  modified: ['M', '修改'],
  deleted: ['D', '删除'],
  renamed: ['R', '重命名'],
};

function kindTip(item: Item): string {
  return item.kind === 'renamed' && item.oldPath
    ? `重命名自 ${item.oldPath}`
    : KIND_BADGE[item.kind][1];
}

/** A line's text: syntax colours, with a paired line's changed words wrapped. */
function markedText(row: DiffRow): HTMLElement {
  const node = h('span', 'text');
  if (!row.text || (!row.marks && !row.tokens)) {
    node.textContent = row.text || ' ';
    return node;
  }
  for (const segment of segments(row.text, row.tokens, row.marks)) {
    const classes = [segment.word ? 'word' : '', segment.cls ?? ''].filter(Boolean).join(' ');
    node.append(classes ? h('span', classes, segment.text) : segment.text);
  }
  return node;
}

let highlighter: typeof import('./highlight') | null = null;
let highlighterRequested = false;
let highlightFrame = 0;

/** Repaint open previews in place, so focus and scroll stay where they are. */
function refreshPreviews(): void {
  highlightFrame = 0;
  for (const item of currentItems()) {
    const old = listEl.querySelector(`.row[data-path="${CSS.escape(item.path)}"] > .preview`);
    old?.replaceWith(previewEl(item));
  }
}

function highlight(item: Item): void {
  if (item.highlighted) return;
  const repaint = () => {
    if (!highlightFrame) highlightFrame = requestAnimationFrame(refreshPreviews);
  };
  if (highlighter) {
    highlighter.highlightItem(item, repaint);
  } else if (!highlighterRequested) {
    highlighterRequested = true;
    import('./highlight').then(
      (module) => {
        highlighter = module;
        repaint();
      },
      () => {
        // Previews stay plain.
      },
    );
  }
}

function statsEl(item: Item): HTMLElement {
  const node = h('span', 'stats');
  if (item.note && item.added === 0 && item.removed === 0) return node;
  node.append(h('span', 'added', `+${item.added}`), h('span', 'removed', `−${item.removed}`));
  setTip(node, `新增 ${item.added} 行，删除 ${item.removed} 行`);
  return node;
}

function openFile(item: Item, line?: number): void {
  const abs = absolutePath(item.path);
  if (!abs) return;
  if (item.kind === 'deleted') {
    setStatus(scope === 'review' ? '文件已被删除：撤销可以恢复它' : '文件已被删除');
    return;
  }
  void sdk.request('changes.open', { file: abs, ...(line ? { line } : {}) }).catch((error) => {
    setStatus(errorText(error));
  });
}

function previewEl(item: Item): HTMLElement {
  const node = h('div', 'preview');
  if (item.note) {
    node.append(h('div', 'note', item.note));
    return node;
  }
  if (item.rows.length === 0) {
    node.append(h('div', 'note', '没有文本差异'));
    return node;
  }
  highlight(item);
  // Both gutters as wide as the largest line number in this file.
  const widest = item.rows.reduce((max, row) => Math.max(max, row.oldNo ?? 0, row.newNo ?? 0), 0);
  node.style.setProperty('--no-w', `${Math.max(2, String(widest).length)}ch`);
  for (const row of item.rows) {
    const line = h('div', `ln ${row.kind}`);
    if (row.kind === 'hunk') {
      line.textContent = row.text;
    } else {
      line.append(
        h('span', 'no', row.oldNo ? String(row.oldNo) : ''),
        h('span', 'no', row.newNo ? String(row.newNo) : ''),
        h('span', 'mark', row.kind === 'added' ? '+' : row.kind === 'removed' ? '−' : ' '),
        markedText(row),
      );
    }
    if (row.line) line.addEventListener('dblclick', () => openFile(item, row.line));
    node.append(line);
  }
  return node;
}

function actionButton(label: string, className: string, onClick: () => void): HTMLButtonElement {
  const button = h('button', `act ${className}`, label);
  button.type = 'button';
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    onClick();
  });
  return button;
}

/**
 * The files of the current scope in file-tree order (folders first, then
 * names), so the diff list and the sidebar read the same way.
 */
function currentItems(): Item[] {
  const items = scope === 'review' ? reviewItems : gitItems;
  const key = (item: Item): string[] => relativePath(item.path).split('/');
  return [...items].sort((a, b) => {
    const pa = key(a);
    const pb = key(b);
    for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
      const aIsDir = i < pa.length - 1;
      const bIsDir = i < pb.length - 1;
      if (aIsDir !== bIsDir) return aIsDir ? -1 : 1;
      const order = pa[i].localeCompare(pb[i]);
      if (order !== 0) return order;
    }
    return pa.length - pb.length;
  });
}

/** The agent's pending change behind a row, in either view. */
function pendingFor(item: Item): Item | undefined {
  if (scope === 'review') return item;
  const abs = absolutePath(item.path);
  return abs ? reviewItems.find((entry) => samePath(entry.path, abs)) : undefined;
}

function rowEl(item: Item, openByDefault: boolean): HTMLElement {
  const isOpen = toggled.get(item.path) ?? openByDefault;
  const pending = pendingFor(item);
  const isBusy = busy.has(pending?.path ?? item.path) || bulkBusy;
  const row = h('div', 'row');
  row.classList.toggle('open', isOpen);
  row.classList.toggle('busy', isBusy);
  row.dataset.path = item.path;

  const main = h('div', 'row-main');
  main.tabIndex = 0;
  main.setAttribute('role', 'button');
  main.setAttribute('aria-expanded', String(isOpen));
  const from = item.kind === 'renamed' && item.oldPath ? `\n重命名自 ${item.oldPath}` : '';
  setTip(
    main,
    item.kind === 'deleted'
      ? `${relativePath(item.path)}\n文件已删除`
      : `${relativePath(item.path)}${from}\n点击在编辑器中打开，双击差异中的一行跳到该行`,
  );
  // Enter opens like a click; Space and ←/→ fold the diff without the mouse.
  main.addEventListener('keydown', (event) => {
    if (event.target !== main) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      openFile(item);
    } else if (event.key === ' ' || event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      const open = event.key === ' ' ? !isOpen : event.key === 'ArrowRight';
      if (open === isOpen) return;
      toggled.set(item.path, open);
      render();
      listEl.querySelector<HTMLElement>(`.row[data-path="${CSS.escape(item.path)}"] .row-main`)?.focus();
    }
  });

  const chevron = h('button', 'chev', '›');
  chevron.type = 'button';
  setTip(chevron, isOpen ? '收起差异' : '展开差异');
  // The row itself is the keyboard stop; one Tab per file is enough.
  chevron.tabIndex = -1;
  chevron.addEventListener('click', (event) => {
    event.stopPropagation();
    toggled.set(item.path, !isOpen);
    render();
  });

  const badge = h('span', `badge ${item.kind}`, KIND_BADGE[item.kind][0]);
  setTip(badge, kindTip(item));

  const rel = relativePath(item.path);
  const cut = rel.lastIndexOf('/');
  const name = h('span', 'name', cut >= 0 ? rel.slice(cut + 1) : rel);
  const dir = h('span', 'dir', cut >= 0 ? rel.slice(0, cut) : '');
  if (item.kind === 'deleted') name.classList.add('gone');

  main.append(chevron, badge, name);
  if (scope === 'git' && pending) {
    const tag = h('span', 'ai-tag', 'AI');
    setTip(tag, '本次对话中智能体修改过，尚未保留或撤销');
    main.append(tag);
  }
  main.append(dir);
  if (!isOpen && !openByDefault && !toggled.has(item.path) && !item.note) {
    const hint = h('span', 'fold-hint', '较大，已折叠');
    setTip(hint, '差异较大，默认折叠；点左侧箭头展开');
    main.append(hint);
  }
  main.append(statsEl(item));

  if (pending) {
    const actions = h('span', 'actions');
    const undo = actionButton('撤销', 'undo', () => void undoFile(pending));
    const keep = actionButton('保留', 'keep', () => void keepFile(pending));
    undo.disabled = isBusy;
    keep.disabled = isBusy;
    setTip(undo, pending.kind === 'added' ? '撤销：删除智能体新建的这个文件' : '撤销：恢复到智能体改动之前');
    setTip(keep, '保留智能体的改动');
    actions.append(undo, keep);
    main.append(actions);
  }

  main.addEventListener('click', () => openFile(item));
  row.append(main);
  if (isOpen) row.append(previewEl(item));
  return row;
}

function emptyEl(title: string, detail?: string): HTMLElement {
  const node = h('div', 'empty');
  node.append(h('div', 'empty-title', title));
  if (detail) node.append(h('div', 'empty-detail', detail));
  return node;
}

function render(): void {
  scopeEl.value = scope;
  const reviewOption = scopeEl.querySelector<HTMLOptionElement>('option[value="review"]');
  if (reviewOption) {
    reviewOption.textContent = reviewItems.length > 0 ? `AI 变更（${reviewItems.length}）` : 'AI 变更';
  }

  const items = currentItems();
  const added = items.reduce((sum, item) => sum + item.added, 0);
  const removed = items.reduce((sum, item) => sum + item.removed, 0);

  summaryEl.hidden = items.length === 0;
  summaryEl.classList.toggle('readonly', scope !== 'review');
  const aiCount = scope === 'git' ? items.filter((item) => pendingFor(item)).length : 0;
  const label = scope === 'git' ? '待提交' : '待审阅';
  const extra = aiCount > 0 ? ` · 其中 ${aiCount} 个由 AI 修改` : '';
  summaryTextEl.replaceChildren(
    `${items.length} 个文件${label}`,
    h('span', 'added', ` +${added}`),
    h('span', 'removed', ` −${removed}`),
    ...(extra ? [h('span', 'summary-ai', extra)] : []),
  );
  undoAllBtn.hidden = scope !== 'review';
  keepAllBtn.hidden = scope !== 'review';
  undoAllBtn.disabled = bulkBusy;
  keepAllBtn.disabled = bulkBusy;

  listEl.replaceChildren();
  if (scope === 'review') {
    if (!sessionId) {
      listEl.append(emptyEl('还没有对话', '打开一个对话后，这里会列出智能体的改动。'));
    } else if (items.length === 0) {
      listEl.append(
        emptyEl('没有待审阅的 AI 变更', '智能体修改的文件会列在这里，可以逐个或全部保留、撤销。'),
      );
    }
  } else {
    if (gitError === 'not-a-repo') {
      listEl.append(emptyEl('当前工作区不是 Git 仓库', '可以切换到「AI 变更」查看智能体的改动。'));
    } else if (gitError) {
      listEl.append(emptyEl('读取 Git 失败'));
    } else if (items.length === 0) {
      listEl.append(emptyEl('没有待提交的变更'));
    } else if (gitTruncated) {
      listEl.append(h('div', 'notice', '变更已截断，仅显示前一部分'));
    }
  }
  let budget = AUTO_EXPAND_TOTAL_ROWS;
  let anyOpen = false;
  for (const item of items) {
    const openByDefault = item.rows.length <= AUTO_EXPAND_MAX_ROWS && item.rows.length <= budget;
    if (openByDefault) budget -= item.rows.length;
    if (toggled.get(item.path) ?? openByDefault) anyOpen = true;
    listEl.append(rowEl(item, openByDefault));
  }
  foldAllBtn.hidden = items.length < 2;
  foldAllBtn.textContent = anyOpen ? '全部收起' : '全部展开';
  foldAllBtn.dataset.fold = anyOpen ? 'collapse' : 'expand';
  setTip(foldAllBtn, anyOpen ? '收起所有文件的差异' : '展开所有文件的差异');
  renderGitbar();
  renderFileTree();
}

// ── Changed-files sidebar (Codex's file tree next to the diff) ──

const SIDE_KEY = 'changes.filesSide';
let sideOpen = ((): boolean => {
  try {
    return localStorage.getItem(SIDE_KEY) === '1';
  } catch {
    return false;
  }
})();
/**
 * Below this width the tree is a drawer over the diff. It opens on demand
 * and is not remembered: a narrow column should show the diff first.
 */
const compactQuery = window.matchMedia('(max-width: 599px)');
let drawerOpen = false;
const sideShown = (): boolean => (compactQuery.matches ? drawerOpen : sideOpen);
const collapsedDirs = new Set<string>();
/** The file whose diff is at the top of the list, highlighted in the tree. */
let visiblePath: string | null = null;
/**
 * The file picked in the tree stays highlighted until the user scrolls
 * themselves: a short file near the end cannot reach the top of the list.
 */
let pinnedPath: string | null = null;

interface TreeDir {
  name: string;
  path: string;
  dirs: Map<string, TreeDir>;
  files: Item[];
}

function buildTree(items: Item[]): TreeDir {
  const rootDir: TreeDir = { name: '', path: '', dirs: new Map(), files: [] };
  for (const item of items) {
    const parts = relativePath(item.path).split('/');
    parts.pop();
    let dir = rootDir;
    for (const part of parts) {
      const path = dir.path ? `${dir.path}/${part}` : part;
      let next = dir.dirs.get(part);
      if (!next) {
        next = { name: part, path, dirs: new Map(), files: [] };
        dir.dirs.set(part, next);
      }
      dir = next;
    }
    dir.files.push(item);
  }
  return rootDir;
}

/** `src` → `ui` with nothing else in `src` reads as one row: `src/ui`. */
function compact(dir: TreeDir): TreeDir {
  let current = dir;
  while (current.files.length === 0 && current.dirs.size === 1) {
    const [only] = current.dirs.values();
    current = { ...only, name: `${current.name}/${only.name}` };
  }
  return current;
}

function scrollToFile(item: Item): void {
  toggled.set(item.path, true);
  visiblePath = item.path;
  pinnedPath = item.path;
  drawerOpen = false;
  render();
  listEl
    .querySelector<HTMLElement>(`.row[data-path="${CSS.escape(item.path)}"]`)
    ?.scrollIntoView({ block: 'start' });
}

function treeRows(dir: TreeDir, depth: number, out: HTMLElement[]): void {
  const dirs = [...dir.dirs.values()].map(compact).sort((a, b) => a.name.localeCompare(b.name));
  for (const sub of dirs) {
    const folded = collapsedDirs.has(sub.path);
    const row = h('button', 'tree-row tree-dir');
    row.type = 'button';
    row.style.paddingLeft = `${6 + depth * 12}px`;
    row.setAttribute('role', 'treeitem');
    row.setAttribute('aria-expanded', String(!folded));
    setTip(row, `${sub.path}\n点击${folded ? '展开' : '折叠'}`);
    row.append(h('span', `tree-chev${folded ? '' : ' open'}`, '›'), h('span', 'tree-name', sub.name));
    row.addEventListener('click', () => {
      if (folded) collapsedDirs.delete(sub.path);
      else collapsedDirs.add(sub.path);
      renderFileTree();
    });
    out.push(row);
    if (!folded) treeRows(sub, depth + 1, out);
  }
  const files = [...dir.files].sort((a, b) =>
    relativePath(a.path).localeCompare(relativePath(b.path)),
  );
  for (const item of files) {
    const rel = relativePath(item.path);
    const row = h('button', 'tree-row tree-file');
    row.type = 'button';
    row.style.paddingLeft = `${6 + depth * 12 + 14}px`;
    row.setAttribute('role', 'treeitem');
    row.dataset.path = item.path;
    row.classList.toggle('current', item.path === visiblePath);
    setTip(row, item.kind === 'deleted' ? `${rel}\n已删除 · 点击跳到它的差异` : `${rel}\n点击跳到它的差异`);
    const badge = h('span', `badge ${item.kind}`, KIND_BADGE[item.kind][0]);
    setTip(badge, kindTip(item));
    const name = h('span', 'tree-name', rel.slice(rel.lastIndexOf('/') + 1));
    if (item.kind === 'deleted') name.classList.add('gone');
    row.append(badge, name);
    if (scope === 'git' && pendingFor(item)) row.append(h('span', 'ai-tag', 'AI'));
    row.append(statsEl(item));
    row.addEventListener('click', () => scrollToFile(item));
    out.push(row);
  }
}

const gitVisible = (): boolean => scope !== 'review' && gitStatus !== null;

/**
 * The commit box and the action button live on top of the file tree, as in
 * VS Code's source control view (in the drawer when the column is narrow).
 */
function layoutGitControls(): void {
  const visible = gitVisible();
  sideCommit.hidden = !visible;
  sideSpacer.hidden = visible || compactQuery.matches;
  if (!visible) return;
  const writing = needsMessage(gitAction);
  commitInput.disabled = gitBusy || aiBusy || !writing;
  commitInput.placeholder = writing
    ? `提交信息（${IS_MAC ? '⌘' : 'Ctrl+'}Enter 提交）`
    : `${GIT_ACTION_LABEL[gitAction]}不需要提交信息`;
  aiMessageBtn.hidden = !writing;
  aiMessageBtn.disabled = gitBusy || aiBusy || (gitStatus?.changed ?? 0) === 0;
  aiMessageBtn.classList.toggle('busy', aiBusy);
  setTip(
    aiMessageBtn,
    aiBusy
      ? '正在生成提交信息…'
      : (gitStatus?.changed ?? 0) === 0
        ? '没有待提交的变更'
        : '用 AI 生成提交信息：根据当前变更，并模仿最近几次提交的写法（使用设置里的默认模型）',
  );
}

function renderFileTree(): void {
  const items = currentItems();
  // In the git view the sidebar also holds commit and push, which are still
  // useful with nothing changed (unpushed commits).
  const hasContent = items.length > 0 || gitVisible();
  filesToggle.hidden = !hasContent;
  const shown = sideShown();
  filesToggle.setAttribute('aria-pressed', String(shown));
  filesToggle.classList.toggle('active', shown);
  setTip(filesToggle, shown ? '隐藏侧边栏' : '显示侧边栏：提交与变更文件');
  filesSide.hidden = !shown || !hasContent;
  layoutGitControls();
  if (filesSide.hidden) return;
  sideTitle.textContent = items.length > 0 ? `变更文件 · ${items.length}` : '变更文件';
  const rows: HTMLElement[] = [];
  treeRows(buildTree(items), 0, rows);
  fileTree.replaceChildren(...(rows.length > 0 ? rows : [h('div', 'tree-empty', '没有待提交的变更')]));
}

/** Track which file's diff sits at the top of the list as it scrolls. */
let spyFrame = 0;
function updateVisibleFile(): void {
  spyFrame = 0;
  if (pinnedPath) return;
  const top = listEl.getBoundingClientRect().top;
  let current: string | null = null;
  for (const row of listEl.querySelectorAll<HTMLElement>('.row')) {
    if (row.getBoundingClientRect().bottom > top + 8) {
      current = row.dataset.path ?? null;
      break;
    }
  }
  if (current === visiblePath) return;
  visiblePath = current;
  if (filesSide.hidden) return;
  for (const row of fileTree.querySelectorAll<HTMLElement>('.tree-file')) {
    const on = row.dataset.path === current;
    row.classList.toggle('current', on);
    if (on) row.scrollIntoView({ block: 'nearest' });
  }
}

for (const type of ['wheel', 'touchstart', 'keydown', 'mousedown'] as const) {
  listEl.addEventListener(type, () => {
    pinnedPath = null;
  }, { passive: true });
}
listEl.addEventListener('scroll', () => {
  if (!spyFrame) spyFrame = requestAnimationFrame(updateVisibleFile);
});
filesToggle.addEventListener('click', () => {
  if (compactQuery.matches) {
    drawerOpen = !drawerOpen;
  } else {
    sideOpen = !sideOpen;
    try {
      localStorage.setItem(SIDE_KEY, sideOpen ? '1' : '0');
    } catch {
      // Not persisted; the toggle still applies to this page.
    }
  }
  renderFileTree();
  if (sideShown()) updateVisibleFile();
});
function closeDrawer(): void {
  if (!compactQuery.matches || !drawerOpen) return;
  drawerOpen = false;
  renderFileTree();
}
byId<HTMLButtonElement>('drawer-close').addEventListener('click', closeDrawer);
document.addEventListener('mousedown', (event) => {
  const target = event.target as Node;
  if (!filesSide.contains(target) && !filesToggle.contains(target)) closeDrawer();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeDrawer();
});
// Dragging the column across the breakpoint swaps docked and drawer layouts.
compactQuery.addEventListener('change', () => {
  drawerOpen = false;
  renderFileTree();
});

// ── Data ──

async function readState(): Promise<void> {
  const state = await sdk.request('changes.state');
  sessionId = typeof state?.sessionId === 'string' ? state.sessionId : null;
  if (typeof state?.root === 'string') root = state.root;
  const requested = typeof state?.requestedFile === 'string' ? state.requestedFile : null;
  if (requested && requested !== requestedFile) {
    requestedFile = requested;
    focusRequested = true;
  }
}

function applyRequestedFile(): void {
  if (!focusRequested || !requestedFile) return;
  const items = currentItems();
  const hit = items.find((item) => samePath(item.path, requestedFile!));
  if (!hit) return;
  focusRequested = false;
  toggled.set(hit.path, true);
  render();
  listEl
    .querySelector<HTMLElement>(`.row[data-path="${CSS.escape(hit.path)}"]`)
    ?.scrollIntoView({ block: 'start' });
}

async function loadReview(): Promise<void> {
  const result = await sdk.request('changes.pending');
  if (typeof result?.root === 'string') root = result.root;
  const files: PendingFile[] = Array.isArray(result?.files) ? result.files : [];
  reviewItems = files.map(reviewItem);
}

async function loadGit(): Promise<void> {
  const result = await sdk.request('changes.git');
  if (typeof result?.root === 'string') root = result.root;
  gitError = result?.ok ? undefined : (result?.error ?? 'git-failed');
  gitTruncated = result?.truncated === true;
  gitItems = result?.ok && typeof result.diff === 'string' ? parseUnifiedDiff(result.diff) : [];
}

async function loadGitStatus(): Promise<void> {
  try {
    const result = (await sdk.request('git.status')) as GitStatus | undefined;
    gitStatus = result?.ok ? result : null;
  } catch {
    gitStatus = null;
  }
}

async function reload(): Promise<void> {
  if (loading) {
    pendingReload = true;
    return;
  }
  loading = true;
  lastReloadAt = Date.now();
  try {
    await readState();
    // The AI count in the dropdown stays live whichever scope is showing.
    if (scope === 'review') await loadReview();
    else await Promise.all([loadGit(), loadReview(), loadGitStatus()]);
    // No repository and no explicit pick: the agent's review is all there is.
    if (scope === 'git' && gitError === 'not-a-repo' && !scopeChosen) scope = 'review';
    setStatus(null);
  } catch (error) {
    setStatus(errorText(error));
  } finally {
    loading = false;
    render();
    applyRequestedFile();
    if (pendingReload) {
      pendingReload = false;
      void reload();
    }
  }
}

// ── Actions ──

async function settle(item: Item, method: 'changes.keepFile' | 'changes.undoFile'): Promise<boolean> {
  try {
    const result = await sdk.request(method, { path: item.path });
    if (result?.ok === false) {
      setStatus(`${relativePath(item.path)}：${method === 'changes.keepFile' ? '保留' : '撤销'}失败`);
      return false;
    }
    return true;
  } catch (error) {
    setStatus(errorText(error));
    return false;
  }
}

async function keepFile(item: Item): Promise<void> {
  busy.add(item.path);
  render();
  await settle(item, 'changes.keepFile');
  busy.delete(item.path);
  await reload();
}

async function undoFile(item: Item): Promise<void> {
  busy.add(item.path);
  render();
  await settle(item, 'changes.undoFile');
  busy.delete(item.path);
  await reload();
}

async function settleAll(method: 'changes.keepFile' | 'changes.undoFile'): Promise<void> {
  if (reviewItems.length === 0) return;
  if (
    method === 'changes.undoFile' &&
    !window.confirm(`撤销全部 ${reviewItems.length} 个文件的改动？智能体新建的文件会被删除。`)
  ) {
    return;
  }
  bulkBusy = true;
  render();
  let failed = 0;
  for (const item of [...reviewItems]) {
    if (!(await settle(item, method))) failed += 1;
  }
  bulkBusy = false;
  await reload();
  if (failed > 0) setStatus(`${failed} 个文件未能${method === 'changes.keepFile' ? '保留' : '撤销'}`);
}

function gitActionBlocked(): string | null {
  if (!gitStatus) return 'Git 不可用';
  const changed = gitStatus.changed ?? 0;
  const ahead = gitStatus.ahead ?? 0;
  const behind = gitStatus.behind ?? 0;
  const canPush = gitStatus.hasRemote === true && (!gitStatus.upstream || ahead > 0);
  if (gitAction === 'push') {
    if (!gitStatus.hasRemote) return '没有可推送的远端仓库';
    if (!canPush) return '没有需要推送的提交';
    if (behind > 0) return `远端有 ${behind} 个新提交，推送会被拒绝；请先拉取或同步`;
    return null;
  }
  if (gitAction === 'pull' || gitAction === 'sync') {
    if (!gitStatus.hasRemote) return '没有远端仓库';
    if (gitAction === 'pull' && !gitStatus.upstream) return '当前分支没有跟踪远端分支，无从拉取';
    return null;
  }
  if (changed === 0) return '没有待提交的变更';
  if (gitAction === 'commitPush' && !gitStatus.hasRemote) return '没有可推送的远端仓库';
  return null;
}

function renderGitbar(): void {
  const visible = scope !== 'review' && gitStatus !== null;
  gitActionsEl.hidden = !visible;
  branchPicker.hidden = !visible;
  if (!visible || !gitStatus) {
    setGitMenu(false);
    setBranchMenu(false);
    layoutGitControls();
    return;
  }

  layoutGitControls();
  const ahead = gitStatus.ahead ?? 0;
  const behind = gitStatus.behind ?? 0;
  const counts = [
    (gitAction === 'pull' || gitAction === 'sync') && behind > 0 ? `↓${behind}` : '',
    (gitAction === 'push' || gitAction === 'sync') && ahead > 0 ? `↑${ahead}` : '',
  ].filter(Boolean);
  gitRunBtn.textContent = gitBusy
    ? GIT_ACTION_BUSY[gitAction]
    : [GIT_ACTION_LABEL[gitAction], ...counts].join(' ');
  const blocked = gitActionBlocked();
  gitRunBtn.disabled = gitBusy || blocked !== null;
  const destination = gitStatus.upstream ?? '远端';
  setTip(
    gitRunBtn,
    blocked ??
      (gitAction === 'commit'
        ? `暂存全部变更并提交${gitStatus.branch ? `到 ${gitStatus.branch}` : ''}（⌘/Ctrl+Enter）`
        : gitAction === 'commitPush'
          ? `暂存全部变更、提交并推送到 ${destination}（⌘/Ctrl+Enter）`
          : gitAction === 'pull'
            ? `从 ${destination} 拉取新提交（只快进）${behind > 0 ? `，已知落后 ${behind} 个` : ''}`
            : gitAction === 'sync'
              ? gitStatus.upstream
                ? `与 ${destination} 同步：先拉取（只快进），再推送本地的新提交`
                : '分支还没发布：同步会把它推送到远端'
              : ahead > 0
                ? `把 ${ahead} 个提交推送到 ${destination}`
                : `推送当前分支到 ${destination}`),
  );
  gitMenuToggle.disabled = gitBusy;
  branchToggle.disabled = gitBusy;
  for (const item of gitMenuEl.querySelectorAll<HTMLButtonElement>('button[data-action]')) {
    const selected = item.dataset.action === gitAction;
    item.setAttribute('aria-checked', String(selected));
    const check = item.querySelector('.check');
    if (check) check.textContent = selected ? '✓' : '';
  }

  branchNameEl.textContent = gitStatus.branch ?? '分离的 HEAD';
  branchSyncEl.textContent = [ahead > 0 ? `↑${ahead}` : '', behind > 0 ? `↓${behind}` : '']
    .filter(Boolean)
    .join(' ');
  branchToggle.classList.toggle('warn', behind > 0);
  const tip = [`当前分支：${gitStatus.branch ?? '分离的 HEAD'}`];
  if (gitStatus.upstream) tip.push(`跟踪 ${gitStatus.upstream}，领先 ${ahead}，落后 ${behind}`);
  else if (gitStatus.hasRemote) tip.push('尚未发布到远端');
  if (behind > 0) tip.push('远端有新的提交，推送前需要先拉取或同步');
  tip.push('点击切换分支');
  setTip(branchToggle, tip.join('\n'));
}

// ── Branch picker ──

interface BranchList {
  current: string | null;
  local: { name: string; upstream: string | null }[];
  remote: string[];
}

let branches: BranchList | null = null;
let branchActive = 0;

type BranchChoice =
  | { kind: 'local'; name: string }
  | { kind: 'remote'; ref: string }
  | { kind: 'create'; name: string };

function branchChoices(): { choice: BranchChoice; label: string; group: string; current?: boolean }[] {
  if (!branches) return [];
  const query = branchFilter.value.trim();
  const needle = query.toLowerCase();
  const out: { choice: BranchChoice; label: string; group: string; current?: boolean }[] = [];
  for (const branch of branches.local) {
    if (needle && !branch.name.toLowerCase().includes(needle)) continue;
    out.push({
      choice: { kind: 'local', name: branch.name },
      label: branch.name,
      group: '本地分支',
      current: branch.name === branches.current,
    });
  }
  for (const ref of branches.remote) {
    if (needle && !ref.toLowerCase().includes(needle)) continue;
    out.push({ choice: { kind: 'remote', ref }, label: ref, group: '远端分支' });
  }
  if (query && !branches.local.some((branch) => branch.name === query)) {
    out.unshift({ choice: { kind: 'create', name: query }, label: `新建分支“${query}”`, group: '' });
  }
  return out;
}

function renderBranchMenu(): void {
  branchList.replaceChildren();
  if (!branches) {
    branchList.append(h('div', 'branch-empty', '正在读取分支…'));
    return;
  }
  const items = branchChoices();
  if (items.length === 0) {
    branchList.append(h('div', 'branch-empty', '没有匹配的分支'));
    return;
  }
  branchActive = Math.min(branchActive, items.length - 1);
  let group: string | null = null;
  items.forEach((item, index) => {
    if (item.group && item.group !== group) {
      group = item.group;
      branchList.append(h('div', 'branch-group', group));
    }
    const button = h('button', 'branch-item');
    button.type = 'button';
    button.classList.toggle('active', index === branchActive);
    button.classList.toggle('create', item.choice.kind === 'create');
    button.append(h('span', 'label', item.label), h('span', 'check', item.current ? '✓' : ''));
    setTip(
      button,
      item.choice.kind === 'create'
        ? `从当前提交新建分支“${item.choice.name}”并切换过去`
        : item.choice.kind === 'remote'
          ? `新建本地分支跟踪 ${item.choice.ref} 并切换过去`
          : item.current
            ? `${item.choice.name}（当前分支）`
            : `切换到 ${item.choice.name}`,
    );
    button.addEventListener('mouseenter', () => {
      branchActive = index;
      for (const el of branchList.querySelectorAll('.branch-item')) el.classList.remove('active');
      button.classList.add('active');
    });
    button.addEventListener('click', () => void chooseBranch(item.choice));
    branchList.append(button);
  });
}

async function openBranchMenu(): Promise<void> {
  setGitMenu(false);
  branchFilter.value = '';
  branchActive = 0;
  branches = null;
  setBranchMenu(true);
  renderBranchMenu();
  branchFilter.focus();
  try {
    const result = await sdk.request('git.branches');
    branches = result?.ok
      ? {
          current: result.current ?? null,
          local: Array.isArray(result.local) ? result.local : [],
          remote: Array.isArray(result.remote) ? result.remote : [],
        }
      : { current: null, local: [], remote: [] };
  } catch {
    branches = { current: null, local: [], remote: [] };
  }
  // The current branch is where the user already is: start one below it.
  branchActive = branchChoices().findIndex((item) => !item.current);
  if (branchActive < 0) branchActive = 0;
  renderBranchMenu();
}

function setBranchMenu(open: boolean): void {
  branchMenu.hidden = !open;
  branchToggle.setAttribute('aria-expanded', String(open));
}

const BRANCH_ERROR_TEXT: Record<string, string> = {
  dirty: '有未提交的变更会被覆盖，请先提交后再切换分支',
  'invalid-branch': '分支名无效',
  'branch-exists': '同名分支已存在',
};

async function chooseBranch(choice: BranchChoice): Promise<void> {
  setBranchMenu(false);
  if (choice.kind === 'local' && choice.name === branches?.current) return;
  const target = choice.kind === 'remote' ? choice.ref : choice.name;
  gitBusy = true;
  renderGitbar();
  setStatus(choice.kind === 'create' ? `正在新建分支 ${target}…` : `正在切换到 ${target}…`);
  let outcome = '';
  try {
    const result = await sdk.request(
      'git.switch',
      choice.kind === 'remote'
        ? { remote: choice.ref }
        : { branch: choice.name, create: choice.kind === 'create' },
    );
    outcome = result?.ok
      ? choice.kind === 'create'
        ? `已新建并切换到 ${target}`
        : `已切换到 ${choice.kind === 'remote' ? target.slice(target.indexOf('/') + 1) : target}`
      : (result?.error && BRANCH_ERROR_TEXT[result.error]) || gitErrorText(result);
  } catch (error) {
    outcome = errorText(error);
  } finally {
    gitBusy = false;
    await reload();
    setStatus(outcome);
  }
}

branchToggle.addEventListener('click', (event) => {
  event.stopPropagation();
  if (branchMenu.hidden) void openBranchMenu();
  else setBranchMenu(false);
});
branchFilter.addEventListener('input', () => {
  branchActive = 0;
  renderBranchMenu();
});
branchFilter.addEventListener('keydown', (event) => {
  const items = branchChoices();
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    if (items.length === 0) return;
    branchActive = (branchActive + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    renderBranchMenu();
    branchList.querySelector('.branch-item.active')?.scrollIntoView({ block: 'nearest' });
  } else if (event.key === 'Enter') {
    event.preventDefault();
    const item = items[branchActive];
    if (item) void chooseBranch(item.choice);
  } else if (event.key === 'Escape') {
    setBranchMenu(false);
    branchToggle.focus();
  }
});

const GIT_ERROR_TEXT: Record<string, string> = {
  'empty-message': '请填写提交信息',
  'nothing-to-commit': '没有可提交的变更',
  'no-remote': '没有可推送的远端仓库',
  rejected: '推送被拒绝：远端有新的提交，请先拉取或同步',
  'no-upstream': '当前分支没有跟踪远端分支',
  diverged: '本地和远端各有新提交，无法快进；请在终端里合并或变基',
  dirty: '未提交的改动会被拉取覆盖，请先提交',
  'auth-failed': '推送失败：认证未通过，请检查 Git 凭据',
  busy: '另一个 Git 操作正在进行',
  'not-a-repo': '当前工作区不是 Git 仓库',
};

function gitErrorText(result: { error?: string; detail?: string } | undefined): string {
  const known = result?.error ? GIT_ERROR_TEXT[result.error] : undefined;
  if (known) return known;
  const detail = result?.detail?.split('\n').filter(Boolean).pop();
  return detail ? `Git 操作失败：${detail}` : 'Git 操作失败';
}

async function runGitAction(): Promise<void> {
  if (gitBusy || gitActionBlocked()) return;
  const message = commitInput.value.trim();
  if (needsMessage(gitAction) && !message) {
    commitInput.classList.add('invalid');
    commitInput.focus();
    setStatus('请填写提交信息');
    return;
  }
  gitBusy = true;
  renderGitbar();
  let outcome = '';
  try {
    if (gitAction === 'pull' || gitAction === 'sync') {
      outcome = await pullAndMaybePush(gitAction === 'sync');
      return;
    }
    if (needsMessage(gitAction)) {
      const committed = await sdk.request('git.commit', { message });
      if (!committed?.ok) {
        outcome = gitErrorText(committed);
        return;
      }
      commitInput.value = '';
      fitCommitInput();
      outcome = `已提交 ${committed.commit ?? ''}`.trim();
      // Everything was staged, so the agent's pending changes went in too:
      // committing them is keeping them.
      for (const item of [...reviewItems]) await settle(item, 'changes.keepFile');
    }
    if (gitAction !== 'commit') {
      const pushed = await sdk.request('git.push');
      outcome = pushed?.ok
        ? `${outcome ? `${outcome}，` : ''}已推送到 ${pushed.pushedTo ?? '远端'}`
        : `${outcome ? `${outcome}；` : ''}${gitErrorText(pushed)}`;
    }
  } catch (error) {
    outcome = errorText(error);
  } finally {
    gitBusy = false;
    await reload();
    setStatus(outcome || null);
  }
}

/** Pull (fast-forward only); for sync, then push whatever is still ahead. */
async function pullAndMaybePush(push: boolean): Promise<string> {
  let outcome = '';
  if (gitStatus?.upstream) {
    const pulled = await sdk.request('git.pull');
    if (!pulled?.ok) return gitErrorText(pulled);
    const count = typeof pulled.pulled === 'number' ? pulled.pulled : 0;
    outcome = count > 0 ? `已从 ${pulled.pulledFrom ?? '远端'} 拉取 ${count} 个提交` : '已是最新';
    if (!push) return outcome;
    const status = await sdk.request('git.status');
    if ((status?.ahead ?? 0) === 0) return outcome;
  }
  const pushed = await sdk.request('git.push');
  const pushText = pushed?.ok ? `已推送到 ${pushed.pushedTo ?? '远端'}` : gitErrorText(pushed);
  return outcome && outcome !== '已是最新' ? `${outcome}，${pushText}` : pushText;
}

async function generateCommitMessage(): Promise<void> {
  if (aiBusy || gitBusy) return;
  aiBusy = true;
  layoutGitControls();
  setStatus('正在生成提交信息…');
  let outcome: string | null = null;
  try {
    const result = await sdk.request('ai.commitMessage');
    if (result?.ok && typeof result.message === 'string') {
      // Through the editing pipeline, so ⌘Z brings back what was typed before.
      commitInput.disabled = false;
      commitInput.focus();
      commitInput.select();
      if (!document.execCommand('insertText', false, result.message)) commitInput.value = result.message;
      commitInput.classList.remove('invalid');
      fitCommitInput();
    } else {
      outcome = result?.error === 'nothing-to-commit' ? '没有待提交的变更' : '模型没有返回提交信息';
    }
  } catch (error) {
    outcome = `生成失败：${errorText(error).replace(/^ai\.complete:\s*/, '')}`;
  } finally {
    aiBusy = false;
    layoutGitControls();
    setStatus(outcome);
    if (!outcome) commitInput.focus();
  }
}
aiMessageBtn.addEventListener('click', () => void generateCommitMessage());

function setGitMenu(open: boolean): void {
  gitMenuEl.hidden = !open;
  gitMenuToggle.setAttribute('aria-expanded', String(open));
}

gitRunBtn.addEventListener('click', () => void runGitAction());
gitMenuToggle.addEventListener('click', (event) => {
  event.stopPropagation();
  setBranchMenu(false);
  setGitMenu(gitMenuEl.hidden);
});
gitMenuEl.addEventListener('click', (event) => {
  const item = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-action]');
  const value = item?.dataset.action as GitAction | undefined;
  if (!value || !GIT_ACTIONS.includes(value)) return;
  gitAction = value;
  try {
    localStorage.setItem(GIT_ACTION_KEY, value);
  } catch {
    // Not persisted; the pick still applies to this page.
  }
  setGitMenu(false);
  renderGitbar();
  if (needsMessage(value)) commitInput.focus();
});
document.addEventListener('click', (event) => {
  const target = event.target as HTMLElement;
  if (!gitMenuEl.hidden && !target.closest('.split')) setGitMenu(false);
  if (!branchMenu.hidden && !target.closest('#branch-picker')) setBranchMenu(false);
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    setGitMenu(false);
    setBranchMenu(false);
  }
});
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);
/** The message box grows with its text, like VS Code's, up to its max height. */
function fitCommitInput(): void {
  commitInput.style.height = '';
  // An empty box measures its placeholder, which may wrap.
  if (!commitInput.value) return;
  // A few px of slack: CJK glyphs make one line measure slightly taller.
  if (commitInput.scrollHeight > commitInput.clientHeight + 4) {
    commitInput.style.height = `${commitInput.scrollHeight + 2}px`;
  }
}
commitInput.addEventListener('input', () => {
  commitInput.classList.remove('invalid');
  fitCommitInput();
});
commitInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
    event.preventDefault();
    void runGitAction();
  }
});

scopeEl.addEventListener('change', () => {
  const value = scopeEl.value as Scope;
  if (!SCOPES.includes(value) || value === scope) return;
  scope = value;
  scopeChosen = true;
  try {
    localStorage.setItem(SCOPE_KEY, value);
  } catch {
    // Not persisted; the pick still applies to this page.
  }
  void reload();
});
// No refresh button: file and review events keep the list current, and
// coming back to the panel catches what they cannot see — a commit or pull
// made in a terminal changes git state without touching a file.
let lastReloadAt = 0;
function reloadOnReturn(): void {
  if (document.visibilityState !== 'visible' || Date.now() - lastReloadAt < 1000) return;
  void reload();
}
window.addEventListener('focus', reloadOnReturn);
document.addEventListener('visibilitychange', reloadOnReturn);
foldAllBtn.addEventListener('click', () => {
  const open = foldAllBtn.dataset.fold === 'expand';
  for (const item of currentItems()) toggled.set(item.path, open);
  render();
});

/**
 * The host injects its theme as CSS variables; derive light/dark from the
 * background so colors (and native controls) follow the app, not the OS.
 */
function syncTheme(): void {
  const root = document.documentElement;
  const background = getComputedStyle(root).getPropertyValue('--background').trim();
  const lightness = Number(/([\d.]+)%\s*$/.exec(background)?.[1] ?? 100);
  const theme = lightness < 50 ? 'dark' : 'light';
  if (root.dataset.theme === theme) return;
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
}
new MutationObserver(syncTheme).observe(document.documentElement, {
  attributes: true,
  attributeFilter: ['style'],
});
syncTheme();

keepAllBtn.addEventListener('click', () => void settleAll('changes.keepFile'));
undoAllBtn.addEventListener('click', () => void settleAll('changes.undoFile'));

sdk.onMessage((message) => {
  // The conversation or workspace changed under the panel, a keep/undo
  // landed, or the agent wrote files mid-run.
  if (message?.event === 'changes.reload') void reload();
});

/**
 * `changes.state` can be empty on the first ask: the page boots before the
 * host's panel-mounted report reaches the backend. Poll briefly rather than
 * showing an empty panel.
 */
async function waitState(): Promise<void> {
  await readState();
  for (let attempt = 0; !sessionId && attempt < 12; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    await readState();
  }
}

installTooltips();

void (async () => {
  await waitState().catch(() => undefined);
  await reload();
})();
