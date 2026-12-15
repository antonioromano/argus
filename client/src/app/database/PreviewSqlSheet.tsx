import { Copy } from 'lucide-react';
import { Sheet } from '../../components/primitives/Sheet.js';
import { Button } from '../../components/primitives/Button.js';
import { InlineErrorState, LoadingState } from '../../components/primitives/States.js';
import { pushToast } from '../../components/primitives/Toast.js';
import { toastError } from '../../errors/toastError.js';
import { HighlightedCode } from '../../syntax/HighlightedCode.js';
import { EditRefusedError } from './useGridEdits.js';

/*
 * Databases beta (Plan 4): Preview SQL… shows the statements a Submit would run, as the server
 * built them (a dry run, rendered with mysql2's own escaping). Read-only and copyable; it is
 * never executed from here. Its Submit is the same Submit as the bar's, so a prod source still
 * asks first.
 */

/** The statements as one script: each ends with `;`, a blank line between them. */
const previewScript = (statements: readonly string[]) => statements.map((s) => `${s};`).join('\n\n');

export function PreviewSqlSheet({ isOpen, statements, loading, error, onClose, onSubmit }: {
  isOpen: boolean;
  statements: string[] | null;
  loading: boolean;
  /** The dry run failed: shown inline, Submit off. */
  error: unknown;
  onClose(): void;
  onSubmit(): void;
}) {
  const script = statements ? previewScript(statements) : '';
  const ready = !loading && !error && statements !== null;
  const copy = () => {
    const clip = navigator.clipboard;
    if (!clip) { toastError(new Error('The clipboard isn’t available.'), 'Couldn’t copy'); return; }
    clip.writeText(script).then(
      () => pushToast('Copied the SQL', 'ok'),
      (err: unknown) => { toastError(err, 'Couldn’t copy'); },
    );
  };
  return (
    <Sheet
      isOpen={isOpen}
      eyebrow="Databases"
      title="Preview SQL"
      width={640}
      onClose={onClose}
      footer={(
        <>
          <Button variant="ghost" onClick={onClose}>Close</Button>
          <Button variant="outline" icon={Copy} disabled={!ready} onClick={copy}>Copy</Button>
          <Button variant="primary" disabled={!ready} onClick={onSubmit}>Submit</Button>
        </>
      )}
    >
      {loading && <LoadingState label="Building the SQL" />}
      {!loading && error != null && <InlineErrorState
          error={error}
          fallbackTitle="Couldn’t build the SQL"
          // A refusal before anything was sent is its own explanation (a conflict, the size limit).
          cause={error instanceof EditRefusedError ? error.message : undefined}
        />}
      {ready && (
        <pre className="argus-db-preview-sql argus-scroll" data-testid="db-preview-sql">
          <HighlightedCode code={script} language="sql" />
        </pre>
      )}
    </Sheet>
  );
}
