import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { SmtpConfig } from "@podosoft/podokit-auth";
import type { Transporter } from "nodemailer";
import { mailTransport, sendMail, setMailConfigStore, setMailTransport } from "./mailer";

function storeOf(read: () => SmtpConfig | null) {
  let calls = 0;
  return {
    store: {
      smtpConfig: async (): Promise<SmtpConfig | null> => {
        calls += 1;
        return read();
      },
    },
    calls: (): number => calls,
  };
}

afterEach(() => {
  setMailTransport(null);
});

describe("mailer transport", () => {
  test("reuses the transport while the SMTP settings are unchanged", async () => {
    let smtp: SmtpConfig | null = { host: "smtp.example.com", port: 587, secure: false, user: "u", pass: "p" };
    const { store, calls } = storeOf(() => smtp);
    setMailConfigStore(store);

    const first = await mailTransport();
    expect(await mailTransport()).toBe(first);
    smtp = { ...smtp };
    expect(await mailTransport()).toBe(first);
    expect(calls()).toBe(3);

    smtp = { ...smtp, host: "smtp2.example.com" };
    const second = await mailTransport();
    expect(second).not.toBe(first);
    expect(await mailTransport()).toBe(second);
  });

  test("falls back to the environment when the store fails, and honours an override", async () => {
    setMailConfigStore({
      smtpConfig: async () => {
        throw new Error('relation "auth_config" does not exist');
      },
    });
    const fallback = await mailTransport();
    expect(fallback).toBeDefined();

    const custom = { sendMail: async () => ({}) } as unknown as Transporter;
    setMailTransport(custom);
    expect(await mailTransport()).toBe(custom);
  });

  test("passes an optional Reply-To to the transport and leaves it out otherwise", async () => {
    const sent: Array<Record<string, unknown>> = [];
    setMailTransport({
      sendMail: async (mail: Record<string, unknown>) => {
        sent.push(mail);
        return {};
      },
    } as unknown as Transporter);

    await sendMail({ to: "ops@example.com", subject: "Inquiry", text: "Hi", replyTo: "visitor@example.com" });
    await sendMail({ to: "ops@example.com", subject: "Plain", text: "Hi" });

    expect(sent[0]?.replyTo).toBe("visitor@example.com");
    expect(sent[1]).not.toHaveProperty("replyTo");
  });
});

describe("mailer cancellation", () => {
  const MAIL = { to: "ops@example.com", subject: "Alert", text: "Hi" };

  async function rejection(promise: Promise<unknown>): Promise<unknown> {
    try {
      await promise;
    } catch (error) {
      return error;
    }
    throw new Error("Expected the send to reject");
  }

  test("never hands a message to the transport after the signal aborted", async () => {
    let calls = 0;
    setMailTransport({
      sendMail: async () => {
        calls += 1;
        return {};
      },
    } as unknown as Transporter);
    const controller = new AbortController();
    controller.abort();

    const error = await rejection(sendMail(MAIL, { signal: controller.signal }));

    expect(error).toBe(controller.signal.reason);
    expect((error as DOMException).name).toBe("AbortError");
    expect(calls).toBe(0);
  });

  test("rejects as soon as the signal aborts while the transport never answers", async () => {
    let calls = 0;
    setMailTransport({
      sendMail: () => {
        calls += 1;
        return new Promise(() => undefined);
      },
    } as unknown as Transporter);
    const controller = new AbortController();
    const sending = sendMail(MAIL, { signal: controller.signal });
    await Bun.sleep(20);
    expect(calls).toBe(1);

    const aborted = performance.now();
    controller.abort();
    const error = await rejection(sending);

    expect(error).toBe(controller.signal.reason);
    expect(performance.now() - aborted).toBeLessThan(1_000);
  });

  test("stops waiting for SMTP settings that never load", async () => {
    setMailConfigStore({ smtpConfig: () => new Promise<SmtpConfig | null>(() => undefined) });
    const signal = AbortSignal.timeout(50);

    const error = await rejection(sendMail(MAIL, { signal }));

    expect((error as DOMException).name).toBe("TimeoutError");
  });

  test("stops waiting for an SMTP server that accepts the connection and never greets", async () => {
    let accepted = (): void => undefined;
    const connected = new Promise<void>((resolve) => {
      accepted = resolve;
    });
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { open: () => accepted(), data: () => undefined },
    });
    try {
      setMailConfigStore({ smtpConfig: async () => ({ host: "127.0.0.1", port: server.port, secure: false }) });
      const controller = new AbortController();
      const sending = sendMail(MAIL, { signal: controller.signal });
      await Promise.race([connected, sending]);

      const aborted = performance.now();
      controller.abort();
      const error = await rejection(sending);

      // nodemailer would wait 30 seconds for the greeting.
      expect((error as DOMException).name).toBe("AbortError");
      expect(performance.now() - aborted).toBeLessThan(1_000);
    } finally {
      server.stop(true);
    }
  });
});

describe("mailer without SMTP", () => {
  const saved = { nodeEnv: process.env.NODE_ENV, smtpHost: process.env.SMTP_HOST };
  afterEach(() => {
    process.env.NODE_ENV = saved.nodeEnv;
    if (saved.smtpHost === undefined) delete process.env.SMTP_HOST;
    else process.env.SMTP_HOST = saved.smtpHost;
  });

  const message = { to: "jane.doe@example.com", subject: "Inquiry from Jane Doe", text: "Call me on 010-1234-5678" };

  function logged(spy: { mock: { calls: unknown[][] } }): string {
    return spy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
  }

  test("logs the whole message outside production so a dev link can be copied", async () => {
    process.env.NODE_ENV = "development";
    delete process.env.SMTP_HOST;
    setMailConfigStore({ smtpConfig: async () => null });
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await sendMail(message);
      expect(logged(log)).toContain("010-1234-5678");
    } finally {
      log.mockRestore();
    }
  });

  test("in production says nothing was delivered and never logs the message", async () => {
    process.env.NODE_ENV = "production";
    delete process.env.SMTP_HOST;
    setMailConfigStore({ smtpConfig: async () => null });
    const log = spyOn(console, "log").mockImplementation(() => {});
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await sendMail(message);
      const all = `${logged(log)}\n${logged(warn)}`;
      expect(logged(warn)).toContain("no SMTP configured; message not delivered");
      for (const secret of ["jane.doe@example.com", "Jane Doe", "010-1234-5678"]) {
        expect(all).not.toContain(secret);
      }
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });
});
