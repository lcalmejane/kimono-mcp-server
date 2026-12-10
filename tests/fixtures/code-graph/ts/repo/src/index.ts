import { helper, Util } from "./util";
import type { Config } from "./types/config.js";
import * as api from "./api";
import React from "react";
import { missing } from "./missing";
import "./.cache/setup";

// Usage notes live in docs/guide.md
const logo = "assets/logo.png";
const label = "hello/world";

export function main(config: Config): string {
  const util = new Util();
  return helper(util.name(config.name)) + api.version + logo + label + String(React) + String(missing);
}
