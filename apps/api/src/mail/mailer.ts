import nodemailer, { type Transporter } from "nodemailer";
import { createConfigStore, type SmtpConfig } from "@podosoft/podokit-auth";

// Reusable email sending. SMTP is resolved in priority order, applied live so no
// restart is needed:
//   1. admin-configured DB settings (auth_config) — only when the auth module is
//      installed; read from the shared config snapshot, which decrypts the SMTP
//      password once per change and follows the snapshot TTL;
//   2. SMTP_* env (fallback / production secrets-manager injection);
//   3. none → a JSON transport that logs the message so dev links are grabbable.
// The whole transport can also be overridden from app code (setMailTransport),
// e.g. from apps/api/src/app.extensions.ts, to plug in a provider SDK.
type MailConfigStore = Pick<ReturnType<typeof createConfigStore>, "smtpConfig">;
let store: MailConfigStore | undefined;
const DEFAULT_FROM = "PodoKit <no-reply@example.com>";

export function setMailConfigStore(configStore: MailConfigStore): void {
  store = configStore;
}

function envSmtp(): SmtpConfig | null {
  if (!process.env.SMTP_HOST) return null;
  return {
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT ?? 1025),
    secure: process.env.SMTP_SECURE === "true",
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
    from: process.env.MAIL_FROM,
  };
}

async function resolveSmtp(): Promise<SmtpConfig | null> {
  try {
    // Reads auth_config and falls back to env internally when auth is installed.
    return store ? await store.smtpConfig() : envSmtp();
  } catch {
    // No auth_config table (auth not installed) — use env directly.
    return envSmtp();
  }
}

function buildTransport(smtp: SmtpConfig | null): Transporter {
  if (!smtp) return nodemailer.createTransport({ jsonTransport: true });
  return nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    auth: smtp.user ? { user: smtp.user, pass: smtp.pass ?? "" } : undefined,
  });
}

type MailSetup = {
  smtp: SmtpConfig | null;
  signature: string;
  transport: Transporter;
  from: string;
};

let setup: MailSetup = {
  smtp: null,
  signature: "null",
  transport: buildTransport(null),
  from: process.env.MAIL_FROM ?? DEFAULT_FROM,
};
let override: Transporter | null = null;

/** Override the transport from app code (e.g. a provider SDK). Pass null to
 *  restore the config-driven transport. Set this from app.extensions.ts. */
export function setMailTransport(custom: Transporter | null): void {
  override = custom;
}

/** The config-driven setup. The store returns the same SMTP object until the
 *  config changes, and the transport is rebuilt only when its settings differ. */
async function currentSetup(): Promise<MailSetup> {
  const smtp = await resolveSmtp();
  if (smtp === setup.smtp) return setup;
  const signature = JSON.stringify(smtp);
  if (signature === setup.signature) {
    setup = { ...setup, smtp };
    return setup;
  }
  try {
    setup = {
      smtp,
      signature,
      transport: buildTransport(smtp),
      from: smtp?.from ?? process.env.MAIL_FROM ?? DEFAULT_FROM,
    };
  } catch {
    /* keep the last-good transport */
  }
  return setup;
}

/** The transport `sendMail` uses now: the override, or the one built from SMTP config. */
export async function mailTransport(): Promise<Transporter> {
  return override ?? (await currentSetup()).transport;
}

export type Mail = {
  to: string;
  subject: string;
  text: string;
  html?: string;
  /** Reply-To address, e.g. the visitor who filled in a contact form. */
  replyTo?: string;
};

export type SendMailOptions = {
  /** Rejects `sendMail` with the signal's reason as soon as it aborts. */
  signal?: AbortSignal;
};

/**
 * Starts `work` unless `signal` has aborted, and rejects with its reason as soon
 * as it aborts. nodemailer's SMTP transport opens its connection inside `send()`
 * and exposes neither that connection nor a way to cancel it, so a send already
 * in flight is abandoned rather than stopped: it ends at nodemailer's own
 * connection, greeting, and socket timeouts, and its outcome is ignored.
 */
async function unlessAborted<T>(work: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return await work();
  signal.throwIfAborted();
  const pending = work();
  return await new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

/** Sends one message. With `signal`, a message is never handed to the transport
 *  after the signal aborts, and the returned promise rejects with the signal's
 *  reason as soon as it does. */
export async function sendMail(mail: Mail, options: SendMailOptions = {}): Promise<void> {
  const { signal } = options;
  if (override) {
    const custom = override;
    await unlessAborted(() => custom.sendMail({ from: setup.from, ...mail }), signal);
    return;
  }
  const current = await unlessAborted(currentSetup, signal);
  const info = await unlessAborted(() => current.transport.sendMail({ from: current.from, ...mail }), signal);
  if (!current.smtp) {
    if (process.env.NODE_ENV === "production") {
      // ⚠ Never the message itself in production. It carries what people typed into
      // the app (names, addresses, form fields) and sign-in links, and server logs
      // are kept and shipped elsewhere. Say only that nothing was delivered.
      console.warn("[mailer] no SMTP configured; message not delivered");
      return;
    }
    // JSON transport: surface the message so a dev link is grabbable from logs.
    console.log(`[mailer] no SMTP configured; message not delivered:\n${info.message as string}`);
  }
}

// Minimal HTML wrapper for a titled call-to-action email.
export function actionEmail(title: string, body: string, url: string, cta: string): string {
  return `<div style="font-family:system-ui,sans-serif;max-width:480px;margin:0 auto">
  <h1 style="font-size:20px">${title}</h1>
  <p>${body}</p>
  <p><a href="${url}" style="display:inline-block;padding:10px 16px;background:#111;color:#fff;border-radius:8px;text-decoration:none">${cta}</a></p>
  <p style="color:#666;font-size:13px">Or paste this link into your browser:<br>${url}</p>
</div>`;
}
