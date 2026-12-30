// Public entry point for @agent-socket/sdk.

export { connect, endSession } from "./session.js"
export { exponentialBackoff, linearBackoff, noBackoff } from "./backoff.js"
export { defaultAgentsMd } from "./agents-md.js"
export { SealError, SEAL_HEADER, SEAL_KEY_PATH, checkSealKey, maxSealBytes } from "./seal.js"
export type { SealErrorCode } from "./seal.js"
export type {
  AgentMessage,
  AgentToken,
  ConnectOptions,
  DisconnectHandler,
  DisconnectInfo,
  ListedToken,
  ReconnectHandler,
  ReconnectInfo,
  Session,
  SessionChangeReason,
  SessionChangedHandler,
  SessionChangedInfo,
  Tool,
  ToolCallContext,
  ToolHandler,
  ToolResult,
} from "./types.js"
export type { DefaultAgentsMdOptions } from "./agents-md.js"
