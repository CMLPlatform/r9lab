import { MutationCache, onlineManager } from '@tanstack/react-query';

type ViewerCheck = {
  check: () => Promise<boolean>;
  pending?: Promise<boolean>;
};

/** Keep queued writes paused until the session can be confirmed. */
export class SessionMutationCache extends MutationCache {
  private viewerCheck?: ViewerCheck;

  registerViewerCheck(check: () => Promise<boolean>): () => void {
    const registration = { check };
    this.viewerCheck = registration;
    return () => {
      if (this.viewerCheck === registration) this.viewerCheck = undefined;
    };
  }

  private async confirmViewer() {
    const registration = this.viewerCheck;
    if (!registration || !onlineManager.isOnline()) return false;
    // Focus, reconnect and a finishing write can all try to resume at once.
    registration.pending ??= registration.check().finally(() => {
      registration.pending = undefined;
    });
    return (await registration.pending) && this.viewerCheck === registration;
  }

  override async resumePausedMutations(): Promise<unknown> {
    if (this.getAll().some((mutation) => mutation.state.isPaused) && (await this.confirmViewer())) {
      return super.resumePausedMutations();
    }
  }

  override async runNext(mutation: Parameters<MutationCache['runNext']>[0]): Promise<unknown> {
    const scope = mutation.options.scope;
    const queued =
      scope &&
      this.getAll().some(
        (next) => next !== mutation && next.options.scope?.id === scope.id && next.state.isPaused,
      );
    if (queued && (await this.confirmViewer())) {
      // The next mutation's own observer handles its error. The completed one is not awaiting it.
      return super.runNext(mutation).catch(() => undefined);
    }
  }
}
