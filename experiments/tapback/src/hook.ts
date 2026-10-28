// Claude Code hook: forwards the event to the Tapback bridge and prints its decision.
// If the bridge isn't running, prints nothing so Claude Code behaves as usual.
// Uses node:http rather than fetch, whose 5-minute header timeout would cut off a slow human.
import { request } from "node:http";

let input = "";
for await (const chunk of process.stdin) input += chunk;

const out = await new Promise<string>((resolve) => {
  const req = request(
    { host: "127.0.0.1", port: Number(process.env.TAPBACK_PORT ?? 7878), path: "/hook", method: "POST", headers: { "content-type": "application/json" } },
    (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve(body));
    },
  );
  req.on("error", () => resolve("")); // bridge down: no-op
  req.end(input);
});
if (out && out !== "{}") process.stdout.write(out);
