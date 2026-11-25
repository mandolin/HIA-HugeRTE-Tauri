/**
 * @lang zh-CN
 * 文档格式判定——**全应用唯一的格式事实源**（2026-11-25 引入，`W-hrt-P21`）。
 *
 * 此前格式判定散落在两处：`document.ts` 的 `HTML_DOCUMENT_EXTENSIONS`（前端）与
 * `src-tauri/src/lib.rs` 的 `is_supported_html_path`（原生），且都只认 `htm`/`html`。
 * 增加 Markdown 与纯文本后，若继续让各处自行判断扩展名，就会出现「前端认为可打开、
 * 原生拒绝」或反之的错配。本模块把「扩展名 → 格式」收敛为纯函数，前端各调用点与测试共用；
 * 原生侧仍是独立白名单（信任边界必须自己判断，不能信任前端传来的格式），两侧的白名单
 * 由 `docs/contract-freeze.md` §1 与契约测试共同约束为同一集合。
 *
 * 三种格式的编辑通道不同（这是本模块存在的根本原因）：
 * - `html`：走 HugeRTE 的 WYSIWYG 通道，需 `documentPrefix`/`documentSuffix` 保留 head（ADR-0006）；
 * - `markdown`：**纯文本**编辑（HugeRTE 会破坏 Markdown 语法），另有渲染预览；
 * - `text`：纯文本编辑，无预览。
 * @lang en
 * Document-format detection — the **single source of truth for formats** across the app
 * (introduced 2026-11-25, `W-hrt-P21`).
 *
 * Format detection used to live in two places: `HTML_DOCUMENT_EXTENSIONS` in `document.ts`
 * (frontend) and `is_supported_html_path` in `src-tauri/src/lib.rs` (native), both recognising only
 * `htm`/`html`. Once Markdown and plain text are supported, letting each site decide on its own
 * produces mismatches ("the frontend thinks it can open this, the native layer refuses", or the
 * reverse). This module collapses "extension → format" into pure functions shared by every
 * frontend call site and its tests. The native side keeps its own whitelist — a trust boundary
 * must decide for itself and never trust a format supplied by the frontend — with both whitelists
 * pinned to the same set by `docs/contract-freeze.md` §1 and the contract tests.
 *
 * The three formats use different editing channels, which is why this module exists:
 * - `html`: the HugeRTE WYSIWYG channel, requiring `documentPrefix`/`documentSuffix` to preserve
 *   head content (ADR-0006);
 * - `markdown`: **plain-text** editing (HugeRTE would mangle Markdown syntax) plus a rendered
 *   preview;
 * - `text`: plain-text editing, no preview.
 */

/**
 * @lang zh-CN
 * 文档格式的三值枚举。用字符串字面量而非数字枚举，便于持久化与调试时直接读出含义。
 * @lang en
 * The three-valued document format. String literals rather than a numeric enum, so persisted
 * values and debug output read as themselves.
 */
export type DocumentFormat = "html" | "markdown" | "text";

/**
 * @lang zh-CN
 * HTML 文档扩展名（大小写不敏感匹配）。`W-hrt-P21` 起本常量迁入本模块作为唯一事实源；
 * `document.ts` 不再自行定义，避免两处白名单漂移。
 * @lang en
 * HTML document extensions (matched case-insensitively). Since `W-hrt-P21` this constant lives
 * here as the single source of truth; `document.ts` no longer defines its own, so the two
 * whitelists cannot drift apart.
 */
export const HTML_DOCUMENT_EXTENSIONS = ["htm", "html"] as const;

/**
 * @lang zh-CN
 * Markdown 文档扩展名。`markdown` 一并接受，因为它是 GitHub / Obsidian 等工具的常见写法，
 * 拒绝它会让用户「明明叫 .markdown 却打不开」。
 * @lang en
 * Markdown document extensions. `markdown` is accepted too because it is the spelling used by
 * GitHub, Obsidian and others; rejecting it would produce "my .markdown file won't open".
 */
export const MARKDOWN_DOCUMENT_EXTENSIONS = ["md", "markdown"] as const;

/**
 * @lang zh-CN
 * 纯文本文档扩展名（`txt` 及其常见变体）。
 * @lang en
 * Plain-text document extensions (`txt` and its common variants).
 */
export const TEXT_DOCUMENT_EXTENSIONS = ["txt", "text", "log"] as const;

/**
 * @lang zh-CN
 * 全部受支持扩展名（扁平合并，供"是否可打开"判断与另存为默认扩展名使用）。
 * 顺序即格式优先级：同一基准名存在多个候选时，按此顺序取第一个（html 优先）。
 * @lang en
 * Every supported extension, flattened — used for "can this be opened" checks and for the
 * save-as default extension. The order is the format priority: when several candidates share a
 * base name, the first in this order wins (html first).
 */
export const SUPPORTED_DOCUMENT_EXTENSIONS = [
  ...HTML_DOCUMENT_EXTENSIONS,
  ...MARKDOWN_DOCUMENT_EXTENSIONS,
  ...TEXT_DOCUMENT_EXTENSIONS
] as const;

/**
 * @lang zh-CN
 * 从路径取小写扩展名（不含点）。同时接受 `\` 与 `/` 分隔符；无扩展名或结尾是分隔符时返回空串。
 *
 * 不用 `path.split(".").pop()`：那会把 `.gitignore` 这类以点开头的隐藏文件的整个名字
 * 当作扩展名（`gitignore`），也会把 `archive.tar.gz` 的 `gz` 与目录名里的点混进来。
 * 这里只取最后一个路径分隔符之后、最后一个点之后的部分。
 * @lang en
 * Take the lower-cased extension (no dot) from a path. Accepts both `\` and `/` separators; returns
 * an empty string when there is no extension or the path ends with a separator.
 *
 * Deliberately not `path.split(".").pop()`: that treats a leading-dot hidden file such as
 * `.gitignore` as having the extension `gitignore`, and mixes directory dots into the result. This
 * takes only the part after the last path separator and after the last dot within it.
 */
export function getPathExtension(path: string): string {
  // 中文：先取最后一段路径（两种分隔符都认，Windows 与 POSIX 混用时不至于漏判）。
  // English: Take the last path segment first, accepting both separators so mixed Windows/POSIX
  //          paths are never misjudged.
  const lastSeparator = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  const fileName = lastSeparator >= 0 ? path.slice(lastSeparator + 1) : path;
  const lastDot = fileName.lastIndexOf(".");
  // 中文：点在首位（`.gitignore`）或不存在都视为"无扩展名"。
  // English: A leading dot (`.gitignore`) or no dot at all both count as "no extension".
  if (lastDot <= 0) return "";
  return fileName.slice(lastDot + 1).toLowerCase();
}

/**
 * @lang zh-CN
 * 判断路径属于哪种文档格式；不受支持时返回 `null`。
 *
 * 返回 `null` 而非抛异常：调用点（打开对话框的结果、拖放路径、启动参数）本来就要处理
 * "这不是本文档能打开的文件"，异常会把正常的分支变成控制流异常，也让调用方容易漏处理。
 * @lang en
 * Classify a path into a document format; `null` when the extension is unsupported.
 *
 * Returns `null` rather than throwing: every call site (dialog result, dropped path, startup
 * argument) already has to handle "this is not a file this editor opens". An exception would turn
 * an ordinary branch into abnormal control flow and make it easy for callers to miss.
 */
export function getDocumentFormat(path: string): DocumentFormat | null {
  const extension = getPathExtension(path);
  if (!extension) return null;
  if ((HTML_DOCUMENT_EXTENSIONS as readonly string[]).includes(extension)) return "html";
  if ((MARKDOWN_DOCUMENT_EXTENSIONS as readonly string[]).includes(extension)) return "markdown";
  if ((TEXT_DOCUMENT_EXTENSIONS as readonly string[]).includes(extension)) return "text";
  return null;
}

/**
 * @lang zh-CN
 * 路径是否为本文档支持的格式。等价于 `getDocumentFormat(path) !== null`，供只需布尔值的调用点使用。
 * @lang en
 * Whether the path is a format this editor supports. Equivalent to
 * `getDocumentFormat(path) !== null`, for call sites that only need a boolean.
 */
export function isSupportedDocumentPath(path: string): boolean {
  return getDocumentFormat(path) !== null;
}

/**
 * @lang zh-CN
 * 该格式是否走 HugeRTE 的 WYSIWYG 通道。
 *
 * 只有 HTML 走：HugeRTE 以 DOM 为编辑模型，会把 Markdown 的 `**粗体**`、`# 标题` 等语法
 * 当作普通文本或误解析，也会给纯文本插入 `<p>` 包裹——两者都需要**纯文本通道**才能保真。
 * 把这条判断集中在此，是为了让"哪些格式用哪个编辑器"只有一个答案。
 * @lang en
 * Whether this format uses the HugeRTE WYSIWYG channel.
 *
 * Only HTML does: HugeRTE edits the DOM, so it treats Markdown syntax such as `**bold**` or
 * `# Heading` as literal text (or mis-parses it) and wraps plain text in `<p>` — both need a
 * **plain-text channel** to stay faithful. Centralising this check keeps "which editor for which
 * format" answerable in exactly one place.
 */
export function usesRichTextEditor(format: DocumentFormat): boolean {
  return format === "html";
}

/**
 * @lang zh-CN
 * 该格式是否提供渲染预览（当前只有 Markdown 有）。
 * @lang en
 * Whether this format offers a rendered preview (currently only Markdown does).
 */
export function hasRenderedPreview(format: DocumentFormat): boolean {
  return format === "markdown";
}

/**
 * @lang zh-CN
 * 默认的扩展名（用于「新建」与「另存为」不带扩展名时的补全）。`html` 仍是默认格式——
 * 本项目的定位是 HTML 编辑器优先，Markdown/TXT 是增量能力。
 * @lang en
 * The default extension (used by "new" and by save-as when the user gives no extension). `html`
 * stays the default: this project is an HTML editor first, with Markdown/TXT as additions.
 */
export const DEFAULT_DOCUMENT_EXTENSION = "html";

/**
 * @lang zh-CN
 * 格式对应的首选扩展名（新建该类文档时使用）。
 * @lang en
 * The preferred extension for a format (used when creating a new document of that kind).
 */
export function preferredExtension(format: DocumentFormat): string {
  if (format === "html") return "html";
  if (format === "markdown") return "md";
  return "txt";
}

/**
 * @lang zh-CN
 * 为缺少受支持扩展名的路径补全默认扩展名；已有受支持扩展名则原样返回。
 *
 * 注意与旧 `ensureHtmlExtension` 的语义差异：后者会把 `.md` 也改成 `.html`，在支持多格式后
 * 那是错的（用户另存为 `notes.md` 不该被改名）。本版本只补全"没有扩展名或扩展名不受支持"的情况。
 * @lang en
 * Append the default extension when the path has no supported one; return it unchanged otherwise.
 *
 * Note the semantic difference from the old `ensureHtmlExtension`, which would also rewrite `.md`
 * to `.html` — wrong once several formats exist (saving as `notes.md` must not be renamed). This
 * version only fills in when the extension is missing or unsupported.
 */
export function ensureDocumentExtension(path: string): string {
  return isSupportedDocumentPath(path) ? path : `${path}.${DEFAULT_DOCUMENT_EXTENSION}`;
}