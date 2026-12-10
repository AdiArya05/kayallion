import { readFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { Pool } from 'pg';

function transientConnection(error) {
  return ['53300', '57P03', '08006', '57P01', 'ECONNRESET', 'ETIMEDOUT'].includes(error.code) ||
    /connection (?:timeout|terminated)|timeout exceeded when trying to connect/i.test(error.message);
}

async function retryConnection(work, shouldRetry = transientConnection) {
  const deadline = Date.now() + 11_000;
  for (let attempt = 0; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= 6 || !shouldRetry(error) || Date.now() >= deadline) throw error;
      const delay = Math.min(2000, 180 * 2 ** attempt);
      await setTimeout(delay + Math.random() * delay);
    }
  }
}

export function connectSupabase(env = process.env) {
  const { SEA_LION_SUPABASE_PROJECT: project, SEA_LION_DATABASE_HOST: host, SEA_LION_DATABASE_PASSWORD: password } = env;
  if (!project || !host || !password) return null;
  const serverless = env.VERCEL === '1' || env.SEA_LION_HOSTED === '1';
  const { SEA_LION_GATEWAY_TOKEN: gatewayToken, SEA_LION_SUPABASE_PUBLIC_KEY: publicKey } = env;
  const httpRooms = Boolean(serverless && gatewayToken && publicKey);
  const pool = new Pool({
    host,
    port: serverless ? 6543 : 5432,
    database: 'postgres',
    user: 'sea_lion_app.' + project,
    password,
    ssl: { rejectUnauthorized: true, ca: readFileSync(new URL('./supabase-ca.pem', import.meta.url), 'utf8') },
    max: serverless ? 1 : 2,
    connectionTimeoutMillis: serverless ? 4000 : 6000,
    query_timeout: 10_000,
    idleTimeoutMillis: serverless ? 2000 : 10_000,
  });
  pool.on('error', () => console.warn('Supabase connection dropped. The next sync will retry.'));
  async function record(client, { scores, picks }) {
    await client.query(`
      insert into sea_lion.runs (room, player, name, score, beat_bot, mode, finished, rule_version)
      select room, player, name, score, beat_bot, mode, finished, rule_version
      from jsonb_to_recordset($1::jsonb) as records(
        room text, player uuid, name text, score integer, beat_bot integer, mode text, finished bigint, rule_version integer
      ) on conflict (room, player) do nothing
    `, [JSON.stringify(scores)]);
    await client.query(`
      insert into sea_lion.answer_picks (room, question, player, answer)
      select room, question, player, answer
      from jsonb_to_recordset($1::jsonb) as records(room text, question text, player uuid, answer text)
      on conflict (room, question, player) do nothing
    `, [JSON.stringify(picks)]);
  }
  function transaction(work) {
    let commitStarted = false;
    return retryConnection(async () => {
      const client = await pool.connect();
      let broken;
      let began = false;
      const onError = (error) => { broken = error; };
      client.on('error', onError);
      try {
        await client.query('begin');
        began = true;
        await client.query("set local statement_timeout = '8s'");
        const result = await work(client);
        commitStarted = true;
        await client.query('commit');
        return result;
      } catch (error) {
        if (transientConnection(error)) broken ||= error;
        if (began && !broken) await client.query('rollback').catch((rollbackError) => { broken = rollbackError; });
        throw error;
      } finally {
        client.removeListener('error', onError);
        client.release(broken);
      }
    }, (error) => !commitStarted && transientConnection(error));
  }

  async function room(client, code, lock = false) {
    const { rows } = await client.query(
      'select state from sea_lion.rooms where code = $1 and updated_at >= now() - interval \'14 days\'' +
      (lock ? ' for update' : ''), [code],
    );
    return rows[0]?.state;
  }
  async function gateway(action, payload) {
    const response = await fetch('https://' + project + '.supabase.co/rest/v1/rpc/kayallion_room_gateway', {
      method: 'POST',
      headers: { apikey: publicKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ access_token: gatewayToken, action, payload }),
      signal: AbortSignal.timeout(17_000),
    });
    if (!response.ok) {
      console.warn('Supabase room gateway returned HTTP ' + response.status + '.');
      throw Object.assign(new Error('The room is busy. Try again in a moment.'), { status: 503 });
    }
    return response.json();
  }

  async function withHttpRoom(code, work) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const existing = code ? (await gateway('state', { code })).room : null;
      const expectedVersion = existing?.version ?? null;
      const changes = { room: existing, writes: new Map(), completed: [] };
      const result = await work(changes);
      if (!changes.writes.size && !changes.completed.length) return result;
      const writes = Array.from(changes.writes, ([code, state]) => ({ code, state }));
      const saved = await gateway('commit', { code, expectedVersion, writes, completed: changes.completed });
      if (saved.committed) return result;
      await setTimeout(20 + Math.random() * 100);
    }
    throw Object.assign(new Error('The room changed while saving. Try again.'), { status: 503 });
  }
  return {
    httpRooms,
    async room(code) {
      if (httpRooms) return (await gateway('state', { code })).room;
      return retryConnection(() => room(pool, code));
    },
    joinRoom: (code, player, capacity) => gateway('join', { code, keyHash: player.keyHash, player, capacity }),
    submitGuess: (code, keyHash, round, guess) => gateway('guess', { code, keyHash, round, guess }),
    claimExpiry: (code, keyHash) => gateway('claim_expiry', { code, keyHash }),
    async roomVersion(code, playerHash) {
      if (httpRooms) return gateway('version', { code, keyHash: playerHash });
      const { rows } = await retryConnection(() => pool.query(`
        select (state->>'version')::int as version, state->>'phase' as phase,
          (state->>'closes')::double precision as closes
        from sea_lion.rooms
        where code = $1 and updated_at >= now() - interval '14 days'
          and state->'players' @> jsonb_build_array(jsonb_build_object('keyHash', $2::text))
      `, [code, playerHash]));
      return rows[0];
    },
    async limit(bucket, maximum) {
      if (httpRooms) return (await gateway('limit', { bucket, maximum })).allowed;
      const { rowCount } = await retryConnection(() => pool.query(`
        insert into sea_lion.daily_limits (bucket, used) values ($1, 1)
        on conflict (bucket, day) do update set used = daily_limits.used + 1
        where daily_limits.used < $2
      `, [bucket, maximum]), (error) => error.code === '53300' || error.code === '57P03');
      return rowCount > 0;
    },
    async withRoom(code, work) {
      if (httpRooms) return withHttpRoom(code, work);
      return transaction(async (client) => {
        const existing = code ? await room(client, code, true) : null;
        const changes = { room: existing, writes: new Map(), completed: [] };
        const result = await work(changes);
        for (const [key, state] of changes.writes) {
          if (key === existing?.code) {
            await client.query('update sea_lion.rooms set updated_at = now(), state = $2 where code = $1', [key, state]);
          } else {
            await client.query('insert into sea_lion.rooms (code, state) values ($1, $2)', [key, state]);
          }
        }
        for (const ride of changes.completed) await record(client, ride);
        return result;
      });
    },
    async leaderboard(mode, ruleVersion) {
      if (httpRooms) return gateway('leaderboard', { mode, ruleVersion });
      const { rows } = await retryConnection(() => pool.query(`
        select name, score, beat_bot as "beatBot", finished::double precision as finished
        from sea_lion.runs where mode = $1 and rule_version = $2
        order by score desc, beat_bot desc, finished limit 12
      `, [mode, ruleVersion]));
      return rows;
    },
    async popularity() {
      if (httpRooms) return gateway('popularity', {});
      const { rows } = await retryConnection(() => pool.query(`
        select question, answer, count(*)::int as picks
        from sea_lion.answer_picks group by question, answer
      `));
      return rows;
    },
    record: (ride) => transaction((client) => record(client, ride)),
  };
}
