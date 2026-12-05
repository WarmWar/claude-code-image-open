# image-open

A Claude Code mod for terminals that cannot draw real images (for example Wave, Windows Terminal, VS Code's terminal on Windows). It keeps track of the images in a session and lets you see and open them:

- **Thumbnails**: a colour-block preview, 96 columns wide and at most 27 rows tall (a 16:9 image; a taller one is made narrower), under each tool row that produced an image, and under a prompt that pasted one. Each cell is the block glyph (half, quadrant or eighth blocks) and the two truecolor colours that fit the image best. Enough to see what an image shows, not to read small text.
- **Band above the prompt**: buttons for the five newest images, newest first, plus `隱藏` (hide).
- **`/img`**: `/img` opens the newest image, `/img N` the N-th newest, `/img list` lists them all. Output is display-only; it does not enter the model's context.
- **Open**: images open in the default Windows viewer (`explorer.exe <path>`).

Images it tracks:

- images pasted into the prompt (`[Image #N]`), from the clipboard or as a file path (Wave pastes images as a path; the mod then keeps the copy Claude Code sends to the model),
- images Claude reads with the `Read` tool,
- image results of the MCP servers `unreal-mcp` and `blender` (the `MCP_IMAGE_TOOLS` pattern in `hooks/register.tsx`; widen it for other servers, but note that a `tool.call` hook on a tool turns off some engine behaviour for it).

## Requirements

- Windows (paths and the viewer are Windows-specific).
- `ffmpeg` on `PATH`, used once per image to make the thumbnail (cached in the session scratchpad).
- A Claude Code build with mods (written against 2.1.335).
- Mouse clicks on the buttons work only in the fullscreen layout (`"tui": "fullscreen"`); in the default layout use `/img N`, or `ctrl+x tab` to focus the band and Enter.

Labels in the UI are in Traditional Chinese.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install image-open --marketplace WarmWar/claude-code-image-open
```

Answer `y` to add the marketplace, then pick a scope (user scope loads it in every session).

From a shell:

```
claude plugin install image-open --marketplace WarmWar/claude-code-image-open
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `WarmWar/claude-code-image-open`, then Add plugin.

## Notes

- Thumbnails are drawn as coloured `Text`, so the terminal needs truecolor and a font (or renderer) that draws the block elements U+2580 to U+259F edge to edge.
- Two MCP image calls running at the same time can swap their files (new files are found by diffing the session's `tool-results` folder).

## License

MIT (see `LICENSE`).
