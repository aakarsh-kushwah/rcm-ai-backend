const pino = require("pino");

const isDev = process.env.NODE_ENV !== "production";

function getDevTransport() {
  if (!isDev) return undefined;
  try {
    require.resolve("pino-pretty");
    return {
      target: "pino-pretty",
      options: { colorize: true, translateTime: "SYS:standard" }
    };
  } catch (_) {
    return undefined;
  }
}

const transport = getDevTransport();

const logger = pino(
  {
    level: process.env.LOG_LEVEL || (isDev ? "debug" : "info"),
    base: { service: "titan-core", env: process.env.NODE_ENV || "development" }
  },
  transport ? pino.transport(transport) : undefined
);

// Support both `const logger = require('./logger')` and `const { logger } = require('./logger')`
logger.logger = logger;

module.exports = logger;