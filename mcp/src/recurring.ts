import { createClient } from "@supabase/supabase-js";

// Recurring tasks: Postgres decides what's due and makes each occurrence's task once
// (spawn_recurring_tasks), so this only has to call it. Every minute, so a task appears at its time;
// a run that fires twice makes nothing twice, and one that comes late still makes the latest occurrence.
export async function spawnRecurringTasks(env: Env, at = Date.now()) {
  const db = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false },
    global: { headers: { "x-cc-client": "cron" } },
  });
  const { data, error } = await db.rpc("spawn_recurring_tasks", { p_now: new Date(at).toISOString() });
  if (error) throw new Error(error.message);
  for (const made of data ?? []) console.log(`recurring: R-${made.recurring_task_id} made CC-${made.task_id} for ${made.occurrence}`);
  return data ?? [];
}

export const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"] as const;
