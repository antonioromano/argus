import { useState, useRef } from 'react';
import type { SessionInfo, SessionGroup, FavoriteEntryMeta } from '@argus/shared';
import { FAVORITES_GROUP_ID } from '@argus/shared';
import { ChevronRight, Plus, Trash2, CircleX, Check, X, Eye, EyeOff, Star, RotateCcw, MoreHorizontal } from 'lucide-react';
import { StatusDot, Tooltip, Icon, Row, Text } from '../../components/primitives/index.js';
import { AgentGlyph } from './AgentGlyph.js';
import { GROUP_COLORS, resolveGroupColor } from '../../constants/groupColors.js';
import type { GroupedSessions, GhostFavorite } from '../../hooks/useGroups.js';
import { shellLabel } from '../../utils/sessionLabel.js';
import { useSessionMenu } from './sessionMenuContext.js';
import { SessionRenameInput } from './SessionRenameInput.js';
import { SessionIdentity } from './SessionIdentity.js';
import { resolveIdentityColor } from '../../utils/sessionIdentity.js';
import { useTheme } from '../../context/theme-context.js';
import { insertionPoint } from '../../utils/reorder.js';
import { displayStatus } from '../../utils/displayStatus.js';

const OTHERS = '__others__';

interface SessionTreeProps {
  grouped: GroupedSessions;
  activeGroupId: string | null;
  isDark: boolean;
  onAssign: (sessionId: string, groupId: string | null, beforeId?: string | null) => void;
  /** Reposition an ungrouped session in the global session order. Others has no
   *  sessionIds array of its own — its order is the global one, shared with the
   *  focus-view strip — so its reorder goes through the caller. */
  onReorderOthers: (sessionId: string, beforeId: string | null) => void;
  onToggleCollapsed: (id: string) => void;
  onFilterGroup: (id: string | null) => void;
  onCreateGroup: (name: string) => void;
  onRenameGroup: (id: string, name: string) => void;
  onSetColor: (id: string, color: string) => void;
  onSetOthersColor: (color: string) => void;
  onDeleteGroup: (id: string) => void;
  onKillGroup: (group: SessionGroup) => void;
  onKillOthers: () => void;
  onOpenSession: (id: string) => void;
  onToggleFavorite: (session: SessionInfo) => void;
  onSpawnFromFavorite: (session: SessionInfo | null, meta?: FavoriteEntryMeta, ghostId?: string) => void;
  /** Un-star a closed favourite (it has no live session to toggle). */
  onRemoveGhostFavorite: (ghost: GhostFavorite) => void;
  isFavorite: (sessionId: string) => boolean;
  onToggleFavoritesCollapsed: () => void;
  othersFolderName?: string;
  /** Opens the new-session sheet: the zero-session row's one action. */
  onCreateSession?: () => void;
}

export function SessionTree({
  grouped, activeGroupId, isDark,
  onAssign, onReorderOthers, onToggleCollapsed, onFilterGroup, onCreateGroup,
  onRenameGroup, onSetColor, onSetOthersColor, onDeleteGroup, onKillGroup, onKillOthers,
  onOpenSession, onToggleFavorite, onSpawnFromFavorite, onRemoveGhostFavorite, isFavorite, onToggleFavoritesCollapsed,
  othersFolderName = 'Others',
  onCreateSession,
}: SessionTreeProps) {
  const dragId = useRef<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [leafDrop, setLeafDrop] = useState<{ id: string; edge: 'top' | 'bottom' } | null>(null);
  const [creating, setCreating] = useState(false);
  const [othersCollapsed, setOthersCollapsed] = useState(false);

  const handleDrop = (groupId: string | null) => {
    if (dragId.current) onAssign(dragId.current, groupId);
    dragId.current = null;
    setDropTarget(null);
    setLeafDrop(null);
  };

  /**
   * Drop onto a row rather than onto the group: the session lands at that exact
   * position instead of at the end. Dragging in from another group moves and
   * positions in one gesture, which is why this is not a separate reorder path.
   */
  const handleLeafDrop = (groupId: string | null, ids: string[], targetId: string) => {
    const edge = leafDrop?.edge ?? 'top';
    const dragged = dragId.current;
    dragId.current = null;
    setLeafDrop(null);
    setDropTarget(null);
    if (!dragged || dragged === targetId) return;

    const beforeId = insertionPoint(ids, targetId, edge);

    if (groupId) { onAssign(dragged, groupId, beforeId); return; }
    // Others is the absence of a group, so the move is two steps: leave whatever
    // group it was in, then take a position in the global order.
    onAssign(dragged, null);
    onReorderOthers(dragged, beforeId);
  };

  const onLeafDragOver = (sessionId: string, edge: 'top' | 'bottom') => setLeafDrop({ id: sessionId, edge });
  const onLeafDragLeave = (sessionId: string) => setLeafDrop((d) => (d?.id === sessionId ? null : d));

  // A CSS var, so the SVG stars fill via currentColor (presentation attributes
  // don't resolve var()).
  const starColor = 'var(--accent)';

  return (
    <div style={{ margin: 'var(--s-0-5) 0 var(--s-2)' }}>
      {/* Favourites section — pinned at top, shown only when non-empty */}
      {grouped.favorites && (
        <FavoritesNode
          favorites={grouped.favorites}
          dropping={dropTarget === FAVORITES_GROUP_ID}
          starColor={starColor}
          onDragOverGroup={() => setDropTarget(FAVORITES_GROUP_ID)}
          onDragLeaveGroup={() => setDropTarget((t) => (t === FAVORITES_GROUP_ID ? null : t))}
          onDrop={() => handleDrop(FAVORITES_GROUP_ID)}
          onDragStartLeaf={(id) => { dragId.current = id; }}
          leafDrop={leafDrop}
          onLeafDragOver={onLeafDragOver}
          onLeafDragLeave={onLeafDragLeave}
          onLeafDrop={(targetId) => handleLeafDrop(FAVORITES_GROUP_ID, grouped.favorites!.items.map((i) => i.id), targetId)}
          onChevron={onToggleFavoritesCollapsed}
          onOpenSession={onOpenSession}
          onSpawnFromFavorite={onSpawnFromFavorite}
          onRemoveGhostFavorite={onRemoveGhostFavorite}
          onToggleFavorite={onToggleFavorite}
          isFavorite={isFavorite}
        />
      )}

      {grouped.groups.map(({ group, sessions }) => (
        <GroupNode
          key={group.id}
          group={group}
          sessions={sessions}
          active={activeGroupId === group.id}
          dropping={dropTarget === group.id}
          isDark={isDark}
          starColor={starColor}
          onDragOverGroup={() => setDropTarget(group.id)}
          onDragLeaveGroup={() => setDropTarget((t) => (t === group.id ? null : t))}
          onDrop={() => handleDrop(group.id)}
          onDragStartLeaf={(id) => { dragId.current = id; }}
          leafDrop={leafDrop}
          onLeafDragOver={onLeafDragOver}
          onLeafDragLeave={onLeafDragLeave}
          onLeafDrop={(targetId) => handleLeafDrop(group.id, sessions.map((x) => x.id), targetId)}
          onChevron={() => onToggleCollapsed(group.id)}
          onFilter={() => onFilterGroup(activeGroupId === group.id ? null : group.id)}
          onRename={(name) => onRenameGroup(group.id, name)}
          onSetColor={(c) => onSetColor(group.id, c)}
          onDelete={() => onDeleteGroup(group.id)}
          onKill={() => onKillGroup(group)}
          onOpenSession={onOpenSession}
          onToggleFavorite={onToggleFavorite}
          isFavorite={isFavorite}
        />
      ))}

      {/* Others — permanent, ungrouped catch-all */}
      <OthersNode
        sessions={grouped.others}
        color={grouped.othersColor}
        isDark={isDark}
        starColor={starColor}
        collapsed={othersCollapsed}
        dropping={dropTarget === OTHERS}
        active={activeGroupId === OTHERS}
        name={othersFolderName}
        onChevron={() => setOthersCollapsed((v) => !v)}
        onSetColor={onSetOthersColor}
        onFilter={() => onFilterGroup(activeGroupId === OTHERS ? null : OTHERS)}
        onKill={onKillOthers}
        onDragOverGroup={() => setDropTarget(OTHERS)}
        onDragLeaveGroup={() => setDropTarget((t) => (t === OTHERS ? null : t))}
        onDrop={() => handleDrop(null)}
        onDragStartLeaf={(id) => { dragId.current = id; }}
        leafDrop={leafDrop}
        onLeafDragOver={onLeafDragOver}
        onLeafDragLeave={onLeafDragLeave}
        onLeafDrop={(targetId) => handleLeafDrop(null, grouped.others.map((x) => x.id), targetId)}
        onOpenSession={onOpenSession}
        onToggleFavorite={onToggleFavorite}
        isFavorite={isFavorite}
      />

      {grouped.others.length === 0
        && grouped.groups.every((g) => g.sessions.length === 0)
        && !grouped.favorites?.items.some((item) => !('ghost' in item)) && (
        <div className="argus-tree-empty" data-testid="session-tree-empty">
          <span>No sessions yet.</span>
          {onCreateSession && (
            <button type="button" className="argus-tree-empty-action" onClick={onCreateSession}>New session</button>
          )}
        </div>
      )}

      {creating ? (
        <NameInput
          placeholder="Group name"
          onCommit={(name) => { if (name.trim()) onCreateGroup(name.trim()); setCreating(false); }}
          onCancel={() => setCreating(false)}
        />
      ) : (
        <button type="button" onClick={() => setCreating(true)} style={createBtnStyle}>
          <Icon icon={Plus} size="sm" />
          <span>New group</span>
        </button>
      )}
    </div>
  );
}

/* ---------- favourites node ---------- */
function FavoritesNode({
  favorites, dropping, starColor,
  onDragOverGroup, onDragLeaveGroup, onDrop, onDragStartLeaf,
  leafDrop, onLeafDragOver, onLeafDragLeave, onLeafDrop,
  onChevron, onOpenSession, onSpawnFromFavorite, onRemoveGhostFavorite, onToggleFavorite, isFavorite,
}: {
  favorites: GroupedSessions['favorites'] & object;
  dropping: boolean;
  starColor: string;
  onDragOverGroup: () => void;
  onDragLeaveGroup: () => void;
  onDrop: () => void;
  onDragStartLeaf: (id: string) => void;
  leafDrop: { id: string; edge: 'top' | 'bottom' } | null;
  onLeafDragOver: (sessionId: string, edge: 'top' | 'bottom') => void;
  onLeafDragLeave: (sessionId: string) => void;
  onLeafDrop: (targetSessionId: string) => void;
  onChevron: () => void;
  onOpenSession: (id: string) => void;
  onSpawnFromFavorite: (session: SessionInfo | null, meta?: FavoriteEntryMeta, ghostId?: string) => void;
  onRemoveGhostFavorite: (ghost: GhostFavorite) => void;
  onToggleFavorite: (session: SessionInfo) => void;
  isFavorite: (sessionId: string) => boolean;
}) {
  const [hover, setHover] = useState(false);
  const liveCount = favorites.items.filter((item): item is SessionInfo => !('ghost' in item)).length;
  const ghostCount = favorites.items.length - liveCount;
  const totalCount = liveCount + ghostCount;

  return (
    <div
      onDragOver={(e) => { e.preventDefault(); onDragOverGroup(); }}
      onDragLeave={onDragLeaveGroup}
      onDrop={(e) => { e.preventDefault(); onDrop(); }}
    >
      <Row
        gap={1.5}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        onClick={headerClick(onChevron)}
        style={{
          ...headStyle,
          background: dropping ? 'var(--accent-bg)' : hover ? 'var(--bg-2)' : 'transparent',
          borderLeft: `2px solid ${dropping ? 'var(--accent-edge)' : 'transparent'}`,
        }}
      >
        <Tooltip content="Collapse / expand">
          <button type="button" onClick={onChevron} style={chevBtnStyle}>
            <Icon icon={ChevronRight}
              size="sm"
              strokeWidth={2}
              style={{ transform: favorites.collapsed ? 'none' : 'rotate(90deg)', transition: 'transform var(--dur-fast) var(--ease)', color: 'var(--fg-3)' }}
            />
          </button>
        </Tooltip>

        <Icon icon={Star} size="xs" strokeWidth={2} fill="currentColor" style={{ color: starColor, flexShrink: 0 }} />

        <span style={{ ...nameBtnStyle, cursor: 'default', color: 'var(--fg-1)' }}>Favourites</span>

        <Text mono size="eyebrow" tone="faint">
          {totalCount}
        </Text>
      </Row>

      {!favorites.collapsed && favorites.items.map((item) => {
        if ('ghost' in item) {
          return (
            <GhostLeaf
              key={item.id}
              ghost={item}
              starColor={starColor}
              onSpawn={() => onSpawnFromFavorite(null, item.meta, item.id)}
              onRemove={() => onRemoveGhostFavorite(item)}
            />
          );
        }
        const isExited = item.status === 'exited';
        return (
          <Leaf
            key={item.id}
            drag={{
              edge: leafDrop?.id === item.id ? leafDrop.edge : null,
              onOver: (edge) => onLeafDragOver(item.id, edge),
              onLeave: () => onLeafDragLeave(item.id),
              onDrop: () => onLeafDrop(item.id),
            }}
            session={item}
            starColor={starColor}
            dimmed={isExited}
            isFavorite={isFavorite(item.id)}
            onDragStart={() => onDragStartLeaf(item.id)}
            onOpen={() => isExited ? onSpawnFromFavorite(item) : onOpenSession(item.id)}
            onToggleFavorite={() => onToggleFavorite(item)}
          />
        );
      })}
    </div>
  );
}

/* ---------- group node ---------- */
function GroupNode({
  group, sessions, active, dropping, isDark, starColor,
  onDragOverGroup, onDragLeaveGroup, onDrop, onDragStartLeaf,
  leafDrop, onLeafDragOver, onLeafDragLeave, onLeafDrop,
  onChevron, onFilter, onRename, onSetColor, onDelete, onKill, onOpenSession,
  onToggleFavorite, isFavorite,
}: {
  group: SessionGroup;
  sessions: SessionInfo[];
  active: boolean;
  dropping: boolean;
  isDark: boolean;
  starColor: string;
  onDragOverGroup: () => void;
  onDragLeaveGroup: () => void;
  onDrop: () => void;
  onDragStartLeaf: (id: string) => void;
  leafDrop: { id: string; edge: 'top' | 'bottom' } | null;
  onLeafDragOver: (sessionId: string, edge: 'top' | 'bottom') => void;
  onLeafDragLeave: (sessionId: string) => void;
  onLeafDrop: (targetSessionId: string) => void;
  onChevron: () => void;
  onFilter: () => void;
  onRename: (name: string) => void;
  onSetColor: (color: string) => void;
  onDelete: () => void;
  onKill: () => void;
  onOpenSession: (id: string) => void;
  onToggleFavorite: (session: SessionInfo) => void;
  isFavorite: (sessionId: string) => boolean;
}) {
  const [hover, setHover] = useState(false);
  const [editing, setEditing] = useState(false);
  const [picking, setPicking] = useState(false);
  const color = resolveGroupColor(group.color, isDark);
  const waiting = sessions.filter((s) => s.status === 'waiting').length;

  return (
    <div
      onDragOver={(e) => { e.preventDefault(); onDragOverGroup(); }}
      onDragLeave={onDragLeaveGroup}
      onDrop={(e) => { e.preventDefault(); onDrop(); }}
    >
      <Row
        gap={1.5}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        onClick={headerClick(onChevron)}
        style={{
          ...headStyle,
          background: dropping ? 'var(--accent-bg)' : active ? 'var(--accent-bg)' : hover ? 'var(--bg-2)' : 'transparent',
          borderLeft: `2px solid ${active ? 'var(--accent)' : dropping ? 'var(--accent-edge)' : 'transparent'}`,
        }}
      >
        <Tooltip content="Collapse / expand">
          <button type="button" onClick={onChevron} style={chevBtnStyle}>
            <Icon icon={ChevronRight}
              size="sm"
              strokeWidth={2}
              style={{ transform: group.collapsed ? 'none' : 'rotate(90deg)', transition: 'transform var(--dur-fast) var(--ease)', color: 'var(--fg-3)' }}
            />
          </button>
        </Tooltip>
        <Tooltip content="Set color">
          <button
            type="button"
            onClick={() => !editing && setPicking((v) => !v)}
            style={{ all: 'unset', cursor: 'pointer', display: 'flex', alignItems: 'center', flexShrink: 0 }}
          >
            <span style={{ width: 8, height: 8, borderRadius: '50%', background: color, display: 'block' }} />
          </button>
        </Tooltip>

        {editing ? (
          <NameInput initial={group.name} onCommit={(n) => { if (n.trim()) onRename(n.trim()); setEditing(false); }} onCancel={() => setEditing(false)} inline />
        ) : (
          <Tooltip content="Rename">
            <button type="button" onClick={() => setEditing(true)} style={nameBtnStyle}>
              {group.name}
            </button>
          </Tooltip>
        )}

        <Text mono size="eyebrow" tone="faint">
          {sessions.length}{waiting > 0 && <Text tone="accent">{` ·${waiting}`}</Text>}
        </Text>

        {/* always-visible filter toggle */}
        <Tooltip content={active ? 'Clear filter' : 'Filter to this group'}>
          <button
            type="button"
            onClick={onFilter}
            style={{ all: 'unset', cursor: 'pointer', display: 'inline-flex', padding: 'var(--s-0-5)', borderRadius: 'var(--r-2)',
              color: active ? 'var(--accent)' : 'var(--fg-3)' }}
          >
            {active ? <Icon icon={EyeOff} size="md" /> : <Icon icon={Eye} size="md" />}
          </button>
        </Tooltip>

        {/* hover actions — always rendered, opacity toggled so the row never reflows */}
        <span style={{ ...actionsStyle, opacity: hover && !editing ? 1 : 0, pointerEvents: hover && !editing ? 'auto' : 'none' }}>
          <Act title="Kill all in group" onClick={onKill}><Icon icon={CircleX} size="sm" /></Act>
          <Act title="Delete group" onClick={onDelete}><Icon icon={Trash2} size="sm" /></Act>
        </span>
      </Row>

      {picking && (
        <Row align="stretch" gap={1.5} style={swatchRowStyle} data-sidebar-no-toggle>
          {GROUP_COLORS.map((c) => (
            <Tooltip key={c.key} content={c.label}>
              <button
                type="button"
                aria-label={c.label}
                onClick={() => { onSetColor(c.key); setPicking(false); }}
                style={{ all: 'unset', cursor: 'pointer', width: 14, height: 14, borderRadius: '50%',
                  background: resolveGroupColor(c.key, isDark),
                  outline: c.key === group.color ? '2px solid var(--fg-2)' : 'none', outlineOffset: 1 }}
              />
            </Tooltip>
          ))}
        </Row>
      )}

      {!group.collapsed && sessions.map((s) => (
        <Leaf
          key={s.id}
          drag={{
            edge: leafDrop?.id === s.id ? leafDrop.edge : null,
            onOver: (edge) => onLeafDragOver(s.id, edge),
            onLeave: () => onLeafDragLeave(s.id),
            onDrop: () => onLeafDrop(s.id),
          }}
          session={s}
          starColor={starColor}
          isFavorite={isFavorite(s.id)}
          onDragStart={() => onDragStartLeaf(s.id)}
          onOpen={() => onOpenSession(s.id)}
          onToggleFavorite={() => onToggleFavorite(s)}
        />
      ))}
    </div>
  );
}

/* ---------- others node ---------- */
function OthersNode({
  sessions, color, isDark, starColor, collapsed, dropping, active, name,
  onChevron, onSetColor, onDragOverGroup, onDragLeaveGroup, onDrop, onDragStartLeaf, onOpenSession,
  leafDrop, onLeafDragOver, onLeafDragLeave, onLeafDrop,
  onFilter, onKill, onToggleFavorite, isFavorite,
}: {
  sessions: SessionInfo[];
  color: string | null;
  isDark: boolean;
  starColor: string;
  collapsed: boolean;
  dropping: boolean;
  active: boolean;
  name: string;
  onChevron: () => void;
  onSetColor: (color: string) => void;
  onDragOverGroup: () => void;
  onDragLeaveGroup: () => void;
  onDrop: () => void;
  onDragStartLeaf: (id: string) => void;
  leafDrop: { id: string; edge: 'top' | 'bottom' } | null;
  onLeafDragOver: (sessionId: string, edge: 'top' | 'bottom') => void;
  onLeafDragLeave: (sessionId: string) => void;
  onLeafDrop: (targetSessionId: string) => void;
  onOpenSession: (id: string) => void;
  onFilter: () => void;
  onKill: () => void;
  onToggleFavorite: (session: SessionInfo) => void;
  isFavorite: (sessionId: string) => boolean;
}) {
  const [hover, setHover] = useState(false);
  const [picking, setPicking] = useState(false);
  const dotColor = color ? resolveGroupColor(color, isDark) : 'var(--fg-4)';
  return (
    <div
      onDragOver={(e) => { e.preventDefault(); onDragOverGroup(); }}
      onDragLeave={onDragLeaveGroup}
      onDrop={(e) => { e.preventDefault(); onDrop(); }}
    >
      <Row
        gap={1.5}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        onClick={headerClick(onChevron)}
        style={{ ...headStyle, background: dropping ? 'var(--accent-bg)' : active ? 'var(--accent-bg)' : hover ? 'var(--bg-2)' : 'transparent',
          borderLeft: `2px solid ${dropping ? 'var(--accent-edge)' : active ? 'var(--accent)' : 'transparent'}` }}
      >
        <Tooltip content="Collapse / expand">
          <button type="button" onClick={onChevron} style={chevBtnStyle}>
            <Icon icon={ChevronRight} size="sm" strokeWidth={2}
              style={{ transform: collapsed ? 'none' : 'rotate(90deg)', transition: 'transform var(--dur-fast) var(--ease)', color: 'var(--fg-3)' }} />
          </button>
        </Tooltip>
        <Tooltip content="Set color">
          <button
            type="button"
            onClick={() => setPicking((v) => !v)}
            style={{ all: 'unset', cursor: 'pointer', display: 'flex', alignItems: 'center', flexShrink: 0 }}
          >
            <span style={{ width: 8, height: 8, borderRadius: '50%', background: dotColor, display: 'block' }} />
          </button>
        </Tooltip>
        <span style={{ ...nameBtnStyle, cursor: 'default', color: 'var(--fg-2)' }}>{name}</span>
        <Text mono size="eyebrow" tone="faint">{sessions.length}</Text>

        {/* always-visible filter toggle */}
        <Tooltip content={active ? 'Clear filter' : 'Filter to Others'}>
          <button
            type="button"
            onClick={onFilter}
            style={{ all: 'unset', cursor: 'pointer', display: 'inline-flex', padding: 'var(--s-0-5)', borderRadius: 'var(--r-2)',
              color: active ? 'var(--accent)' : 'var(--fg-3)' }}
          >
            {active ? <Icon icon={EyeOff} size="md" /> : <Icon icon={Eye} size="md" />}
          </button>
        </Tooltip>

        {/* hover-revealed kill */}
        <span style={{ ...actionsStyle, opacity: hover ? 1 : 0, pointerEvents: hover ? 'auto' : 'none' }}>
          <Act title="Kill all in Others" onClick={onKill}><Icon icon={CircleX} size="sm" /></Act>
        </span>
      </Row>

      {picking && (
        <Row align="stretch" gap={1.5} style={swatchRowStyle} data-sidebar-no-toggle>
          {GROUP_COLORS.map((c) => (
            <Tooltip key={c.key} content={c.label}>
              <button
                type="button"
                aria-label={c.label}
                onClick={() => { onSetColor(c.key); setPicking(false); }}
                style={{ all: 'unset', cursor: 'pointer', width: 14, height: 14, borderRadius: '50%',
                  background: resolveGroupColor(c.key, isDark),
                  outline: c.key === color ? '2px solid var(--fg-2)' : 'none', outlineOffset: 1 }}
              />
            </Tooltip>
          ))}
        </Row>
      )}

      {!collapsed && sessions.map((s) => (
        <Leaf
          key={s.id}
          drag={{
            edge: leafDrop?.id === s.id ? leafDrop.edge : null,
            onOver: (edge) => onLeafDragOver(s.id, edge),
            onLeave: () => onLeafDragLeave(s.id),
            onDrop: () => onLeafDrop(s.id),
          }}
          session={s}
          starColor={starColor}
          isFavorite={isFavorite(s.id)}
          onDragStart={() => onDragStartLeaf(s.id)}
          onOpen={() => onOpenSession(s.id)}
          onToggleFavorite={() => onToggleFavorite(s)}
        />
      ))}
    </div>
  );
}

/* ---------- leaf ---------- */

/** Per-row drop state. Bundled so the three node types thread one prop instead
 *  of four, and so a row that cannot be a drop target simply omits it. */
export interface LeafDrag {
  /** Which edge to draw the insertion line on, or null when this row is not the
   *  current target. */
  edge: 'top' | 'bottom' | null;
  onOver: (edge: 'top' | 'bottom') => void;
  onLeave: () => void;
  onDrop: () => void;
}

function Leaf({
  session, starColor, isFavorite, dimmed = false, onDragStart, onOpen, onToggleFavorite, drag,
}: {
  session: SessionInfo;
  starColor: string;
  isFavorite: boolean;
  dimmed?: boolean;
  onDragStart: () => void;
  onOpen: () => void;
  onToggleFavorite: () => void;
  drag?: LeafDrag;
}) {
  const [hover, setHover] = useState(false);
  const sessionMenu = useSessionMenu();
  const label = shellLabel(session);
  const renaming = sessionMenu.isRenaming(session.id, 'tree');
  const { isDark } = useTheme();
  const identityEdge = resolveIdentityColor(session.color, isDark);
  return (
    <Tooltip content={session.folderPath}>
      <Row
        gap={2}
        draggable={!renaming}
        role="button"
        tabIndex={0}
        aria-label={`Open ${label}`}
        onDragStart={onDragStart}
        onDragOver={drag && ((e) => {
          e.preventDefault();
          // Keep the group underneath from also claiming the drop: a row target
          // is more specific, and both highlighting at once reads as ambiguous.
          e.stopPropagation();
          const r = e.currentTarget.getBoundingClientRect();
          drag.onOver(e.clientY - r.top < r.height / 2 ? 'top' : 'bottom');
        })}
        onDragLeave={drag && (() => drag.onLeave())}
        onDrop={drag && ((e) => { e.preventDefault(); e.stopPropagation(); drag.onDrop(); })}
        onContextMenu={(e) => sessionMenu.openMenu(session, e, 'tree')}
        onClick={onOpen}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(); } }}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        onFocus={() => setHover(true)}
        onBlur={() => setHover(false)}
        style={{
          padding: 'var(--leaf-pad-y) var(--s-2) var(--leaf-pad-y) var(--tree-indent)', borderRadius: 'var(--r-2)',
          cursor: 'grab', background: hover ? 'var(--bg-2)' : 'transparent',
          opacity: dimmed ? 0.55 : 1,
          // Inset rather than a real border: a border would resize the row and
          // shove the list around under the cursor mid-drag.
          // The drop line wins over the identity edge while dragging.
          boxShadow: drag?.edge === 'top' ? 'inset 0 2px 0 var(--accent)'
            : drag?.edge === 'bottom' ? 'inset 0 -2px 0 var(--accent)'
            : identityEdge ? `inset 3px 0 0 0 ${identityEdge}`
            : undefined,
        }}
      >
        <StatusDot status={displayStatus(session)} size={6} decorative />
        <AgentGlyph agent={session.agentType} size={12} />
        <SessionIdentity session={session} />
        {renaming ? (
          <SessionRenameInput
            initial={label}
            onCommit={(v) => sessionMenu.commitRename(session.id, v)}
            onCancel={sessionMenu.cancelRename}
          />
        ) : (
          <span style={{ flex: 1, minWidth: 0, fontFamily: 'var(--font-mono)', fontSize: 'var(--t-tiny)',
            color: hover ? 'var(--fg-0)' : 'var(--fg-2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {label}
          </span>
        )}
        {/* Star toggle — fixed-width slot so label never shifts on hover */}
        <span style={{ width: 18, flexShrink: 0, display: 'inline-flex', justifyContent: 'center' }}>
          <Tooltip content={isFavorite ? 'Remove from Favourites' : 'Add to Favourites'}>
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onToggleFavorite(); }}
              style={{
                all: 'unset', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', padding: 'var(--s-0-5)', borderRadius: 'var(--r-2)',
                opacity: isFavorite ? 1 : hover ? 0.7 : 0,
                transition: 'opacity var(--dur-fast) var(--ease)',
                color: isFavorite ? starColor : 'var(--fg-3)',
                pointerEvents: isFavorite || hover ? 'auto' : 'none',
              }}
            >
              <Icon icon={Star}
                size="sm"
                fill={isFavorite ? 'currentColor' : 'none'}
                style={{ color: isFavorite ? starColor : 'var(--fg-3)' }}
              />
            </button>
          </Tooltip>
        </span>
        {/* Session actions — always in its own fixed slot and always faintly
            visible, so the menu is findable without right-click and hover only
            changes opacity, never the row's layout. */}
        <span style={{ width: 18, flexShrink: 0, display: 'inline-flex', justifyContent: 'center' }}>
          <Tooltip content="Session actions">
          <button
            type="button"
            aria-label="Session actions"
            onClick={(e) => { e.stopPropagation(); sessionMenu.openMenuAt(session, e.currentTarget, 'tree'); }}
            // The row opens the session on Enter/Space; this button's own keys
            // must open the menu instead.
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') e.stopPropagation(); }}
            style={{
              all: 'unset', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', padding: 'var(--s-0-5)', borderRadius: 'var(--r-1)',
              opacity: hover ? 0.9 : 0.35,
              transition: 'opacity var(--dur-fast) var(--ease)',
              color: 'var(--fg-2)',
            }}
          >
            <Icon icon={MoreHorizontal} size="sm" />
          </button>
          </Tooltip>
        </span>
      </Row>
    </Tooltip>
  );
}

/* ---------- ghost leaf ---------- */
function GhostLeaf({ ghost, starColor, onSpawn, onRemove }: {
  ghost: GhostFavorite; starColor: string; onSpawn: () => void; onRemove: () => void;
}) {
  const [hover, setHover] = useState(false);
  const label = ghost.meta.name || ghost.meta.folderPath.split('/').pop() || ghost.meta.folderPath;
  return (
    <Tooltip content={`${ghost.meta.folderPath} — click to respawn`}>
      <Row
        gap={2}
        role="button"
        tabIndex={0}
        aria-label={`Respawn ${label}`}
        onClick={onSpawn}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSpawn(); } }}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        onFocus={() => setHover(true)}
        onBlur={() => setHover(false)}
        style={{
          padding: 'var(--leaf-pad-y) var(--s-2) var(--leaf-pad-y) var(--tree-indent)', borderRadius: 'var(--r-2)',
          cursor: 'pointer', background: hover ? 'var(--bg-2)' : 'transparent',
          opacity: 0.45,
        }}
      >
        {/* Placeholder dot + glyph area to match Leaf layout */}
        <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--fg-4)', flexShrink: 0 }} />
        <span style={{ width: 12, flexShrink: 0 }} />
        <Text mono size="caption" tone="faint" truncate style={{ flex: 1, fontStyle: 'italic' }}>
          {label}
        </Text>
        {/* Star in the same column as a live favourite's star: the way to
            un-favourite a closed session, which has no live row to toggle. */}
        <span style={{ width: 18, flexShrink: 0, display: 'inline-flex', justifyContent: 'center' }}>
          <Tooltip content="Remove from Favourites">
            <button
              type="button"
              aria-label={`Remove ${label} from Favourites`}
              onClick={(e) => { e.stopPropagation(); onRemove(); }}
              // The row respawns on Enter/Space; this button's keys remove instead.
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') e.stopPropagation(); }}
              style={{
                all: 'unset', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', padding: 'var(--s-0-5)', borderRadius: 'var(--r-2)',
                color: starColor,
              }}
            >
              <Icon icon={Star} size="sm" fill="currentColor" style={{ color: starColor }} />
            </button>
          </Tooltip>
        </span>
        {/* Respawn hint in Leaf's session-actions slot so ghost and live rows align. */}
        <span aria-hidden style={{ width: 18, flexShrink: 0, display: 'inline-flex', justifyContent: 'center' }}>
          <Icon icon={RotateCcw} size="sm" style={{ color: 'var(--fg-3)', opacity: hover ? 1 : 0.6 }} />
        </span>
      </Row>
    </Tooltip>
  );
}

/* ---------- inline name input ---------- */
function NameInput({ initial = '', placeholder, onCommit, onCancel, inline }: {
  initial?: string; placeholder?: string; onCommit: (v: string) => void; onCancel: () => void; inline?: boolean;
}) {
  const [val, setVal] = useState(initial);
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--s-1)', padding: inline ? 0 : 'var(--s-1) var(--s-2)', flex: inline ? 1 : undefined }}>
      <input
        autoFocus
        value={val}
        placeholder={placeholder}
        onChange={(e) => setVal(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') onCommit(val); if (e.key === 'Escape') onCancel(); }}
        style={{ flex: 1, minWidth: 0, background: 'var(--bg-2)', border: '1px solid var(--line-2)', borderRadius: 'var(--r-2)',
          color: 'var(--fg-0)', fontFamily: 'var(--font-mono)', fontSize: 'var(--t-tiny)', padding: 'var(--s-1) var(--s-1-5)' }}
      />
      <Act title="Save" onClick={() => onCommit(val)}><Icon icon={Check} size="sm" strokeWidth={2} /></Act>
      <Act onClick={onCancel}><Icon icon={X} size="sm" strokeWidth={2} /></Act>
    </div>
  );
}

function Act({ title, onClick, children }: { title?: string; onClick: () => void; children: React.ReactNode }) {
  const [h, setH] = useState(false);
  const btn = (
    <button
      type="button"
      onMouseEnter={() => setH(true)}
      onMouseLeave={() => setH(false)}
      onClick={(e) => { e.stopPropagation(); onClick(); }}
      style={{ all: 'unset', cursor: 'pointer', display: 'inline-flex', padding: 'var(--s-0-5)', borderRadius: 'var(--r-2)',
        color: h ? 'var(--fg-0)' : 'var(--fg-3)', background: h ? 'var(--bg-3)' : 'transparent' }}
    >
      {children}
    </button>
  );
  return title ? <Tooltip content={title}>{btn}</Tooltip> : btn;
}

/** A section header row toggles its own collapse when clicked anywhere but on
 *  one of its controls (chevron, colour dot, name, filter, kill). stopPropagation
 *  keeps the click off the sidebar's click-anywhere-to-collapse handler, which
 *  otherwise swallowed every header click and collapsed the whole sidebar. */
function headerClick(toggle: () => void) {
  return (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('button, input, [role="button"]')) return;
    e.stopPropagation();
    toggle();
  };
}

const headStyle: React.CSSProperties = {
  cursor: 'pointer',
  padding: 'var(--s-1) var(--s-2) var(--s-1) var(--s-1)', borderRadius: 'var(--r-2)',
  fontSize: 'var(--t-sm)', color: 'var(--fg-1)', minHeight: 'var(--group-h)', boxSizing: 'border-box',
};
const chevBtnStyle: React.CSSProperties = { all: 'unset', cursor: 'pointer', display: 'flex', alignItems: 'center', flexShrink: 0 };
const nameBtnStyle: React.CSSProperties = {
  all: 'unset', cursor: 'pointer', flex: 1, minWidth: 0, overflow: 'hidden',
  textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--fg-1)',
};
const actionsStyle: React.CSSProperties = { display: 'inline-flex', gap: 'var(--s-px)', marginLeft: 'var(--s-0-5)', transition: 'opacity var(--dur-fast) var(--ease)' };
const swatchRowStyle: React.CSSProperties = { padding: 'var(--s-1) var(--s-2) var(--s-1-5) var(--tree-indent)' };
const createBtnStyle: React.CSSProperties = {
  all: 'unset', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 'var(--s-1-5)',
  padding: 'var(--s-1-5) var(--s-2) var(--s-1-5) var(--s-1-5)', marginTop: 'var(--s-0-5)', color: 'var(--fg-3)', fontSize: 'var(--t-tiny)', borderRadius: 'var(--r-2)',
};
