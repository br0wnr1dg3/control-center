// The one way anything here sends email: a task made by a recurring task the owner has let send email
// (recurring_tasks.may_send_email, set only from the app) sends from that template's AgentMail inbox to
// addresses on its list, once. CGS draft release below requires a separate, direct human approval. bin/cc-send-email is the command line.
//
// The key that can send (CC_AGENTMAIL_SEND_KEY, or the Keychain item "control-center agentmail send key", account
// control-center) lives only on the runner machine; the Worker's AgentMail keys can't send.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";

export const AGENTMAIL_API = "https://api.agentmail.to/v0";
// AgentMail's limit for a whole send request, attachments included (base64 grows them by a third).
const MAX_REQUEST_BYTES = 6 * 1024 * 1024;

const TYPES = {
  ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".csv": "text/csv", ".txt": "text/plain", ".md": "text/markdown", ".html": "text/html", ".json": "application/json",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".zip": "application/zip",
};

export class Refused extends Error {}

const keychain = (service) => {
  try {
    return execFileSync("security", ["find-generic-password", "-a", "control-center", "-s", service, "-w"], { stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
  } catch {
    return undefined;
  }
};

export function settings(env = process.env) {
  return {
    supabaseUrl: env.CC_SUPABASE_URL ?? "https://lkjjphjscavzibalgqhh.supabase.co",
    serviceKey: env.CC_SERVICE_KEY ?? keychain("control-center service key"),
    sendKey: env.CC_AGENTMAIL_SEND_KEY ?? keychain("control-center agentmail send key"),
    agentMailUrl: env.CC_AGENTMAIL_API_URL ?? AGENTMAIL_API,
  };
}

const address = (a) => String(a).trim().toLowerCase();

function rest({ supabaseUrl, serviceKey }) {
  return async (path, { method = "GET", body, prefer = "return=representation" } = {}) => {
    const res = await fetch(`${supabaseUrl}/rest/v1/${path}`, {
      method,
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        "Content-Type": "application/json",
        Prefer: prefer,
        "x-cc-client": "cc-send-email",
      },
      body: body && JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`${method} ${path}: ${res.status} ${text}`);
      err.code = text.startsWith("{") ? JSON.parse(text).code : undefined;
      throw err;
    }
    return text ? JSON.parse(text) : [];
  };
}

// What this task may send: the template's inbox and recipients. Refuses, with the reason, anything that
// isn't a live task made by a recurring task the owner let send email.
export async function sendPermit(db, taskId) {
  const [task] = await db(`tasks?id=eq.${Number(taskId)}&select=id,title,status,recurring_task_id`);
  if (!task) throw new Refused(`CC-${taskId} doesn't exist.`);
  if (["done", "cancelled"].includes(task.status)) throw new Refused(`CC-${task.id} is ${task.status}; only a task being worked on can send.`);
  if (!task.recurring_task_id) {
    throw new Refused(`CC-${task.id} wasn't made by a recurring task, so it can't send email. Save a draft instead, for a person to send.`);
  }
  const [template] = await db(`recurring_tasks?id=eq.${task.recurring_task_id}&select=id,may_send_email,email_from,email_to`);
  if (!template?.may_send_email || !template.email_from || !template.email_to?.length) {
    throw new Refused(`R-${task.recurring_task_id}, which made CC-${task.id}, isn't allowed to send email. Only the owner can allow it, in the Control Center app.`);
  }
  return { task, template, from: address(template.email_from), allowed: template.email_to.map(address) };
}

// Checks the message against the permit: from the template's inbox only, to listed addresses only.
export function checkMessage(permit, { from, to, subject, text, html }) {
  if (from && address(from) !== permit.from) {
    throw new Refused(`CC-${permit.task.id} may only send from ${permit.from}, not ${from}.`);
  }
  const recipients = [...new Set((to?.length ? to : permit.allowed).map(address))];
  const unlisted = recipients.filter((r) => !permit.allowed.includes(r));
  if (unlisted.length) {
    throw new Refused(`Not on R-${permit.template.id}'s recipient list: ${unlisted.join(", ")}. It may send to ${permit.allowed.join(", ")}; only the owner can change that, in the app.`);
  }
  if (!subject?.trim()) throw new Refused("A subject is required.");
  if (!text?.trim() && !html?.trim()) throw new Refused("A body is required (--text, --text-file or --html-file).");
  return recipients;
}

export function readAttachment(path) {
  const ext = extname(path).toLowerCase();
  return { filename: basename(path), content_type: TYPES[ext] ?? "application/octet-stream", content: readFileSync(path).toString("base64") };
}

// Sends once per task: the email_sends row is claimed before sending (it's unique per task) and filled
// in after, which also logs the send on the task. A failed send gives the claim back.
export async function sendEmail(message, config = settings()) {
  if (!config.serviceKey) throw new Refused("No service key (CC_SERVICE_KEY or the Keychain's \"control-center service key\").");
  const db = rest(config);
  const permit = await sendPermit(db, message.taskId);
  const recipients = checkMessage(permit, message);
  if (!config.sendKey) {
    throw new Refused("No AgentMail send key on this machine (CC_AGENTMAIL_SEND_KEY or the Keychain's \"control-center agentmail send key\", account control-center). Only the runner machine has one.");
  }
  const body = {
    to: recipients,
    subject: message.subject.trim(),
    ...(message.text?.trim() ? { text: message.text } : {}),
    ...(message.html?.trim() ? { html: message.html } : {}),
    ...(message.attachments?.length ? { attachments: message.attachments } : {}),
  };
  const size = Buffer.byteLength(JSON.stringify(body));
  if (size > MAX_REQUEST_BYTES) {
    throw new Refused(`The email is ${(size / 1048576).toFixed(1)} MB with its attachments; AgentMail takes 6 MB. Link a large file (cc-publish) instead of attaching it.`);
  }

  let claim;
  try {
    [claim] = await db("email_sends", {
      method: "POST",
      body: { task_id: permit.task.id, recurring_task_id: permit.template.id, inbox_id: permit.from, recipients, subject: body.subject },
    });
  } catch (err) {
    if (err.code === "23505") throw new Refused(`CC-${permit.task.id} has already sent its email; a task sends once. Ask the owner to send anything further from AgentMail.`);
    throw err;
  }

  let sent;
  try {
    const res = await fetch(`${config.agentMailUrl}/inboxes/${encodeURIComponent(permit.from)}/messages/send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.sendKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`AgentMail answered ${res.status}: ${text.slice(0, 500)}`);
    sent = JSON.parse(text);
    if (!sent.message_id) throw new Error(`AgentMail gave no message id: ${text.slice(0, 500)}`);
  } catch (err) {
    await db(`email_sends?id=eq.${claim.id}&message_id=is.null`, { method: "DELETE" }).catch(() => {});
    throw err;
  }
  await db(`email_sends?id=eq.${claim.id}`, { method: "PATCH", body: { message_id: sent.message_id, sent_at: new Date().toISOString() } });
  return { task: permit.task.id, from: permit.from, to: recipients, subject: body.subject, message_id: sent.message_id, thread_id: sent.thread_id };
}

// A human-approved CGS draft is separate from the CLI. No caller supplies a URL,
// body or recipients. Reload the claimed row and check the live version just before send.
export async function releaseSupportDraft(db, id, approval, config = settings(), request = fetch) {
  const [m] = await db("cgs_mail?id=eq."+id+"&approval_id=eq."+approval+"&result=is.null&reported=is.false");
  if (!m?.claimed_at || !config.sendKey || !m.snapshot) return "blocked";
  const s = m.snapshot;
  if(!await canReviewSupportDraft(s,config,request))return "blocked";
  const headers = {Authorization: "Bearer "+config.sendKey,"Content-Type":"application/json"};
  const [locked] = await db("cgs_mail?id=eq."+id+"&approval_id=eq."+approval+"&result=is.null&reported=is.false",
    {method:"PATCH",body:{result:"sending"}});
  if(!locked) return "blocked";
  const res = await request(`${config.agentMailUrl}/inboxes/${encodeURIComponent(s.inbox)}/drafts/${encodeURIComponent(s.draft)}/send`,
    {method:"POST",headers,body:"{}",signal:AbortSignal.timeout(12000)});
  if (!res.ok) return "uncertain";
  const sent = await res.json();
  if(!sent.message_id) return "uncertain";
  await db("email_drafts?id=eq."+m.draft_id+"&status=eq.draft", {method:"PATCH",body:{
    status:"sent",sent_by:"agentmail",sent_at:new Date().toISOString(),sent_message_id:sent.message_id
  }});
  return "sent";
}

export async function canReviewSupportDraft(s,config=settings(),request=fetch){
  if(!config.sendKey)return false;
  const url = `${config.agentMailUrl}/inboxes/${encodeURIComponent(s.inbox)}/drafts/${encodeURIComponent(s.draft)}`;
  const headers = {Authorization: "Bearer "+config.sendKey,"Content-Type":"application/json"};
  const current = await request(url,{headers,signal:AbortSignal.timeout(6000)});
  if(!current.ok) return false;
  const live = await current.json();
  if(live.updated_at!==s.version || live.draft_id!==s.draft || live.send_status ||
     live.text?.replace(/\r\n/g,"\n").trim()!==s.body.trim()) return false;
  return true;
}
