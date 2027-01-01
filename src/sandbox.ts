import { chownSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "./config";
import type { Tool } from "./types";

/** The tool the model sees when a client asks for a code sandbox. The proxy runs it itself; the client never sees the call. */
export const CODE_TOOL: Tool = {
  name: "code_sandbox",
  description:
    "Run code in a sandbox and get back what it printed. Use it for calculations, data work, or checking that code works. " +
    "Files written to the working directory stay for the rest of this conversation. Python 3 and bash are available. " +
    "Each run stops after 30 seconds.",
  schema: {
    type: "object",
    properties: {
      language: { type: "string", enum: ["python", "bash"] },
      code: { type: "string", description: "The program to run." },
    },
    required: ["language", "code"],
  },
  strict: false,
};

const TIMEOUT_MS = 30_000;
const MAX_OUTPUT = 40_000;
const root = join(tmpdir(), "code-sandbox");
const isRoot = process.getuid?.() === 0;

export function sandboxDir(): string {
  const dir = join(root, crypto.randomUUID());
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (isRoot) chownSync(dir, config.sandboxUid, config.sandboxUid);
  return dir;
}

export function removeSandboxDir(dir: string | undefined) {
  if (!dir) return;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
}

const clip = (s: string) => (s.length > MAX_OUTPUT ? s.slice(0, MAX_OUTPUT) + `\n[output cut at ${MAX_OUTPUT} characters]` : s);

/**
 * Runs one program with none of the server's environment. When the proxy is root (the Docker image),
 * the program runs as a separate unprivileged user that cannot read the data directory or the proxy's memory.
 */
export async function runCode(dir: string, input: any): Promise<{ content: { type: "text"; text: string }[]; isError: boolean }> {
  const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
  const language = input?.language === "bash" ? "bash" : input?.language === "python" ? "python" : null;
  if (!language || typeof input?.code !== "string") return fail("Give a language ('python' or 'bash') and the code to run.");

  const file = language === "python" ? "main.py" : "main.sh";
  const path = join(dir, file);
  try {
    writeFileSync(path, input.code);
    if (isRoot) chownSync(path, config.sandboxUid, config.sandboxUid);
  } catch {
    return fail("The sandbox is not available.");
  }

  // The process-count limit is per user, so it only makes sense when the sandbox has a user of its own.
  const limits = `ulimit -t 30 2>/dev/null; ulimit -f 204800 2>/dev/null; ${isRoot ? "ulimit -u 256 2>/dev/null; ulimit -v 4194304 2>/dev/null; " : ""}exec "$@"`;
  const program = language === "python" ? ["python3", file] : ["bash", file];
  const drop = isRoot
    ? ["setpriv", `--reuid=${config.sandboxUid}`, `--regid=${config.sandboxUid}`, "--clear-groups", "--no-new-privs", "--"]
    : [];
  try {
    const child = Bun.spawn([...drop, "bash", "-c", limits, "bash", ...program], {
      cwd: dir,
      env: { PATH: (isRoot ? "" : `${process.env.PATH ?? ""}:`) + "/usr/local/bin:/usr/bin:/bin", HOME: dir, TMPDIR: dir, LANG: "C.UTF-8", PYTHONUNBUFFERED: "1" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    const timedOut = child.signalCode === "SIGKILL";
    const parts = [out.trimEnd(), err.trimEnd() ? `[stderr]\n${err.trimEnd()}` : "", timedOut ? "[stopped after 30 seconds]" : code !== 0 ? `[exit code ${code}]` : ""].filter(Boolean);
    return { content: [{ type: "text", text: clip(parts.join("\n") || "(no output)") }], isError: timedOut || code !== 0 };
  } catch {
    return fail("The sandbox is not available.");
  }
}
