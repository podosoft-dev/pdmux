/**
 * The phone's key row alone, in a box of the width a spec asks for (`?w=834`): the row's own
 * measuring and the real stylesheet, nothing else. Every key it sends is on `window.keysSent`.
 */
import '../../src/styles.css';
import { mount } from 'svelte';
import TerminalKeyBar from '../../src/components/TerminalKeyBar.svelte';

const params = new URLSearchParams(location.search);
const width = Number(params.get('w') ?? '390');
if (params.has('dark')) document.documentElement.classList.add('dark');
const sent: string[] = [];
(window as unknown as { keysSent: string[] }).keysSent = sent;

const target = document.getElementById('app') as HTMLElement;
target.style.width = `${width}px`;
target.style.background = 'var(--pdmux-bg, #fff)';
mount(TerminalKeyBar, { target, props: { onKey: (id: string) => sent.push(id) } });
