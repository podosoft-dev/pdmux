/**
 * Systems without a picture: two letters on a colour of our own palette. Every colour keeps white
 * letters at 4.5:1 or more and stays visible on a light and on a near-black screen. The colours tell
 * rows apart; they are not the owners' colours.
 */
export const MARK_TEXT = '#ffffff';

const teal = '#0f766e';
const sky = '#0369a1';
const violet = '#7c3aed';
const amber = '#b45309';
const pink = '#be185d';
const blue = '#2563eb';
const rust = '#c2410c';
const olive = '#4d7c0f';

export const MARKS: ReadonlyMap<string, { text: string; color: string }> = new Map([
	['ubuntu', { text: 'Ub', color: teal }],
	['rhel', { text: 'RH', color: sky }],
	['almalinux', { text: 'Al', color: violet }],
	['arch', { text: 'Ar', color: amber }],
	['opensuse', { text: 'Su', color: pink }],
	['centos', { text: 'Ce', color: blue }],
	['fedora', { text: 'F', color: rust }],
	['alpine', { text: 'Ap', color: olive }],
	['raspbian', { text: 'Pi', color: pink }],
]);
