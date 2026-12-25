/**
 * IPC Channel name constants.
 *
 * All channel names are defined here to avoid magic strings.
 * Each channel maps to a specific backend operation.
 */
export const IpcChannels = {
  // --- Map ---
  MAP_READ_FULL: "map:readFull",
  MAP_ADD_NODE: "map:addNode",
  MAP_UPDATE_NODE_STATUS: "map:updateNodeStatus",
  MAP_BATCH_DELETE: "map:batchDelete",

  // --- Config ---
  CONFIG_READ: "config:read",
  CONFIG_READ_RAW: "config:readRaw",
  CONFIG_WRITE: "config:write",
  CONFIG_UPDATE_AUTO_COMPACTION: "config:updateAutoCompaction",
  CONFIG_ADD_LLM: "config:addLLM",
  CONFIG_UPDATE_LLM: "config:updateLLM",
  CONFIG_DELETE_LLM: "config:deleteLLM",
  CONFIG_SET_ACTIVE_LLM: "config:setActiveLLM",
  CONFIG_UPDATE_CONTENT_GEN: "config:updateContentGen",
  CONFIG_TEST_LLM: "config:testLLM",
  CONFIG_LIST_MODELS: "config:listModels",
  CONFIG_LLM_CATALOG: "config:llmCatalog",
  CONFIG_RESEED: "config:reseed",

  // --- Chat sessions ---
  CHAT_LIST_SESSIONS: "chat:listSessions",
  CHAT_GET_SESSION: "chat:getSession",
  CHAT_CREATE_SESSION: "chat:createSession",
  CHAT_ACTIVATE_SESSION: "chat:activateSession",
  CHAT_DELETE_SESSION: "chat:deleteSession",
  CHAT_ARCHIVE_SESSION: "chat:archiveSession",
  CHAT_UPDATE_TITLE: "chat:updateTitle",
  CHAT_SET_SESSION_MODEL: "chat:setSessionModel",
  CHAT_GET_HISTORY: "chat:getHistory",
  CHAT_SEND: "chat:send",
  CHAT_ABORT: "chat:abort",
  CHAT_GET_GUIDANCE: "chat:guidance",

  // --- Share ---
  SHARE_EXPORT_SUBTREE: "share:exportSubtree",
  SHARE_EXPORT_FULL: "share:exportFull",
  SHARE_PREVIEW_IMPORT: "share:previewImport",
  SHARE_IMPORT_SUBTREE: "share:importSubtree",

  // --- History ---
  HISTORY_LIST_COMMITS: "history:listCommits",
  HISTORY_REVERT: "history:revert",
  HISTORY_PREVIEW_COMMIT: "history:previewCommit",

  // --- Git ---
  GIT_STATUS: "git:status",

  // --- Pages (HTML content read) ---
  PAGE_READ: "page:read",

  // --- Content search (full-text search over node HTML) ---
  CONTENT_SEARCH: "content:search",

  // --- Node guidance ---
  NODE_GET_GUIDANCE: "node:getGuidance",

  // --- View-state sync (cross-device UI state) ---
  VIEW_STATE_GET: "view-state:get",
  VIEW_STATE_PUT: "view-state:put",

  // --- Auth (desktop mode: simplified) ---
  AUTH_STATUS: "auth:status",
  AUTH_LOGIN: "auth:login",
  AUTH_LOGOUT: "auth:logout",

  // --- Desktop-only ---
  DESKTOP_SELECT_DATA_DIR: "desktop:selectDataDir",
  DESKTOP_GET_DATA_DIR: "desktop:getDataDir",
  /** 只返回选中的目录路径，不重启后端（F05 接入已有地图目录）。 */
  DESKTOP_PICK_DIRECTORY: "desktop:pickDirectory",
} as const;

export type IpcChannel = typeof IpcChannels[keyof typeof IpcChannels];
