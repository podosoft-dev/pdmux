/**
 * One terminal pane with the phone's key row, for pasting the clipboard into it
 * (`phone-paste.spec.ts`). `?dark`, `?lang=ko`. What went on the wire is `window.paste.wire`.
 */
import '@xterm/xterm/css/xterm.css';
import '../../src/styles.css';
import { mount } from 'svelte';
import PhonePasteHarness from './PhonePasteHarness.svelte';

const target = document.getElementById('app');
if (target) mount(PhonePasteHarness, { target });
