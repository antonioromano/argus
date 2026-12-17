import { useCallback, useEffect, useState } from 'react';
import type { DataSourceView } from '@argus/shared';
import { Button, Section, Toggle, pushToast, Row, Stack, Text, Badge } from '../../../../components/primitives/index.js';
import type { PaneProps } from '../types.js';
import { SettingField } from '../SettingField.js';
import { api } from '../../../../services/api.js';
import { isBetaEnabled } from '../../../../utils/betaFlags.js';
import { toastError } from '../../../../errors/toastError.js';
import { DATABASE_TOOLS, EXAMPLE_PROMPTS, SESSION_TOOLS, type McpToolInfo } from './mcpTools.js';

const ACCESS_LABEL = { read: 'Read only', readwrite: 'Read and write' } as const;

/**
 * Settings → Argus MCP: the switch that gives Claude sessions the argus MCP
 * server, what it offers them, which data sources they can reach, and a few
 * requests to try. The switch is the only setting; the rest only shows.
 */
export function ArgusMcpPane({ config, onSave }: PaneProps) {
  const on = config.mcpServerEnabled === true;
  const databases = isBetaEnabled(config, 'betaDatabase');
  const [sources, setSources] = useState<DataSourceView[] | null>(null);
  const [sourcesError, setSourcesError] = useState(false);
  const load = useCallback(() => {
    if (!databases) return;
    api.listDataSources().then((l) => { setSourcesError(false); setSources(l); }, () => setSourcesError(true));
  }, [databases]);
  useEffect(() => { load(); }, [load]);
  const open = (sources ?? []).filter((d) => (d.agentAccess ?? 'off') !== 'off');

  const copy = (text: string) => {
    navigator.clipboard.writeText(text).then(() => pushToast('Copied', 'ok'), (e: unknown) => toastError(e, 'Couldn’t copy'));
  };

  return (
    <>
      <Section title="Argus MCP server">
        <SettingField id="mcpServerEnabled">
          <Toggle checked={on} onChange={(v) => onSave({ mcpServerEnabled: v })} />
        </SettingField>
        {on && (
          <div className="setting-row" data-testid="mcp-restart-hint">
            <Text as="div" size="small" tone="muted">
              Claude sessions you start or restart from now on get it. Sessions that were already running need a restart.
            </Text>
          </div>
        )}
      </Section>

      <Section title="Tools">
        <ToolGroup title="Sessions" tools={SESSION_TOOLS} />
        <ToolGroup
          title="Databases"
          tools={DATABASE_TOOLS}
          note={databases ? undefined : 'Offered while Databases is on (Settings → Beta features).'}
        />
      </Section>

      {databases && (
        <Section title="Data sources open to agents">
          <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'stretch' }} data-testid="mcp-sources">
            {sourcesError && <Text as="div" size="small" tone="muted">Couldn’t load data sources.</Text>}
            {!sourcesError && sources !== null && open.length === 0 && (
              <Text as="div" size="small" tone="muted">
                None yet. Set Agent access to Read only or Read and write in a data source to open it to Claude sessions.
              </Text>
            )}
            {open.length > 0 && (
              <Stack gap={1.5}>
                {open.map((d) => (
                  <Row key={d.id} gap={2}>
                    <Text size="small" style={{ color: 'var(--fg-0)' }}>{d.name}</Text>
                    {d.color === 'prod' && <Badge label="prod" color="var(--danger)" />}
                    <Text size="small" tone="muted" style={{ marginLeft: 'auto' }}>
                      {ACCESS_LABEL[d.agentAccess as 'read' | 'readwrite']}
                      {d.agentAccess === 'readwrite' && d.color === 'prod' ? ' · writes wait for approval' : ''}
                    </Text>
                  </Row>
                ))}
                <Text as="div" size="caption" tone="faint">Change it in each data source, under Agent access.</Text>
              </Stack>
            )}
          </div>
        </Section>
      )}

      <Section title="Try asking">
        {EXAMPLE_PROMPTS.map((p) => (
          <div key={p} className="setting-row">
            <Text size="small" style={{ flex: 1, color: 'var(--fg-1)' }}>{p}</Text>
            <Button variant="ghost" size="sm" onClick={() => copy(p)} aria-label={`Copy “${p}”`}>Copy</Button>
          </div>
        ))}
      </Section>
    </>
  );
}

function ToolGroup({ title, tools, note }: { title: string; tools: readonly McpToolInfo[]; note?: string }) {
  return (
    <div className="setting-row" style={{ flexDirection: 'column', alignItems: 'stretch' }} data-testid={`mcp-tools-${title.toLowerCase()}`}>
      <Row gap={2}>
        <Text size="small" weight={600} style={{ color: 'var(--fg-0)' }}>{title}</Text>
        <Text size="caption" tone="faint">{tools.length} tools</Text>
      </Row>
      {note && <Text as="div" size="caption" tone="muted">{note}</Text>}
      <Stack gap={1.5} style={{ marginTop: 'var(--s-2)' }}>
        {tools.map((t) => (
          <Row key={t.name} gap={3} align="start">
            <Text mono size="small" style={{ width: '13ch', flexShrink: 0, color: 'var(--fg-0)' }}>{t.name}</Text>
            <Stack gap={0.5} style={{ minWidth: 0 }}>
              <Text size="small" tone="default">{t.does}</Text>
              {t.guard && <Text size="caption" tone="muted">{t.guard}</Text>}
            </Stack>
          </Row>
        ))}
      </Stack>
    </div>
  );
}
