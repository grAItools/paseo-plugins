/**
 * Orders the frame's first hello, React attaching the HtmlFrame handle, and the document's load
 * callback. Any can happen first. `claimReady` grants exactly one ready message after all three.
 */
export class ViewerHandshake {
  private hello = false;
  private attached = false;
  private loaded = false;
  private sent = false;
  private epochValue = 0;

  /** A hello after ready means the frame reloaded its document (a native WebView can): answer it again. */
  noteHello(): void {
    this.hello = true;
    this.sent = false;
    this.epochValue += 1;
  }

  get epoch(): number {
    return this.epochValue;
  }

  /** Only the document that created a request may consume its response or error. */
  ownsResponse(epoch: number): boolean {
    return epoch === this.epochValue;
  }

  setAttached(attached: boolean): void {
    this.attached = attached;
  }

  noteLoaded(): void {
    this.loaded = true;
  }

  claimReady(): boolean {
    if (!this.hello || !this.attached || !this.loaded || this.sent) return false;
    this.sent = true;
    return true;
  }

  /** True after the current document has received its ready/theme message. */
  get ready(): boolean {
    return this.sent;
  }

  /** A newly loaded document needs its own hello and one ready answer. */
  reset(): void {
    this.hello = false;
    this.attached = false;
    this.loaded = false;
    this.sent = false;
  }
}
