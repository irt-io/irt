// Its own entry, so a game with no settings screen never bundles the panel.

export { type CaptureMode, type CaptureOptions, type CaptureSession, startCapture } from "./capture.js";
export { type BindingsPanel, type BindingsPanelOptions, type VirtualSourceEntry, mountBindings } from "./panel.js";
export { type PanelStrings, DEFAULT_STRINGS, mergeStrings } from "./strings.js";
