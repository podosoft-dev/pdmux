/**
 * One pane in a box whose height a spec changes, as a phone's shell does when its keyboard opens
 * (2026-12-14): `window.keyboard.set(open, height, width?)`. The xterm stylesheet is loaded here,
 * unlike the main harness, because the crop is measured on the drawn grid. Every `resize` and `take`
 * the pane sends is on `window.keyboard.sent`.
 */
import '@xterm/xterm/css/xterm.css';
import '../../src/styles.css';
import { mount } from 'svelte';
import KeyboardHarness from './KeyboardHarness.svelte';

const target = document.getElementById('app');
if (target) mount(KeyboardHarness, { target });
