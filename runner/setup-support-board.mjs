// One-time Linear settings setup. The runner app can maintain issues but cannot
// create team configuration. Keep the personal API key out of the runner.
import { prepareBoard } from "./support-desk.mjs";
import { execFileSync } from "node:child_process";

async function setup() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== "--apply"))
    throw new Error("Usage: node runner/setup-support-board.mjs [--apply]");
  let key = process.env.CGS_LINEAR_API_KEY;
  if (!key && process.platform === "darwin") {
    try {
      key = execFileSync("security", ["find-generic-password", "-s", "control-center CGS setup", "-w"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      /* No setup key saved. */
    }
  }
  if (!key) throw new Error("Set CGS_LINEAR_API_KEY in the admin shell or use the Keychain item 'control-center CGS setup'.");
  const linear = async (query, variables = {}) => {
    const response = await fetch("https://api.linear.app/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: key },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(15000),
    });
    const payload = await response.json();
    if (!response.ok || payload.errors?.length) throw new Error(payload.errors?.[0]?.message ?? "HTTP " + response.status);
    return payload.data;
  };
  const { organization } = await linear("query Workspace {organization{urlKey}}");
  if (organization.urlKey !== "the-residence") throw new Error("The key belongs to a different workspace.");
  if (args.includes("--apply")) await prepareBoard(linear, console.error, true);
  const { errors } = await prepareBoard(linear, console.error);
  if (errors.length) {
    console.log("Missing CGS settings:", errors.join(", "));
    if (args.includes("--apply")) process.exitCode = 1;
  } else console.log("Verified all CGS states, labels and shared views.");
}
setup().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
