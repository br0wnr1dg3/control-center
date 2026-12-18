import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { existsSync } from "node:fs";

// Run inside the CMS so database credentials never leave its environment.
// Keep this self-contained. Only the service-provisioned data travels as JSON.
export async function swap(client, rows) {
  if (rows.length !== 5 || new Set(rows.map((r) => r.id)).size !== 5) throw Error("Invalid scope");
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL lock_timeout = 3000");
    for (const r of rows) {
      if (
        !/^https:\/\/video\.pictory\.ai\/embed\/[a-zA-Z0-9_/-]+$/.test(r.url) ||
        !/^https:\/\/central\.pictory\.ai\//.test(r.old)
      )
        throw Error("Invalid URL");
      const result = await client.query(
        "UPDATE webinars SET embed_url=$1, updated_at=now() WHERE id=$2 AND slug=$3 AND title=$4 AND published AND embed_url=$5",
        [r.url, r.id, r.slug, r.title, r.old],
      );
      if (result.rowCount !== 1) throw Error("Webinar changed");
    }
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  }
  const check = await client.query("SELECT id,embed_url FROM webinars WHERE published AND id=ANY($1)", [
    rows.map((r) => r.id),
  ]);
  if (!rows.every((r) => check.rows.some((c) => c.id === r.id && c.embed_url === r.url)))
    throw Error("Read-back failed");
}

export async function executePlan(plan) {
  if (plan.type !== "webinars" || !/^[a-z0-9-]+$/.test(plan.app)) throw Error("Invalid plan");
  const fly = homedir() + "/.fly/bin/flyctl";
  const script = `const c=new (require("pg").Client)({connectionString:process.env.DATABASE_URL});
  c.connect().then(()=> (${swap.toString()})(c,JSON.parse(Buffer.from(process.argv[1],"base64"))))
    .then(()=>console.log("verified")).finally(()=>c.end())`;
  const data = Buffer.from(JSON.stringify(plan.rows)).toString("base64");
  const { stdout } = await promisify(execFile)(
    existsSync(fly) ? fly : "flyctl",
    ["ssh", "console", "-a", plan.app, "-C", "node -e '" + script.replaceAll("'", "'\\''") + "' " + data],
    { timeout: 45000 },
  );
  if (!stdout.split(/\r?\n/).includes("verified")) throw Error("Unconfirmed");
}

export function proposalText(plan) {
  return [
    "**Approval needed · Replace five live webinar links**",
    "I matched the five titles in CareerSuite and checked that the replacement videos load to a play button. The new versions have no quiz or side agenda.",
    plan.rows.map((r) => "- " + r.title).join("\n"),
    "Chris, reply to this thread with just **Approve** within 24 hours to update these five production links together. Any other decision cancels this approval request.",
    "I’ll check the saved URLs and report back here. Someone still needs to play each video on the client page before sending the customer reply. No email will be sent.",
  ].join("\n\n");
}
