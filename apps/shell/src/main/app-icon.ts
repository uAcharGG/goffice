import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app, nativeImage, type NativeImage } from 'electron'

let cachedIcon: string | NativeImage | undefined

/**
 * Resolves the Goffice application icon so Windows taskbar, Alt+Tab and
 * child windows use the bundled app icon even in unpackaged dev runs instead
 * of falling back to Electron's default atom icon.
 */
export function resolveWindowIcon(): string | NativeImage | undefined {
  if (cachedIcon !== undefined) return cachedIcon
  const appPath = app.getAppPath()
  const candidates =
    process.platform === 'win32'
      ? [
          join(appPath, 'build', 'icon.ico'),
          join(appPath, 'build', 'icons', '256x256.png'),
          join(process.resourcesPath ?? '', 'icon.ico'),
          join(appPath, 'build', 'icon.png'),
        ]
      : [
          join(appPath, 'build', 'icons', '256x256.png'),
          join(appPath, 'build', 'icon.png'),
          join(process.resourcesPath ?? '', 'icon.png'),
        ]
  for (const p of candidates) {
    if (p && existsSync(p)) {
      if (process.platform === 'win32' && p.endsWith('.ico')) {
        cachedIcon = p
        return cachedIcon
      }
      const img = nativeImage.createFromPath(p)
      if (!img.isEmpty()) {
        cachedIcon = img
        return cachedIcon
      }
    }
  }
  return undefined
}
