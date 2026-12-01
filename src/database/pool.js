let pool;
let PoolConstructor;

export function databaseConfigured(env = process.env) {
  return Boolean(String(env.DATABASE_URL || '').trim());
}

export async function getPool(env = process.env) {
  if (!databaseConfigured(env)) {
    const error = new Error('DATABASE_URL is not configured.');
    error.code = 'DATABASE_NOT_CONFIGURED';
    throw error;
  }

  if (!pool) {
    const pg = await import('pg');
    PoolConstructor = pg.default?.Pool || pg.Pool;
    const sslEnabled = String(env.DATABASE_SSL || 'false').toLowerCase() === 'true';
    pool = new PoolConstructor({
      connectionString: env.DATABASE_URL,
      max: Number.parseInt(env.DATABASE_POOL_MAX || '5', 10),
      idleTimeoutMillis: Number.parseInt(env.DATABASE_IDLE_TIMEOUT_MS || '30000', 10),
      connectionTimeoutMillis: Number.parseInt(env.DATABASE_CONNECTION_TIMEOUT_MS || '10000', 10),
      ...(sslEnabled ? {
        ssl: {
          rejectUnauthorized: String(env.DATABASE_SSL_REJECT_UNAUTHORIZED || 'true').toLowerCase() !== 'false'
        }
      } : {})
    });
    pool.on('error', (error) => {
      console.error('Unexpected idle PostgreSQL client error:', error.message);
    });
  }

  return pool;
}

export async function closePool() {
  if (pool) {
    const current = pool;
    pool = undefined;
    await current.end();
  }
}

export async function checkDatabase() {
  const client = await (await getPool()).connect();
  try {
    const result = await client.query('SELECT current_database() AS database, NOW() AS database_time, version() AS version');
    return { ok: true, ...result.rows[0] };
  } finally {
    client.release();
  }
}
