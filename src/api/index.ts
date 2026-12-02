// The backend's Tauri commands, one typed wrapper each, as one object: `api.market(league, unit)`.
// Each area's commands and the types they answer with live in its own file here; import types from there.
import { marketCommands } from "./market";
import { spreadsCommands } from "./spreads";
import { appCommands } from "./app";
import { tradeCommands } from "./trade";
import { pobCommands } from "./pob";
import { charactersCommands } from "./characters";
import { treeCommands } from "./tree";
import { craftCommands } from "./craft";

export const api = {
  ...marketCommands,
  ...spreadsCommands,
  ...appCommands,
  ...tradeCommands,
  ...pobCommands,
  ...charactersCommands,
  ...treeCommands,
  ...craftCommands,
};
