import type { DataSource, DbAgentAccess } from '@argus/shared';

/**
 * What an agent may actually do on a data source: the stricter of its agent access and its
 * read-only setting. Missing agent access is Off; read-only caps Read & write at Read.
 */
export function effectiveAgentAccess(ds: Pick<DataSource, 'agentAccess' | 'readOnly'>): DbAgentAccess {
  const access = ds.agentAccess ?? 'off';
  return access === 'readwrite' && ds.readOnly ? 'read' : access;
}
