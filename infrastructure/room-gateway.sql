create table if not exists sea_lion.gateway_credentials (
  token_hash bytea primary key
);
alter table sea_lion.gateway_credentials enable row level security;
revoke all on sea_lion.gateway_credentials from public, anon, authenticated;

create or replace function sea_lion.room_gateway(access_token text, action text, payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $gateway$
declare
  room_code text := payload->>'code';
  room_state jsonb;
  player jsonb;
  candidate jsonb;
  player_id text;
  now_ms double precision;
  ready boolean;
  ride jsonb;
  data jsonb;
  capacity_ok boolean;
  expected_version int;
begin
  if access_token is null or not exists (
    select 1 from sea_lion.gateway_credentials
    where token_hash = extensions.digest(access_token, 'sha256')
  ) then
    raise insufficient_privilege using message = 'Room gateway authentication required.';
  end if;
  if action = 'limit' then
    insert into sea_lion.daily_limits (bucket, used) values (payload->>'bucket', 1)
    on conflict (bucket, day) do update set used = daily_limits.used + 1
    where daily_limits.used < (payload->>'maximum')::int returning true into capacity_ok;
    return jsonb_build_object('allowed', coalesce(capacity_ok, false));
  elsif action = 'popularity' then
    select coalesce(jsonb_agg(to_jsonb(picks)), '[]'::jsonb) into data
    from (select question, answer, count(*)::int as picks from sea_lion.answer_picks group by question, answer) picks;
    return data;
  elsif action = 'leaderboard' then
    select coalesce(jsonb_agg(to_jsonb(scores)), '[]'::jsonb) into data
    from (select name, score, beat_bot as "beatBot", finished::double precision as finished
      from sea_lion.runs where mode = payload->>'mode' and rule_version = (payload->>'ruleVersion')::int
      order by score desc, beat_bot desc, finished limit 12) scores;
    return data;
  elsif action = 'commit' then
    expected_version := (payload->>'expectedVersion')::int;
    if expected_version is not null then
      select state into room_state from sea_lion.rooms where code = room_code for update;
      if room_state is null or (room_state->>'version')::int <> expected_version then
        return jsonb_build_object('committed', false);
      end if;
    end if;
    for candidate in select value from jsonb_array_elements(payload->'writes') loop
      if expected_version is not null and candidate->>'code' = room_code then
        update sea_lion.rooms set state = candidate->'state', updated_at = clock_timestamp() where code = room_code;
      else
        insert into sea_lion.rooms (code, state) values (candidate->>'code', candidate->'state');
      end if;
    end loop;
    for ride in select value from jsonb_array_elements(payload->'completed') loop
      insert into sea_lion.runs (room, player, name, score, beat_bot, mode, finished, rule_version)
      select records.room, records.player, records.name, records.score, records.beat_bot,
        records.mode, records.finished, records.rule_version
      from jsonb_to_recordset(ride->'scores') as records(
        room text, player uuid, name text, score int, beat_bot int, mode text, finished bigint, rule_version int
      ) on conflict on constraint runs_pkey do nothing;
      insert into sea_lion.answer_picks (room, question, player, answer)
      select records.room, records.question, records.player, records.answer
      from jsonb_to_recordset(ride->'picks') as records(room text, question text, player uuid, answer text)
      on conflict on constraint answer_picks_pkey do nothing;
    end loop;
    return jsonb_build_object('committed', true);
  end if;

  if room_code is null or room_code !~ '^[A-Z2-9]{5}$' then
    return jsonb_build_object('status', 404, 'error', 'Room not found. Double-check the code.');
  end if;

  if action = 'version' then
    select state into room_state from sea_lion.rooms
    where code = room_code and updated_at >= now() - interval '14 days'
      and state->'players' @> jsonb_build_array(jsonb_build_object('keyHash', payload->>'keyHash'));
    return case when room_state is null then '{}'::jsonb else jsonb_build_object(
      'version', (room_state->>'version')::int,
      'phase', room_state->>'phase',
      'closes', (room_state->>'closes')::double precision
    ) end;
  elsif action = 'state' then
    select state into room_state from sea_lion.rooms
    where code = room_code and updated_at >= now() - interval '14 days';
    return jsonb_build_object('room', room_state);
  elsif action not in ('join', 'guess', 'claim_expiry') or action is null then
    return jsonb_build_object('status', 400, 'error', 'Invalid room operation.');
  end if;

  select state into room_state from sea_lion.rooms
  where code = room_code and updated_at >= now() - interval '14 days' for update;
  if room_state is null then
    return jsonb_build_object('status', 404, 'error', 'Room not found. Double-check the code.');
  end if;
  now_ms := extract(epoch from clock_timestamp()) * 1000;

  select p into player from jsonb_array_elements(room_state->'players') as p
  where p->>'keyHash' = payload->>'keyHash' limit 1;

  if action = 'join' then
    if player is not null then
      return jsonb_build_object('status', 201, 'room', room_state, 'player', player);
    end if;
    if room_state->>'mode' <> 'room' then
      return jsonb_build_object('status', 409, 'error', 'This is a solo run.');
    end if;
    if room_state->>'phase' <> 'lobby' then
      return jsonb_build_object('status', 409, 'error', 'This room has started. Ask the host for a fresh room.');
    end if;
    if jsonb_array_length(room_state->'players') >= (payload->>'capacity')::int then
      return jsonb_build_object('status', 409, 'error', 'That room is full.');
    end if;
    candidate := payload->'player';
    if candidate->>'name' = '' then
      candidate := candidate || jsonb_build_object(
        'name', 'Guest ' || (jsonb_array_length(room_state->'players') + 1),
        'nameKey', 'guest' || (jsonb_array_length(room_state->'players') + 1)
      );
    end if;
    if exists (select 1 from jsonb_array_elements(room_state->'players') as p
        where coalesce(p->>'nameKey', regexp_replace(lower(p->>'name'), '[^[:alnum:]]', '', 'g')) = candidate->>'nameKey') then
      return jsonb_build_object('status', 409, 'error', 'That nickname is taken in this room.');
    end if;
    room_state := jsonb_set(room_state, '{players}', room_state->'players' || jsonb_build_array(candidate));
    player := candidate;
  elsif player is null then
    return jsonb_build_object('status', 401, 'error', 'Join this room to play.');
  elsif action = 'claim_expiry' then
    if room_state->>'phase' <> 'open' or (room_state->>'closes')::double precision > now_ms
      or coalesce((room_state->>'expiryClaimUntil')::double precision, 0) > now_ms then
      return jsonb_build_object('claimed', false, 'room', room_state);
    end if;
    room_state := jsonb_set(room_state, '{expiryClaimUntil}', to_jsonb(now_ms + 5000));
    update sea_lion.rooms set state = room_state where code = room_code;
    return jsonb_build_object('claimed', true, 'room', room_state);
  else
    player_id := player->>'id';
    if (room_state->>'index')::int is distinct from (payload->>'round')::int then
      return jsonb_build_object('status', 409, 'error', 'That guess belongs to a previous round.');
    end if;
    if (room_state->'guesses') ? player_id then
      select room_state->>'phase' = 'open' and count(*) = jsonb_array_length(room_state->'players') into ready
      from jsonb_object_keys(room_state->'guesses');
      return jsonb_build_object('status', 200, 'room', room_state, 'ready', ready);
    end if;
    if room_state->>'phase' <> 'open' or (room_state->>'closes')::double precision <= now_ms then
      return jsonb_build_object('status', 409, 'error', 'The round has closed.');
    end if;
    if coalesce((room_state #>> array['pendingGuesses', player_id, 'until'])::double precision, 0) > now_ms then
      return jsonb_build_object('status', 409, 'error', 'Your answer is still being checked.');
    end if;
    room_state := jsonb_set(room_state, array['guesses', player_id], payload->'guess');
    select count(*) = jsonb_array_length(room_state->'players') into ready
    from jsonb_object_keys(room_state->'guesses');
  end if;

  room_state := jsonb_set(room_state, '{version}', to_jsonb((room_state->>'version')::int + 1));
  update sea_lion.rooms set state = room_state, updated_at = clock_timestamp() where code = room_code;
  return jsonb_build_object('status', case when action = 'join' then 201 else 200 end,
    'room', room_state, 'player', player, 'ready', coalesce(ready, false));
end;
$gateway$;

revoke all on function sea_lion.room_gateway(text, text, jsonb) from public, authenticated;
grant usage on schema sea_lion to anon;
grant execute on function sea_lion.room_gateway(text, text, jsonb) to anon;

create or replace function public.kayallion_room_gateway(access_token text, action text, payload jsonb)
returns jsonb
language sql
security invoker
set search_path = ''
as $gateway$
  select sea_lion.room_gateway(access_token, action, payload);
$gateway$;

revoke all on function public.kayallion_room_gateway(text, text, jsonb) from public, authenticated;
grant execute on function public.kayallion_room_gateway(text, text, jsonb) to anon;
