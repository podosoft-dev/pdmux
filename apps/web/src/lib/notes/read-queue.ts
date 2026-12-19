/**
 * One read at a time, in the order asked. A list is read in pages, and a page read while the list is
 * being read again from the top would be put on the wrong list; here the second waits for the first.
 */
export class ReadQueue {
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;
  private refreshWaits = false;

  /** `read` catches its own failures: the next one runs whatever became of it. */
  add(read: () => Promise<void>): Promise<void> {
    const run = this.pending > 0 ? this.tail.then(read) : read();
    this.pending += 1;
    this.tail = run.finally(() => {
      this.pending -= 1;
    });
    return this.tail;
  }

  /** A refresh asked for while another still waits is that one: it has not read anything yet. */
  refresh(read: () => Promise<void>): Promise<void> {
    if (this.refreshWaits) return this.tail;
    this.refreshWaits = true;
    return this.add(() => {
      this.refreshWaits = false;
      return read();
    });
  }
}
