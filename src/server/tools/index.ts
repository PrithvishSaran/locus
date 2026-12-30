import { webFetch, webSearch } from "./web";
import { runJs } from "./js";
import { renderApp, renderUi } from "./ui";
import { artifactCreate, artifactEdit, artifactRead } from "./artifacts";
import { askUser, memorySave, memorySearch, projectSearch, readBlob } from "./misc";
import { imageSearch } from "./images";
import { toolSearch, useTool } from "../connectors/tools";
import { pythonTool } from "../python/tool";
import { skillTool } from "../skills/tool";
import type { ToolDef } from "./types";

/** Listed in every chat prompt, in this order: it is part of the prefix the model's cache keeps. */
export const CHAT_TOOLS: ToolDef[] = [webSearch, webFetch, runJs, pythonTool, renderUi, renderApp, artifactCreate, artifactEdit, memorySearch, memorySave, askUser, readBlob, skillTool, toolSearch, useTool] as ToolDef[];
export const CHAT_UNLISTED: ToolDef[] = [artifactRead, imageSearch, projectSearch] as ToolDef[];
