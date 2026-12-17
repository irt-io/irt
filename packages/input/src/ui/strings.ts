/** Every string the panel can show. Pass overrides through `mountBindings(el, { strings })`. */
export interface PanelStrings {
  heading: string;
  help: string;
  actionsHeading: string;
  axesHeading: string;
  virtualHeading: string;
  add: string;
  replace: string;
  remove: string;
  reset: string;
  resetAll: string;
  cancel: string;
  apply: string;
  keepBoth: string;
  moveBinding: string;
  unbound: string;
  invert: string;
  negativeKey: string;
  positiveKey: string;
  addKeyPair: string;
  addGamepadAxis: string;
  chooseManually: string;
  manualPrompt: string;
  captureButtonPrompt: string;
  captureAxisPrompt: string;
  captureWaitNeutral: string;
  captureReady: string;
  proposed: (label: string) => string;
  conflict: (label: string, where: string) => string;
  noConflict: string;
  applied: (label: string, where: string) => string;
  removed: (label: string, where: string) => string;
  didReset: (where: string) => string;
  didResetAll: string;
  canceled: string;
  // Aim strings are optional so a complete set written for an older version still type-checks.
  aimsHeading?: string;
  aimPointer?: string;
  aimStick?: string;
  leftStick?: string;
  rightStick?: string;
  pointerOn?: (where: string) => string;
  pointerOff?: (where: string) => string;
}

export const DEFAULT_STRINGS: Required<PanelStrings> = {
  heading: "Controls",
  help: "Rebinding suspends gameplay input while you capture. A control you are holding has to be released before it counts again, so movement does not stick after the menu closes.",
  actionsHeading: "Actions",
  axesHeading: "Movement axes",
  virtualHeading: "On-screen controls",
  add: "Add binding",
  replace: "Replace",
  remove: "Remove",
  reset: "Reset",
  resetAll: "Reset all",
  cancel: "Cancel",
  apply: "Apply",
  keepBoth: "Keep both",
  moveBinding: "Move binding",
  unbound: "Not bound",
  invert: "Invert",
  negativeKey: "Negative key",
  positiveKey: "Positive key",
  addKeyPair: "Add key pair",
  addGamepadAxis: "Add controller axis",
  chooseManually: "Choose manually",
  manualPrompt: "Pick a control from the list",
  captureButtonPrompt: "Press a key, mouse button, or controller button.",
  captureAxisPrompt: "Move a controller stick past halfway, or pick an axis from the list.",
  captureWaitNeutral: "Release the controls you are holding first.",
  captureReady: "Listening.",
  proposed: (label) => `Proposed: ${label}.`,
  conflict: (label, where) => `${label} is already used by ${where}.`,
  noConflict: "No conflicts.",
  applied: (label, where) => `${label} bound to ${where}.`,
  removed: (label, where) => `${label} removed from ${where}.`,
  didReset: (where) => `${where} reset to defaults.`,
  didResetAll: "All controls reset to defaults.",
  canceled: "Rebinding canceled. Nothing changed.",
  aimsHeading: "Aiming",
  aimPointer: "Mouse pointer",
  aimStick: "Stick",
  leftStick: "Left stick",
  rightStick: "Right stick",
  pointerOn: (where) => `${where} aims with the mouse pointer.`,
  pointerOff: (where) => `${where} no longer aims with the mouse pointer.`,
};

export function mergeStrings(overrides?: Partial<PanelStrings>): Required<PanelStrings> {
  const merged: Required<PanelStrings> = { ...DEFAULT_STRINGS };
  if (!overrides) return merged;
  for (const [name, value] of Object.entries(overrides)) {
    if (value !== undefined) (merged as unknown as Record<string, unknown>)[name] = value;
  }
  return merged;
}
