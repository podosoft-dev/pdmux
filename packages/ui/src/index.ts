/**
 * @pdmux/ui — Svelte 5 components for a host/terminal dashboard.
 *
 * EXTERNAL-CONSUMPTION RULES (enforced by a test):
 *  - no import reaches into an application; the package only depends on
 *    `@pdmux/core` and svelte;
 *  - data arrives as props and actions leave as callbacks — no component fetches,
 *    reads a global store or writes to one;
 *  - every user-facing string is a prop or goes through the optional `t(key,
 *    fallback)` translator, so the consumer's i18n stays in charge;
 *  - structural CSS ships in `@pdmux/ui/styles.css`, because a mount host with no
 *    rule of its own once broke an entire page.
 */
export { default as HostCard } from './components/HostCard.svelte';
export { default as HostSidebar } from './components/HostSidebar.svelte';
export { default as UsageGaugeRow } from './components/UsageGaugeRow.svelte';
export { default as ResourceRow } from './components/ResourceRow.svelte';
export { default as MetricSparkline } from './components/MetricSparkline.svelte';
export { default as ServiceLauncher } from './components/ServiceLauncher.svelte';
export { default as CardSettingsPopover } from './components/CardSettingsPopover.svelte';
export { default as SplitHandle } from './components/SplitHandle.svelte';
export { default as TerminalGrid } from './components/TerminalGrid.svelte';
export { default as TerminalPane } from './components/TerminalPane.svelte';
export { default as TerminalKeyBar } from './components/TerminalKeyBar.svelte';
export { default as TerminalPaste } from './components/TerminalPaste.svelte';
export { default as TerminalPicture } from './components/TerminalPicture.svelte';
export { default as TerminalHistory } from './components/TerminalHistory.svelte';
export { default as TerminalTargetPicker } from './components/TerminalTargetPicker.svelte';
export { default as EmptyCell } from './components/EmptyCell.svelte';
export { default as GitGraph } from './components/GitGraph.svelte';
export { default as GitRefPanel } from './components/GitRefPanel.svelte';
export { default as CommitDetail } from './components/CommitDetail.svelte';
export { default as DiffView } from './components/DiffView.svelte';
export { default as BlobView } from './components/BlobView.svelte';
export { default as FileList } from './components/FileList.svelte';
export { default as FileExplorer } from './components/FileExplorer.svelte';
export { default as FileIcon } from './components/FileIcon.svelte';
export { default as FileTree } from './components/FileTree.svelte';
export { default as RepoTreeView } from './components/RepoTreeView.svelte';
export { default as ActivityIcon } from './components/ActivityIcon.svelte';
export { activityElapsed, activityLabel, activityMeta, activityWord, phaseWord } from './activity.js';
export { usageAgeText, usageElsewhereText, usageResetText } from './usage-reset.js';

export { EchoTerminalAdapter } from './adapters/terminal-adapter.js';
export type { TerminalAccess, TerminalAdapter, TerminalConnection, TerminalMouse, TerminalOpenTarget, TerminalSize } from './adapters/terminal-adapter.js';
export type { PaneSizeOffer } from './pane-size.js';
export { createXtermSurface } from './adapters/terminal-surface.js';
export { terminalPalette } from './adapters/terminal-surface.js';
export { fitPaneHead, fitPaneTags } from './pane-tags.js';
export { paneOutputOpen, watchPaneOutput } from './pane-output.js';
export { HostNames } from './host-names.js';
export type { PaneHeadFit, PaneHeadMeasure, PaneTagFit, SizeControlForm } from './pane-tags.js';
/**
 * Exported for every "copy this" button in the product, not just the terminal's.
 *
 * `navigator.clipboard` is undefined on a plain-http origin, which is exactly the
 * self-hosted deployment where a one-shot secret has to be copied — so the raw API
 * fails silently on the one screen that cannot afford it. This wrapper falls back
 * to a hidden textarea, so the caller gets one function that works in both places.
 */
export { writeClipboard } from './adapters/terminal-surface.js';
export type { TerminalSurface, TerminalSurfaceFactory } from './adapters/terminal-surface.js';
export type { TerminalInputState } from './adapters/terminal-field-input.js';
export type { FileLinkAnswer, FileLinkOptions, FileLinkTarget } from './adapters/terminal-file-links.js';
export { identityTranslate, translator } from './i18n.js';
export type { Translate } from './i18n.js';
export type {
	CheckMode,
	HostDetail,
	FsDirView,
	FsEntryView,
	FsFileView,
	HostResources,
	HostState,
	HostSummary,
	HostPowerKind,
	HostPowerMark,
	HostUpdateKind,
	HostUpdateMark,
	PictureAnswer,
	PictureSending,
	TerminalPaneActionContext,
	PickerHost,
	PickerTarget,
	RepoHead,
	SelectMode,
} from './types.js';
export { default as IdentityIcon } from './components/IdentityIcon.svelte';
export { identityPictures, setIdentityPictures, type IdentityPictures } from './identity-pictures.js';
export { MARK_TEXT, MARKS } from './components/identity-marks.js';
