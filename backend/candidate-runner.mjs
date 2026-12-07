import { createCandidate, checkpointCandidate, discardCandidate, pinCandidateCheckpoint, releaseCandidateCheckpoint } from './candidate.mjs';

/**
 * Trusted local, single-process orchestration, NOT an authorization boundary or
 * sandbox. executor is a cooperative test/local callback, never a command/model.
 * Only one runner owns active work in a process. SQLite claims prevent duplicate
 * dispatch, but live capabilities and cancellation cannot cross runner instances.
 * Restarted records are history only: no recovery, reconstruction or auto retry.
 */
export class CandidateRunner {
  constructor({ store, executor }) {
    if (typeof executor !== 'function') throw new TypeError('executor must be a function');
    this.store = store;
    this.executor = executor;
    this.live = new Map();
  }

  createTask(input) { return this.store.createTask(input); }
  getTask(input) { return this.store.getTask(input); }

  dispatch(input) {
    const task = this.getTask(input);
    if (!task) return Promise.reject(new Error('Unknown task'));
    const existing = this.live.get(task.id);
    if (existing) return existing.done;
    if (!this.store.transitionTask({ ...input, from: 'queued', to: 'running' })) {
      return Promise.resolve({ task: this.getTask(input), candidateAvailable: false });
    }
    const entry = { controller: new AbortController(), candidate: null };
    this.live.set(task.id, entry);
    entry.done = this.run(input, entry);
    return entry.done;
  }

  async run(input, entry) {
    let pin;
    let completed = false;
    try {
      entry.candidate = await createCandidate(input.project);
      if (!entry.controller.signal.aborted) {
        await this.executor({
          candidate: entry.candidate, signal: entry.controller.signal,
          task: this.getTask(input),
        });
      }
      if (!entry.controller.signal.aborted) {
        const preview = await checkpointCandidate(entry.candidate);
        pin = await pinCandidateCheckpoint(entry.candidate, input.id, preview.commit);
        if (!entry.controller.signal.aborted &&
            this.store.completeTask({ ...input, checkpoint: preview })) {
          completed = true;
          return { task: this.getTask(input), candidateAvailable: true, preview };
        }
      }
    } catch (error) {
      const errors = [error];
      if (pin && !completed) {
        try { await releaseCandidateCheckpoint(pin, input.id, pin.commit); }
        catch (releaseError) { errors.push(releaseError); }
      }
      try { this.store.transitionTask({ ...input, from: 'running', to: 'failed' }); }
      catch (storeError) { errors.push(storeError); }
      try { await this.cleanup(input, entry); }
      catch (cleanupError) { errors.push(cleanupError); }
      if (errors.length > 1) throw new AggregateError(errors, 'Execution and candidate cleanup failed');
      throw error;
    }
    const errors = [];
    if (pin) {
      try { await releaseCandidateCheckpoint(pin, input.id, pin.commit); }
      catch (error) { errors.push(error); }
    }
    try { await this.cleanup(input, entry); }
    catch (error) { errors.push(error); }
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, 'Pin rollback and candidate cleanup failed');
    return { task: this.getTask(input), candidateAvailable: false };
  }

  async cleanup(input, entry) {
    if (entry.candidate) await discardCandidate(entry.candidate);
    this.live.delete(input.id);
  }

  async cancel(input) {
    const task = this.getTask(input);
    if (!task) throw new Error('Unknown task');
    const entry = this.live.get(task.id);
    if (task.status === 'running' && !entry) {
      throw new Error('Running task is not owned by this runner; recovery is not supported');
    }
    if (task.status === 'queued' || task.status === 'running') {
      if (this.store.transitionTask({ ...input, from: task.status, to: 'cancelled' })) {
        entry?.controller.abort();
      }
    }
    if (entry) await entry.done;
    return this.getTask(input);
  }

  async preview(input) {
    // Durable history only: neither reconstructs nor claims a live worktree.
    const preview = this.store.getPreview(input);
    if (!preview) throw new Error('No completed checkpoint');
    return preview;
  }

  async discard(input) {
    const entry = this.live.get(this.getTask(input)?.id);
    if (!entry) throw new Error('No live candidate');
    // Wait for cooperative execution before touching its worktree.
    await entry.done.catch(() => {});
    if (this.live.get(input.id) === entry) await this.cleanup(input, entry);
  }
}
