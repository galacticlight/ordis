/**
 * Tray "Persona" submenu (XDE-19): one-click runtime switching between Off (default Ordis) and the 4 character
 * profiles, with no restart. Pure (no Electron import) so it is unit-tested in Node; index.ts turns the items into
 * Electron MenuItemConstructorOptions and routes a pick through the same storage rule as settings:save.
 *
 * - "Off (Default Ordis)" stores characterProfilesEnabled off. The stored characterProfile is kept (QA F-3, by
 *   design), so the prompt, pack and voice are byte-identical to an install that never opted in.
 * - Picking a profile stores characterProfilesEnabled: true + characterProfile (only non-default values are stored,
 *   applyCharacterProfileSettings), exactly what Settings saves for the same choice.
 */
import {
  CHARACTER_PROFILE_IDS,
  CHARACTER_PROFILE_LABELS,
  activeCharacterProfileFor,
  applyCharacterProfileSettings,
  isCharacterProfileId,
  resolveCharacterProfilePatch,
  type CharacterProfileId,
  type CharacterProfileSettings
} from '../shared/personality/profiles'

export const TRAY_PERSONA_MENU_LABEL = 'Persona'
export const TRAY_PERSONA_OFF = 'off'
export const TRAY_PERSONA_OFF_LABEL = 'Off (Default Ordis)'

export type TrayPersonaChoice = typeof TRAY_PERSONA_OFF | CharacterProfileId

export function isTrayPersonaChoice(value: unknown): value is TrayPersonaChoice {
  return value === TRAY_PERSONA_OFF || isCharacterProfileId(value)
}

/** The radio item that should be checked for the current settings. */
export function trayPersonaSelection(settings: CharacterProfileSettings): TrayPersonaChoice {
  return activeCharacterProfileFor(settings.characterProfilesEnabled, settings.characterProfile) ?? TRAY_PERSONA_OFF
}

/** The settings:save-shaped patch for a tray pick. */
export function trayPersonaPatch(choice: TrayPersonaChoice): { characterProfilesEnabled: boolean; characterProfile?: CharacterProfileId } {
  return choice === TRAY_PERSONA_OFF ? { characterProfilesEnabled: false } : { characterProfilesEnabled: true, characterProfile: choice }
}

/**
 * Apply a tray pick to a settings object in place, with the settings:save storage rule. Returns true when the stored
 * values changed; an unknown choice changes nothing.
 */
export function applyTrayPersonaChoice<T extends CharacterProfileSettings>(target: T, choice: unknown): boolean {
  if (!isTrayPersonaChoice(choice)) return false
  const before = JSON.stringify([target.characterProfilesEnabled, target.characterProfile])
  const resolved = resolveCharacterProfilePatch(trayPersonaPatch(choice), target)
  applyCharacterProfileSettings(target, resolved.enabled, resolved.profile)
  return JSON.stringify([target.characterProfilesEnabled, target.characterProfile]) !== before
}

export interface TrayPersonaItem {
  id: string
  label: string
  type: 'radio'
  checked: boolean
  click: () => void
}

/** Submenu items: Off first, then every profile in CHARACTER_PROFILE_IDS order; exactly one is checked. */
export function trayPersonaItems(current: TrayPersonaChoice, pick: (choice: TrayPersonaChoice) => void): TrayPersonaItem[] {
  const choices: TrayPersonaChoice[] = [TRAY_PERSONA_OFF, ...CHARACTER_PROFILE_IDS]
  return choices.map((choice) => ({
    id: 'persona:' + choice,
    label: choice === TRAY_PERSONA_OFF ? TRAY_PERSONA_OFF_LABEL : CHARACTER_PROFILE_LABELS[choice],
    type: 'radio' as const,
    checked: choice === current,
    click: () => pick(choice)
  }))
}
