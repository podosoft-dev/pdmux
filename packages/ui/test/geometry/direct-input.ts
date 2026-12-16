/**
 * Terminal panes a spec types Korean into the way a phone does (`../fixtures/phone-keyboard.ts`).
 * `?panes=1|4`, `?dark`, `?theme=light`. The xterm stylesheet is loaded here, unlike the main
 * harness: where the held character is drawn is read off the real grid. What each pane put on the
 * wire is `window.direct.wire`, and `window.direct.output(pane, text)` writes as the host does.
 */
import '@xterm/xterm/css/xterm.css';
import '../../src/styles.css';
import { mount } from 'svelte';
import DirectInputHarness from './DirectInputHarness.svelte';

const target = document.getElementById('app');
if (target) mount(DirectInputHarness, { target });
