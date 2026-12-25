import { mailTransport, sendMail, setMailTransport, type Mail } from "./mailer";

type Override = Parameters<typeof setMailTransport>[0];

/** What `registerPlainNames` put in the way of every mail; null before. */
let installed: Override = null;

/**
 * The transport the mail settings give. `mailTransport` answers the override, which from `registerPlainNames` on
 * says nothing about whether a mail server is set: ask here for that.
 */
export function settingsTransport(): ReturnType<typeof mailTransport> {
  // As below: the override is read in the turn of the call.
  setMailTransport(null);
  try {
    return mailTransport();
  } finally {
    setMailTransport(installed);
  }
}

/**
 * A name in a mail is text. People choose the names of organizations and their own, and the mails that
 * name them have an HTML part: there a name is written escaped, and in the plain part on the line it is in.
 *
 * ⚠ THIS CAN GO WHEN PODOKIT DOES IT. The template is PodoKit's (`actionEmail` in `mailer.ts`, a managed
 * file) and puts its arguments into the HTML as they are. Every mail passes the transport, so the parts of
 * that template are taken apart there and put together again. Once `actionEmail` escapes them itself, delete
 * this file and its registration (it would escape twice); the test stays.
 */
export function registerPlainNames(): void {
  const transport = {
    // `from` is what the mailer knew before it read the settings for this mail. It adds the right one below.
    sendMail: ({ from: _from, ...mail }: Mail & { from?: string }): Promise<void> => {
      // The mailer looks for an override in the turn it is called in, and nothing else runs in that turn: this
      // one mail goes the way the settings say, and the next one comes here again.
      setMailTransport(null);
      try {
        return sendMail(withPlainNames(mail));
      } finally {
        setMailTransport(override);
      }
    },
  };
  const override = transport as unknown as NonNullable<Override>;
  installed = override;
  setMailTransport(override);
}

/** What `actionEmail` writes, with a group for each argument; the address is there twice. */
const TEMPLATE = /^(<div style="[^"]*">\s*<h1 style="[^"]*">)([\s\S]*)(<\/h1>\s*<p>)([\s\S]*)(<\/p>\s*<p><a href=")([\s\S]*)(" style="[^"]*">)([\s\S]*)(<\/a><\/p>\s*<p style="[^"]*">Or paste this link into your browser:<br>)([\s\S]*)(<\/p>\s*<\/div>)$/;

export function withPlainNames(mail: Mail): Mail {
  const parts = mail.html === undefined ? null : TEMPLATE.exec(mail.html);
  if (!parts) return mail;
  // Odd places are the template's own, even ones are what it was given.
  const html = parts.slice(1).map((part, index) => (index % 2 === 0 ? part : escaped(part))).join("");
  return { ...mail, html, text: mail.text.replace(/[\r\n\u2028\u2029]+/g, " ") };
}

const ENTITIES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function escaped(text: string): string {
  return text.replace(/[&<>"']/g, (character) => ENTITIES[character] ?? character);
}
