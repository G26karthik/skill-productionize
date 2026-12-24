export function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT || 3000),
    databasePath: env.DATABASE_PATH || './tallybill.db',
    adminToken: env.ADMIN_TOKEN || 'dev-admin',
    gatewayUrl: env.PAYMENT_GATEWAY_URL || 'http://127.0.0.1:4010',
    workerIntervalMs: Number(env.WORKER_INTERVAL_MS || 1000),
    allowPrivateWebhooks: env.ALLOW_PRIVATE_WEBHOOKS === '1',
  };
}
