import type { SessionInfo, CreateSessionRequest, RestartSessionRequest, PathCompletionResponse, DirectoryChildrenResponse, FileContentResponse, FileSearchResponse, FindInFilesResponse, GitDiffResponse, GitFileStatusResponse, NgrokStatus, NgrokStartResponse, AppConfig, AgentDetectionResponse, AuthStatus, AuthLoginResponse, UpdateStatus, UpdateApplyResponse, PatchSelectionRequest, PatchOperationResponse, CommitRequest, CommitResponse, GitLogResponse, WriteFileRequest, WriteFileResponse, GitBranchesResponse, DiffFileResponse, GitPullAndBranchResponse, StructuredDiffResponse, BlameResponse, ChangelistStateResponse, CommitSelectionState, FileCrudResponse, SessionGroup, WorktreeMergePreviewResponse, DefinitionResponse, ReferencesResponse, ResolveImportResponse, KeepAwakeStatus, ArgusWindow, WindowRegistryState, OrphanReport, OrphanKillResponse, SearchResponse, AutoApprovalFolder, AutoApprovalFolderState, AutoApprovalRule, AddAutoApprovalRuleRequest, WorktreeFinishInfo, WorktreeFinishResponse, WorktreeFinishStep, HandoffRequest, HandoffPreviewResponse, HandoffResponse, ActivityListResponse, SessionTemplate, SaveTemplateRequest, TemplateErrorResponse, TemplateListResponse, LaunchTemplateResponse , SessionChain, CreateChainRequest, ChainListResponse, ChainAuditResponse, ChainFire, PlanUsageMap, GitSummaryResponse, SessionPrsResponse, ProfilesResponse, ProfilesState } from '@argus/shared';
// Databases beta — its own line too, for the same reason.
import type { DataSourceView, DataSourceInput, DataSourceListResponse, DataSourceUpdateResponse, TestConnectionResult } from '@argus/shared';
import type { DbWorkspace, DbOpenTabRequest, DbTab, DbConnectionState, DbPage, DbSchemaInfo, DbObjectInfo, DbObjectKind, DbTableDetail } from '@argus/shared';
import type { DbConsoleState, DbCellRequest, DbCellValue, DbExportRequest, DbExportStart, DbExportStatus } from '@argus/shared';
import type { DbChangesetRequest, DbChangesetResponse } from '@argus/shared';

// PR diff (B4) — kept on its own line, a line apart, so parallel edits to the import above don't conflict.
import type { SessionPrDiffResponse } from '@argus/shared';
// Mark ready (C3) — its own line too, for the same reason.
import type { SessionPrReadyRequest, SessionPrReadyResponse } from '@argus/shared';
// Chat /resume picker (D1) — its own line too, for the same reason.
import type { ClaudeConversation, ClaudeConversationsResponse } from '@argus/shared';
// Agent sheet — its own line too, for the same reason.
import type { AgentChatResponse } from '@argus/shared';
// Typed error contract (plan 003) — its own line too, for the same reason.
import type { ApiErrorBody, ArgusErrorCode } from '@argus/shared';
import type { BackendHealth, SetSessionIdentityRequest } from '@argus/shared';

const API_BASE = '/api';
const TOKEN_KEY = 'orchestrator_auth_token';

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string | null): void {
  if (token) {
    localStorage.setItem(TOKEN_KEY, token);
  } else {
    localStorage.removeItem(TOKEN_KEY);
  }
}

/** Browsers refuse a keepalive request whose body passes 64 KB; leave room for the headers. */
const KEEPALIVE_MAX_BYTES = 60 * 1024;

export class ApiError extends Error {
  readonly status: number;
  /** Typed class of the failure, when the server (or transport) knows it. */
  readonly code?: ArgusErrorCode;
  /** Raw tool output for a "Details" disclosure; never the headline. */
  readonly detail?: string;
  /** Code-specific values the error copy needs (tool, agent, installUrl…). */
  readonly params?: Record<string, string>;
  constructor(status: number, message: string, extra?: Pick<ApiErrorBody, 'code' | 'detail' | 'params'>) {
    super(message);
    this.status = status;
    this.name = 'ApiError';
    if (extra?.code) this.code = extra.code;
    if (extra?.detail) this.detail = extra.detail;
    if (extra?.params) this.params = extra.params;
  }
}

/** The error body of a failed response; `error` falls back to the status text. */
async function parseError(res: Response): Promise<ApiErrorBody> {
  const fallback = res.statusText || `HTTP ${res.status}`;
  try {
    const body = await res.json() as Partial<ApiErrorBody> | null;
    return {
      error: (typeof body?.error === 'string' && body.error) || fallback,
      ...(typeof body?.code === 'string' ? { code: body.code } : {}),
      ...(typeof body?.detail === 'string' ? { detail: body.detail } : {}),
      ...(body?.params && typeof body.params === 'object' ? { params: body.params } : {}),
    };
  } catch {
    return { error: fallback };
  }
}

/** A rejected template save/launch; `specErrors` index into the specs sent (beta F10). */
export class TemplateApiError extends ApiError {
  readonly specErrors: NonNullable<TemplateErrorResponse['specErrors']>;
  constructor(status: number, message: string, specErrors: TemplateErrorResponse['specErrors'], body?: Partial<ApiErrorBody> | null) {
    super(status, message, body ? { code: body.code, detail: body.detail, params: body.params } : undefined);
    this.specErrors = specErrors ?? [];
    this.name = 'TemplateApiError';
  }
}

async function requireTemplateOk(res: Response): Promise<Response> {
  if (res.ok) return res;
  let body: TemplateErrorResponse | null = null;
  try { body = await res.json() as TemplateErrorResponse; } catch { /* not JSON */ }
  throw new TemplateApiError(res.status, body?.error || res.statusText || `HTTP ${res.status}`, body?.specErrors, body as Partial<ApiErrorBody> | null);
}

/** Find in Files options; include/exclude are comma-separated glob lists. */
export interface FindInFilesQuery {
  regex: boolean;
  caseSensitive: boolean;
  wholeWord: boolean;
  include: string;
  exclude: string;
}

async function requireOk(res: Response): Promise<Response> {
  if (!res.ok) {
    const { error, ...extra } = await parseError(res);
    throw new ApiError(res.status, error, extra);
  }
  return res;
}

/**
 * Databases beta: the server wants a prod whole export confirmed first (409 with `confirm`).
 * The caller asks, then sends the same request again with `confirmed: true`.
 */
export class DbExportConfirmError extends ApiError {
  constructor(message: string) {
    super(409, message);
    this.name = 'DbExportConfirmError';
  }
}

/** The Databases renderer secret from the Electron preload, when this is the app window. */
/** The header the Databases secret travels in (server dbRendererGate.ts DB_SECRET_HEADER; pinned by scripts/check-dep-sync.mjs). */
export const DB_SECRET_HEADER = 'x-argus-db-secret';

export function dbSecret(): string | undefined {
  const s = window.electronDbAuth?.secret;
  return typeof s === 'string' && s.length > 0 ? s : undefined;
}

/** True for a same-origin `/api/databases` or `/api/databases/…` URL: the only place the secret travels. */
function isDatabasesUrl(url: string): boolean {
  try {
    const u = new URL(url, window.location.href);
    if (u.origin !== window.location.origin) return false;
    return u.pathname === `${API_BASE}/databases` || u.pathname.startsWith(`${API_BASE}/databases/`);
  } catch {
    return false;
  }
}

export async function authFetch(
  url: string,
  init?: RequestInit,
  // When `intercept401` is false, a 401 is passed through to the caller instead
  // of being treated as a session-expiry (clear token + dispatch
  // `auth:unauthorized` + throw). The login endpoint needs this: it returns 401
  // on a wrong password, which must surface as an `ApiError('Incorrect
  // password')` via requireOk — not silently reset auth state.
  opts?: { intercept401?: boolean }
): Promise<Response> {
  const token = getToken();
  const headers = new Headers(init?.headers);
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  // Bypass ngrok's free-tier browser-warning interstitial, which otherwise
  // returns an HTML page instead of our JSON for XHR/fetch requests (any value
  // works). Harmless when not tunnelling. Without it, folder browsing over a
  // tunnel fails because the response can't be parsed as JSON.
  headers.set('ngrok-skip-browser-warning', 'true');
  // Databases answer only the Argus window: it proves that with the per-launch secret (never on other routes).
  const secret = dbSecret();
  if (secret && isDatabasesUrl(url)) headers.set(DB_SECRET_HEADER, secret);
  let res: Response;
  try {
    res = await fetch(url, { ...init, headers });
  } catch (err) {
    // An abort is the caller's own doing: keep it recognisable.
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    // fetch rejects only when no response came back at all: the server is down
    // or unreachable. Say so instead of the browser's "Failed to fetch".
    throw new ApiError(0, 'Argus server unreachable', {
      code: 'SERVER_UNREACHABLE',
      ...(err instanceof Error && err.message ? { detail: err.message } : {}),
    });
  }
  if (res.status === 401 && opts?.intercept401 !== false) {
    setToken(null);
    window.dispatchEvent(new CustomEvent('auth:unauthorized'));
    throw new ApiError(401, 'Authentication required', { code: 'AUTH_REQUIRED' });
  }
  return res;
}

export const api = {
  getSessions: async (): Promise<SessionInfo[]> => {
    const res = await authFetch(`${API_BASE}/sessions`);
    return (await requireOk(res)).json();
  },

  createSession: async (data: CreateSessionRequest): Promise<SessionInfo> => {
    const res = await authFetch(`${API_BASE}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    return (await requireOk(res)).json();
  },

  deleteSession: async (id: string): Promise<void> => {
    await requireOk(await authFetch(`${API_BASE}/sessions/${id}`, { method: 'DELETE' }));
  },

  checkWorktree: async (params: {
    repoPath: string;
    branch?: string;
    worktreePath?: string;
    worktreeBranch?: string;
  }): Promise<{
    isGitRepo: boolean;
    branchExists?: boolean;
    headCommit?: string | null;
    isDirty?: boolean;
    isUnmerged?: boolean;
  }> => {
    const q = new URLSearchParams({ repoPath: params.repoPath });
    if (params.branch) q.set('branch', params.branch);
    if (params.worktreePath) q.set('worktreePath', params.worktreePath);
    if (params.worktreeBranch) q.set('worktreeBranch', params.worktreeBranch);
    const res = await authFetch(`${API_BASE}/worktrees/check?${q}`);
    return (await requireOk(res)).json();
  },

  listBranchesForRepo: async (repoPath: string): Promise<{ branches: string[]; currentBranch: string; behindCount?: number }> => {
    const q = new URLSearchParams({ repoPath });
    const res = await authFetch(`${API_BASE}/worktrees/branches?${q}`);
    return (await requireOk(res)).json();
  },

  deleteWorktree: async (worktreePath: string, repoPath: string, force = false): Promise<void> => {
    const res = await authFetch(`${API_BASE}/worktrees`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worktreePath, repoPath, force }),
    });
    await requireOk(res);
  },

  renameSession: async (id: string, name: string): Promise<SessionInfo> => {
    const res = await authFetch(`${API_BASE}/sessions/${id}/name`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    return (await requireOk(res)).json();
  },

  /** Set or clear a session's identity colour / emoji (`null` clears a field). */
  setSessionIdentity: async (id: string, req: SetSessionIdentityRequest): Promise<SessionInfo> => {
    const res = await authFetch(`${API_BASE}/sessions/${id}/identity`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
    return (await requireOk(res)).json();
  },

  getBackendHealth: async (): Promise<BackendHealth> => {
    const res = await authFetch(`${API_BASE}/backend/health`);
    return (await requireOk(res)).json();
  },

  /** Relaunch the agent: fresh by default, or `{ resume: true }` to reopen the
   *  last Claude conversation (`claude --resume <id>`). */
  restartSession: async (id: string, opts: RestartSessionRequest = {}): Promise<SessionInfo> => {
    const res = await authFetch(`${API_BASE}/sessions/${id}/restart`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts),
    });
    return (await requireOk(res)).json();
  },

  dumpSessionDiagnostics: async (id: string): Promise<{ path: string }> => {
    const res = await authFetch(`${API_BASE}/sessions/${id}/diagnostics`, { method: 'POST' });
    return (await requireOk(res)).json();
  },

  forceDetectState: async (id: string): Promise<void> => {
    await requireOk(await authFetch(`${API_BASE}/sessions/${id}/redetect`, { method: 'POST' }));
  },

  getPathCompletions: async (path: string): Promise<string[]> => {
    const res = await authFetch(`${API_BASE}/fs/autocomplete?path=${encodeURIComponent(path)}`);
    const data: PathCompletionResponse = await (await requireOk(res)).json();
    return data.completions;
  },

  /** Chat view /resume picker: earlier Claude conversations of the session's folder, newest first. */
  listConversations: async (sessionId: string): Promise<ClaudeConversation[]> => {
    const res = await authFetch(`${API_BASE}/sessions/${encodeURIComponent(sessionId)}/conversations`);
    const data: ClaudeConversationsResponse = await (await requireOk(res)).json();
    return data.conversations;
  },

  /** Agent sheet: one agent's own transcript as chat messages, from byte `after` (0, or a previous `offset`). */
  getAgentChat: async (sessionId: string, agentId: string, after: number): Promise<AgentChatResponse> => {
    const res = await authFetch(`${API_BASE}/sessions/${encodeURIComponent(sessionId)}/agents/${encodeURIComponent(agentId)}/chat?after=${after}`);
    return (await requireOk(res)).json();
  },

  /** Chat view: save a clipboard image server-side; resolves the file's path. */
  uploadChatImage: async (sessionId: string, image: Blob): Promise<string> => {
    const res = await authFetch(`${API_BASE}/sessions/${encodeURIComponent(sessionId)}/chat-image`, {
      method: 'POST',
      headers: { 'Content-Type': image.type },
      body: image,
    });
    const data: { path: string } = await (await requireOk(res)).json();
    return data.path;
  },

  /** Chat view: save a picked file the browser holds only as bytes (photo or document); resolves its path. */
  uploadChatFile: async (sessionId: string, file: File): Promise<string> => {
    const res = await authFetch(
      `${API_BASE}/sessions/${encodeURIComponent(sessionId)}/chat-file?name=${encodeURIComponent(file.name)}`,
      { method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file },
    );
    const data: { path: string } = await (await requireOk(res)).json();
    return data.path;
  },

  openPath: async (sessionId: string, filePath: string, reveal = false): Promise<void> => {
    const res = await authFetch(`${API_BASE}/fs/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, path: filePath, reveal }),
    });
    await requireOk(res);
  },

  pickFolder: async (): Promise<string | null> => {
    const res = await authFetch(`${API_BASE}/fs/pick-folder`, { method: 'POST' });
    const data = await (await requireOk(res)).json();
    return data.path;
  },

  getDirectoryChildren: async (dirPath?: string, includeFiles = false): Promise<DirectoryChildrenResponse> => {
    const params = new URLSearchParams();
    if (dirPath) params.set('path', dirPath);
    if (includeFiles) params.set('includeFiles', 'true');
    const res = await authFetch(`${API_BASE}/fs/children?${params}`);
    return (await requireOk(res)).json();
  },

  searchFiles: async (rootPath: string, query: string): Promise<FileSearchResponse> => {
    const params = new URLSearchParams({ path: rootPath, q: query });
    const res = await authFetch(`${API_BASE}/fs/search?${params}`);
    return (await requireOk(res)).json();
  },

  findInFiles: async (rootPath: string, query: string, opts: FindInFilesQuery, signal?: AbortSignal): Promise<FindInFilesResponse> => {
    const params = new URLSearchParams({ path: rootPath, q: query });
    if (opts.regex) params.set('regex', '1');
    if (opts.caseSensitive) params.set('case', '1');
    if (opts.wholeWord) params.set('word', '1');
    if (opts.include.trim()) params.set('include', opts.include.trim());
    if (opts.exclude.trim()) params.set('exclude', opts.exclude.trim());
    const res = await authFetch(`${API_BASE}/fs/find?${params}`, { signal });
    return (await requireOk(res)).json();
  },

  getFileContent: async (filePath: string): Promise<FileContentResponse> => {
    const res = await authFetch(`${API_BASE}/fs/file?path=${encodeURIComponent(filePath)}`);
    return (await requireOk(res)).json();
  },

  getImageBlob: async (filePath: string): Promise<Blob> => {
    const res = await authFetch(`${API_BASE}/fs/image?path=${encodeURIComponent(filePath)}`);
    return (await requireOk(res)).blob();
  },

  findDefinition: async (filePath: string, symbol: string, line: number): Promise<DefinitionResponse> => {
    const params = new URLSearchParams({ path: filePath, symbol, line: String(line) });
    const res = await authFetch(`${API_BASE}/symbols/definition?${params}`);
    return (await requireOk(res)).json();
  },

  findReferences: async (filePath: string, symbol: string): Promise<ReferencesResponse> => {
    const params = new URLSearchParams({ path: filePath, symbol });
    const res = await authFetch(`${API_BASE}/symbols/references?${params}`);
    return (await requireOk(res)).json();
  },

  resolveImport: async (filePath: string, specifier: string): Promise<ResolveImportResponse> => {
    const params = new URLSearchParams({ path: filePath, specifier });
    const res = await authFetch(`${API_BASE}/symbols/resolve-import?${params}`);
    return (await requireOk(res)).json();
  },

  writeFile: async (data: WriteFileRequest): Promise<WriteFileResponse> => {
    const res = await authFetch(`${API_BASE}/fs/file`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    return (await requireOk(res)).json();
  },

  getSessionOrder: async (): Promise<string[]> => {
    const res = await authFetch(`${API_BASE}/sessions/order`);
    const data = await (await requireOk(res)).json();
    return data.order;
  },

  saveSessionOrder: async (order: string[]): Promise<void> => {
    await requireOk(await authFetch(`${API_BASE}/sessions/order`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order }),
    }));
  },

  getMosaicOrder: async (): Promise<string[]> => {
    const res = await authFetch(`${API_BASE}/sessions/mosaic-order`);
    const data = await (await requireOk(res)).json();
    return data.order;
  },

  saveMosaicOrder: async (order: string[]): Promise<void> => {
    await requireOk(await authFetch(`${API_BASE}/sessions/mosaic-order`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order }),
    }));
  },

  getGroups: async (): Promise<SessionGroup[]> => {
    const res = await authFetch(`${API_BASE}/sessions/groups`);
    const data = await (await requireOk(res)).json();
    return data.groups;
  },

  saveGroups: async (groups: SessionGroup[]): Promise<void> => {
    await requireOk(await authFetch(`${API_BASE}/sessions/groups`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ groups }),
    }));
  },

  /** Ask to be the window that shows the one-time intro sheet (first focused window wins). */
  claimIntro: async (windowId: string): Promise<boolean> => {
    const res = await authFetch(`${API_BASE}/intro/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ windowId }),
    });
    await requireOk(res);
    return ((await res.json()) as { granted: boolean }).granted;
  },

  getWindows: async (): Promise<WindowRegistryState> => {
    const res = await authFetch(`${API_BASE}/windows`);
    await requireOk(res);
    return res.json();
  },

  createWindow: async (sessionId?: string): Promise<ArgusWindow> => {
    const res = await authFetch(`${API_BASE}/windows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sessionId ? { sessionId } : {}),
    });
    await requireOk(res);
    return res.json();
  },

  assignWindow: async (sessionId: string, windowId: string): Promise<void> => {
    await requireOk(await authFetch(`${API_BASE}/windows/assign`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, windowId }),
    }));
  },

  mergeAllWindows: async (targetId: string): Promise<void> => {
    await requireOk(await authFetch(`${API_BASE}/windows/${targetId}/merge-all`, { method: 'POST' }));
  },

  focusWindow: async (windowId: string): Promise<void> => {
    await requireOk(await authFetch(`${API_BASE}/windows/${windowId}/focus`, { method: 'POST' }));
  },

  renameWindow: async (windowId: string, label: string): Promise<void> => {
    await requireOk(await authFetch(`${API_BASE}/windows/${windowId}/label`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label }),
    }));
  },

  getSessionDiff: async (sessionId: string): Promise<GitDiffResponse> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/diff`);
    return (await requireOk(res)).json();
  },

  getFileDiff: async (sessionId: string, filePath: string, contextLines: number, source: 'unstaged' | 'staged' | 'branch'): Promise<DiffFileResponse> => {
    const params = new URLSearchParams({ filePath, contextLines: String(contextLines), source });
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/diff-file?${params}`);
    return (await requireOk(res)).json();
  },

  getGitFileStatuses: async (sessionId: string): Promise<GitFileStatusResponse> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/git-file-statuses`);
    return (await requireOk(res)).json();
  },

  stagePatch: async (sessionId: string, selection: PatchSelectionRequest): Promise<PatchOperationResponse> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/git-stage-patch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(selection),
    });
    return (await requireOk(res)).json();
  },

  discardPatch: async (sessionId: string, selection: PatchSelectionRequest): Promise<PatchOperationResponse> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/git-discard-patch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(selection),
    });
    return (await requireOk(res)).json();
  },

  undoDiscard: async (sessionId: string, undoId: string): Promise<PatchOperationResponse> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/git-undo-discard/${undoId}`, {
      method: 'POST',
    });
    return (await requireOk(res)).json();
  },

  gitCommit: async (sessionId: string, data: CommitRequest): Promise<CommitResponse> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/git-commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    return (await requireOk(res)).json();
  },

  gitPush: async (sessionId: string): Promise<PatchOperationResponse> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/git-push`, {
      method: 'POST',
    });
    return (await requireOk(res)).json();
  },

  gitPull: async (sessionId: string): Promise<PatchOperationResponse> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/git-pull`, {
      method: 'POST',
    });
    return (await requireOk(res)).json();
  },

  gitAdd: async (sessionId: string, filePath: string): Promise<PatchOperationResponse> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/git-add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filePath }),
    });
    return (await requireOk(res)).json();
  },

  gitUnstage: async (sessionId: string, filePath: string): Promise<PatchOperationResponse> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/git-unstage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filePath }),
    });
    return (await requireOk(res)).json();
  },

  gitIgnore: async (sessionId: string, filePath: string): Promise<PatchOperationResponse> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/git-ignore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filePath }),
    });
    return (await requireOk(res)).json();
  },

  getGitLog: async (sessionId: string): Promise<GitLogResponse> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/git-log`);
    return (await requireOk(res)).json();
  },

  getGitSummary: async (sessionId: string): Promise<GitSummaryResponse> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/git-summary`);
    return (await requireOk(res)).json();
  },

  /** B3: every PR of a session with its live status (Inspector GitHub card). */
  getSessionPrs: async (sessionId: string): Promise<SessionPrsResponse> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/prs`);
    return (await requireOk(res)).json();
  },

  /** B4: changed files + diff of one of the session's PRs (`url` from getSessionPrs). */
  getSessionPrDiff: async (sessionId: string, url: string): Promise<SessionPrDiffResponse> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/pr-diff?url=${encodeURIComponent(url)}`);
    return (await requireOk(res)).json();
  },

  /** C3: `gh pr ready` (`ready: false` → back to draft) on one of the session's PRs. */
  setSessionPrReady: async (sessionId: string, url: string, ready: boolean): Promise<SessionPrReadyResponse> => {
    const body: SessionPrReadyRequest = { url, ready };
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/prs/ready`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return (await requireOk(res)).json();
  },

  getGitBranches: async (sessionId: string): Promise<GitBranchesResponse> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/git-branches`);
    return (await requireOk(res)).json();
  },

  gitCheckout: async (sessionId: string, branch: string): Promise<PatchOperationResponse> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/git-checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ branch }),
    });
    return (await requireOk(res)).json();
  },

  gitCreateBranch: async (sessionId: string, name: string, from?: string): Promise<PatchOperationResponse> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/git-create-branch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, from }),
    });
    return (await requireOk(res)).json();
  },

  gitPullAndBranch: async (sessionId: string, branchName: string, baseBranch?: string): Promise<GitPullAndBranchResponse> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/git-pull-and-branch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ branchName, baseBranch }),
    });
    return (await requireOk(res)).json();
  },

  getNgrokStatus: async (): Promise<NgrokStatus> => {
    const res = await authFetch(`${API_BASE}/ngrok/status`);
    return (await requireOk(res)).json();
  },

  startNgrok: async (port?: number, password?: string): Promise<NgrokStartResponse> => {
    const res = await authFetch(`${API_BASE}/ngrok/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...(port != null && { port }), password }),
    });
    const data: NgrokStartResponse = await (await requireOk(res)).json();
    setToken(data.token);
    window.dispatchEvent(new CustomEvent('auth:authenticated'));
    return data;
  },

  stopNgrok: async (): Promise<void> => {
    await requireOk(await authFetch(`${API_BASE}/ngrok/stop`, { method: 'POST' }));
  },

  recheckNgrok: async (): Promise<NgrokStatus> => {
    const res = await authFetch(`${API_BASE}/ngrok/recheck`, { method: 'POST' });
    return (await requireOk(res)).json();
  },

  /** Latest plan usage per agent account (Claude, Codex). */
  getPlanUsage: async (): Promise<PlanUsageMap> => {
    const res = await authFetch(`${API_BASE}/usage/plan`);
    return (await requireOk(res)).json();
  },

  getKeepAwake: async (): Promise<KeepAwakeStatus> => {
    const res = await authFetch(`${API_BASE}/keep-awake`);
    return (await requireOk(res)).json();
  },

  /** `durationMs: null` arms indefinitely. */
  armKeepAwake: async (durationMs: number | null): Promise<KeepAwakeStatus> => {
    const res = await authFetch(`${API_BASE}/keep-awake`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ durationMs }),
    });
    return (await requireOk(res)).json();
  },

  disarmKeepAwake: async (): Promise<KeepAwakeStatus> => {
    const res = await authFetch(`${API_BASE}/keep-awake`, { method: 'DELETE' });
    return (await requireOk(res)).json();
  },

  getConfig: async (): Promise<AppConfig> => {
    const res = await authFetch(`${API_BASE}/config`);
    return (await requireOk(res)).json();
  },

  updateConfig: async (data: Partial<AppConfig>): Promise<AppConfig> => {
    const res = await authFetch(`${API_BASE}/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    return (await requireOk(res)).json();
  },

  getProfiles: async (): Promise<ProfilesResponse> => {
    const res = await authFetch(`${API_BASE}/profiles`);
    return (await requireOk(res)).json();
  },

  saveProfiles: async (state: ProfilesState): Promise<ProfilesState> => {
    const res = await authFetch(`${API_BASE}/profiles`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state),
    });
    return (await requireOk(res)).json();
  },

  detectAgents: async (): Promise<AgentDetectionResponse> => {
    const res = await authFetch(`${API_BASE}/agents/detect`);
    return (await requireOk(res)).json();
  },

  getAuthStatus: async (): Promise<AuthStatus> => {
    const res = await authFetch(`${API_BASE}/auth/status`);
    return (await requireOk(res)).json();
  },

  login: async (password: string): Promise<AuthLoginResponse> => {
    const res = await authFetch(`${API_BASE}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    }, { intercept401: false });
    return (await requireOk(res)).json();
  },

  checkUpdate: async (): Promise<UpdateStatus> => {
    const res = await authFetch(`${API_BASE}/update/check`);
    return (await requireOk(res)).json();
  },

  applyUpdate: async (force?: boolean): Promise<UpdateApplyResponse> => {
    const res = await authFetch(`${API_BASE}/update/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ force: force ?? false }),
    });
    return (await requireOk(res)).json();
  },

  getDiffStructured: async (
    sessionId: string,
    filePath: string,
    contextLines: number,
    source: 'unstaged' | 'staged' | 'branch'
  ): Promise<StructuredDiffResponse> => {
    const params = new URLSearchParams({
      filePath,
      contextLines: String(contextLines),
      source,
    });
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/diff-file-structured?${params}`);
    return (await requireOk(res)).json();
  },

  getBlame: async (sessionId: string, filePath: string): Promise<BlameResponse> => {
    const params = new URLSearchParams({ filePath });
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/git-blame?${params}`);
    return (await requireOk(res)).json();
  },

  commitWithFiles: async (
    sessionId: string,
    message: string,
    amend: boolean,
    files: string[]
  ): Promise<CommitResponse> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/git-commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, amend, files }),
    });
    return (await requireOk(res)).json();
  },

  getChangelists: async (sessionId: string): Promise<ChangelistStateResponse> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/changelists`);
    return (await requireOk(res)).json();
  },

  saveChangelists: async (
    sessionId: string,
    state: ChangelistStateResponse
  ): Promise<void> => {
    await requireOk(await authFetch(`${API_BASE}/sessions/${sessionId}/changelists`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state),
    }));
  },

  getCommitSelection: async (sessionId: string): Promise<CommitSelectionState> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/commit-selection`);
    return (await requireOk(res)).json();
  },

  saveCommitSelection: async (
    sessionId: string,
    state: CommitSelectionState
  ): Promise<void> => {
    await requireOk(await authFetch(`${API_BASE}/sessions/${sessionId}/commit-selection`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state),
    }));
  },

  createFile: async (
    sessionId: string,
    filePath: string,
    isDir: boolean
  ): Promise<FileCrudResponse> => {
    const res = await authFetch(`${API_BASE}/fs/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, path: filePath, isDir }),
    });
    return (await requireOk(res)).json();
  },

  renameFile: async (
    sessionId: string,
    fromPath: string,
    toPath: string
  ): Promise<FileCrudResponse> => {
    const res = await authFetch(`${API_BASE}/fs/rename`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, fromPath, toPath }),
    });
    return (await requireOk(res)).json();
  },

  /** Moves the item to the staged trash (`undoId` in the reply) unless
   *  `permanent`. An item on another volume can't be staged: that comes back
   *  as `{ success: false, needsPermanent: true }`, not as a thrown error. */
  deleteFile: async (
    sessionId: string,
    filePath: string,
    permanent = false,
  ): Promise<FileCrudResponse> => {
    const res = await authFetch(`${API_BASE}/fs/file`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, path: filePath, ...(permanent ? { permanent: true } : {}) }),
    });
    if (res.status === 409) {
      const body = await res.clone().json().catch(() => null) as FileCrudResponse | null;
      if (body?.needsPermanent) return body;
    }
    return (await requireOk(res)).json();
  },

  /** Undo of deleteFile: puts the staged item back where it was. */
  restoreFile: async (sessionId: string, undoId: string): Promise<FileCrudResponse> => {
    const res = await authFetch(`${API_BASE}/fs/file/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, undoId }),
    });
    return (await requireOk(res)).json();
  },

  moveFile: async (
    sessionId: string,
    fromPath: string,
    toPath: string
  ): Promise<FileCrudResponse> => {
    const res = await authFetch(`${API_BASE}/fs/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, fromPath, toPath }),
    });
    return (await requireOk(res)).json();
  },

  getWorktreeParentInfo: async (sessionId: string): Promise<{ parentRepoPath: string; defaultBranch: string }> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/git-worktree-parent-info`);
    return (await requireOk(res)).json();
  },

  mergeWorktree: async (sessionId: string, targetBranch?: string): Promise<{ success: boolean; targetBranch?: string; mergedBranch?: string; parentRepoPath?: string; error?: string }> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/git-merge-worktree`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetBranch }),
    });
    return (await requireOk(res)).json();
  },

  getMergePreview: async (sessionId: string, targetBranch?: string): Promise<WorktreeMergePreviewResponse> => {
    const q = targetBranch ? `?targetBranch=${encodeURIComponent(targetBranch)}` : '';
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/git-merge-preview${q}`);
    return (await requireOk(res)).json();
  },

  /** Beta F8: what the Finish sheet shows (branch, upstream, PR, removability). */
  getWorktreeFinishInfo: async (sessionId: string): Promise<WorktreeFinishInfo> => {
    const res = await authFetch(`${API_BASE}/worktrees/sessions/${sessionId}/finish`);
    return (await requireOk(res)).json();
  },

  /** Beta F8: run Finish steps (server orders them and stops at the first failure). */
  finishWorktree: async (sessionId: string, steps: WorktreeFinishStep[], message?: string): Promise<WorktreeFinishResponse> => {
    const res = await authFetch(`${API_BASE}/worktrees/sessions/${sessionId}/finish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ steps, message }),
    });
    return (await requireOk(res)).json();
  },

  /** Beta F8: end the session, then `git worktree remove` (never forced). */
  removeFinishedWorktree: async (sessionId: string): Promise<void> => {
    const res = await authFetch(`${API_BASE}/worktrees/sessions/${sessionId}/remove`, { method: 'POST' });
    await requireOk(res);
  },

  /** Beta F12: size of the handoff brief these options would produce (creates nothing). */
  previewHandoff: async (sessionId: string, req: Omit<HandoffRequest, 'preview'>, signal?: AbortSignal): Promise<HandoffPreviewResponse> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...req, preview: true }),
      signal,
    });
    return (await requireOk(res)).json();
  },

  /** Beta F12: write the brief and start the new shell seeded with it. */
  handoffSession: async (sessionId: string, req: Omit<HandoffRequest, 'preview'>): Promise<HandoffResponse> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
    return (await requireOk(res)).json();
  },

  /** Beta F6: a session's activity entries, oldest first (404 while the flag is off). */
  getSessionActivity: async (sessionId: string, signal?: AbortSignal): Promise<ActivityListResponse> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/activity`, { signal });
    return (await requireOk(res)).json();
  },

  /** F9 cross-session search over scrollback and transcripts. */
  searchSessions: async (q: string, signal?: AbortSignal, limit = 100): Promise<SearchResponse> => {
    const res = await authFetch(`${API_BASE}/search?${new URLSearchParams({ q, limit: String(limit) })}`, { signal });
    return (await requireOk(res)).json();
  },

  /** F16 janitor scan. `startup` marks the once-per-launch check (server sets `notify`). */
  getOrphans: async (startup = false): Promise<OrphanReport> => {
    const res = await authFetch(`${API_BASE}/maintenance/orphans${startup ? '?startup=1' : ''}`);
    return (await requireOk(res)).json();
  },

  killOrphans: async (pids: number[]): Promise<OrphanKillResponse> => {
    const res = await authFetch(`${API_BASE}/maintenance/orphans/kill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pids }),
    });
    return (await requireOk(res)).json();
  },

  /** F5: the user's Claude default permission mode (null when unset). */
  getClaudeDefaultMode: async (): Promise<string | null> => {
    const res = await authFetch(`${API_BASE}/auto-approval/claude-mode`);
    return ((await (await requireOk(res)).json()) as { defaultMode: string | null }).defaultMode;
  },

  /** F5: folders that have sessions or auto-approval rules. */
  getAutoApprovalFolders: async (): Promise<AutoApprovalFolder[]> => {
    const res = await authFetch(`${API_BASE}/auto-approval/folders`);
    return ((await (await requireOk(res)).json()) as { folders: AutoApprovalFolder[] }).folders;
  },

  getAutoApprovalRules: async (folder: string): Promise<AutoApprovalFolderState> => {
    const res = await authFetch(`${API_BASE}/auto-approval/rules?folder=${encodeURIComponent(folder)}`);
    return (await requireOk(res)).json();
  },

  addAutoApprovalRule: async (req: AddAutoApprovalRuleRequest): Promise<AutoApprovalRule> => {
    const res = await authFetch(`${API_BASE}/auto-approval/rules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
    return (await requireOk(res)).json();
  },

  removeAutoApprovalRule: async (folder: string, id: string): Promise<void> => {
    const res = await authFetch(
      `${API_BASE}/auto-approval/rules/${encodeURIComponent(id)}?folder=${encodeURIComponent(folder)}`,
      { method: 'DELETE' },
    );
    await requireOk(res);
  },

  gitInit: async (folderPath: string): Promise<void> => {
    const res = await authFetch(`${API_BASE}/worktrees/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderPath }),
    });
    await requireOk(res);
  },

  /** Beta F10: saved multi-session templates (404 while the flag is off). */
  listTemplates: async (): Promise<SessionTemplate[]> => {
    const res = await authFetch(`${API_BASE}/templates`);
    return ((await requireOk(res)).json() as Promise<TemplateListResponse>).then((b) => b.templates);
  },

  createTemplate: async (req: SaveTemplateRequest): Promise<SessionTemplate> => {
    const res = await authFetch(`${API_BASE}/templates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
    return (await requireTemplateOk(res)).json();
  },

  updateTemplate: async (id: string, req: SaveTemplateRequest): Promise<SessionTemplate> => {
    const res = await authFetch(`${API_BASE}/templates/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
    return (await requireTemplateOk(res)).json();
  },

  deleteTemplate: async (id: string): Promise<void> => {
    await requireOk(await authFetch(`${API_BASE}/templates/${encodeURIComponent(id)}`, { method: 'DELETE' }));
  },

  /** Start every spec into a new group; per-spec results, no rollback. */
  launchTemplate: async (id: string, windowId: string): Promise<LaunchTemplateResponse> => {
    const res = await authFetch(`${API_BASE}/templates/${encodeURIComponent(id)}/launch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ windowId }),
    });
    return (await requireTemplateOk(res)).json();
  },

  /** Beta F13: session chains (404 while the flag is off). */
  listChains: async (): Promise<SessionChain[]> => {
    const res = await authFetch(`${API_BASE}/chains`);
    return ((await requireOk(res)).json() as Promise<ChainListResponse>).then((b) => b.chains);
  },

  createChain: async (req: CreateChainRequest): Promise<SessionChain> => {
    const res = await authFetch(`${API_BASE}/chains`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
    return (await requireOk(res)).json();
  },

  setChainArmed: async (id: string, armed: boolean): Promise<SessionChain> => {
    const res = await authFetch(`${API_BASE}/chains/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ armed }),
    });
    return (await requireOk(res)).json();
  },

  deleteChain: async (id: string): Promise<void> => {
    await requireOk(await authFetch(`${API_BASE}/chains/${encodeURIComponent(id)}`, { method: 'DELETE' }));
  },

  /** The last 50 fires, newest first (in memory on the server). */
  chainAudit: async (): Promise<ChainFire[]> => {
    const res = await authFetch(`${API_BASE}/chains/audit`);
    return ((await requireOk(res)).json() as Promise<ChainAuditResponse>).then((b) => b.fires);
  },

  /** Databases beta: saved connections (404 while the flag is off, 403 when exposed). */
  listDataSources: async (): Promise<DataSourceView[]> => {
    const res = await authFetch(`${API_BASE}/databases`);
    return ((await requireOk(res)).json() as Promise<DataSourceListResponse>).then((b) => b.dataSources);
  },

  createDataSource: async (input: DataSourceInput): Promise<DataSourceView> => {
    const res = await authFetch(`${API_BASE}/databases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    return (await requireOk(res)).json();
  },

  updateDataSource: async (id: string, input: DataSourceInput): Promise<DataSourceUpdateResponse> => {
    const res = await authFetch(`${API_BASE}/databases/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    return (await requireOk(res)).json();
  },

  deleteDataSource: async (id: string): Promise<void> => {
    await requireOk(await authFetch(`${API_BASE}/databases/${encodeURIComponent(id)}`, { method: 'DELETE' }));
  },

  /** Test a saved connection with its stored secrets. */
  testDataSource: async (id: string): Promise<TestConnectionResult> => {
    const res = await authFetch(`${API_BASE}/databases/${encodeURIComponent(id)}/test`, { method: 'POST' });
    return (await requireOk(res)).json();
  },

  /** Test an unsaved form; `id` lets the server reuse that source's saved password for the same target. */
  testDataSourceInput: async (input: DataSourceInput & { id?: string }): Promise<TestConnectionResult> => {
    const res = await authFetch(`${API_BASE}/databases/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    return (await requireOk(res)).json();
  },

  /** Databases beta: open tabs and live connections. */
  getDbWorkspace: async (): Promise<DbWorkspace> => {
    const res = await authFetch(`${API_BASE}/databases/workspace`);
    return (await requireOk(res)).json();
  },

  /** Opens a tab, or returns the one already open for the same target. */
  openDbTab: async (r: DbOpenTabRequest): Promise<DbTab> => {
    const res = await authFetch(`${API_BASE}/databases/tabs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(r),
    });
    return (await requireOk(res)).json();
  },

  closeDbTab: async (tabId: string): Promise<void> => {
    await requireOk(await authFetch(`${API_BASE}/databases/tabs/${encodeURIComponent(tabId)}`, { method: 'DELETE' }));
  },

  connectDataSource: async (id: string): Promise<DbConnectionState> => {
    const res = await authFetch(`${API_BASE}/databases/${encodeURIComponent(id)}/connect`, { method: 'POST' });
    return (await requireOk(res)).json();
  },

  disconnectDataSource: async (id: string): Promise<void> => {
    await requireOk(await authFetch(`${API_BASE}/databases/${encodeURIComponent(id)}/disconnect`, { method: 'POST' }));
  },

  listDbSchemas: async (id: string, offset: number): Promise<DbPage<DbSchemaInfo>> => {
    const res = await authFetch(`${API_BASE}/databases/${encodeURIComponent(id)}/schemas?offset=${encodeURIComponent(offset)}`);
    return (await requireOk(res)).json();
  },

  listDbObjects: async (id: string, schema: string, kind: DbObjectKind, offset: number): Promise<DbPage<DbObjectInfo>> => {
    // Names go in the query, not the path: '..' would be collapsed as a dot-segment there.
    const q = `schema=${encodeURIComponent(schema)}&kind=${encodeURIComponent(kind)}&offset=${encodeURIComponent(offset)}`;
    const res = await authFetch(`${API_BASE}/databases/${encodeURIComponent(id)}/objects?${q}`);
    return (await requireOk(res)).json();
  },

  /** 404 "Table not found." when it no longer exists. */
  describeDbTable: async (id: string, schema: string, table: string): Promise<DbTableDetail> => {
    const res = await authFetch(
      `${API_BASE}/databases/${encodeURIComponent(id)}/table?schema=${encodeURIComponent(schema)}&name=${encodeURIComponent(table)}`,
    );
    return (await requireOk(res)).json();
  },

  /** A console tab's saved text and the window that owns it. */
  getDbConsole: async (tabId: string): Promise<DbConsoleState> => {
    const res = await authFetch(`${API_BASE}/databases/consoles/${encodeURIComponent(tabId)}`);
    return (await requireOk(res)).json();
  },

  /**
   * Saves a console's text; 409 when another window owns it, 413 when it is too long.
   * `keepalive` (the page is going away) lets the request outlive the page, when the body fits
   * the browser's 64 KB keepalive budget.
   */
  saveDbConsole: async (tabId: string, windowId: string, text: string, opts?: { keepalive?: boolean }): Promise<void> => {
    const body = JSON.stringify({ windowId, text });
    const keepalive = !!opts?.keepalive && new TextEncoder().encode(body).length <= KEEPALIVE_MAX_BYTES;
    await requireOk(await authFetch(`${API_BASE}/databases/consoles/${encodeURIComponent(tabId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body,
      ...(keepalive ? { keepalive: true } : {}),
    }));
  },

  /** Makes this window the console's owner (last window wins). */
  claimDbConsole: async (tabId: string, windowId: string): Promise<void> => {
    await requireOk(await authFetch(`${API_BASE}/databases/consoles/${encodeURIComponent(tabId)}/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ windowId }),
    }));
  },

  /** The full value of one cell, by its table's primary key (names in the body). */
  fetchDbCell: async (id: string, req: DbCellRequest, signal?: AbortSignal): Promise<DbCellValue> => {
    const res = await authFetch(`${API_BASE}/databases/${encodeURIComponent(id)}/cell`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
      signal,
    });
    return (await requireOk(res)).json();
  },

  /**
   * Grid changes in one transaction. Every answer of the transaction is a 200 (`preview`,
   * `confirm`, `applied`, or `failed` = rolled back); anything else (invalid changeset, unknown
   * source, read-only source, a save already running for the table) rejects with an ApiError.
   * No AbortSignal on purpose: aborting wouldn't stop the server's transaction, and the
   * `applied` answer (which resets the edits and forgets the table) would be lost.
   */
  submitDbChanges: async (id: string, req: DbChangesetRequest): Promise<DbChangesetResponse> => {
    const res = await authFetch(`${API_BASE}/databases/${encodeURIComponent(id)}/changes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
    return (await requireOk(res)).json();
  },

  /**
   * Export a result to a file the user picks in the save dialog (Electron main). `{ canceled: true }`
   * when the dialog was dismissed; a prod whole export not yet confirmed throws DbExportConfirmError.
   */
  startDbExport: async (id: string, req: DbExportRequest): Promise<DbExportStart> => {
    const res = await authFetch(`${API_BASE}/databases/${encodeURIComponent(id)}/exports`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
    if (res.status === 409) {
      const body = await res.clone().json().catch(() => null) as { error?: unknown; confirm?: unknown } | null;
      if (body?.confirm === true) throw new DbExportConfirmError(typeof body.error === 'string' ? body.error : 'Confirm the export first.');
    }
    return (await requireOk(res)).json();
  },

  getDbExport: async (exportId: string): Promise<DbExportStatus> => {
    const res = await authFetch(`${API_BASE}/databases/exports/${encodeURIComponent(exportId)}`);
    return (await requireOk(res)).json();
  },

  cancelDbExport: async (exportId: string): Promise<void> => {
    await requireOk(await authFetch(`${API_BASE}/databases/exports/${encodeURIComponent(exportId)}`, { method: 'DELETE' }));
  },

  /** Shows the exported file in Finder; it goes by export id, so no path reaches the renderer. */
  revealDbExport: async (exportId: string): Promise<void> => {
    await requireOk(await authFetch(`${API_BASE}/databases/exports/${encodeURIComponent(exportId)}/reveal`, { method: 'POST' }));
  },
};
