/**
 * @pdmux/core — framework-free logic for a host/terminal dashboard.
 *
 * WHY IT IS ITS OWN PACKAGE: every rule here (which cells are visible, when a value
 * is red, which lane a commit gets) has to behave identically in the web app, in a
 * server-side render and in a unit test. Keeping it away from any framework is what
 * makes that possible — nothing in this package touches the DOM, the network or a
 * global, and every function is pure and total: junk input yields a sane value
 * instead of throwing inside somebody's render loop.
 */
export const CORE_VERSION = '0.1.0';

export * from './time.js';
export * from './cards.js';
export * from './terminal-grid.js';
export * from './layout-sync.js';
export * from './layout-rebase.js';
export * from './layout-saves.js';
export * from './run-tags.js';
export * from './session-activity.js';
export * from './log-path.js';
export * from './background-work.js';
export * from './terminal-history.js';
export * from './viewport.js';
export * from './metrics.js';
export * from './usage.js';
export * from './ai-programs.js';
export * from './ai-cli-installs.js';
export * from './hook-state.js';
export * from './hook-fallback.js';
export * from './ai-accounts.js';
export * from './services.js';
export * from './commit-files.js';
export * from './git-diff-paths.js';
export * from './listeners.js';
export * from './commit-graph.js';
export * from './terminal-keys.js';
export * from './terminal-paste.js';
export * from './terminal-use.js';
export * from './field-input.js';
export * from './file-kind.js';
export * from './host-path.js';
export * from './path-candidates.js';
export * from './file-icon.js';
export * from './file-format.js';
export * from './fs-sort.js';
export * from './fs-columns.js';
export * from './terminal-preferences.js';
export * from './workflow-template.js';
export * from './workflow-empty-inputs.js';
export * from './workflow-host-choice.js';
export * from './workflow-person-text.js';
export * from './workflow-step-output.js';
export * from './judge-votes.js';
export * from './workflow-inputs.js';
export * from './workflow-trace.js';
export * from './workflow-node-run.js';
export * from './trace-bounds.js';
export * from './workflow-task.js';
export * from './workflow-questions.js';
export * from './workflow-exec.js';
export * from './workflow-exec-pending.js';
export * from './session-check.js';
export * from './session-picture.js';
export * from './picture-paste.js';
export * from './workflow-concurrency.js';
export * from './workflow-pause-on.js';
export * from './workflow-definition.js';
export { workflowBlockStepId, EXPANDED_WORKFLOW_LIMITS, type WorkflowBlock } from './workflow-blocks.js';
export * from './approval-facts.js';
export * from './workflow-layout.js';
export * from './workflow-layout-kept.js';
export * from './workflow-language.js';
export * from './host-credentials.js';
export * from './http-connections.js';
export * from './secret-requests.js';
export * from './issue-tracker.js';
export { findOnlyLooks } from './issue-find.js';
export { scheduleFills } from './schedule-fill.js';
export * from './issue-projects.js';
export * from './issue-state.js';
export * from './issue-stages.js';
export * from './workflow-match.js';
export * from './workflow-runtime.js';
export * from './workflow-run-edit.js';
export * from './workflow-skip.js';
export * from './workflow-continue.js';
export * from './notify-events.js';
export * from './personal-notices.js';
export * from './workflow-schedule.js';
export * from './workflow-programs.js';
export * from './workflow-ais.js';
export * from './skip-approvals.js';
export * from './work-claims.js';
export * from './session-notes.js';
export * from './note-line.js';
export * from './unsafe-text.js';
export * from './ai-conversation.js';
export * from './conversation-pages.js';
export * from './seen-overlaps.js';
export * from './identity-icons.js';
