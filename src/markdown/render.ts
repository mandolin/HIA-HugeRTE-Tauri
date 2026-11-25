/**
 * @lang zh-CN
 * Markdown 渲染——把 `.md` 文档文本渲染为可显示的 HTML（`W-hrt-P21`）。
 *
 * **安全前提（不可放松）**：打开的文档是不可信内容（`AGENTS.md`「质量、安全与分发」）。
 * 因此本模块：
 * 1. 显式传 `html: false`，不依赖库的默认值——即使上游某天改了默认，这里的显式传参仍然生效；
 * 2. 不启用 `linkify`（不替用户把裸 URL 变成链接）、不启用 `typographer`（不替换用户输入的
 *    引号与破折号，保真优先）、不启用 `breaks`（保持 CommonMark 语义，与常见预览器一致）；
 * 3. 不引入任何 markdown-it 插件——插件会扩大渲染面，且本项目的定位明确不做 Markdown 插件生态。
 *
 * 链接协议方面 markdown-it 自带白名单（`javascript:`/`vbscript:`/`file:` 与几乎全部 `data:`
 * 被丢弃，仅保留 gif/png/jpeg/webp 内嵌图），这正好与本项目 A 级边界一致，故不再自写校验。
 * 一旦需要开启 `html: true` 或引入插件，必须重新做依赖审计并考虑接入消毒器。
 * @lang en
 * Markdown rendering — turn `.md` document text into displayable HTML (`W-hrt-P21`).
 *
 * **Security premise (non-negotiable)**: an opened document is untrusted content (`AGENTS.md`,
 * quality/security/distribution). Hence this module:
 * 1. passes `html: false` explicitly instead of relying on the library default, so an upstream
 *    default change can never silently open the hole;
 * 2. enables neither `linkify` (never turns bare URLs into links on the user's behalf), nor
 *    `typographer` (never rewrites the user's quotes and dashes — fidelity first), nor `breaks`
 *    (keeps CommonMark semantics, matching common previewers);
 * 3. loads no markdown-it plugin — plugins widen the rendering surface, and this project explicitly
 *    does not build a Markdown plugin ecosystem.
 *
 * For link protocols markdown-it ships its own whitelist (`javascript:`, `vbscript:`, `file:` and
 * nearly all `data:` are dropped, keeping only inline gif/png/jpeg/webp images), which already
 * matches this project's A-grade boundary, so no hand-written check is added. Enabling `html: true`
 * or any plugin later REQUIRES a fresh dependency audit and consideration of a sanitizer.
 */
import MarkdownIt from "markdown-it";

/**
 * @lang zh-CN
 * 渲染器实例（模块级单例）。markdown-it 的实例在构造时固化配置与规则链，复用一个实例既省去
 * 每次渲染的规则装配开销，也保证全应用渲染行为绝对一致——预览、将来的导出、测试都走同一份配置。
 *
 * `maxNesting` 保持库默认（100）：嵌套是拒绝服务的经典入口（深层引用/列表），调大没有收益，
 * 调小会让合法文档渲染失败。
 * @lang en
 * The renderer instance (module-level singleton). A markdown-it instance freezes its configuration
 * and rule chain at construction, so reusing one instance avoids re-assembling rules per render and
 * guarantees byte-identical behaviour everywhere — preview, any future export, and tests all use
 * the same configuration.
 *
 * `maxNesting` keeps the library default (100): nesting is a classic denial-of-service entry point
 * (deep blockquotes/lists), raising it buys nothing and lowering it breaks legitimate documents.
 */
const renderer = new MarkdownIt({
  // 中文：核心安全开关——Markdown 中的原始 HTML 一律转义为文本，不进入 DOM。
  // English: The core security switch — raw HTML inside Markdown is escaped to text, never reaching
  //          the DOM.
  html: false,
  // 中文：不自动把裸 URL 变链接（那是替用户做决定，且扩大可点击面）。
  // English: Never auto-link bare URLs (that decides on the user's behalf and widens clickable area).
  linkify: false,
  // 中文：不做智能引号/破折号替换——会改写用户实际输入的字符，与保真定位冲突。
  // English: No smart-quote/dash substitution — it rewrites characters the user actually typed,
  //          conflicting with the fidelity positioning.
  typographer: false,
  // 中文：单换行不强制断行，保持 CommonMark 语义（与 GitHub 之外的多数预览器一致）。
  // English: A single newline does not force a break; stays with CommonMark semantics (matching
  //          most previewers other than GitHub).
  breaks: false
});

/**
 * @lang zh-CN
 * 把 Markdown 文本渲染为 HTML 字符串。
 *
 * 纯函数：给定同一输入恒得同一输出，无 I/O、无状态、无时间依赖——因此可以被单测直接断言，
 * 也可以安全地在渲染前做 diff 判断（未来若需要避免无谓重渲染）。
 *
 * 返回的是**不可信的 HTML 片段**（内容来自用户文档）：调用方把它插入 DOM 时，其威胁面已被
 * `html:false` 与内置协议白名单收窄，但**样式**仍可能影响容器——预览容器必须做样式隔离
 * （作用域化或独立 iframe），这属界面层责任，不在本函数内解决。
 * @lang en
 * Render Markdown text to an HTML string.
 *
 * Pure: identical input always yields identical output, with no I/O, state or time dependency —
 * so tests can assert on it directly, and a future diff check (to skip pointless re-renders) is safe.
 *
 * The result is an **untrusted HTML fragment** (the content comes from the user's document). By the
 * time a caller inserts it, `html:false` and the built-in protocol whitelist have narrowed the
 * threat surface, but **styling** can still affect the container — the preview container must
 * isolate styles (scoping or a separate iframe). That is a UI-layer responsibility, deliberately
 * not solved inside this function.
 */
export function renderMarkdown(markdown: string): string {
  return renderer.render(markdown);
}

/**
 * @lang zh-CN
 * 渲染器当前生效的安全配置快照。
 *
 * 用途：让契约测试与审计能**直接断言配置值**，而不是靠"调用一次渲染再看输出"去反推配置——
 * 后者对 `typographer`、`breaks` 这类只在特定输入下才显形的开关并不可靠。
 * 返回副本，调用方无法借此改动单例。
 * @lang en
 * A snapshot of the renderer's effective security configuration.
 *
 * Purpose: let contract tests and audits **assert the configuration values directly** rather than
 * inferring them from one sample render — the latter is unreliable for switches such as
 * `typographer` and `breaks` that only manifest on specific inputs.
 * Returns a copy so callers cannot mutate the singleton through it.
 */
export function getMarkdownRendererConfig(): Readonly<{ html: boolean; linkify: boolean; typographer: boolean; breaks: boolean }> {
  return Object.freeze({
    html: renderer.options.html,
    linkify: renderer.options.linkify,
    typographer: renderer.options.typographer,
    breaks: renderer.options.breaks
  });
}