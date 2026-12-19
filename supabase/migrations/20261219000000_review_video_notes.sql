-- An optional interval and normalized pen strokes belong to a particular note on a particular
-- version. Its existing still contains the marks. Removing the note also removes that one still.
alter table task_comments
  add column timecode_end real,
  add column drawing jsonb,
  add constraint review_video_note check (
    (timecode_end is null and drawing is null)
    or (review_id is not null and review_kind is not distinct from 'note'
        and timecode is not null and timecode between 0 and 1000000
        and (timecode_end is null or (timecode_end > timecode and timecode_end <= 1000000))
        and (drawing is null or (still_url is not null and jsonb_typeof(drawing) = 'array'
             and jsonb_array_length(drawing) between 1 and 32 and octet_length(drawing::text) <= 150000)))
  );

-- Show hundredths for intervals and drawings to distinguish adjacent frames. Start from the
-- digits the page receives and round before splitting. Existing point labels stay as they were.
create function review_range_time(t real) returns text
language sql stable strict set search_path = public as $$
  select (cs / 6000)::text || ':' || lpad((cs / 100 % 60)::text, 2, '0') || '.' || lpad((cs % 100)::text, 2, '0')
    from (select floor(t::text::float8 * 100 + 0.5)::integer as cs) as clock;
$$;
revoke all on function review_range_time(real) from public, anon, authenticated;
grant execute on function review_range_time(real) to service_role;

-- Keep the existing transaction, retry keys and inbound outcomes. Only the per-note label and
-- the description of the still change, so decisions from the page and a batch travel identically.
create or replace function decide_review(p_review bigint, p_status text, p_name text, p_message text default null, p_key text default null,
                              p_close boolean default false) returns jsonb
language plpgsql set search_path = public as $$
declare
  r reviews;
  current_version integer;
  completed boolean := false;
  picked bigint[];
  lines text;
  v_message text := nullif(btrim(coalesce(p_message, '')), '');
  v_body text;
begin
  if p_status not in ('approved', 'changes_requested') then
    raise exception 'decide_review: unknown status %', p_status;
  end if;
  select * into r from reviews where id = p_review for update;
  if not found then
    raise exception 'review % not found', p_review;
  end if;

  if p_key is not null then
    if r.decision_key = p_key then
      return jsonb_build_object('replayed', true, 'status', r.status, 'decided_by', r.decided_by, 'decided_at', r.decided_at,
                                'completed_task', coalesce(r.decision_completed, false));
    end if;
    if exists (select 1 from task_comments where review_id = r.id and review_kind = 'decision' and client_key = p_key) then
      return jsonb_build_object('stale', true, 'status', r.status, 'decided_by', r.decided_by, 'decided_at', r.decided_at);
    end if;
  end if;

  if not r.is_current then
    select version into current_version from reviews where piece_id = r.piece_id and is_current;
  end if;

  -- A task that was cancelled in the meantime stays cancelled.
  if p_close or (p_status = 'approved' and r.completes_task) then
    update tasks set status = 'done', question = null where id = r.task_id and status not in ('done', 'cancelled');
    completed := found;
  end if;

  update reviews
    set status = p_status, decided_by = p_name, decided_at = now(), decision_key = p_key, decision_completed = completed
    where id = r.id;

  -- The notes still waiting, in the order the page lists them. Exactly these are marked: one being written
  -- at this moment isn't among them, and waits for the next decision.
  select array_agg(n.id), string_agg(
           '- ' || case when n.timecode_end is not null then
                          '[' || review_range_time(n.timecode) || '–' || review_range_time(n.timecode_end) || '] '
                        when n.drawing is not null then '[' || review_range_time(n.timecode) || '] '
                        else coalesce('[' || review_timecode_label(n.timecode) || '] ', '') end
                || case when n.quote is null or n.quote = '' then '' else
                     'On "' || case when length(regexp_replace(n.quote, '\s+', ' ', 'g')) > 160
                                    then left(regexp_replace(n.quote, '\s+', ' ', 'g'), 157) || '...'
                                    else regexp_replace(n.quote, '\s+', ' ', 'g') end || '": ' end
                || n.body
                || case when n.author_name is distinct from p_name then ' (' || coalesce(n.author_name, 'someone') || ')' else '' end
                || case when n.still_url is null or n.still_url = '' then ''
                        when n.drawing is not null then ' marked frame: ' || n.still_url
                        else ' frame: ' || n.still_url end,
           E'\n' order by n.timecode nulls first, n.quote_start nulls first, n.created_at)
    into picked, lines
    from task_comments n
    where n.review_id = r.id and n.review_kind = 'note' and n.bundled_at is null;
  if picked is not null then
    update task_comments set bundled_at = now() where id = any(picked);
  end if;

  v_body := concat_ws(E'\n\n',
    case when p_status = 'approved' then 'Approved "' else 'Changes requested on "' end || r.title || '"'
      -- The agent should know when the decision is about a version that no longer counts.
      || case when r.is_current then '' else
           ' (version ' || r.version || ', superseded' || coalesce(' by version ' || current_version, '') || ')' end
      || coalesce(': ' || v_message, '.'),
    'Notes:' || E'\n' || lines,
    case
      -- Changes requested, and the task ends here: the one case where the session must not do what it
      -- otherwise does with a "changes requested", so it is said whether or not the task was still open.
      when p_close and p_status = 'changes_requested' then
        'The changes are being made as separate work, not on CC-' || r.task_id || ': don''t make or publish another version here. '
        || case when completed then 'This decision closes CC-' || r.task_id || ': it''s now marked done, so there''s nothing more to do on it.'
                else 'CC-' || r.task_id || ' is already closed, so there''s nothing more to do on it.' end
      when completed and p_status = 'approved' then
        'This approval completes CC-' || r.task_id || ': it''s now marked done, so there''s nothing more to do on it.'
    end);

  -- The agent's copy of the review. Undelivered, so the inbox and the runner pick it up as they always have.
  insert into task_comments (task_id, author, author_name, body, review_id, review_kind, client_key)
    values (r.task_id, 'reviewer', p_name, v_body, r.id, 'decision', p_key);

  if completed then
    insert into task_events (task_id, kind, body, actor)
      values (r.task_id, 'status',
              'done: ' || p_name || case when p_status = 'approved' then ' approved "' else ' sent back "' end || r.title || '"'
                || case when p_status = 'approved' then '' else '; the rework is separate work' end,
              'reviewer');
  end if;

  return jsonb_build_object('replayed', false, 'status', p_status, 'decided_by', p_name, 'decided_at', now(),
                            'completed_task', completed, 'notes', coalesce(array_length(picked, 1), 0));
end $$;

revoke all on function decide_review(bigint, text, text, text, text, boolean) from public, anon, authenticated;
grant execute on function decide_review(bigint, text, text, text, text, boolean) to service_role;
