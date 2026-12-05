export type ImageEntry = {
  /** Absolute file path; also the entry's identity. */
  path: string
  /** Short text on the button. */
  label: string
  /** Where the image came from. */
  kind: 'paste' | 'mcp' | 'read'
  /** The N of the prompt's [Image #N] mark (paste); absent: the file name's number. */
  pasteNo?: number
  /** The tool call that produced it (mcp / read). */
  toolUseId?: string
  /** When it was recorded, ms since the epoch. */
  at: number
  /** The thumbnail's cached PPM (4×8 pixels per cell) in the session scratchpad; absent when none was made. */
  thumb?: string
}

declare module 'claude-code' {
  interface PluginState {
    'image-open': { entries: ImageEntry[]; isHidden: boolean }
  }
}
