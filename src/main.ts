// Starts Relay on your real iMessage line.
import { PhotonPhone } from "./phone/photon.ts";
import { ClaudePlanner } from "./planner/claude.ts";
import { attachRelay } from "./relay.ts";

const required = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name} in .env (see .env.example)`);
  return value;
};

const phone = new PhotonPhone({
  projectId: required("PHOTON_PROJECT_ID"),
  apiKey: required("PHOTON_API_KEY"),
  owner: required("OWNER_PHONE"),
});
attachRelay({ phone, planner: new ClaudePlanner() });

const { threadFound } = await phone.start();
console.log(
  threadFound
    ? "[relay] listening on iMessage. Text “ping” to try it."
    : "[relay] listening. Text your Photon line once so Relay can find your thread.",
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    await phone.close();
    process.exit(0);
  });
}
