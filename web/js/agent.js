import { api, ApiError } from './api.js';

const MODE_KEY = 'allchat.agentMode';

function loadMode() {
  const value = localStorage.getItem(MODE_KEY);
  return ['all', 'mine', 'off'].includes(value) ? value : 'all';
}

/**
 * Browser-side agent runtime.
 *
 * It receives `agent:job` events for participants whose agents should answer,
 * calls the relay's proxy, and hands the resulting text back to the app to post.
 * Jobs are serialised per user; duplicate tabs are rejected by the server claim.
 */
export class AgentRuntime {
  constructor({ getMe, onResult, onError, onStateChange }) {
    this.getMe = getMe;
    this.onResult = onResult;
    this.onError = onError;
    this.onStateChange = onStateChange;
    this.mode = loadMode();
    this.busy = new Map();
    this.queues = new Map();
    this.seen = new Set();
    this.stopped = false;
  }

  get modeLabel() {
    return this.mode === 'all' ? 'all' : this.mode === 'mine' ? 'mine' : 'off';
  }

  setMode(mode) {
    if (!['all', 'mine', 'off'].includes(mode)) return;
    this.mode = mode;
    localStorage.setItem(MODE_KEY, mode);
    this.onStateChange?.();
  }

  handleJob(job) {
    if (!job?.jobId || this.seen.has(job.jobId)) return false;
    this.seen.add(job.jobId);
    if (this.seen.size > 400) this.seen = new Set([...this.seen].slice(-200));
    if (this.mode === 'off') return false;
    if (this.mode === 'mine' && this.getMe()?.id !== job.userId) return false;
    this.enqueue(job);
    return true;
  }

  enqueue(job) {
    const list = this.queues.get(job.userId) || [];
    list.push(job);
    this.queues.set(job.userId, list);
    this.pump(job.userId);
  }

  pump(userId) {
    if (this.busy.has(userId)) return;
    const list = this.queues.get(userId) || [];
    const job = list.shift();
    if (!job) return;
    void this.execute(job);
  }

  async execute(job) {
    this.busy.set(job.userId, job);
    this.onStateChange?.();
    try {
      const result = await api('/api/agent/invoke', {
        method: 'POST',
        body: {
          jobId: job.jobId,
          userId: job.userId,
          roomId: job.roomId,
          messageId: job.messageId,
        },
      });
      this.onResult?.({ job, result });
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        // Another tab claimed this turn; silently stand down.
      } else {
        this.onError?.(error, job);
      }
    } finally {
      this.busy.delete(job.userId);
      this.onStateChange?.();
      this.pump(job.userId);
    }
  }

  /** Manually run an agent for a message (hover action), bypassing trigger policy. */
  async runManual({ userId, roomId, messageId }) {
    if (this.busy.has(userId)) {
      throw new Error('That agent is already working.');
    }
    const job = {
      jobId: null,
      userId,
      roomId,
      messageId,
      reason: 'manual',
      manual: true,
    };
    this.busy.set(userId, job);
    this.onStateChange?.();
    try {
      const result = await api('/api/agent/invoke', {
        method: 'POST',
        body: { userId, roomId, messageId },
      });
      this.onResult?.({ job, result });
      return result;
    } finally {
      this.busy.delete(userId);
      this.onStateChange?.();
    }
  }

  isBusy(userId) {
    return this.busy.has(userId);
  }
}
