import { Duplex } from 'stream';

/**
 * A Duplex usable right away over one that `open` makes later (mysql2 wants its `stream`
 * synchronously; an SSH channel opens asynchronously).
 *
 * - Writes made before `open` settles wait, and reach the inner stream in order.
 * - Data and end flow both ways.
 * - A rejected `open`, or an error on the inner stream, destroys this one with that error.
 * - Destroying this stream destroys the inner one, including one that `open` delivers later.
 */
export function lazyStream(open: () => Promise<Duplex>): Duplex {
  let inner: Duplex | null = null;
  let sawEnd = false;

  // A synchronous throw from `open` counts as a rejection.
  const opened: Promise<Duplex | null> = new Promise<Duplex>((resolve) => resolve(open())).then(
    (s) => {
      if (outer.destroyed) {
        s.destroy();
        return null;
      }
      inner = s;
      s.on('data', (chunk) => {
        if (!outer.push(chunk)) s.pause();
      });
      s.on('end', () => {
        sawEnd = true;
        outer.push(null);
      });
      s.on('error', (err) => outer.destroy(err));
      // A channel closed without an end (the bastion went away) must not leave the reader waiting.
      s.on('close', () => {
        if (!sawEnd && !outer.destroyed) outer.destroy();
      });
      return s;
    },
    (err: unknown) => {
      outer.destroy(err instanceof Error ? err : new Error(String(err)));
      return null;
    },
  );

  const outer: Duplex = new Duplex({
    write(chunk, encoding, cb) {
      // Writable hands over one chunk at a time, so order holds while open is pending.
      void opened.then((s) => {
        if (s && !s.destroyed) s.write(chunk, encoding, cb);
        else if (s) cb(new Error('The stream was closed.'));
      });
    },
    final(cb) {
      void opened.then((s) => {
        if (s && !s.destroyed) s.end(() => cb());
        else if (s) cb();
      });
    },
    read() {
      if (inner?.isPaused()) inner.resume();
    },
    destroy(err, cb) {
      if (inner && !inner.destroyed) inner.destroy();
      cb(err);
    },
  });

  return outer;
}
