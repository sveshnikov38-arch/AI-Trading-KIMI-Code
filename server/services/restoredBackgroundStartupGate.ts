export type BackgroundStartupTask = () => void | Promise<void>;

/**
 * Allows background/trading loops to start only after durable state restoration
 * has fulfilled. A rejected restore is propagated and never invokes the task.
 * Concurrent callers cannot start the same background suite twice.
 */
export class RestoredBackgroundStartupGate {
  private started = false;

  public hasStarted(): boolean {
    return this.started;
  }

  public async startAfterRestore(
    restore: Promise<void>,
    startBackground: BackgroundStartupTask
  ): Promise<boolean> {
    await restore;
    if (this.started) return false;
    this.started = true;
    await startBackground();
    return true;
  }
}
