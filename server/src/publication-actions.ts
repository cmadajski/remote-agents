// Host-only adapter shared by the dedicated batch worker and the test-only
// scripted coding harness. Neither project nor workspace profile comes from HTTP.
import type { ProjectRegistry } from './projects.ts';
import type { PublicationScope } from './publication.ts';
import type { Task } from './publication-demo.ts';

export function perform(registry: ProjectRegistry, project: string, profile: PublicationScope['profile'],
    task: Exclude<Task, { kind: 'turn' }>) {
  const { agentId, runId } = task;
  const scope = { profile, runId };
  const binding = { synthetic: true, runId };
  switch (task.kind) {
    case 'status': return { ...binding, ...registry.publicationDetails(project, agentId, scope, task.failed) };
    case 'preview': {
      const { profile: verified, ...view } = registry.reviewPublication(project, agentId, task.proposal, scope);
      if (verified !== profile) throw new Error('Wrong fixture profile.');
      return { ...binding, ...view };
    }
    case 'confirm': return { ...binding, ...registry.confirmPublication(project, agentId, task.key,
      task.confirmation, { ...scope, lookupOnly: task.lookupOnly }) };
  }
}

export function bounded(value: object) {
  if (Buffer.byteLength(JSON.stringify(value)) > 512 * 1024) throw new Error('Fixture response too large.');
  return value;
}

export function failureCode(error: unknown) {
  const reason = error instanceof Error ? error.message : '';
  if (reason === 'Stale publication review.') return 'stale_publication';
  if (reason === 'No confirmed publication receipt.') return 'unconfirmed';
  if (reason === 'Invalid or sensitive commit message.' || reason === 'Invalid publication action.') return 'invalid';
  if (/^(No changes|No outgoing|Too many outgoing|Uncommitted|Sensitive or|Incomplete or excluded|Publication requires)/.test(reason)) {
    return 'publication_blocked';
  }
  return 'inspection_required';
}
