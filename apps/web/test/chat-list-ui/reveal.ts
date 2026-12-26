export const revealChat = (_shell: unknown, target: { sessionKey: string }): void => {
  document.title = `terminal ${target.sessionKey}`;
};
