import { DEFAULT_AI_PANEL_PREFS, normalizeAiPanelPrefs } from '@genoffice/ui/ai-panel-prefs'
import { ipcMain } from 'electron'
import { abortOnDestroyed } from '@genoffice/electron-utils'
import {
  defaultAiSettings,
  sanitizeAiSettings,
  streamForProvider,
  type AiStreamChunk,
} from '@genoffice/ai-provider'
import { z } from 'zod'
import { AI_CHANNELS as ai } from '../shared/api'

const turn = z.object({
  requestId: z.string().uuid(),
  system: z.string().max(6000),
  messages: z.tuple([z.object({ role: z.literal('user'), text: z.string().max(32000) })]),
})

/** Standalone dev has no shell AI handlers. Uses the configured BYOK provider. */
export function registerStandaloneAi(): void {
  const active = new Map<string, AbortController>()
  let settings = defaultAiSettings()
  let panelPrefs = DEFAULT_AI_PANEL_PREFS
  ipcMain.handle(ai.settings, () => settings)
  ipcMain.handle(ai.setSettings, ({ sender, senderFrame }, value: unknown) => {
    if (senderFrame !== sender.mainFrame) return
    const next = sanitizeAiSettings(value)
    if (!next) return
    settings = next
    sender.send(ai.settingsChanged)
  })
  ipcMain.handle(ai.panelPrefs, () => panelPrefs)
  ipcMain.handle(ai.setPanelPrefs, ({ sender, senderFrame }, patch: { side?: unknown }) => {
    if (senderFrame !== sender.mainFrame) return panelPrefs
    panelPrefs = normalizeAiPanelPrefs({ ...panelPrefs, side: patch?.side })
    sender.send(ai.panelPrefsChanged, panelPrefs)
    return panelPrefs
  })
  ipcMain.handle(ai.status, () => ({ loggedIn: false }))
  ipcMain.handle(ai.login, () => undefined)
  ipcMain.handle(ai.cancel, ({ sender }, id: unknown) => {
    if (typeof id === 'string') active.get(`${sender.id}:${id}`)?.abort()
  })
  ipcMain.handle(ai.stream, async ({ sender, senderFrame }, input: unknown) => {
    if (senderFrame !== sender.mainFrame) throw new Error('Invalid whiteboard AI frame.')
    const { requestId, system, messages } = turn.parse(input)
    const key = `${sender.id}:${requestId}`
    const send = (chunk: Omit<AiStreamChunk, 'requestId'>) => {
      if (!sender.isDestroyed()) sender.send(ai.chunk, { requestId, ...chunk })
    }
    const provider = settings.provider
    const config = settings.providers[provider]
    if (!config || (provider !== 'codex' && provider !== 'custom' && !config.apiKey)) {
      send({ type: 'error', error: 'Configure an AI provider API key in Settings first.' })
      return
    }
    const controller = new AbortController()
    active.set(key, controller)
    const unwatch = abortOnDestroyed(sender, controller)
    try {
      let stopReason: string | undefined
      let lastPing = 0
      await streamForProvider(provider, config, system, messages, [], 4096, {
        signal: controller.signal,
        onDelta: (text) => send({ type: 'delta', text }),
        onToolCall: () => {},
        onStopReason: (reason) => {
          stopReason = reason
        },
        onActivity: () => {
          if (Date.now() - lastPing < 5000) return
          lastPing = Date.now()
          send({ type: 'ping' })
        },
      })
      send({ type: 'done', stopReason })
    } catch (error) {
      if (controller.signal.aborted) send({ type: 'done' })
      else {
        send({ type: 'error', error: error instanceof Error ? error.message : String(error) })
      }
    } finally {
      unwatch()
      active.delete(key)
    }
  })
}
