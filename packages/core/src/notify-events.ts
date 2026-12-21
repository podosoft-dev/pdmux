/**
 * The events pdmux sends to PodoKit's notifier. Administrators route them with the
 * notifier's rules (an event glob, a minimum severity, a throttle), so the names
 * here are a contract with every rule somebody has saved: rename one and their
 * rule silently stops matching. Add, do not rename.
 *
 * `severity` is what the event is sent with unless the sender has a reason to say
 * otherwise (a workflow's notify node carries its own level). `key` names the
 * event's description in the web catalogue; it is not part of the event.
 */
export const NOTIFY_SEVERITIES = ['info', 'warning', 'critical'] as const;
export type NotifySeverity = (typeof NOTIFY_SEVERITIES)[number];

export const PDMUX_NOTIFY_EVENTS = [
	{ event: 'session.waiting', severity: 'warning', key: 'sessionWaiting' },
	{ event: 'session.restarted', severity: 'warning', key: 'sessionRestarted' },
	{ event: 'usage.threshold', severity: 'warning', key: 'usageThreshold' },
	{ event: 'host.offline', severity: 'critical', key: 'hostOffline' },
	{ event: 'workflow.run.started', severity: 'info', key: 'workflowRunStarted' },
	{ event: 'workflow.run.succeeded', severity: 'info', key: 'workflowRunSucceeded' },
	{ event: 'workflow.run.failed', severity: 'critical', key: 'workflowRunFailed' },
	{ event: 'workflow.run.cancelled', severity: 'info', key: 'workflowRunCancelled' },
	{ event: 'workflow.run.needs-attention', severity: 'warning', key: 'workflowRunNeedsAttention' },
	{ event: 'workflow.run.handed-over', severity: 'warning', key: 'workflowRunHandedOver' },
	{ event: 'workflow.step.failed', severity: 'warning', key: 'workflowStepFailed' },
	{ event: 'workflow.issue.not-given-back', severity: 'warning', key: 'workflowIssueNotGivenBack' },
	{ event: 'workflow.approval.requested', severity: 'warning', key: 'workflowApprovalRequested' },
	{ event: 'workflow.approval.decided', severity: 'info', key: 'workflowApprovalDecided' },
	{ event: 'workflow.notify', severity: 'info', key: 'workflowNotify' },
	{ event: 'claim.overlap', severity: 'warning', key: 'claimOverlap' },
	{ event: 'note.waiting', severity: 'info', key: 'noteWaiting' },
] as const satisfies readonly { event: string; severity: NotifySeverity; key: string }[];

export type PdmuxNotifyEvent = (typeof PDMUX_NOTIFY_EVENTS)[number]['event'];
export type PdmuxNotifyEventKey = (typeof PDMUX_NOTIFY_EVENTS)[number]['key'];

/** The severity `event` is sent with by default. */
export function notifySeverityOf(event: PdmuxNotifyEvent): NotifySeverity {
	return PDMUX_NOTIFY_EVENTS.find((entry) => entry.event === event)?.severity ?? 'info';
}
