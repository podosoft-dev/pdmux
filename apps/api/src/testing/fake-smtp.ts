/** A mail server for a test, on a port of its own: keeps what it is sent, or refuses it and quotes it back as some do. */
export interface FakeSmtp {
  port: number;
  mails: { to: string; text: string }[];
  /** From now on: refuse every message, after having read it. */
  refuse(yes: boolean): void;
  stop(): void;
}

interface Talk { buffer: string; to: string; reading: boolean }

export function startFakeSmtp(): FakeSmtp {
  const mails: FakeSmtp["mails"] = [];
  let refusing = false;
  const server = Bun.listen<Talk>({
    hostname: "127.0.0.1", port: 0,
    socket: {
      open(socket) {
        socket.data = { buffer: "", to: "", reading: false };
        socket.write("220 test ESMTP\r\n");
      },
      data(socket, chunk) {
        const talk = socket.data;
        talk.buffer += chunk.toString("utf8");
        for (;;) {
          const end = talk.reading ? talk.buffer.indexOf("\r\n.\r\n") : talk.buffer.indexOf("\r\n");
          if (end < 0) return;
          const said = talk.buffer.slice(0, end);
          talk.buffer = talk.buffer.slice(end + (talk.reading ? 5 : 2));
          if (talk.reading) {
            talk.reading = false;
            // Quoted-printable: a soft line break and an escaped sign.
            const text = said.replace(/=\r\n/g, "").replace(/=([0-9A-F]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
            if (!refusing) mails.push({ to: talk.to, text });
            socket.write(refusing ? `554 5.7.1 Refused for its link ${/https?:\/\/\S+/.exec(text)?.[0] ?? ""}\r\n` : "250 taken\r\n");
          } else if (/^DATA/i.test(said)) {
            talk.reading = true;
            socket.write("354 go on\r\n");
          } else if (/^QUIT/i.test(said)) {
            socket.end("221 bye\r\n");
          } else {
            const to = /^RCPT TO:<([^>]+)>/i.exec(said)?.[1];
            if (to) talk.to = to;
            socket.write("250 ok\r\n");
          }
        }
      },
    },
  });
  return { port: server.port, mails, refuse: (yes) => { refusing = yes; }, stop: () => server.stop(true) };
}
