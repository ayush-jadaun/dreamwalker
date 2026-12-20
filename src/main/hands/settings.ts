// WINDOWS SETTINGS tools: open any Settings page directly, and read / change dark mode, Wi-Fi, Bluetooth and
// the sound output without clicking through the Settings app (that was slow and missed, 2026-12-21).
// The table and argument checks live in settingsmap.ts (tested); this file talks to Windows.
// Do not disturb / Focus: Windows 11 has no documented way to switch it from outside, so it is not here;
// open_settings_page "notifications" shows the switch instead.

import { shell } from 'electron'
import type { Tool, ToolResult } from './tool'
import { isMac, NOT_SUPPORTED } from './mac'
import { isWindows, psJson } from './windows'
import { SETTINGS, SETTINGS_PAGES, findSettingsPage, parseChange, pickOutput, radioState, type AudioOutput, type Radio, type SettingName } from './settingsmap'

const notHere = (): ToolResult => ({ ok: false, error: isMac ? 'Windows Settings only exists on Windows; on a Mac open System Settings with open_app.' : NOT_SUPPORTED })

const pageKey = (args: Record<string, unknown>): string => {
  const key = findSettingsPage(String(args.page ?? ''))
  if (!key) throw new Error(`No Settings page matches "${String(args.page ?? '')}". Pages: ${Object.keys(SETTINGS_PAGES).join(', ')}.`)
  return key
}

export const openSettingsPage: Tool = {
  name: 'open_settings_page',
  description:
    'Open a Windows Settings page directly (much faster than clicking through Settings). page = one of: ' +
    Object.keys(SETTINGS_PAGES).join(', ') +
    '. Plain names work too ("dark mode", "volume mixer", "default browser").',
  parameters: { type: 'object', properties: { page: { type: 'string' } }, required: ['page'] },
  risk: 'low',
  effect: 'write',
  harmless: true, // only shows a page, changes nothing
  describe: (args) => `Open the Windows Settings page "${SETTINGS_PAGES[pageKey(args)][1]}"`,
  async run(args) {
    if (!isWindows) return notHere()
    let key: string
    try {
      key = pageKey(args)
    } catch (e) {
      return { ok: false, error: (e as Error).message }
    }
    const [uri, title] = SETTINGS_PAGES[key]
    await shell.openExternal(uri) // a fixed link from the table, never the AI's text
    // Verify (PS A3): the Settings app (process SystemSettings) should be running within a few seconds. Its
    // window belongs to ApplicationFrameHost, so list_windows can't see it (measured 2026-12-21).
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 500))
      if (await psJson<boolean>('[bool](Get-Process SystemSettings -ErrorAction SilentlyContinue) | ConvertTo-Json')) {
        return { ok: true, opened: title, verified: true }
      }
    }
    return { ok: true, opened: title, verified: false, note: "I asked Windows to open it, but I couldn't see the Settings window yet." }
  }
}

// ── Reading and changing ──
const THEME_KEY = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize'

// Apps and Windows itself both follow it; WM_SETTINGCHANGE "ImmersiveColorSet" makes open windows switch now.
function theme(dark?: boolean): Promise<{ appsLight: number; systemLight: number }> {
  return psJson(
    `$k = $env:DW_KEY
     if ($env:DW_LIGHT -eq '0' -or $env:DW_LIGHT -eq '1') {
       foreach ($n in 'AppsUseLightTheme', 'SystemUsesLightTheme') { New-ItemProperty -Path $k -Name $n -Value ([int]$env:DW_LIGHT) -PropertyType DWord -Force | Out-Null }
       Add-Type -Namespace DwTheme -Name W -MemberDefinition '[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessageTimeout(IntPtr h, uint m, UIntPtr w, string l, uint f, uint t, out UIntPtr r);'
       $r = [UIntPtr]::Zero
       [void][DwTheme.W]::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, 'ImmersiveColorSet', 2, 3000, [ref]$r)
     }
     $p = Get-ItemProperty -Path $k
     # Missing value = Windows' default, light.
     [pscustomobject]@{ appsLight = $(if ($null -eq $p.AppsUseLightTheme) { 1 } else { $p.AppsUseLightTheme }); systemLight = $(if ($null -eq $p.SystemUsesLightTheme) { 1 } else { $p.SystemUsesLightTheme }) } | ConvertTo-Json -Compress`,
    { key: THEME_KEY, light: dark === undefined ? '' : dark ? '0' : '1' }
  )
}

// Windows.Devices.Radios (WinRT) through Windows PowerShell's WinRT bridge: the same switch as the Wi-Fi /
// Bluetooth buttons in Quick Settings. `access` is Windows' answer to "may this app switch radios?".
function radios(kind?: 'WiFi' | 'Bluetooth', state?: 'On' | 'Off'): Promise<{ access: string; result: string; radios: Radio[] }> {
  return psJson(
    `Add-Type -AssemblyName System.Runtime.WindowsRuntime
     $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
     function Await($op, [Type]$t) { $task = $asTask.MakeGenericMethod($t).Invoke($null, @($op)); if (-not $task.Wait(10000)) { throw 'Windows took too long to answer' }; $task.Result }
     [void][Windows.Devices.Radios.Radio, Windows.System.Devices, ContentType = WindowsRuntime]
     $access = Await ([Windows.Devices.Radios.Radio]::RequestAccessAsync()) ([Windows.Devices.Radios.RadioAccessStatus])
     $all = Await ([Windows.Devices.Radios.Radio]::GetRadiosAsync()) ([System.Collections.Generic.IReadOnlyList[Windows.Devices.Radios.Radio]])
     $result = ''
     if ($env:DW_KIND -and ($env:DW_STATE -eq 'On' -or $env:DW_STATE -eq 'Off')) {
       $r = $all | Where-Object { "$($_.Kind)" -eq $env:DW_KIND } | Select-Object -First 1
       if ($r) {
         $result = "$(Await ($r.SetStateAsync([Windows.Devices.Radios.RadioState]$env:DW_STATE)) ([Windows.Devices.Radios.RadioAccessStatus]))"
         Start-Sleep -Milliseconds 700
         $all = Await ([Windows.Devices.Radios.Radio]::GetRadiosAsync()) ([System.Collections.Generic.IReadOnlyList[Windows.Devices.Radios.Radio]])
       }
     }
     ConvertTo-Json -Compress -InputObject ([pscustomobject]@{ access = "$access"; result = $result; radios = @($all | ForEach-Object { [pscustomobject]@{ kind = "$($_.Kind)"; state = "$($_.State)" } }) })`,
    { kind: kind ?? '', state: state ?? '' }
  )
}

// Sound outputs: list the active playback devices (Core Audio, like windows.ts) and make one the default
// through IPolicyConfig, the undocumented-but-stable COM interface Windows' own Sound panel uses (the
// well-known pattern behind SoundSwitch / AudioDeviceCmdlets). Set for all three roles, as that panel does.
const OUTPUTS_CS = String.raw`
using System; using System.Runtime.InteropServices; using System.Collections.Generic;
[StructLayout(LayoutKind.Sequential)] public struct DwPropKey { public Guid fmtid; public int pid; }
[StructLayout(LayoutKind.Explicit, Size = 24)] public struct DwPropVar { [FieldOffset(0)] public short vt; [FieldOffset(8)] public IntPtr p; }
[Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IDwPropertyStore { int GetCount(out int c); int GetAt(int i, out DwPropKey k); int GetValue(ref DwPropKey k, out DwPropVar v); }
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IDwDevice { int Activate(ref Guid id, int ctx, IntPtr p, out IntPtr o); int OpenPropertyStore(int access, out IDwPropertyStore s); int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id); }
[Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IDwDevices { int GetCount(out int c); int Item(int i, out IDwDevice d); }
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IDwEnumerator { int EnumAudioEndpoints(int flow, int mask, out IDwDevices c); int GetDefaultAudioEndpoint(int flow, int role, out IDwDevice d); }
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class DwEnumeratorClass { }
[Guid("F8679F50-850A-41CF-9C72-430F290290C8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IDwPolicyConfig { int a(); int b(); int c(); int d(); int e(); int f(); int g(); int h(); int i(); int j();
  int SetDefaultEndpoint([MarshalAs(UnmanagedType.LPWStr)] string id, int role); }
[ComImport, Guid("870AF99C-171D-4F9E-AF0D-E63DF40C2BC9")] class DwPolicyConfigClass { }
public class DwOutput { public string id; public string name; public bool isDefault; }
public static class DwOutputs {
  public static List<DwOutput> List() {
    var e = (IDwEnumerator)new DwEnumeratorClass(); IDwDevices c; IDwDevice def; string defId = "";
    if (e.GetDefaultAudioEndpoint(0, 1, out def) == 0) def.GetId(out defId);
    Marshal.ThrowExceptionForHR(e.EnumAudioEndpoints(0, 1, out c)); // 0 = playback, 1 = active ones only
    int n; c.GetCount(out n); var list = new List<DwOutput>();
    var key = new DwPropKey { fmtid = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0"), pid = 14 }; // friendly name
    for (int i = 0; i < n; i++) {
      IDwDevice d; c.Item(i, out d); string id; d.GetId(out id);
      IDwPropertyStore s; d.OpenPropertyStore(0, out s); DwPropVar v; s.GetValue(ref key, out v);
      list.Add(new DwOutput { id = id, name = v.vt == 31 ? Marshal.PtrToStringUni(v.p) : id, isDefault = id == defId });
    }
    return list;
  }
  public static void SetDefault(string id) {
    var p = (IDwPolicyConfig)new DwPolicyConfigClass();
    for (int r = 0; r < 3; r++) Marshal.ThrowExceptionForHR(p.SetDefaultEndpoint(id, r));
  }
}`

// Lists the outputs; with an id, first makes that one the default (only if it is one of the listed devices).
function outputs(setId = ''): Promise<AudioOutput[]> {
  return psJson(
    `Add-Type -TypeDefinition @'\n${OUTPUTS_CS}\n'@
     if ($env:DW_ID) {
       if (-not ([DwOutputs]::List() | Where-Object { $_.id -eq $env:DW_ID })) { throw 'that output device is not connected' }
       [DwOutputs]::SetDefault($env:DW_ID)
     }
     ConvertTo-Json -Compress -InputObject @([DwOutputs]::List() | ForEach-Object { [pscustomobject]@{ id = $_.id; name = $_.name; isDefault = $_.isDefault } })`,
    { id: setId }
  )
}

// The current state of one setting, in the same words the set tool takes.
async function readSetting(setting: SettingName): Promise<Record<string, unknown>> {
  if (setting === 'dark_mode') {
    const t = await theme()
    return { value: t.appsLight === 0 ? 'on' : 'off', appsDark: t.appsLight === 0, windowsDark: t.systemLight === 0 }
  }
  if (setting === 'audio_output') {
    const list = await outputs()
    return { value: list.find((o) => o.isDefault)?.name ?? 'none', devices: list.map((o) => o.name) }
  }
  const r = await radios()
  const value = radioState(r.radios, setting)
  if (value === null) throw new Error(`This PC has no ${setting === 'wifi' ? 'Wi-Fi' : 'Bluetooth'} radio.`)
  return { value }
}

async function applySetting(setting: SettingName, value: string): Promise<ToolResult> {
  if (setting === 'dark_mode') {
    const t = await theme(value === 'on')
    const now = t.appsLight === 0 && t.systemLight === 0 ? 'on' : t.appsLight === 1 && t.systemLight === 1 ? 'off' : 'mixed'
    if (now !== value) return { ok: false, error: `Asked for dark mode ${value}, but Windows reads back ${now}.` }
    return { ok: true, setting, value, verified: true }
  }
  if (setting === 'audio_output') {
    const pick = pickOutput(await outputs(), value)
    const now = (await outputs(pick.id)).find((o) => o.isDefault)
    if (now?.id !== pick.id) return { ok: false, error: `Asked for "${pick.name}", but the default output is still "${now?.name ?? 'none'}".` }
    return { ok: true, setting, value: pick.name, verified: true }
  }
  const name = setting === 'wifi' ? 'Wi-Fi' : 'Bluetooth'
  const r = await radios(setting === 'wifi' ? 'WiFi' : 'Bluetooth', value === 'on' ? 'On' : 'Off')
  const now = radioState(r.radios, setting)
  if (now === null) return { ok: false, error: `This PC has no ${name} radio.` }
  if (r.access !== 'Allowed' || (r.result && r.result !== 'Allowed')) {
    return { ok: false, error: `Windows refused to switch ${name} (${r.result || r.access}). It is ${now}. The user can use Quick Settings (Win+A) or open_settings_page.` }
  }
  if (now !== value) return { ok: false, error: `Asked for ${name} ${value}, but it reads back ${now} (a hardware switch or airplane mode can do that).` }
  return { ok: true, setting, value, verified: true }
}

const SETTING_HELP = 'dark_mode (on = dark), wifi, bluetooth (on / off), audio_output (the sound output device, by name)'

export const getWindowsSetting: Tool = {
  name: 'get_windows_setting',
  description: `Read a Windows setting: ${SETTING_HELP}. audio_output also lists the output devices. Use for "is Bluetooth on?", "am I in dark mode?", "which speakers are in use?".`,
  parameters: { type: 'object', properties: { setting: { type: 'string', enum: [...SETTINGS] } }, required: ['setting'] },
  risk: 'low',
  effect: 'read',
  async run(args) {
    if (!isWindows) return notHere()
    const setting = String(args.setting ?? '') as SettingName
    if (!SETTINGS.includes(setting)) return { ok: false, error: `setting must be one of ${SETTINGS.join(', ')}` }
    try {
      return { ok: true, setting, ...(await readSetting(setting)) }
    } catch (e) {
      return { ok: false, error: (e as Error).message }
    }
  }
}

export const setWindowsSetting: Tool = {
  name: 'set_windows_setting',
  description:
    `Change a Windows setting directly, no clicking: ${SETTING_HELP}. value = "on" / "off", or for audio_output the ` +
    'device name (e.g. "headphones", "speakers"). It reads the setting back to check it worked.',
  parameters: {
    type: 'object',
    properties: { setting: { type: 'string', enum: [...SETTINGS] }, value: { type: 'string' } },
    required: ['setting', 'value']
  },
  risk: 'low',
  // Wi-Fi off can cut the user's own internet, and a phone-remote session with it: ask first.
  riskFor: (args) => {
    try {
      const c = parseChange(args.setting, args.value)
      return c.setting === 'wifi' && c.value === 'off' ? 'high' : 'low'
    } catch {
      return 'low'
    }
  },
  effect: 'write',
  describe(args) {
    const c = parseChange(args.setting, args.value) // throws on a bad request: nothing to approve
    if (c.setting === 'dark_mode') return `Switch Windows to ${c.value === 'on' ? 'dark' : 'light'} mode`
    if (c.setting === 'audio_output') return `Play sound through "${c.value}" (make it the default output device)`
    const name = c.setting === 'wifi' ? 'Wi-Fi' : 'Bluetooth'
    return c.setting === 'wifi' && c.value === 'off' ? 'Turn Wi-Fi off (this cuts the internet connection)' : `Turn ${name} ${c.value}`
  },
  async run(args) {
    if (!isWindows) return notHere()
    try {
      const c = parseChange(args.setting, args.value)
      const before = await readSetting(c.setting)
      const result = await applySetting(c.setting, c.value)
      // Undo puts back what was there (the old device's name for audio_output).
      return result.ok ? { result, undo: { setting: c.setting, value: before.value } } : result
    } catch (e) {
      return { ok: false, error: (e as Error).message }
    }
  },
  async undo(undoData) {
    const u = undoData as { setting: SettingName; value: string }
    return applySetting(u.setting, u.value)
  }
}

export const SETTINGS_TOOLS: Tool[] = [openSettingsPage, getWindowsSetting, setWindowsSetting]
