import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderInput } from 'claude-code'

import type { ImageEntry } from '../types'

const entries = atom({ plugin: 'image-open', key: 'entries' } as const, [])
const isHidden = atom({ plugin: 'image-open', key: 'isHidden' } as const, false)

/** Buttons in the band; number 1 is always the newest image. */
const BAND_MAX = 5
/** Entries kept per session. */
const KEEP_MAX = 50

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i
/** Files Claude Code writes under <session>/tool-results for MCP image blocks. */
const MCP_BLOB = /^mcp-.+-blob-.+\.(png|jpe?g|gif|webp)$/i
/** Pasted images: <session tmp>/images/N.png, N = the [Image #N] number. */
const PASTE_FILE = /^(\d+)\.(png|jpe?g|gif|webp)$/i
/**
 * MCP servers whose image results are tracked. Kept narrow on purpose: a tool.call hook
 * that matches a tool turns off some engine behaviour for it (live output, background moves).
 */
const MCP_IMAGE_TOOLS = /^mcp__(unreal-mcp(-8002)?|blender)__/

const toWin = (p: string) => p.replace(/\//g, '\\')
const parentDir = (p: string) => p.replace(/[\\/][^\\/]*$/, '')
const baseName = (p: string) => p.replace(/^.*[\\/]/, '')

const clockLabel = (ms: number) => {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

async function listFiles($: EngineInterface, dir: string): Promise<Set<string>> {
  try {
    const list = await $.fs.list(dir)
    return new Set(list.filter(x => x.kind === 'file').map(x => x.name))
  } catch {
    return new Set()
  }
}

async function addEntries($: EngineInterface, add: ImageEntry[]) {
  const before = new Set((await read($, entries)).map(x => x.path))
  add = add.filter(x => !before.has(x.path))
  if (add.length === 0) {
    return
  }
  add = await withThumbs($, add)
  await update($, entries, list => {
    const known = new Set(list.map(x => x.path))
    const fresh = add.filter(x => !known.has(x.path))
    return [...list, ...fresh].slice(-KEEP_MAX)
  })
  await update($, isHidden, () => false)
}

/** Thumbnail width in cells; each cell is two pixels stacked (upper half block). */
const THUMB_COLS = 32
/** Tallest thumbnail in pixels (= 2 × rows): keeps portrait images to 16 rows. */
const THUMB_MAX_PX = 32
/** Ends every cache file name made at the current size; an entry whose thumb lacks it is remade. */
const THUMB_SUFFIX = `-${THUMB_COLS}x${THUMB_MAX_PX}.ppm`
const UPPER_HALF = 0x2580

type Thumb = { columns: number; rows: number; cells: string }

/**
 * Decoded thumbnails by cache file path. Module memory, so a reload starts it empty and the
 * render reads the cache file once; ffmpeg itself runs only when an image is recorded.
 * null = the file was unreadable; not tried again.
 */
const thumbs = new Map<string, Thumb | null>()

/** FNV-1a, for a cache file name per image path. */
const hashPath = (s: string) => {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

// The lib here is es2023 (no Uint8Array base64 helpers); the runtime declares atob / btoa.
function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let k = 0; k < bin.length; k++) out[k] = bin.charCodeAt(k)
  return out
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  for (let k = 0; k < bytes.length; k += 0x2000) {
    bin += String.fromCharCode(...bytes.subarray(k, k + 0x2000))
  }
  return btoa(bin)
}

/** Binary PPM (P6, maxval 255) → raster cells, two pixel rows per cell row. */
function ppmToThumb(bytes: Uint8Array): Thumb | null {
  let i = 0
  const at = (k: number) => bytes[k] ?? 0
  const isSpace = (b: number) => b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09
  const token = () => {
    for (;;) {
      while (i < bytes.length && isSpace(at(i))) i++
      if (at(i) !== 0x23) break // '#' comment
      while (i < bytes.length && at(i) !== 0x0a) i++
    }
    let s = ''
    while (i < bytes.length && !isSpace(at(i))) s += String.fromCharCode(at(i++))
    return s
  }
  if (token() !== 'P6') return null
  const width = Number(token())
  const height = Number(token())
  if (token() !== '255' || !(width > 0) || !(height > 0)) return null
  i++ // the one whitespace byte before the pixels
  if (bytes.length - i < width * height * 3) return null
  const rows = Math.ceil(height / 2)
  const words = new Uint32Array(width * rows * 3)
  const px = (x: number, y: number) => {
    const o = i + (y * width + x) * 3
    return (at(o) << 16) | (at(o + 1) << 8) | at(o + 2)
  }
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < width; c++) {
      const w = (r * width + c) * 3
      words[w] = UPPER_HALF
      words[w + 1] = px(c, 2 * r)
      words[w + 2] = 2 * r + 1 < height ? px(c, 2 * r + 1) : 0x01000000
    }
  }
  return { columns: width, rows, cells: bytesToBase64(new Uint8Array(words.buffer)) }
}

/** The decoded thumbnail of a cache file: memory first, else one read of the file. */
async function loadThumb($: EngineInterface, file: string): Promise<Thumb | null> {
  const known = thumbs.get(file)
  if (known !== undefined) {
    return known
  }
  let thumb: Thumb | null = null
  try {
    const { base64 } = await $.fs.read(file, { as: 'bytes' })
    thumb = ppmToThumb(base64ToBytes(base64))
  } catch {
    thumb = null
  }
  thumbs.set(file, thumb)
  return thumb
}

/**
 * Makes (once per image) the thumbnail's cache file and decodes it. Returns the file, or
 * undefined when no thumbnail could be made; the entry then shows its button alone.
 */
async function makeThumb($: EngineInterface, image: string): Promise<string | undefined> {
  const { scratchpadDir } = await $.session.info()
  if (!scratchpadDir) {
    return undefined
  }
  const file = `${scratchpadDir}\\image-open-thumb-${hashPath(image)}${THUMB_SUFFIX}`
  if (!(await $.fs.exists(file))) {
    const vf = `scale=w=${THUMB_COLS}:h=${THUMB_MAX_PX}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=area`
    const ran = await $.process.run(
      ['ffmpeg', '-y', '-v', 'error', '-i', toWin(image), '-vf', vf, '-frames:v', '1', '-c:v', 'ppm', '-f', 'image2', file],
      { timeoutMs: 15000 },
    )
    if (ran.exitCode !== 0) {
      $.ui.toast(`image-open: 縮圖失敗 ${ran.stderr.trim().slice(0, 200)}`)
      return undefined
    }
  }
  thumbs.delete(file)
  return (await loadThumb($, file)) ? file : undefined
}

/** Adds thumbnails to new entries before they are stored, so the first draw already has them. */
async function withThumbs($: EngineInterface, add: ImageEntry[]): Promise<ImageEntry[]> {
  const out: ImageEntry[] = []
  for (const x of add) {
    let thumb: string | undefined
    try {
      thumb = await makeThumb($, x.path)
    } catch (err) {
      $.ui.toast(`image-open: 縮圖失敗 ${String(err)}`)
    }
    out.push(thumb ? { ...x, thumb } : x)
  }
  return out
}

async function openImage($: EngineInterface, entry: ImageEntry) {
  try {
    // explorer.exe opens the file with its default app; it exits 1 even on success, so the code is ignored.
    await $.process.run(['explorer.exe', toWin(entry.path)], { timeoutMs: 10000 })
  } catch (err) {
    $.ui.toast(`image-open: 開圖失敗 ${String(err)}`)
  }
}

/**
 * One card per image: its thumbnail (terminal only; Raster exists nowhere else) over its open
 * button. Reads only memory or the cache file, never runs ffmpeg, since it runs on every redraw.
 */
async function thumbCards($: EngineInterface, e: RenderInput<'ToolUse' | 'ToolGroup' | 'UserMessage'>, list: ImageEntry[]) {
  const { Box, Button } = $.ui.resolve(e)
  const cards = []
  for (const [i, x] of list.entries()) {
    let pic = null
    if (e.surface === 'terminal' && x.thumb) {
      const t = await loadThumb($, x.thumb)
      if (t) {
        const { Raster } = $.ui.resolve(e)
        pic = <Raster key={`thumb${i}`} columns={t.columns} rows={t.rows} cells={t.cells} />
      }
    }
    cards.push(
      <Box key={x.path} flexDirection="column">
        {pic}
        <Button label={`開圖 ${x.label}`} onPress={() => openImage($, x)} />
      </Box>,
    )
  }
  return (
    <Box gap={2} flexWrap="wrap">
      {cards}
    </Box>
  )
}

const MEDIA_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }

/**
 * Writes one attachment of the prompt in flight to the scratchpad and returns the file; undefined
 * when the engine does not hand out its bytes. The bytes are the engine's (resized) copy.
 */
async function saveMedia($: EngineInterface, id: string | undefined, scratchpadDir: string, now: number, i: number) {
  if (!id) {
    return undefined
  }
  let b64 = ''
  let mediaType = ''
  let offset: number | undefined
  do {
    const part = await $.prompt.media({ id, offset })
    if (part.base64 === undefined) {
      return undefined
    }
    b64 += part.base64
    mediaType = part.mediaType
    offset = part.next
  } while (offset !== undefined)
  const file = `${scratchpadDir}\\image-open-paste-${now}-${i}.${MEDIA_EXT[mediaType] ?? 'png'}`
  await $.fs.write(file, { base64: b64 })
  return file
}

/** Runs the mod's own bookkeeping so that a failure in it never blocks the prompt or the tool call. */
async function guard($: EngineInterface, what: string, work: () => Promise<void>) {
  try {
    await work()
  } catch (err) {
    $.ui.toast(`image-open: ${what} 失敗 ${String(err)}`)
  }
}

export const register: Register = on => {
  // Pasted images. The i-th image attachment is the i-th [Image #N] mark of the text. Its file is
  // <session tmp>/images/N.* when the engine wrote one (a clipboard paste); otherwise (a pasted
  // file path, as Wave pastes images) its bytes are read here, while the submission is in flight,
  // and written to the scratchpad. Thumbnails are made after next(e), so the prompt is not held.
  on('prompt.submit', async ($, e, next) => {
    const images = (e.attachments ?? []).filter(a => a.type === 'image')
    if (images.length === 0) {
      return next(e)
    }
    const add: ImageEntry[] = []
    await guard($, '記錄貼上的圖', async () => {
      const { scratchpadDir } = await $.session.info()
      if (!scratchpadDir) {
        return
      }
      const dir = `${parentDir(scratchpadDir)}\\images`
      const engineFiles = [...(await listFiles($, dir))].filter(n => PASTE_FILE.test(n))
      const marks = [...e.text.matchAll(/\[Image #(\d+)\]/g)].map(m => Number(m[1]))
      const now = await $.clock.now()
      for (const [i, a] of images.entries()) {
        const no = marks[i]
        const own = no === undefined ? undefined : engineFiles.find(n => parseInt(n, 10) === no)
        const path = own ? `${dir}\\${own}` : await saveMedia($, a.id, scratchpadDir, now, i)
        if (!path) {
          continue
        }
        add.push({ path, label: `貼上 #${no ?? i + 1}`, kind: 'paste', pasteNo: no, at: now })
      }
    })
    const result = await next(e)
    if (add.length > 0) {
      await guard($, '記錄貼上的圖', () => addEntries($, add))
    }
    return result
  })

  // MCP screenshots: diff <session>/tool-results before and after the call.
  // Two MCP image calls running at once can swap their files; the band lists both either way.
  on('tool.call', { tool: MCP_IMAGE_TOOLS }, async ($, e, next) => {
    let dir = ''
    let before = new Set<string>()
    await guard($, '讀 tool-results', async () => {
      const { transcriptPath } = await $.session.info()
      dir = `${transcriptPath.replace(/\.jsonl$/i, '')}\\tool-results`
      before = await listFiles($, dir)
    })
    const result = await next(e)
    if (!dir) {
      return result
    }
    await guard($, '記錄 MCP 圖片', async () => {
      const fresh = [...(await listFiles($, dir))].filter(n => !before.has(n) && MCP_BLOB.test(n)).sort()
      if (fresh.length === 0) {
        return
      }
      const now = await $.clock.now()
      const tool = e.tool.split('__').pop() ?? e.tool
      const add: ImageEntry[] = fresh.map((n, i) => ({
        path: `${dir}\\${n}`,
        label: `${tool}${fresh.length > 1 ? `#${i + 1}` : ''} ${clockLabel(now)}`,
        kind: 'mcp' as const,
        toolUseId: e.tool_use_id,
        at: now,
      }))
      await addEntries($, add)
    })
    return result
  })

  // Images Claude reads with the Read tool.
  on('tool.call', { tool: 'Read' }, async ($, e, next) => {
    const result = await next(e)
    if (e.tool !== 'Read' || result.deny || result.isError || !IMAGE_EXT.test(e.file_path)) {
      return result
    }
    await guard($, '記錄 Read 的圖', async () => {
      const now = await $.clock.now()
      await addEntries($, [
        { path: e.file_path, label: baseName(e.file_path), kind: 'read', toolUseId: e.tool_use_id, at: now },
      ])
    })
    return result
  })

  // /img [N|list]: N counts from the newest (1), the same numbers the band shows.
  // No hotkeys on purpose: a band hotkey digit fires from an empty prompt and was easy to hit by mistake.
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'img',
      description: '開啟本 session 的圖片:/img 開最新一張,/img N 開第 N 新,/img list 列出全部',
      argumentHint: '[N|list]',
    })
    // A reload runs this again: entries stored with no thumbnail, or one of another size, get
    // theirs here, once, so no render ever runs ffmpeg.
    await guard($, '補做縮圖', async () => {
      const stale = (await read($, entries)).filter(x => !x.thumb?.endsWith(THUMB_SUFFIX))
      if (stale.length === 0) {
        return
      }
      const redone = new Map((await withThumbs($, stale)).map(x => [x.path, x.thumb]))
      await update($, entries, list =>
        list.map(x => (redone.has(x.path) ? { ...x, thumb: redone.get(x.path) } : x)),
      )
    })
    return next(e)
  })

  on('command.run', { command: 'img' }, async ($, e) => {
    const newestFirst = [...(await read($, entries))].reverse()
    const arg = e.args.trim()
    if (newestFirst.length === 0) {
      return { text: 'image-open: 這個 session 還沒有記錄到圖片。', isTextDisplayOnly: true as const }
    }
    if (arg === 'list') {
      const lines = newestFirst.map((x, i) => `${i + 1}  ${x.label}  ${x.path}`)
      return { text: lines.join('\n'), isTextDisplayOnly: true as const }
    }
    const n = arg === '' ? 1 : Number(arg)
    const x = Number.isInteger(n) ? newestFirst[n - 1] : undefined
    if (!x) {
      return {
        text: `image-open: 用法 /img、/img N(1~${newestFirst.length})或 /img list。`,
        isTextDisplayOnly: true as const,
      }
    }
    await openImage($, x)
    return { text: `已開啟 ${n}: ${x.label}`, isTextDisplayOnly: true as const }
  })

  // Band above the prompt: newest first, numbered as /img counts. A mouse click works only in the
  // fullscreen layout; in the default layout use /img N (or ctrl+x tab, then Enter on a button).
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) {
      return next(e)
    }
    const list = await read($, entries)
    if (list.length === 0 || (await read($, isHidden))) {
      return next(e)
    }
    const { Box, Button, Text } = $.ui.resolve(e)
    const shown = list.slice(-BAND_MAX).reverse()
    return (
      <Box gap={2}>
        <Text dimColor>圖片 /img N</Text>
        {shown.map((x, i) => (
          <Button key={x.path} label={`${i + 1} ${x.label}`} onPress={() => openImage($, x)} />
        ))}
        <Button key="hide" label="隱藏" onPress={() => update($, isHidden, () => true)} />
      </Box>
    )
  })

  // Under a tool row that produced images: thumbnail (terminal) + open button per image (click in fullscreen).
  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    const row = await next(e)
    const mine = (await read($, entries)).filter(x => x.toolUseId === e.props.tool_use_id)
    if (mine.length === 0) {
      return row
    }
    const { Box } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {row}
        {await thumbCards($, e, mine)}
      </Box>
    )
  })

  // A folded run of calls ("Read 2 files, called MCP") draws no ToolUse rows, so the cards go
  // under its one line instead. Unfolded (verbose, ctrl+o), the rows draw them and this stays out.
  on('ui.render', { component: 'ToolGroup' }, async ($, e, next) => {
    const row = await next(e)
    if (e.props.isExpanded) {
      return row
    }
    const ids = new Set(e.props.calls.map(c => c.tool_use_id).filter(id => id !== undefined))
    const mine = (await read($, entries)).filter(x => x.toolUseId !== undefined && ids.has(x.toolUseId))
    if (mine.length === 0) {
      return row
    }
    const { Box } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {row}
        {await thumbCards($, e, mine)}
      </Box>
    )
  })

  // Under the prompt that pasted images: matched by the [Image #N] marks in its text.
  on('ui.render', { component: 'UserMessage' }, async ($, e, next) => {
    const row = await next(e)
    const nums = new Set([...e.props.text.matchAll(/\[Image #(\d+)\]/g)].map(m => Number(m[1])))
    if (nums.size === 0) {
      return row
    }
    const mine = (await read($, entries)).filter(
      x => x.kind === 'paste' && nums.has(x.pasteNo ?? parseInt(baseName(x.path), 10)),
    )
    if (mine.length === 0) {
      return row
    }
    const { Box } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {row}
        {await thumbCards($, e, mine)}
      </Box>
    )
  })
}
