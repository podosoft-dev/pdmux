import type { AgentAiClis } from "@pdmux/protocol";
import type { LiveApi, Who } from "../testing/live-api";
import { FakeAgent } from "./host-credential-delivery.fixture";

/** What the CLI of a `signInHost` prints. */
export const CODE = "QWER-7Z9XK";
export const PAGE = "https://auth.openai.com/codex/device";

type Job = { jobId: string; command: string; args: string[]; stdin: string };
type Answer = (frame: Record<string, unknown>) => void;

/**
 * A host of the running API, with a real `sh`, whose `codex` prints a code and then waits, and whose other commands say
 * back what they are given. ⚠ NO REAL CLI IS STARTED.
 */
export async function signInHost(api: LiveApi, owner: Who, label: string, aiClis?: (sent: AgentAiClis, hostId: string) => ReturnType<NonNullable<NonNullable<Parameters<LiveApi["connectAgent"]>[2]>["aiClis"]>>) {
  const ok = async (path: string, body: unknown): Promise<Record<string, unknown>> => {
    const answer = await api.ask(owner, "POST", path, body);
    if (answer.status > 299) throw new Error(`${path}: ${answer.status} ${String(answer.code)}`);
    return answer.body;
  };
  const id = String((await ok("/hosts", { label })).id);
  const token = String((await ok(`/hosts/${id}/tokens`, { name: "test" })).token);
  const jobs = new Map<string, ReturnType<typeof Bun.spawn>>();
  const execs: { command: string; args: string[]; stdin?: string }[] = [];
  const agent = new FakeAgent(id, { env: true, file: true });
  let say: Answer = () => undefined;
  /** What `codex login status` says. */
  const status = { exitCode: 0, stderr: "" };
  const ends = (jobId: string): boolean => {
    const child = jobs.get(jobId);
    if (child) process.kill(-child.pid, "SIGKILL");
    return jobs.delete(jobId);
  };
  const runs = (frame: Record<string, unknown>, answer: Answer): void => {
    say = answer;
    if (frame.type === "exec") {
      const exec = frame.exec as { commandId: string; command: string; args: string[]; stdin?: string };
      execs.push(exec);
      const said = exec.args.join(" ") === "login status" ? status : { exitCode: 0, stderr: exec.stdin ?? "" };
      answer({ type: "execResult", result: { commandId: exec.commandId, stdout: exec.stdin ?? "", ...said } });
    }
    if (frame.type === "jobStart") {
      const job = frame.job as Job;
      // The CLI in place of codex: the last three arguments are the command.
      const child = Bun.spawn([job.command, ...job.args.slice(0, -3), "sh", "-c", `echo '${PAGE}'; echo '${CODE}'; exec sleep 60`], { stdin: new Blob([job.stdin]), stdout: "pipe", stderr: "ignore", detached: true });
      jobs.set(job.jobId, child);
      answer({ type: "jobState", job: { jobId: job.jobId, state: "running" } });
      void (async () => {
        let seq = 0;
        for await (const chunk of child.stdout) answer({ type: "execOutput", output: { commandId: job.jobId, seq: seq++, stdout: new TextDecoder().decode(chunk) } });
      })();
    }
    if (frame.type === "jobStop") {
      const jobId = String(frame.jobId);
      answer({ type: "jobState", job: { jobId, state: ends(jobId) ? "stopped" : "unknown" } });
    }
  };
  const socket = await api.connectAgent(token, { ability: agent.ability!, take: (list) => agent.take(list), runs }, aiClis ? { aiClis: (sent) => aiClis(sent, id) } : undefined);
  return {
    id, jobs, execs, status,
    /** The CLI ends by itself, as after the code was entered (0) or refused. */
    exits: (jobId: string, exitCode: number): void => {
      ends(jobId);
      say({ type: "jobState", job: { jobId, state: "exited", exitCode } });
    },
    close: () => socket.close(),
  };
}
