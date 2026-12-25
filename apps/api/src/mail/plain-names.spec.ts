import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type AddressInfo } from "node:net";
import { LIVE_ADMIN, startLiveApi, until } from "../testing/live-api";
import { actionEmail, sendMail, setMailConfigStore, setMailTransport } from "./mailer";
import { registerPlainNames, withPlainNames } from "./plain-names";

const LINK = "https://app.example.com/join?id=1&to=2";
const NAME = `<a href="https://other.example.com">Shop</a> & 'Co'\r\nBcc: more@example.com`;
const WRITTEN = "&lt;a href=&quot;https://other.example.com&quot;&gt;Shop&lt;/a&gt; &amp; &#39;Co&#39;";

/** The invitation as `auth/auth.ts` writes it. */
const invitation = (name: string) => ({
  to: "guest@example.com",
  subject: `You are invited to ${name}`,
  text: `Ann invited you to ${name}. Accept: ${LINK}`,
  html: actionEmail(`Join ${name}`, `Ann (ann@example.com) invited you to join ${name}.`, LINK, "Accept invitation"),
});

/** A mail server that keeps what it is given. */
async function listen(): Promise<{ port: number; mails: string[]; stop(): void }> {
  const mails: string[] = [];
  const server = createServer((socket) => {
    let body: string[] | null = null;
    let rest = "";
    socket.on("error", () => undefined);
    socket.write("220 test ESMTP\r\n");
    socket.on("data", (data) => {
      const lines = (rest + data.toString()).split("\r\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        if (body) {
          if (line !== ".") { body.push(line.replace(/^\.\./, ".")); continue; }
          mails.push(body.join("\n"));
          body = null;
          socket.write("250 taken\r\n");
        } else if (/^DATA/i.test(line)) {
          body = [];
          socket.write("354 go on\r\n");
        } else if (/^QUIT/i.test(line)) socket.end("221 bye\r\n");
        else socket.write("250 ok\r\n");
      }
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  return { port: (server.address() as AddressInfo).port, mails, stop: () => { server.close(); } };
}

afterEach(() => { setMailTransport(null); setMailConfigStore({ smtpConfig: async () => null }); });

describe("a name in a mail", () => {
  test("[TC-PDMCP-529] is text in the HTML, on one line in the plain part and in the subject, and the mail goes to the server of the settings", async () => {
    const server = await listen();
    try {
      setMailConfigStore({ smtpConfig: async () => ({ host: "127.0.0.1", port: server.port, secure: false, from: "Site <site@example.com>" }) });
      registerPlainNames();
      // Twice, and two at a time: the rule is there for every mail.
      await sendMail(invitation(NAME));
      await Promise.all([sendMail(invitation(NAME)), sendMail(invitation(NAME))]);
      expect(server.mails).toHaveLength(3);
      for (const mail of server.mails) {
        const head = mail.slice(0, mail.indexOf("\n\n"));
        const read = mail.slice(head.length).replace(/=\n/g, "").replace(/=3D/g, "=");
        expect(head).toContain("From: Site <site@example.com>");
        expect(head).toContain("To: guest@example.com");
        expect(head).not.toMatch(/^bcc:/im);
        expect(read).toContain("Shop</a> & 'Co' Bcc: more@example.com. Accept: ");
        const html = read.slice(read.indexOf("<div"));
        expect(html).toContain(`join ${WRITTEN}`);
        expect(html.match(/<a /g)).toHaveLength(1);
      }
    } finally {
      server.stop();
    }
  });

  test("[TC-PDMCP-529] does not end the part of the template it is in", () => {
    for (const name of ["</h1>\n  <p>", "</p>\n  <p><a href=\"", "\" style=\"x\">y</a></p>", "</p>\n</div>", "$1 $&"]) {
      const { html = "" } = withPlainNames(invitation(name));
      expect(html.match(/<(?:h1|p|a|div|br)\b/g)).toEqual(["<div", "<h1", "<p", "<p", "<a", "<p", "<br"]);
      expect(html).toContain(`href="${LINK.replace("&", "&amp;")}"`);
    }
  });

  test("[TC-PDMCP-533] takes a time that follows its length, whatever it is made of", () => {
    // Measured alone with 100,000 characters: under 10 ms each. Matching the spaces around a line break took 5.4 s.
    const long = (part: string): string => part.repeat(Math.ceil(100_000 / part.length));
    for (const part of [" ", "\t", "\n", " \n", "</h1> ", "</h1><p>", "</p> ", "</p><p><a href=\"", "</a></p>"]) {
      const mail = invitation(`Shop${long(part)}.`);
      const started = performance.now();
      const { html = "", text } = withPlainNames(mail);
      expect([part, performance.now() - started < 500]).toEqual([part, true]);
      expect([part, text.includes("\n"), html.includes("&lt;"), html.match(/<a /g)?.length]).toEqual([part, false, part.startsWith("<"), 1]);
    }
  });

  test("[TC-PDMCP-529] a mail of plain text or of another form is sent as it is", () => {
    const notice = { to: "a@example.com", subject: "Down", text: "One\n\nTwo <b>" };
    expect(withPlainNames(notice)).toEqual(notice);
    const code = { ...notice, html: "<p>123456</p>" };
    expect(withPlainNames(code)).toEqual(code);
  });

  test("[TC-PDMCP-529] an invitation of the running server names the organization so", async () => {
    const api = await startLiveApi();
    try {
      const { who } = await api.signIn(LIVE_ADMIN);
      const made = await api.ask(who, "POST", "/api/auth/organization/create", { name: '<a href="https://other.example.com">Shop</a>', slug: "shop" });
      expect(made.status).toBe(200);
      const invited = await api.ask(who, "POST", "/api/auth/organization/invite-member", { email: "guest@example.com", role: "member", organizationId: made.body.id });
      expect(invited.status).toBe(200);
      // Without a mail server the message is written to the output, outside production.
      expect(await until(() => api.logs().includes("Accept invitation"))).toBe(true);
      expect(api.logs()).toContain("Join &lt;a href=&quot;https://other.example.com&quot;&gt;Shop&lt;/a&gt;</h1>");
    } finally {
      await api.stop();
    }
  }, 30_000);
});
