// Deploys a static folder to Vercel and returns its public URL.
// A project's production URL (<project>.vercel.app) is public; one-off deployment URLs sit
// behind Vercel Authentication, so Proxenos always sends the production URL.
import { execFile } from "node:child_process";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export interface Deployer {
  /** Deploys `dir` as the production version of `project` and resolves to its public URL. */
  deploy(dir: string, project: string): Promise<string>;
}

/** Vercel project names: lowercase letters, digits and dashes, at most 100 characters. */
export const projectName = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 90) || "proxenos-site";

export class VercelDeployer implements Deployer {
  private readonly token: string;
  private readonly timeoutMs: number;

  constructor(token: string, timeoutMs = 150_000) {
    this.token = token;
    this.timeoutMs = timeoutMs;
  }

  async deploy(dir: string, project: string) {
    // Deploy a copy from outside the repo: inside it, Vercel attaches the repo's git details
    // and blocks the deploy unless the commit author is on the Vercel team.
    const copy = await mkdtemp(join(tmpdir(), "proxenos-deploy-"));
    try {
      await cp(dir, copy, { recursive: true });
      const { stdout } = await run(
        "npx",
        ["vercel", "deploy", copy, "--prod", "--yes", "--json", "--project", projectName(project), "--create-if-missing"],
        // The token goes in the environment, never on the command line, so it can't show up in logs.
        { timeout: this.timeoutMs, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, CI: "1", VERCEL_TOKEN: this.token } },
      );
      return publicUrl(stdout);
    } catch (err) {
      throw new Error(deployError(err, this.token));
    } finally {
      await rm(copy, { recursive: true, force: true });
    }
  }
}

/** A short, token-free reason for a failed deploy. */
export function deployError(err: unknown, token: string): string {
  const e = err as { killed?: boolean; stderr?: string; message?: string };
  const reason = e.killed
    ? "Vercel took too long and the deploy was stopped"
    : (e.stderr ?? e.message ?? String(err)).trim().split("\n").filter(Boolean).at(-1) ?? "unknown error";
  return `vercel deploy failed: ${reason}`.split(token).join("[token]").slice(0, 300);
}

/** Reads the public production URL from `vercel deploy --json` output. */
export function publicUrl(stdout: string): string {
  // The CLI returns the deployment either wrapped ({ status, deployment }) or bare, depending on context.
  type Deployment = { productionUrl?: string; readyState?: string };
  const out = JSON.parse(stdout) as Deployment & { deployment?: Deployment };
  const deployment = out.deployment ?? out;
  const url = deployment.productionUrl;
  if (!url || (deployment.readyState && deployment.readyState !== "READY")) {
    throw new Error(`deployment state ${deployment.readyState ?? "unknown"}`);
  }
  return url;
}
