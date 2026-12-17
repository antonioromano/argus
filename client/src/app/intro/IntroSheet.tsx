import { useState, type ReactNode } from 'react';
import type { AppConfig, RunMode, TerminalEngine } from '@argus/shared';
import { ChevronDown, ChevronRight, Database, Download, Play, Plug, Table2, type LucideIcon } from 'lucide-react';
import { Sheet, Button, Checkbox, CodeLine, Icon, Kbd, Tok, Row, Stack, Text, scaledPx } from '../../components/primitives/index.js';
import { TerminalChoice } from '../ui/TerminalChoice.js';
import { AgentGlyph } from '../ui/AgentGlyph.js';
import { KIND_LABEL, kindOf, settingsFor, type TerminalKind } from '../ui/terminalKind.js';
import type { IntroFlow } from './intro.js';

export interface IntroResult {
  /** Present when the user kept "Use … for new shells" ticked on the terminal step. */
  defaults?: { runMode: RunMode; terminalEngine: TerminalEngine };
  /** Welcome's last button: open the New shell sheet after closing. */
  openCreate?: boolean;
  /** What's new: "Let Claude sessions use Argus" was ticked. */
  mcpServerEnabled?: true;
}

interface Step { title: string; text: string; body: ReactNode }

export interface IntroKeys { inspector: string; database: string }
const DEFAULT_KEYS: IntroKeys = { inspector: '⌘I', database: '⌘⇧D' };

/** The What's new MCP checkbox. */
export const MCP_OPT_IN_LABEL = 'Let Claude sessions use Argus (MCP server)';

/**
 * Step-by-step intro: one idea per screen, dots, Back / Next. Skip and Esc
 * still count as seen (the caller stamps `introSeen` either way) so it never
 * comes back on its own; Help → What's New reopens it.
 */
export function IntroSheet({
  flow,
  version,
  config,
  keys = DEFAULT_KEYS,
  onDone,
}: {
  flow: IntroFlow;
  version: string;
  config: Pick<AppConfig, 'defaultRunMode' | 'defaultTerminalEngine' | 'mcpServerEnabled'> | null;
  /** Display labels of the shortcuts the slides mention, as the user has them bound. */
  keys?: IntroKeys;
  onDone: (result: IntroResult) => void;
}) {
  const [step, setStep] = useState(0);
  const [kind, setKind] = useState<TerminalKind>(kindOf(config?.defaultRunMode, config?.defaultTerminalEngine));
  const [makeDefault, setMakeDefault] = useState(true);
  const [mcpOptIn, setMcpOptIn] = useState(false);
  const mcpOn = config?.mcpServerEnabled === true;

  const terminalStep: Step = {
    title: 'Pick your terminal',
    text: flow === 'welcome'
      ? 'Choose how new sessions run. Universal is the safe default.'
      : 'Sessions now come in three kinds. Choose the default for new sessions — you can still pick per session.',
    body: (
      <Stack gap={3}>
        <TerminalChoice value={kind} onChange={setKind} />
        <Checkbox checked={makeDefault} onChange={setMakeDefault} label={`Use ${KIND_LABEL[kind]} for new sessions`} />
      </Stack>
    ),
  };

  const steps: Step[] = flow === 'welcome'
    ? [
        {
          title: 'Welcome to Argus',
          text: 'Each session runs a coding agent — Claude, Gemini or Codex — in a folder. Argus tracks their status and tells you when one needs you.',
          body: <HelloPicture />,
        },
        terminalStep,
        {
          title: 'Start your first session',
          text: 'Pick a folder and an agent, then Spawn. ⌘N opens it any time.',
          body: <FirstShellPicture />,
        },
      ]
    : [
        // What's new in this release: one slide per highlight. Bump CURRENT_INTRO_ID with it.
        {
          title: 'Databases, next to your sessions',
          text: `Add a MySQL data source under Databases in the sidebar, browse its schemas and open tables and consoles in the Database view. ${keys.database} switches between Sessions and Database; there, ${keys.inspector} shows the data source’s details and lets you edit them.`,
          body: <DatabasePicture switchKey={keys.database} />,
        },
        {
          title: 'A SQL console that shows what will run',
          text: '⌘↵ runs the statement under the cursor, and a bar in the gutter marks it before you press. Select text to run just that, or run the whole script. DELIMITER works, so stored procedures and triggers go in as written.',
          body: <ConsolePicture />,
        },
        {
          title: 'Edit rows, then Submit',
          text: 'Double-click a cell to edit it, add and delete rows, paste a range. Changes stay highlighted until Submit sends them in one transaction; Preview SQL shows the exact statements first. Export saves a whole result as CSV, JSON or SQL.',
          body: <GridPicture />,
        },
        {
          title: 'Manual transactions',
          text: 'Switch a console to Manual and your statements stay in one open transaction until you Commit or Roll back. A badge shows how long it has been open, and a prod data source asks before it commits.',
          body: <TransactionPicture />,
        },
        {
          title: 'Claude can use Argus too',
          text: 'With the Argus MCP server on, Claude sessions can query the data sources you open to agents (Agent access in each data source) and start or check on other sessions. Every new session and every prod write waits for your approval.',
          body: (
            <Stack gap={3}>
              <McpPicture />
              {mcpOn
                ? <Text as="div" size="small" tone="muted">The Argus MCP server is on. Settings → Argus MCP lists its tools.</Text>
                : <Checkbox checked={mcpOptIn} onChange={setMcpOptIn} label={MCP_OPT_IN_LABEL} />}
            </Stack>
          ),
        },
      ];

  const last = step === steps.length - 1;
  // The box starts unticked and only ever turns the server on; Done, Skip and
  // Esc all honour a tick, since ticking it is an explicit choice.
  const whatsNewResult = (): IntroResult => (flow === 'whatsNew' && mcpOptIn && !mcpOn ? { mcpServerEnabled: true } : {});
  const finish = () => {
    if (flow === 'welcome') {
      onDone({ defaults: makeDefault ? settingsFor(kind) : undefined, openCreate: true });
      return;
    }
    onDone(whatsNewResult());
  };
  const skip = () => onDone(whatsNewResult());
  const current = steps[step];

  return (
    <Sheet
      eyebrow={flow === 'welcome' ? 'Argus · Welcome' : `Argus · What’s new in ${version}`}
      title={current.title}
      // What's new reserves four lines of text, so slides of different lengths
      // keep the same sheet height and the footer buttons stay put.
      subtitle={flow === 'whatsNew' ? <span style={{ display: 'block', minHeight: '4lh' }}>{current.text}</span> : current.text}
      width={600}
      onClose={skip}
      footer={
        <Row gap={2} style={{ width: '100%' }}>
          <Button variant="ghost" onClick={skip}>Skip</Button>
          <Row aria-label={`Step ${step + 1} of ${steps.length}`} grow align="stretch" justify="center" gap={1.5}>
            {steps.map((s, i) => (
              <span
                key={s.title}
                style={{
                  width: i === step ? 18 : 7,
                  height: 7,
                  borderRadius: 'var(--r-2)',
                  background: i === step ? 'var(--accent)' : 'var(--line-3)',
                  transition: 'width var(--dur-fast) var(--ease)',
                }}
              />
            ))}
          </Row>
          {step > 0 && <Button variant="outline" onClick={() => setStep(step - 1)}>Back</Button>}
          <Button
            variant="primary"
            onClick={() => (last ? finish() : setStep(step + 1))}
          >
            {last ? (flow === 'welcome' ? 'New session' : 'Done') : 'Next'}
          </Button>
        </Row>
      }
    >
      <div style={{ minHeight: flow === 'whatsNew' ? WHATS_NEW_BODY_HEIGHT : 260 }}>{current.body}</div>
    </Sheet>
  );
}

/** The tallest What's new slide (Claude can use Argus: picture + checkbox), given to every one of them. */
const WHATS_NEW_BODY_HEIGHT = scaledPx(292);

// ── Pictures: small, token-coloured sketches of the real UI ─────────────────

const frame = {
  display: 'flex',
  gap: 10,
  padding: 14,
  minHeight: 180,
  background: 'var(--bg-1)',
  border: '1px solid var(--line-2)',
  borderRadius: 'var(--r-3)',
} as const;

const box = (h: number) => ({
  height: h,
  background: 'var(--bg-0)',
  border: '1px solid var(--line-2)',
  borderRadius: 'var(--r-1)',
});

function MiniTabs({ items, on = 0 }: { items: ReactNode[]; on?: number }) {
  return (
    <Row align="stretch" gap={3} style={{ borderBottom: '1px solid var(--line-2)', fontSize: 'var(--t-caption)' }}>
      {items.map((it, i) => (
        <span
          key={i}
          style={{
            display: 'inline-flex', alignItems: 'center', gap: 'var(--s-1)',
            padding: 'var(--s-1) 0',
            marginBottom: 'calc(-1 * var(--s-px))',
            color: i === on ? 'var(--fg-0)' : 'var(--fg-3)',
            borderBottom: `2px solid ${i === on ? 'var(--accent)' : 'transparent'}`,
          }}
        >
          {it}
        </span>
      ))}
    </Row>
  );
}

function Centered({ children }: { children: ReactNode }) {
  return <div style={{ ...frame, alignItems: 'center', justifyContent: 'center' }}>{children}</div>;
}

function Card({ children }: { children: ReactNode }) {
  return (
    <div style={{
      padding: 'var(--s-4) var(--s-4)', textAlign: 'center', fontSize: 'var(--t-xs)', color: 'var(--fg-2)',
      background: 'var(--bg-0)', border: '1px solid var(--line-2)', borderRadius: 'var(--r-3)',
      boxShadow: '0 4px 14px rgba(0,0,0,.08)',
    }}
    >
      {children}
    </div>
  );
}

function HelloPicture() {
  return (
    <Centered>
      <Row align="stretch" gap={2}>
        {['claude', 'gemini', 'codex'].map((a) => (
          <Card key={a}>
            <AgentGlyph agent={a} size={22} />
            <div style={{ marginTop: 'var(--s-1-5)' }}>running</div>
          </Card>
        ))}
      </Row>
    </Centered>
  );
}

function FirstShellPicture() {
  return (
    <div style={{ ...frame, flexDirection: 'column' }}>
      <Row style={{ ...box(26), padding: '0 var(--s-2)', fontFamily: 'var(--font-mono)', fontSize: 'var(--t-caption)', color: 'var(--fg-2)' }}>
        ~/projects/my-app
      </Row>
      <MiniTabs items={[<><AgentGlyph agent="claude" size={12} /> Claude Code</>, 'Gemini', 'Codex']} />
      <div style={{ marginTop: 'auto', alignSelf: 'flex-end' }}>
        <Button variant="primary" size="sm">Start session</Button>
      </div>
    </div>
  );
}

// ── What's new: the Database view ───────────────────────────────────────────
// Sketches borrow the real view's tokens (prod red, the statement tint and
// gutter bar, the grid's edit colours), so they follow the theme like the UI.

const tiny = { fontSize: 'var(--t-tiny)' } as const;
const mono = { fontFamily: 'var(--font-mono)' } as const;
const panel = { background: 'var(--bg-0)', border: '1px solid var(--line-2)', borderRadius: 'var(--r-2)' } as const;

/** A sidebar tree row: chevron, icon, label, indented by depth. */
function TreeRow({ depth = 0, open, icon, label, prod, on }: {
  depth?: number; open?: boolean; icon: LucideIcon; label: string; prod?: boolean; on?: boolean;
}) {
  return (
    <Row
      gap={1}
      style={{
        minHeight: scaledPx(20), paddingLeft: `calc(${depth} * var(--s-3) + var(--s-1))`, ...tiny,
        color: on ? 'var(--fg-0)' : 'var(--fg-1)', background: on ? 'var(--bg-3)' : 'transparent',
        boxShadow: prod ? 'inset 2px 0 0 var(--danger)' : undefined,
      }}
    >
      {open === undefined
        ? <span style={{ width: scaledPx(12) }} />
        : <Icon icon={open ? ChevronDown : ChevronRight} size="sm" color="var(--fg-3)" />}
      <Icon icon={icon} size="sm" color={prod ? 'var(--danger)' : 'var(--fg-2)'} />
      <span style={{ whiteSpace: 'nowrap' }}>{label}</span>
    </Row>
  );
}

/** The title bar's Sessions | Database switch. */
function SurfaceSwitchSketch({ count }: { count: number }) {
  const seg = (label: ReactNode, on: boolean) => (
    <span style={{
      padding: '0 var(--s-2)', borderRadius: 'var(--r-1)', lineHeight: 1.8,
      background: on ? 'var(--bg-0)' : 'transparent', color: on ? 'var(--fg-0)' : 'var(--fg-2)',
      boxShadow: on ? '0 1px 2px rgba(0,0,0,.12)' : undefined,
    }}
    >
      {label}
    </span>
  );
  return (
    <Row as="span" gap={0.5} style={{ alignSelf: 'center', padding: 'var(--s-0-5)', background: 'var(--bg-3)', borderRadius: 'var(--r-2)', ...tiny }}>
      {seg('Sessions', false)}
      {seg(<>Database <Text tone="muted">{count}</Text></>, true)}
    </Row>
  );
}

function DatabasePicture({ switchKey }: { switchKey: string }) {
  const rows = [['1042', 'paid', '84.00'], ['1043', 'sent', '19.90'], ['1044', 'paid', '240.00'], ['1045', 'refunded', '12.50']];
  return (
    <div style={{ ...frame, padding: 0, gap: 0, overflow: 'hidden' }}>
      <Stack gap={0.5} style={{ width: scaledPx(168), flexShrink: 0, padding: 'var(--s-2) 0', borderRight: '1px solid var(--line-2)' }}>
        <Text mono size="caption" tone="faint" style={{ padding: '0 var(--s-2) var(--s-1)', letterSpacing: 'var(--tracking-eye)' }}>Databases</Text>
        <TreeRow open icon={Database} label="orders-test" />
        <TreeRow depth={1} open icon={Database} label="shop" />
        <TreeRow depth={2} icon={Table2} label="orders" on />
        <TreeRow depth={2} icon={Table2} label="customers" />
        <TreeRow open={false} icon={Database} label="orders-prod" prod />
      </Stack>
      <Stack grow gap={2} style={{ padding: 'var(--s-2) var(--s-3)', minWidth: 0 }}>
        <Row gap={2}>
          <SurfaceSwitchSketch count={2} />
          <Row as="span" gap={1} style={{ marginLeft: 'auto', ...tiny, color: 'var(--fg-2)' }}><Kbd>{switchKey}</Kbd></Row>
        </Row>
        <MiniTabs items={[<><Icon icon={Table2} size="sm" /> orders</>, 'console 1']} />
        <div style={{ ...panel, overflow: 'hidden' }}>
          <MiniGrid head={['id', 'status', 'total']} rows={rows.map((r) => r.map((v) => ({ v })))} />
        </div>
      </Stack>
    </div>
  );
}

interface GridCell { v: string; edit?: 'modified' | 'added' | 'deleted' }

/** A results grid: header row, gutter numbers, cells tinted the way ResultGrid tints edits. */
function MiniGrid({ head, rows }: { head: string[]; rows: GridCell[][] }) {
  const cellBg = (e?: GridCell['edit']) => (e === 'modified' ? 'var(--info-bg)' : e === 'added' ? 'var(--diff-add)' : 'transparent');
  const cols = `${scaledPx(22)} repeat(${head.length}, 1fr)`;
  const cell = { padding: '0 var(--s-1-5)', minHeight: scaledPx(19), display: 'flex', alignItems: 'center', borderLeft: '1px solid var(--line-2)' } as const;
  return (
    <div style={{ display: 'grid', gridTemplateColumns: cols, ...mono, ...tiny }}>
      <span style={{ ...cell, borderLeft: 0, background: 'var(--bg-2)' }} />
      {head.map((h) => <span key={h} style={{ ...cell, background: 'var(--bg-2)', color: 'var(--fg-0)', fontWeight: 500 }}>{h}</span>)}
      {rows.map((r, i) => (
        <Row key={i} as="span" style={{ display: 'contents' }}>
          <span style={{ ...cell, borderLeft: 0, borderTop: '1px solid var(--line-2)', justifyContent: 'flex-end', color: 'var(--fg-3)' }}>{r[0]?.edit === 'added' ? '+' : i + 1}</span>
          {r.map((c, j) => (
            <span
              key={j}
              style={{
                ...cell, borderTop: '1px solid var(--line-2)', background: cellBg(c.edit),
                color: c.edit === 'deleted' ? 'var(--fg-3)' : 'var(--fg-1)', textDecoration: c.edit === 'deleted' ? 'line-through' : undefined,
              }}
            >
              {c.v}
            </span>
          ))}
        </Row>
      ))}
    </div>
  );
}

/** One line of sketch SQL, coloured like the editor: keywords, strings, numbers, punctuation. */
const SQL_KEYWORDS = new Set(['SELECT', 'FROM', 'WHERE', 'UPDATE', 'SET', 'DELETE', 'DELIMITER', 'CREATE', 'PROCEDURE', 'IN', 'INT', 'BEGIN', 'END']);
function sql(line: string): ReactNode[] {
  return (line.match(/'[^']*'|\d+(?:\.\d+)?|[A-Za-z_]+|[,;()=<>/-]+|\s+|./g) ?? []).map((t, i) => {
    if (SQL_KEYWORDS.has(t)) return <Tok key={i} kind="kw">{t}</Tok>;
    if (t.startsWith("'")) return <Tok key={i} kind="str">{t}</Tok>;
    if (/^\d/.test(t)) return <Tok key={i} kind="num">{t}</Tok>;
    if (/^[,;()=<>/-]+$/.test(t)) return <Tok key={i} kind="pn">{t}</Tok>;
    if (/^\s+$/.test(t)) return t.replace(/ /g, '\u00a0');
    return t;
  });
}

/** A console line; `stmt` tints it as the statement ⌘↵ would run, gutter bar included. */
function SqlLine({ n, stmt, children }: { n: number; stmt?: boolean; children?: ReactNode }) {
  return (
    <div style={{ background: stmt ? 'var(--accent-bg)' : 'transparent', boxShadow: stmt ? 'inset 2px 0 0 var(--accent)' : undefined }}>
      <CodeLine n={n}>{children ?? '\u00a0'}</CodeLine>
    </div>
  );
}

function ConsolePicture() {
  return (
    <div style={{ ...frame, flexDirection: 'column', padding: 0, gap: 0, overflow: 'hidden' }}>
      <Row gap={2} style={{ padding: 'var(--s-1-5) var(--s-3)', borderBottom: '1px solid var(--line-2)', ...tiny, color: 'var(--fg-2)' }}>
        <Icon icon={Play} size="sm" color="var(--accent)" />
        <Text size="caption" tone="default">Run statement</Text>
        <Kbd>⌘↵</Kbd>
        <Text size="caption" tone="faint" style={{ marginLeft: 'auto' }}>orders-test · shop</Text>
      </Row>
      <Stack gap={0.5} style={{ padding: 'var(--s-2) var(--s-1)', background: 'var(--bg-0)' }}>
        <SqlLine n={1}>{sql('SELECT id, status, total FROM orders')}</SqlLine>
        <SqlLine n={2}>{sql("  WHERE status = 'refunded';")}</SqlLine>
        <SqlLine n={3} />
        <SqlLine n={4} stmt>{sql("UPDATE orders SET status = 'sent'")}</SqlLine>
        <SqlLine n={5} stmt>{sql('  WHERE id = 1043;')}</SqlLine>
        <SqlLine n={6} />
        <SqlLine n={7}>{sql('DELIMITER //')}</SqlLine>
        <SqlLine n={8}>{sql('CREATE PROCEDURE refund(IN oid INT) BEGIN … END //')}</SqlLine>
      </Stack>
      <Row gap={2} style={{ padding: 'var(--s-1-5) var(--s-3)', borderTop: '1px solid var(--line-2)', ...tiny, color: 'var(--fg-2)' }}>
        <span style={{ color: 'var(--ok)' }}>✓</span>
        <span>1 row changed · 12 ms</span>
      </Row>
    </div>
  );
}

function GridPicture() {
  return (
    <div style={{ ...frame, flexDirection: 'column' }}>
      <div style={{ ...panel, overflow: 'hidden' }}>
        <MiniGrid
          head={['id', 'status', 'total']}
          rows={[
            [{ v: '1042' }, { v: 'paid' }, { v: '84.00' }],
            [{ v: '1043' }, { v: 'sent', edit: 'modified' }, { v: '19.90' }],
            [{ v: '1044', edit: 'deleted' }, { v: 'paid', edit: 'deleted' }, { v: '240.00', edit: 'deleted' }],
            [{ v: '1046', edit: 'added' }, { v: 'paid', edit: 'added' }, { v: '33.00', edit: 'added' }],
          ]}
        />
      </div>
      <Row gap={2} style={{ marginTop: 'auto' }}>
        <Text size="caption" tone="muted">3 changes</Text>
        <span style={{ flex: 1 }} />
        <Button variant="ghost" size="sm"><Icon icon={Download} size="sm" /> Export…</Button>
        <Button variant="outline" size="sm">Preview SQL</Button>
        <Button variant="outline" size="sm">Revert</Button>
        <Button variant="primary" size="sm">Submit</Button>
      </Row>
    </div>
  );
}

function TransactionPicture() {
  return (
    <div style={{ ...frame, flexDirection: 'column' }}>
      <Row gap={2} style={{ ...tiny }}>
        <Row as="span" gap={0.5} style={{ padding: 'var(--s-0-5)', background: 'var(--bg-3)', borderRadius: 'var(--r-2)' }}>
          <span style={{ padding: '0 var(--s-2)', color: 'var(--fg-2)', lineHeight: 1.8 }}>Auto</span>
          <span style={{ padding: '0 var(--s-2)', color: 'var(--fg-0)', background: 'var(--bg-0)', borderRadius: 'var(--r-1)', lineHeight: 1.8 }}>Manual</span>
        </Row>
        <span style={{
          padding: '0 var(--s-2)', borderRadius: 'var(--r-2)', lineHeight: 1.8,
          color: 'var(--warn)', border: '1px solid var(--warn)',
        }}
        >
          Transaction open · 2 min
        </span>
        <span style={{ flex: 1 }} />
        <Button variant="outline" size="sm">Roll back</Button>
        <Button variant="primary" size="sm">Commit</Button>
      </Row>
      <Stack gap={0.5} style={{ ...panel, padding: 'var(--s-2) var(--s-1)' }}>
        <CodeLine n={1}>{sql("DELETE FROM carts WHERE updated_at < '2026-01-01';")}</CodeLine>
        <CodeLine n={2}>{sql("UPDATE stock SET qty = qty - 1 WHERE sku = 'A-7';")}</CodeLine>
      </Stack>
      <Stack gap={1.5} style={{ alignSelf: 'center', width: scaledPx(300), marginTop: 'auto', ...panel, padding: 'var(--s-2) var(--s-3)', boxShadow: 'var(--shadow-pop)' }}>
        <Text size="small" weight={600} style={{ color: 'var(--fg-0)' }}>Commit on orders-prod?</Text>
        <Text size="caption" tone="muted">2 statements in this transaction will be saved.</Text>
        <Row gap={2} justify="end">
          <Button variant="outline" size="sm">Cancel</Button>
          <Button variant="danger" size="sm">Commit</Button>
        </Row>
      </Stack>
    </div>
  );
}

/** A message in the sketched Claude conversation. */
function Said({ who, children }: { who: 'you' | 'claude'; children: ReactNode }) {
  const you = who === 'you';
  return (
    <div style={{
      alignSelf: you ? 'flex-end' : 'flex-start', maxWidth: '88%', padding: 'var(--s-1-5) var(--s-2)', borderRadius: 'var(--r-2)', ...tiny,
      background: you ? 'var(--bg-3)' : 'transparent', color: 'var(--fg-1)',
    }}
    >
      {children}
    </div>
  );
}

function ToolChip({ name, target }: { name: string; target: string }) {
  return (
    <Row as="span" gap={1} style={{ alignSelf: 'flex-start', padding: '0 var(--s-1-5)', border: '1px solid var(--line-2)', borderRadius: 'var(--r-1)', ...mono, ...tiny, color: 'var(--fg-2)' }}>
      <Icon icon={Plug} size="sm" color="var(--accent)" />
      <span style={{ color: 'var(--fg-0)' }}>argus · {name}</span>
      <span>{target}</span>
    </Row>
  );
}

function McpPicture() {
  return (
    <div style={{ ...frame, minHeight: scaledPx(200) }}>
      <Stack grow gap={1.5} style={{ minWidth: 0 }}>
        <Row gap={1.5} style={{ ...tiny, color: 'var(--fg-2)' }}><AgentGlyph agent="claude" size={12} /> my-app</Row>
        <Said who="you">How many orders were refunded this week?</Said>
        <ToolChip name="db_query" target="orders-test" />
        <Said who="claude">14 orders, 1,204.50 in total. Most came from one customer.</Said>
        <Said who="you">Start a session to fix the failing refund test.</Said>
        <ToolChip name="start_session" target="api" />
      </Stack>
      <Stack gap={1.5} style={{ width: scaledPx(196), flexShrink: 0, alignSelf: 'flex-end', ...panel, padding: 'var(--s-2) var(--s-3)', boxShadow: 'var(--shadow-pop)', ...tiny }}>
        <Text size="caption" weight={600} style={{ color: 'var(--fg-0)' }}>Start a session?</Text>
        <Text size="caption" tone="muted">my-app asks to start Claude in ~/dev/api: “Fix the failing refund test”.</Text>
        <Row gap={2} justify="end">
          <Button variant="outline" size="sm">Deny</Button>
          <Button variant="primary" size="sm">Start</Button>
        </Row>
      </Stack>
    </div>
  );
}
