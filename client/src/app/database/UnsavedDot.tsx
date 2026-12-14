/**
 * Databases beta: the unsaved-changes dot after a tab's title (tab strip and sidebar). The slot
 * is always laid out, empty when nothing is pending, so a tab never changes size.
 */
export function UnsavedDot({ pending }: { pending: boolean }) {
  return pending
    ? <span className="argus-db-tab-dot" data-pending="" role="img" aria-label="Unsaved changes" />
    : <span className="argus-db-tab-dot" aria-hidden="true" />;
}
