'use strict';

const { Sequelize, QueryTypes } = require('sequelize');
const dbConfigAll = require('./config/config.json');

const env = process.env.NODE_ENV || 'production';
const baseConfig = dbConfigAll[env] || dbConfigAll.production || {};

const sequelize = baseConfig.use_env_variable && process.env[baseConfig.use_env_variable]
  ? new Sequelize(process.env[baseConfig.use_env_variable], {
      ...baseConfig,
      logging: false
    })
  : new Sequelize(
      process.env.DB_NAME || baseConfig.database,
      process.env.DB_USER || baseConfig.username,
      process.env.DB_PASSWORD || baseConfig.password,
      {
        ...baseConfig,
        host: process.env.DB_HOST || baseConfig.host,
        port: process.env.DB_PORT ? Number(process.env.DB_PORT) : baseConfig.port,
        logging: false
      }
    );

const MIGRATIONS_TO_MARK_DONE = [
  '20260914193520-add-last-known-live-start-time-to-channels.js',
  '20260915065558-add-last-known-live-start-time-again-to-channels.js'
];

async function run() {
  let exitCode = 0;
  try {
    await sequelize.authenticate();

    for (const migrationName of MIGRATIONS_TO_MARK_DONE) {
      await sequelize.query(
        `INSERT INTO SequelizeMeta (name)
         VALUES (:name)
         ON DUPLICATE KEY UPDATE name = VALUES(name)`,
        {
          replacements: { name: migrationName },
          type: QueryTypes.INSERT
        }
      );
    }

    console.log('marked as done:', MIGRATIONS_TO_MARK_DONE.join(', '));
  } catch (err) {
    exitCode = 1;
    console.error('[SequelizeMeta repair failed]:', err.message);
  } finally {
    await sequelize.close().catch(() => {});
    process.exit(exitCode);
  }
}

run();