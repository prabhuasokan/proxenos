// Deploys a static folder to Vercel and returns its public URL.
// A project's production URL (<project>.vercel.app) is public; one-off deployment URLs sit
// behind Vercel Authentication, so Proxenos always sends the production URL.
import { execFile } from "node:child_process";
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

  constructor(token: string) {
    this.token = token;
  }

  async deploy(dir: string, project: string) {
    const { stdout } = await run(
      "npx",
      ["vercel", "deploy", dir, "--prod", "--yes", "--json", "--project", projectName(project), "--create-if-missing", "--token", this.token],
      { timeout: 5 * 60_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, CI: "1" } },
    );
    return publicUrl(stdout);
  }
}

/** Reads the public production URL from `vercel deploy --json` output. */
export function publicUrl(stdout: string): string {
  // The CLI returns the deployment either wrapped ({ status, deployment }) or bare, depending on context.
  type Deployment = { productionUrl?: string; readyState?: string };
  const out = JSON.parse(stdout) as Deployment & { deployment?: Deployment };
  const deployment = out.deployment ?? out;
  const url = deployment.productionUrl;
  if (!url || (deployment.readyState && deployment.readyState !== "READY")) {
    throw new Error(`vercel deploy failed: ${stdout.slice(0, 300)}`);
  }
  return url;
}
