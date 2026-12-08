import type { ThreadNotice, WatchRequest } from './thread-watch.mjs';

// Follows the terminal of an agent that accepted a message, for ADEs whose
// agents are terminal programs with no turn status (Orca). It reads only the
// current screen through the ADE's CLI and never sends, retries or cancels.
// An agent at work redraws its screen (a spinner, an elapsed time); one that
// has answered and waits for input keeps it still. So: a screen that changed
// after the send and then stays the same for quietMs is reported as finished,
// with its last lines. It is a heuristic: a still screen can also be an agent
// waiting on a long call, which the voice can check by reading again.
export interface Screen { lines: string[]; status?: string }
type Reader = (handle: string) => Promise<Screen>;
type Deliver = (notice: ThreadNotice) => boolean;
interface Watch {
  threadId: string; project: string; conversationId?: string;
  addedAt: number; polledAt: number; spokenAt: number; failures: number;
  digest?: string; changedAt?: number; readAt?: number; final?: ThreadNotice;
}
// The end of the screen fits a notice: the latest answer is at the bottom.
const LAST_LINES = 40, MAX_BYTES = 1800;
function tail(lines: string[]) {
  const kept = lines.slice(-LAST_LINES);
  let text = kept.join('\n');
  while (Buffer.byteLength(text) > MAX_BYTES && kept.length > 1) { kept.shift(); text = kept.join('\n'); }
  return Buffer.byteLength(text) > MAX_BYTES ? text.slice(-MAX_BYTES) : text;
}

export interface ScreenWatchOptions {
  read: Reader; deliver: Deliver; now?: () => number;
  pollMs?: number; idlePollMs?: number; quietMs?: number; heartbeatMs?: number; maxQueuedMs?: number; maxAgeMs?: number; maxWatches?: number;
}
export class ScreenWatch {
  read: Reader; deliver: Deliver; now: () => number; watches = new Map<string, Watch>(); ticking: Promise<void> | null = null;
  pollMs: number; idlePollMs: number; quietMs: number; heartbeatMs: number; maxQueuedMs: number; maxAgeMs: number; maxWatches: number;
  constructor({ read, deliver, now = Date.now, pollMs = 3000, idlePollMs = 20_000, quietMs = 9000, heartbeatMs = 120_000,
    maxQueuedMs = 3 * 60_000, maxAgeMs = 3 * 3600_000, maxWatches = 6 }: ScreenWatchOptions) {
    this.read = read; this.deliver = deliver; this.now = now; this.pollMs = pollMs; this.idlePollMs = idlePollMs; this.quietMs = quietMs;
    this.heartbeatMs = heartbeatMs; this.maxQueuedMs = maxQueuedMs; this.maxAgeMs = maxAgeMs; this.maxWatches = maxWatches;
  }
  // The screen right after the send is the baseline; only a later change counts.
  add(request: WatchRequest) {
    if (typeof request.threadId !== 'string' || !request.threadId) return;
    const now = this.now();
    this.watches.delete(request.threadId);
    this.watches.set(request.threadId, { threadId: request.threadId, project: request.project, conversationId: request.conversationId,
      addedAt: now, polledAt: -Infinity, spokenAt: now, failures: 0 });
    while (this.watches.size > this.maxWatches) this.watches.delete(this.watches.keys().next().value!);
  }
  markRead(handle: string) { const watch = this.watches.get(handle); if (watch) watch.readAt = this.now(); }
  retain(conversationId: string) { for (const [id, watch] of this.watches) if (watch.conversationId && watch.conversationId !== conversationId) this.watches.delete(id); }
  tick(active: boolean) {
    this.ticking ||= this.poll(active).finally(() => { this.ticking = null; });
    return this.ticking;
  }
  async poll(active: boolean) {
    for (const watch of [...this.watches.values()]) {
      const now = this.now();
      if (now - watch.addedAt > this.maxAgeMs) { this.watches.delete(watch.threadId); continue; }
      if (watch.final) { if (this.deliver(watch.final)) this.watches.delete(watch.threadId); continue; }
      if (now - watch.polledAt < (active ? this.pollMs : this.idlePollMs)) continue;
      watch.polledAt = now;
      let screen: Screen;
      try { screen = await this.read(watch.threadId); watch.failures = 0; }
      catch { if (++watch.failures >= 5) this.watches.delete(watch.threadId); continue; }
      if (this.watches.get(watch.threadId) !== watch) continue; // Replaced meanwhile.
      this.observe(watch, screen, active);
    }
  }
  observe(watch: Watch, screen: Screen, active: boolean) {
    const now = this.now(), digest = screen.lines.join('\n');
    const base = { threadId: watch.threadId, title: '', project: watch.project, conversationId: watch.conversationId, screen: true };
    if (screen.status === 'exited') {
      watch.final = { ...base, kind: 'stopped', text: tail(screen.lines) };
    } else if (watch.digest === undefined) { watch.digest = digest; return; }
    else if (digest !== watch.digest) { watch.digest = digest; watch.changedAt = now; }
    if (!watch.final) {
      if (watch.changedAt === undefined) { if (now - watch.addedAt > this.maxQueuedMs) this.watches.delete(watch.threadId); return; }
      if (now - watch.changedAt < this.quietMs) {
        if (active && now - watch.spokenAt >= this.heartbeatMs && this.deliver({ ...base, kind: 'working', minutes: Math.max(1, Math.round((now - watch.addedAt) / 60_000)) })) watch.spokenAt = now;
        return;
      }
      watch.final = { ...base, kind: 'finished', text: tail(screen.lines), quiet: watch.readAt !== undefined && watch.readAt >= watch.changedAt };
    }
    if (this.deliver(watch.final)) this.watches.delete(watch.threadId);
  }
}
