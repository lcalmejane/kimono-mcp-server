const util = require("./lib/util");
const lodash = require("lodash");
const nope = require("./nope");
export * from "./lib";

/** Configuration is described in lib/util.js and assets/config.json. */
const configPath = "./assets/config.json";

async function start() {
  const lazy = await import("./lazy.mjs");
  return util.run(configPath) + lazy.value + lodash + nope;
}

module.exports = { start };
