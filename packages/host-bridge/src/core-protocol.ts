/**
 * Local Core Service RPC protocol (shared by Electron main, Tauri v2 Rust shell
 * and the headless Node/Bun core sidecar).
 *
 * Designed as newline-delimited JSON-RPC over stdio OR authenticated loopback
 * HTTP (127.0.0.1 + per-launch bearer token), so heavy document engines
 * (docx-engine, pptx-engine, xlsx-gateway, pdf2docx, agent-core, ai-provider,
 * SQLite file index, MCP) run identically regardless of which desktop shell
 * hosts the renderer.
 */

export const CORE_PROTOCOL_VERSION = 1

export type CoreMethod =
  | 'core.ping'
  | 'core.info'
  | 'fs.stat'
  | 'fs.listDir'
  | 'doc.inspect'
  | 'ai.providers'
  | 'ai.getSettings'
  | 'search.query'

export interface CoreRequest<TParams = Record<string, unknown>> {
  readonly version: typeof CORE_PROTOCOL_VERSION
  readonly id: string
  readonly method: CoreMethod
  readonly params?: TParams
}

export interface CoreSuccessResponse<TResult = unknown> {
  readonly version: typeof CORE_PROTOCOL_VERSION
  readonly id: string
  readonly ok: true
  readonly result: TResult
}

export interface CoreErrorResponse {
  readonly version: typeof CORE_PROTOCOL_VERSION
  readonly id: string
  readonly ok: false
  readonly error: {
    readonly code: string
    readonly message: string
  }
}

export type CoreResponse<TResult = unknown> = CoreSuccessResponse<TResult> | CoreErrorResponse

export function createCoreRequest<TParams extends Record<string, unknown>>(
  id: string,
  method: CoreMethod,
  params?: TParams,
): CoreRequest<TParams> {
  return {
    version: CORE_PROTOCOL_VERSION,
    id,
    method,
    ...(params ? { params } : {}),
  }
}
