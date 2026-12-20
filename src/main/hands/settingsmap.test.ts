import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { SETTINGS_PAGES, findSettingsPage, parseChange, pickOutput, radioState } from './settingsmap.ts'

describe('Windows settings', () => {
  it('every page is a plain ms-settings: link', () => {
    for (const [key, [uri]] of Object.entries(SETTINGS_PAGES)) assert.match(uri, /^ms-settings:[a-z-]*$/, key)
    assert.ok(Object.keys(SETTINGS_PAGES).length >= 40)
  })

  it('finds pages by key, title, alias and a near miss', () => {
    const cases: [string, string][] = [
      ['wifi', 'wifi'],
      ['Wi-Fi', 'wifi'],
      ['bluetooth', 'bluetooth'],
      ['dark mode', 'colors'],
      ['volume mixer', 'volume_mixer'],
      ['volume_mixer', 'volume_mixer'],
      ['windows update', 'windows_update'],
      ['do not disturb', 'notifications'],
      ['night light', 'night_light'],
      ['default browser', 'default_apps'],
      ['microphone access', 'mic_privacy'],
      ['bluetoth', 'bluetooth'],
      ['wallpaper', 'background'],
      ['date and time', 'date_time'],
      ['bluetooth settings', 'bluetooth'],
      ['sound settings page', 'sound'],
      ['settings', 'home'],
      ['windows settings', 'home'],
      ['windows security', 'windows_security']
    ]
    for (const [asked, key] of cases) assert.equal(findSettingsPage(asked), key, asked)
  })

  it('finds nothing for nonsense, and never takes a raw link', () => {
    assert.equal(findSettingsPage('qwzx plorb'), null)
    assert.equal(findSettingsPage(''), null)
    assert.equal(findSettingsPage('ms-settings:evil'), null)
    assert.equal(findSettingsPage('ms-settings:bluetooth'), null)
  })

  it('checks the change', () => {
    assert.deepEqual(parseChange('dark_mode', 'dark'), { setting: 'dark_mode', value: 'on' })
    assert.deepEqual(parseChange('dark_mode', 'light'), { setting: 'dark_mode', value: 'off' })
    assert.deepEqual(parseChange('WIFI', 'Off'), { setting: 'wifi', value: 'off' })
    assert.deepEqual(parseChange('bluetooth', true), { setting: 'bluetooth', value: 'on' })
    assert.deepEqual(parseChange('audio_output', ' Headphones '), { setting: 'audio_output', value: 'Headphones' })
    assert.throws(() => parseChange('airplane', 'on'), /setting must be/)
    assert.throws(() => parseChange('wifi', 'maybe'), /on" or "off/)
    assert.throws(() => parseChange('audio_output', ''), /Which output/)
  })

  it('reads radio states', () => {
    const radios = [
      { kind: 'WiFi', state: 'On' },
      { kind: 'Bluetooth', state: 'Disabled' }
    ]
    assert.equal(radioState(radios, 'wifi'), 'on')
    assert.equal(radioState(radios, 'bluetooth'), 'off')
    assert.equal(radioState([{ kind: 'WiFi', state: 'Off' }], 'bluetooth'), null)
  })

  it('picks the output device the user means', () => {
    const outputs = [
      { id: 'a', name: 'Speakers (Realtek(R) Audio)', isDefault: false },
      { id: 'b', name: 'Headphones (realme Buds Air8)', isDefault: true },
      { id: 'c', name: 'Headphones (USB Audio)', isDefault: false }
    ]
    assert.equal(pickOutput(outputs, 'speakers').id, 'a')
    assert.equal(pickOutput(outputs, 'realme buds').id, 'b')
    assert.throws(() => pickOutput(outputs, 'headphones'), /Several devices/)
    assert.throws(() => pickOutput(outputs, 'hdmi tv'), /No output device/)
  })
})
