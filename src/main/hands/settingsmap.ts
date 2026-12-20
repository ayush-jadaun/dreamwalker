// WINDOWS SETTINGS, the pure part (settings.ts has the tools). Clicking through the Settings app with
// screenshots was slow and missed (2026-12-21), so pages open directly by their ms-settings: link and the
// common switches change directly. The AI only ever names a KEY from this fixed table, never a URI.

import { fuzzyRank } from './fuzzy.ts'

// key: [ms-settings: link, what the page is, other names people use]
export const SETTINGS_PAGES: Record<string, [string, string, ...string[]]> = {
  home: ['ms-settings:', 'Settings home', 'windows'],
  display: ['ms-settings:display', 'Display (resolution, scale, brightness)', 'screen', 'resolution', 'scale', 'monitor'],
  night_light: ['ms-settings:nightlight', 'Night light', 'blue light', 'eye comfort'],
  sound: ['ms-settings:sound', 'Sound (output and input devices)', 'audio', 'speakers', 'microphone level'],
  sound_devices: ['ms-settings:sound-devices', 'All sound devices', 'audio devices'],
  volume_mixer: ['ms-settings:apps-volume', 'Volume mixer (per-app volume)', 'app volume', 'mixer'],
  notifications: ['ms-settings:notifications', 'Notifications (and Do not disturb)', 'do not disturb', 'dnd'],
  focus: ['ms-settings:quiethours', 'Focus', 'focus assist', 'focus session', 'quiet hours'],
  power: ['ms-settings:powersleep', 'Power and sleep', 'sleep', 'screen timeout', 'power mode'],
  battery_saver: ['ms-settings:batterysaver', 'Battery saver', 'battery', 'energy saver'],
  storage: ['ms-settings:storagesense', 'Storage', 'disk space', 'storage sense'],
  multitasking: ['ms-settings:multitasking', 'Multitasking (snap windows, desktops)', 'snap', 'snap layouts'],
  clipboard: ['ms-settings:clipboard', 'Clipboard history', 'clipboard history'],
  remote_desktop: ['ms-settings:remotedesktop', 'Remote desktop', 'rdp'],
  about: ['ms-settings:about', 'About this PC (specs, device name, Windows version)', 'pc info', 'specs', 'system info', 'rename pc'],
  bluetooth: ['ms-settings:bluetooth', 'Bluetooth and devices', 'pair', 'pairing', 'devices'],
  printers: ['ms-settings:printers', 'Printers and scanners', 'printer', 'scanner'],
  mouse: ['ms-settings:mousetouchpad', 'Mouse', 'pointer speed', 'scroll'],
  touchpad: ['ms-settings:devices-touchpad', 'Touchpad', 'trackpad', 'gestures'],
  typing: ['ms-settings:typing', 'Typing (autocorrect, touch keyboard)', 'autocorrect', 'spell check'],
  autoplay: ['ms-settings:autoplay', 'AutoPlay'],
  usb: ['ms-settings:usb', 'USB'],
  network: ['ms-settings:network-status', 'Network and internet', 'internet', 'network status'],
  wifi: ['ms-settings:network-wifi', 'Wi-Fi', 'wi fi', 'wireless', 'wlan'],
  ethernet: ['ms-settings:network-ethernet', 'Ethernet', 'lan', 'wired'],
  vpn: ['ms-settings:network-vpn', 'VPN'],
  hotspot: ['ms-settings:network-mobilehotspot', 'Mobile hotspot', 'tethering'],
  airplane_mode: ['ms-settings:network-airplanemode', 'Airplane mode', 'flight mode'],
  proxy: ['ms-settings:network-proxy', 'Proxy'],
  background: ['ms-settings:personalization-background', 'Desktop background', 'wallpaper'],
  colors: ['ms-settings:personalization-colors', 'Colors (dark / light mode, accent colour)', 'dark mode', 'light mode', 'accent color', 'theme color'],
  themes: ['ms-settings:themes', 'Themes', 'theme', 'cursor', 'desktop icons'],
  lock_screen: ['ms-settings:lockscreen', 'Lock screen'],
  start_menu: ['ms-settings:personalization-start', 'Start menu', 'start'],
  taskbar: ['ms-settings:taskbar', 'Taskbar'],
  fonts: ['ms-settings:fonts', 'Fonts'],
  installed_apps: ['ms-settings:appsfeatures', 'Installed apps (uninstall)', 'apps', 'uninstall', 'apps and features'],
  default_apps: ['ms-settings:defaultapps', 'Default apps', 'default browser', 'open with'],
  startup_apps: ['ms-settings:startupapps', 'Startup apps', 'startup', 'apps at login'],
  optional_features: ['ms-settings:optionalfeatures', 'Optional features'],
  your_info: ['ms-settings:yourinfo', 'Your account info', 'account', 'accounts', 'profile picture'],
  sign_in: ['ms-settings:signinoptions', 'Sign-in options (PIN, password, Windows Hello)', 'pin', 'password', 'windows hello', 'fingerprint'],
  email_accounts: ['ms-settings:emailandaccounts', 'Email and accounts'],
  date_time: ['ms-settings:dateandtime', 'Date and time', 'time', 'time zone', 'clock'],
  language: ['ms-settings:regionlanguage', 'Language and region', 'region', 'keyboard language', 'input language'],
  speech: ['ms-settings:speech', 'Speech'],
  keyboard: ['ms-settings:keyboard', 'Accessibility keyboard (sticky keys, on-screen keyboard)', 'sticky keys', 'on screen keyboard'],
  gaming: ['ms-settings:gaming-gamemode', 'Game mode', 'game mode'],
  text_size: ['ms-settings:easeofaccess-display', 'Text size and visual effects', 'font size', 'animations', 'transparency'],
  narrator: ['ms-settings:easeofaccess-narrator', 'Narrator', 'screen reader'],
  magnifier: ['ms-settings:easeofaccess-magnifier', 'Magnifier', 'zoom'],
  mic_privacy: ['ms-settings:privacy-microphone', 'Microphone privacy (which apps can use the mic)', 'microphone access', 'mic access', 'mic permission'],
  camera_privacy: ['ms-settings:privacy-webcam', 'Camera privacy (which apps can use the camera)', 'camera access', 'webcam'],
  location: ['ms-settings:privacy-location', 'Location', 'gps'],
  windows_update: ['ms-settings:windowsupdate', 'Windows Update', 'updates', 'update'],
  windows_security: ['ms-settings:windowsdefender', 'Windows Security', 'antivirus', 'defender', 'virus'],
  recovery: ['ms-settings:recovery', 'Recovery (reset this PC)', 'reset pc'],
  activation: ['ms-settings:activation', 'Activation', 'product key', 'license'],
  troubleshoot: ['ms-settings:troubleshoot', 'Troubleshoot']
}

// The best page for what was asked ("wi fi", "dark mode", "volume mixr"), or null. A link ("ms-settings:x")
// is refused: the AI names a page, never a URI. "Bluetooth settings" = "bluetooth" (the word "settings"
// alone tied with the home page, 2026-12-21).
export function findSettingsPage(query: string): string | null {
  if (query.includes(':')) return null
  const asked = query.replace(/_/g, ' ').replace(/\b(settings?|page)\b/gi, ' ').trim()
  if (!asked) return query.trim() ? 'home' : null
  const names = Object.entries(SETTINGS_PAGES).flatMap(([key, [, title, ...aliases]]) =>
    [key.replace(/_/g, ' '), title, ...aliases].map((name) => ({ key, name }))
  )
  return fuzzyRank(names, asked, (n) => n.name, 80)[0]?.key ?? null
}

// ── Changing settings directly ──
export const SETTINGS = ['dark_mode', 'wifi', 'bluetooth', 'audio_output'] as const
export type SettingName = (typeof SETTINGS)[number]

const ON = new Set(['on', 'true', 'enable', 'enabled', 'yes', 'dark'])
const OFF = new Set(['off', 'false', 'disable', 'disabled', 'no', 'light'])

// Check what the AI sent. audio_output's value is a device name (matched later); the others are on / off.
export function parseChange(setting: unknown, value: unknown): { setting: SettingName; value: string } {
  const s = String(setting ?? '').trim().toLowerCase() as SettingName
  if (!SETTINGS.includes(s)) throw new Error(`setting must be one of ${SETTINGS.join(', ')}`)
  const v = String(value ?? '').trim()
  if (s === 'audio_output') {
    if (!v) throw new Error('Which output device? Give its name (get_windows_setting audio_output lists them).')
    return { setting: s, value: v }
  }
  const lower = v.toLowerCase()
  if (ON.has(lower)) return { setting: s, value: 'on' }
  if (OFF.has(lower)) return { setting: s, value: 'off' }
  throw new Error(`${s} must be "on" or "off"`)
}

export interface Radio {
  kind: string // WiFi, Bluetooth, MobileBroadband, FM
  state: string // On, Off, Disabled (switched off in hardware / driver), Unknown
}

// 'on' | 'off' | null (no such radio on this PC). "Disabled" means the hardware switch or driver: off.
export function radioState(radios: Radio[], setting: 'wifi' | 'bluetooth'): 'on' | 'off' | null {
  const r = radios.find((x) => x.kind.toLowerCase() === (setting === 'wifi' ? 'wifi' : 'bluetooth'))
  return r ? (r.state === 'On' ? 'on' : 'off') : null
}

export interface AudioOutput {
  id: string
  name: string
  isDefault: boolean
}

// The output device the user means ("headphones", "realtek speakers"), or a readable error.
export function pickOutput(outputs: AudioOutput[], asked: string): AudioOutput {
  const hits = fuzzyRank(outputs, asked, (o) => o.name)
  if (hits.length === 1) return hits[0]
  const names = outputs.map((o) => `"${o.name}"`).join(', ')
  if (hits.length === 0) throw new Error(`No output device matches "${asked}". The devices are: ${names}.`)
  throw new Error(`Several devices match "${asked}" (${hits.map((o) => `"${o.name}"`).join(', ')}); ask the user which one.`)
}
