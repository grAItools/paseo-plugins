/** One page reload per failure burst; successful bridged requests rearm a later burst. */
export class ViewerRecovery {
  private used = false;

  private readonly reload: () => void;

  constructor(reload: () => void) {
    this.reload = reload;
  }

  recover(): boolean {
    if (this.used) return false;
    this.used = true;
    this.reload();
    return true;
  }

  requestSucceeded(): void {
    this.used = false;
  }

  pageLoadFailed(): void {
    this.used = true;
  }

  /** Initial targeting and the user's explicit Retry are not burst reloads. */
  reset(): void {
    this.used = false;
  }
}
