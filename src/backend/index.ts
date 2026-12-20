import { plugin, type PluginContext } from '@pi/plugin-sdk';
import { buildCommitPrompt, cleanCommitMessage } from './commit-message';

/**
 * 变更 plugin backend.
 *
 * It holds which conversation and workspace the panel is looking at and
 * forwards the page's requests to the host's `changes.*` capabilities. The
 * page never names a session itself.
 *
 * The default view is Cursor's review list (protocol 15): the files the agent
 * changed that the user has not kept or undone yet. The workspace's git
 * working tree is the secondary view.
 */

const PANEL = 'changes';

/**
 * What the panel is looking at. One panel, one active conversation: the host
 * re-reports `panel.mounted` when the session or workspace changes, and the
 * page asks for `changes.state` at boot, so a missed push only costs a stale
 * view until the next reload.
 *
 * `requestedFile` is a preselection from the caller (the editor's 改动
 * button opens the panel with `{ file }`); it is sticky — a later mount
 * without params must not throw away the selection the user made.
 */
interface ChangesState {
  sessionId?: string;
  workspaceId?: string;
  root?: string | null;
  requestedFile?: string;
}

const changes: ChangesState = {};

/** Event coalescing: a multi-file agent edit fires many events. */
let refreshTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleRefresh(ctx: PluginContext, delay = 300): void {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    ctx.send(PANEL, 'changes.reload', {});
  }, delay);
}

function paramsFile(params: unknown): string | undefined {
  if (!params || typeof params !== 'object') return undefined;
  const file = (params as { file?: unknown }).file;
  return typeof file === 'string' && file ? file : undefined;
}

function requireSession(method: string): string {
  if (!changes.sessionId) throw new Error(`${method}: no conversation`);
  return changes.sessionId;
}

function requirePath(method: string, params: Record<string, unknown>): string {
  const path = typeof params.path === 'string' ? params.path : '';
  if (!path) throw new Error(`${method}: missing path`);
  return path;
}

/** The workspace root, for showing paths relative to it. */
async function ensureRoot(ctx: PluginContext): Promise<string | null> {
  if (changes.root || !changes.sessionId) return changes.root ?? null;
  try {
    const result = (await ctx.call('changes.agent', {
      sessionId: changes.sessionId,
      workspaceId: changes.workspaceId,
    })) as { root?: string | null } | undefined;
    if (typeof result?.root === 'string') changes.root = result.root;
  } catch {
    // Paths stay absolute.
  }
  return changes.root ?? null;
}

plugin({
  async onPanelMounted(_panelId, params, ctx, meta) {
    const requested = paramsFile(params);
    const changed =
      meta?.sessionId !== changes.sessionId ||
      meta?.workspaceId !== changes.workspaceId ||
      (requested !== undefined && requested !== changes.requestedFile);
    if (meta?.workspaceId && meta.workspaceId !== changes.workspaceId) {
      changes.root = undefined;
      changes.requestedFile = undefined;
    }
    if (meta?.sessionId) changes.sessionId = meta.sessionId;
    if (meta?.workspaceId) changes.workspaceId = meta.workspaceId;
    if (requested) changes.requestedFile = requested;
    // The page asks for `changes.state` itself at boot. This push covers the
    // live case — the panel is already open and the conversation switched.
    if (changed) ctx.send(PANEL, 'changes.reload', {}, meta?.tabId);
  },

  async onRequest(_panelId, method, params, ctx) {
    switch (method) {
      case 'changes.state':
        return {
          sessionId: changes.sessionId ?? null,
          workspaceId: changes.workspaceId ?? null,
          root: changes.root ?? null,
          requestedFile: changes.requestedFile ?? null,
        };

      case 'changes.pending': {
        if (!changes.sessionId) return { files: [], root: changes.root ?? null };
        const [result, root] = await Promise.all([
          ctx.call('changes.pending', { sessionId: changes.sessionId }) as Promise<
            { files?: unknown } | undefined
          >,
          ensureRoot(ctx),
        ]);
        return { files: Array.isArray(result?.files) ? result.files : [], root };
      }

      case 'changes.keepFile':
        return ctx.call('changes.keepFile', {
          sessionId: requireSession(method),
          path: requirePath(method, params),
        });

      case 'changes.undoFile':
        return ctx.call('changes.undoFile', {
          sessionId: requireSession(method),
          path: requirePath(method, params),
        });

      case 'changes.git': {
        if (!changes.workspaceId) return { ok: false, error: 'workspace-not-found', root: null };
        const result = (await ctx.call('changes.git', {
          workspaceId: changes.workspaceId,
        })) as { root?: string | null } | undefined;
        if (typeof result?.root === 'string') changes.root = result.root;
        return result;
      }

      // Quick git actions (protocol 15): status is read-only; commit and push
      // need `workspace.git`. The host stages everything and never forces.
      case 'git.status':
        if (!changes.workspaceId) return { ok: false, error: 'workspace-not-found' };
        return ctx.call('git.status', { workspaceId: changes.workspaceId });

      case 'git.commit':
        if (!changes.workspaceId) throw new Error('git.commit: no workspace');
        return ctx.call('git.commit', {
          workspaceId: changes.workspaceId,
          message: typeof params.message === 'string' ? params.message : '',
        });

      case 'git.push':
        if (!changes.workspaceId) throw new Error('git.push: no workspace');
        return ctx.call('git.push', { workspaceId: changes.workspaceId });

      case 'git.pull':
        if (!changes.workspaceId) throw new Error('git.pull: no workspace');
        return ctx.call('git.pull', { workspaceId: changes.workspaceId });

      case 'ai.commitMessage': {
        // The diff and recent subjects are read here, so the page never builds
        // a prompt and the model sees only this workspace's change.
        const workspaceId = changes.workspaceId;
        if (!workspaceId) throw new Error('ai.commitMessage: no workspace');
        const [diff, status, log] = (await Promise.all([
          ctx.call('changes.git', { workspaceId }),
          ctx.call('git.status', { workspaceId }).catch(() => null),
          ctx.call('git.log', { workspaceId, limit: 10 }).catch(() => null),
        ])) as [
          { ok?: boolean; diff?: string } | undefined,
          { branch?: string | null } | null,
          { commits?: { subject: string }[] } | null,
        ];
        if (!diff?.ok || !diff.diff?.trim()) return { ok: false, error: 'nothing-to-commit' };
        const { system, prompt } = buildCommitPrompt({
          diff: diff.diff,
          branch: status?.branch ?? null,
          recent: (log?.commits ?? []).map((commit) => commit.subject),
        });
        const out = (await ctx.call('ai.complete', {
          system,
          prompt,
          maxTokens: 400,
          temperature: 0.2,
          timeoutMs: 45_000,
        })) as { text?: string; model?: string } | undefined;
        const message = cleanCommitMessage(out?.text ?? '');
        return message ? { ok: true, message, model: out?.model } : { ok: false, error: 'empty' };
      }

      case 'git.branches':
        if (!changes.workspaceId) return { ok: false, error: 'workspace-not-found' };
        return ctx.call('git.branches', { workspaceId: changes.workspaceId });

      case 'git.switch':
        if (!changes.workspaceId) throw new Error('git.switch: no workspace');
        return ctx.call('git.switch', {
          workspaceId: changes.workspaceId,
          ...(typeof params.branch === 'string' ? { branch: params.branch } : {}),
          ...(typeof params.remote === 'string' ? { remote: params.remote } : {}),
          create: params.create === true,
        });

      case 'changes.open': {
        // Hand the file to the host's open routing (protocol 15): whichever
        // editor claims it opens or focuses the tab — and, being the editor,
        // shows the pending change inline with keep/undo per block.
        const file = String(params.file ?? '');
        if (!file) throw new Error('changes.open: missing file');
        if (!changes.workspaceId) throw new Error('changes.open: no workspace');
        const line =
          typeof params.line === 'number' && params.line > 0 ? Math.floor(params.line) : undefined;
        return ctx.call('workspace.file.open', {
          workspaceId: changes.workspaceId,
          path: file,
          ...(line ? { line } : {}),
        });
      }

      default:
        throw new Error(`unknown method: ${method}`);
    }
  },

  onHostEvent(event, _data, ctx) {
    // A file changed on disk (agent run, undo, editor save), or a keep moved a
    // baseline without writing anything.
    if (event === 'file.changed') scheduleRefresh(ctx);
    else if (event === 'changes.reviewChanged') scheduleRefresh(ctx, 50);
  },
});
