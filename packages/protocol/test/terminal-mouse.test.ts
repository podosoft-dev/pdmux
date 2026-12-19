import { describe, expect, it } from 'vitest';
import { agentDownstreamSchema, terminalClientFrameSchema } from '../src/index.js';
import { TERMINAL_MOUSE_MAX, parseTerminalServerFrame } from '../src/terminal.js';

const mouse = { type: 'mouse', termId: 'term-1', button: 0, x: 223, y: 5 };

describe('[TC-PDTERM-280] a mouse report is three numbers, one byte each', () => {
	it('[TC-PDTERM-280] reaches the agent as it was sent, and holds no text', () => {
		expect(agentDownstreamSchema.parse({ type: 'terminal', frame: mouse })).toEqual({ type: 'terminal', frame: mouse });
		expect(terminalClientFrameSchema.parse({ ...mouse, data: 'rm -rf ~\r' })).toEqual(mouse);
		expect(TERMINAL_MOUSE_MAX + 32).toBe(255);
	});

	it.each([{ button: -1 }, { button: 224 }, { x: 0 }, { x: 224 }, { y: 0 }, { y: 224 }, { x: 1.5 }, { x: undefined }])('[TC-PDTERM-280] refuses what no byte can say: %j', (change) => {
		expect(terminalClientFrameSchema.safeParse({ ...mouse, ...change }).success).toBe(false);
	});

	it('[TC-PDTERM-282] a pane that does not say it takes them is read as one that does not', () => {
		const ready = parseTerminalServerFrame({ type: 'ready', termId: 'term-1', pid: 42 });
		expect(ready.ok && ready.data.type === 'ready' && 'mouse' in ready.data).toBe(false);
	});
});
