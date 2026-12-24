import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { startWorker } from './worker.js';

const config = loadConfig();
const { db, server } = createApp(config);

startWorker(db, config.workerIntervalMs);
server.listen(config.port, () => console.log(`listening on ${config.port}`));
