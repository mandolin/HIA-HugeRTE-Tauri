import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import hugerte, { type Editor } from "hugerte";
import "./editor/langs/zh-Hans";
import "hugerte/icons/default";
import "hugerte/models/dom";
import "hugerte/plugins/advlist";
import "hugerte/plugins/autolink";
import "hugerte/plugins/charmap";
import "hugerte/plugins/code";
import "hugerte/plugins/fullscreen";
import "hugerte/plugins/image";
import "hugerte/plugins/link";
import "hugerte/plugins/lists";
import "hugerte/plugins/media";
import "hugerte/plugins/searchreplace";
import "hugerte/plugins/wordcount";
import "hugerte/plugins/table";
import "hugerte/themes/silver";
import "hugerte/skins/content/default/content";
import "hugerte/skins/ui/oxide/skin";
import { buildDiscardConfirmMessage, createNewDocument, documentFromContent, documentFromPayload, editorFormat, ensureHtmlExtension, getDocumentLabel, splitDocumentParts, type DocumentPayload, type DocumentState } from "./document";
import { PlainTextView } from "./ui/plain-text-view";
// 中文：格式判定走单一事实源（W-hrt-P21）。当前仅用于打开闸门；编辑器分流接线后承担主判定。
// English: Format detection goes through the single source of truth (W-hrt-P21). Today it only feeds
//          the open gate; once editor routing lands it carries the main decision.
import { getDocumentFormat, usesRichTextEditor } from "./document-format";
// 中文：资源树管理 UI 的纯函数与常量（W-hrt-P17）。交互函数留在本文件（需要外壳状态），
//       可测的逻辑（菜单项构造、行内命名输入、已打开拦截）集中在该模块。
// English: Pure functions and constants for the explorer management UI (W-hrt-P17). Interactive
//          functions stay here (they need shell state); testable logic (menu construction, inline
//          naming, open-entry blocking) lives in that module.
import { CREATABLE_DOCUMENT_KINDS, isEntryBlockedByOpenDocument, initialContentForNewDocument, promptForEntryName } from "./ui/explorer-management";
import { appendDocumentTab, createUntitledTab, closeTab, MAX_TABS, planTabOverflow, setTabAlias, setTabPinned, summarizeTabs, TAB_ALIAS_MAX_LENGTH, type TabState } from "./tabs";
import {
  buildDefaultCharacterMap,
  HUGERTE_COMPATIBILITY_CONTENT_STYLE,
  HUGERTE_FONT_FAMILY_FORMATS,
  HUGERTE_FONT_SIZE_FORMATS,
  HUGERTE_COMPATIBILITY_PLUGINS,
  HUGERTE_COMPATIBILITY_TOOLBAR
} from "./editor/hugerte-compatibility-config";
import { registerCompatibilityChecklistPlugin } from "./editor/hugerte-compatibility";
import { buildSessionRecord, draftTitle, nextDraftId, normalizeSessionRecord, resolveRestoredActiveOrdinal, type DraftRecord, type SessionRecord } from "./session";
import { getLanguage, listSeparator, setLanguage as setUiLanguage, t, tf } from "./ui/strings";
import { applyFontStack, editorThemeCss, getFontStack, getThemeSetting, resolveTheme, setFontStack, setThemeSetting, THEMES, type ThemeDef } from "./ui/themes";
import { createIcon, type IconName } from "./ui/icons";
import { scanContentLineHits } from "./ui/sidebar-search";
import "./styles.css";

const app = document.querySelector<HTMLDivElement>("#app");
if (!app) throw new Error(t("无法初始化应用根节点。"));

app.innerHTML = `
  <main class="application-shell">
    <!-- 中文：Banner（方案二定案，2026-11-16）——品牌 + 文档摘要，中央为未来模块预留位（综合搜索/命令框等），
         右上仅设置齿轮。 @lang en Banner (option B, decided 2026-11-16) — brand + document summary;
         the centre is reserved for future modules (combined search / command box); only the Settings gear on the right. -->
    <header class="app-header">
      <div class="app-brand"><span class="app-brand__mark" aria-hidden="true">H</span><div><h1>HIA HugeRTE</h1><p id="document-path">未命名文档</p></div></div>
      <div id="banner-reserved" class="app-banner__reserved" aria-hidden="true"></div>
      <button id="settings-button" type="button" class="app-header__gear" title="设置" aria-label="设置"></button>
    </header>
    <nav id="menubar" class="menubar" role="menubar" aria-label="主菜单"></nav>
    <div id="toolbar" class="app-toolbar" role="toolbar" aria-label="文档操作">
      <div id="toolbar-buttons" class="app-toolbar__buttons"></div>
      <span id="document-status" class="app-toolbar__status" role="status">准备就绪</span>
    </div>
    <div id="tabbar" class="tabbar" role="tablist" aria-label="打开的文档"></div>
    <section class="editor-container">
      <div id="workbench" class="workbench">
        <aside id="explorer" class="explorer" aria-label="文档侧栏" hidden>
          <!-- 中文：侧栏三态入口条（W-hrt-P14 F2，方案 B 定案：图标 + 文字）。按钮由 renderSidebarModeStrip()
               用 Tabler 图标构建；文字按可用宽度省略、图标恒可见（定案规则）。 -->
          <!-- English: The sidebar three-mode entry strip (W-hrt-P14 F2, decided option B: icon + text).
               Buttons are built by renderSidebarModeStrip() with Tabler icons; text ellipsizes by
               available width while icons stay visible (the decided rules). -->
          <div id="explorer-modes" class="explorer__modes" role="tablist" aria-label="侧栏视图"></div>
          <div class="explorer__panes">
            <div id="explorer-pane-files" class="explorer__pane" data-pane="files">
              <!-- 中文：侧栏头部单行三区（维护者 2026-11-28 定案）——左「资源管理」（浏览范围说明改为
                   Tooltip，不再占行）、中为预留区（后续特殊处理/批量操作按钮）、右为刷新。
                   Tooltip 用 title 而非自建浮层：说明是纯提示，不承载交互，系统 tooltip 的行为
                   （延迟、位置、无障碍）已经够用，自建反而多一套需要维护的浮层。 -->
              <!-- English: One-row, three-zone sidebar head (maintainer decision 2026-11-28) — the
                   title on the left (the browsing-scope note becomes a tooltip instead of occupying a
                   row), a reserved zone in the middle (future special/batch actions), refresh on the
                   right. The note uses a plain title attribute rather than a custom popover: it is a
                   pure hint with no interaction, and the native tooltip already covers delay,
                   placement and accessibility — a bespoke surface would only add maintenance. -->
              <!-- 中文：中间预留区当前为空，不放 aria-hidden——后续放了按钮还需要被辅助技术看到。
                   English: The reserved middle zone is empty today and deliberately carries no
                   aria-hidden, since buttons added here must stay visible to assistive tech. -->
              <div class="explorer__head">
                <span id="explorer-head-title" class="explorer__head-title">资源管理</span>
                <span id="explorer-head-actions" class="explorer__head-actions"></span>
                <button id="explorer-refresh" type="button" title="刷新目录树" class="explorer__refresh">⟳</button>
              </div>
              <div class="explorer__breadcrumb-row">
                <button id="explorer-up" type="button" title="向上（浏览上一级目录）" class="explorer__up" aria-label="向上">↑</button>
                <nav id="explorer-breadcrumb" class="explorer__breadcrumb" aria-label="目录路径"></nav>
              </div>
              <!-- 中文：浏览根来源指示条（W-hrt-P17 原型 v1 §①）——由 renderRootSource() 构建。
                   写能力需要来源可见：用户必须能判断"我在哪棵树下操作"。 -->
              <!-- English: Browsing-root source indicator (W-hrt-P17 prototype v1 §1), built by
                   renderRootSource(). Write capability requires visible provenance: the user must be
                   able to tell which tree they are operating in. -->
              <div class="explorer__rootsource" aria-live="polite"></div>
              <div id="explorer-tree" class="tree" role="tree"></div>
              <div id="explorer-preview" class="explorer__preview" hidden></div>            </div>
            <div id="explorer-pane-outline" class="explorer__pane explorer__pane--stack" data-pane="outline" hidden>
              <div id="explorer-outline" class="outline" role="tree" aria-label="文档大纲"></div>
            </div>
            <div id="explorer-pane-search" class="explorer__pane explorer__pane--stack" data-pane="search" hidden>
              <div class="explorer__search-bar">
                <input id="explorer-search-input" class="explorer__search-input" type="search" placeholder="在所有打开的文档中查找…" aria-label="在所有打开的文档中查找" />
                <!-- 中文：搜索范围分段切换（W-hrt-P18 原型 §①）——由 renderSearchScopes() 构建；
                     持久化键 hia-hugerte.search-scope（契约 §5 增量）。 -->
                <!-- English: The search-scope segmented control (W-hrt-P18 prototype §1), built by
                     renderSearchScopes(); persisted under hia-hugerte.search-scope (contract §5
                     addition). -->
                <div id="explorer-search-scopes" class="explorer__search-scopes" role="radiogroup"></div>
              </div>
              <div id="explorer-search-results" class="explorer__search-results"></div>
            </div>
          </div>
        </aside>
        <div id="explorer-resizer" class="explorer__resizer" role="separator" aria-orientation="vertical" aria-label="调整资源管理器宽度" title="拖动调整资源管理器宽度（聚焦后可用左右方向键微调）" tabindex="0" hidden></div>
        <div id="editor-pane" class="editor-pane"><textarea id="hugerte-editor" aria-label="HTML 文档编辑器"></textarea></div>
        <section id="plain-text-pane" class="plain-text" hidden></section>
        <!-- 中文：源码视图（W-hrt-P14 F1，评审 #4/#5 定案）：并排双栏（右置源码栏 + 可拖分隔条 +
             同步滚动设置项）与整区切换共用同一面板——整区时编辑窗格隐藏、源码栏吃满剩余宽度；
             第三形态（模态对话框）沿用 HugeRTE code 插件，不在此结构内。 -->
        <!-- English: The source view (W-hrt-P14 F1, decided by review items #4/#5): the side-by-side
             form (source pane on the right + draggable separator + sync-scroll setting) and the
             full-area switch share this pane — in full mode the editor pane hides and the source
             pane fills the row; the third form (modal dialog) stays HugeRTE's code plugin. -->
        <div id="source-resizer" class="source-resizer" role="separator" aria-orientation="vertical" aria-label="调整源码栏宽度" title="拖动调整源码栏宽度（聚焦后可用左右方向键微调）" tabindex="0" hidden></div>
        <div id="source-pane" class="source-pane" aria-label="源码视图" hidden>
          <div class="source-pane__head">
            <span class="source-pane__title">源代码</span>
            <label id="source-sync-label" class="source-pane__sync" for="source-sync-scroll"><input id="source-sync-scroll" type="checkbox" /><span id="source-sync-text">同步滚动</span></label>
          </div>
          <textarea id="source-editor" class="source-editor" spellcheck="false" aria-label="HTML 源码编辑区"></textarea>
        </div>
      </div>
      <div id="drop-indicator" class="drop-indicator" aria-hidden="true">释放以打开文档</div>
    </section>
    <!-- 中文：草稿恢复提示条（W-hrt-P14 F7 稿 4，定案⑥：非模态，可忽略继续）。启动时若存在
         上次会话的未保存草稿，在此提示「恢复为 Tab / 全部丢弃」——不静默合并进已打开文件。 -->
    <!-- English: The draft-recovery banner (W-hrt-P14 F7 draft 4, decision ⑥: non-modal, safe to
         ignore). When last session's unsaved drafts exist at startup, it offers "restore as tabs /
         discard all" — never silently merging into already opened files. -->
    <div id="draft-banner" class="draft-banner" role="region" aria-label="未保存草稿" hidden>
      <span id="draft-banner-text" class="draft-banner__text"></span>
      <button id="draft-restore" type="button" class="draft-banner__primary">恢复为 Tab</button>
      <button id="draft-discard" type="button" class="draft-banner__quiet">全部丢弃</button>
    </div>
    <!-- 中文：应用级状态栏（W-hrt-P14 F4，原型稿 1）：保存状态 / 字符·词数 / 行列 / 编码格式。
         取代 HugeRTE 内置状态栏（statusbar:false）——整合后一行承载全部持久指示；
         瞬时操作消息仍在工具栏右端（#document-status）。 -->
    <!-- English: The application status bar (W-hrt-P14 F4, prototype draft 1): save state /
         character-word count / cursor line-column / encoding. It replaces HugeRTE's built-in
         status bar (statusbar:false) so one row carries all persistent indicators; transient
         operation messages stay at the toolbar's right end (#document-status). -->
    <footer id="statusbar" class="statusbar" role="status" aria-label="状态栏">
      <span id="status-save" class="statusbar__item">已保存</span>
      <!-- 中文：元素路径（W-hrt-P19 回填 W-hrt-P14 F4 移除项）——仅 HTML 通道显示，
           NodeChange 时由 updateStatusPath() 填充。 -->
      <!-- English: The element path (W-hrt-P19 restoring the item removed by W-hrt-P14 F4) — shown
           on the HTML channel only, filled by updateStatusPath() on NodeChange. -->
      <span id="status-path" class="statusbar__item statusbar__item--path" hidden></span>
      <span id="status-count" class="statusbar__item">字符 0 · 词 0</span>
      <span id="status-cursor" class="statusbar__item">行 1 · 列 1</span>
      <span id="status-format" class="statusbar__item statusbar__item--end" hidden></span>
      <span class="statusbar__item statusbar__item--end">UTF-8</span>
    </footer>
    <div id="confirm-scrim" class="confirm-scrim" role="presentation">
      <div class="confirm-card" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" aria-describedby="confirm-message">
        <h2 id="confirm-title">放弃未保存的修改？</h2>
        <p id="confirm-message"></p>
        <div class="confirm-actions">
          <button id="confirm-cancel" type="button" class="btn-ghost">取消</button>
          <button id="confirm-discard" type="button" class="btn-danger">放弃修改并继续</button>
        </div>
      </div>
    </div>
  </main>
`;

const documentPath = requiredElement<HTMLParagraphElement>("#document-path");
const documentStatus = requiredElement<HTMLSpanElement>("#document-status");
const editorTarget = requiredElement<HTMLTextAreaElement>("#hugerte-editor");
const dropIndicator = requiredElement<HTMLDivElement>("#drop-indicator");
const toolbarButtons = requiredElement<HTMLDivElement>("#toolbar-buttons");
/** @lang zh-CN 编辑字号选择器——位于设置面板「编辑器外观」区（`W-hrt-P12` 后独立选项行取消，尺寸移入设置）。 / @lang en Editor font-size selector — lives in the settings panel's editor-appearance section (the standalone options row was removed in `W-hrt-P12`, its controls moved into Settings). */
let fontSize: HTMLSelectElement;
const tabbar = requiredElement<HTMLDivElement>("#tabbar");
/** @lang zh-CN 应用级状态栏三块动态指示（保存状态/字符词数/行列；编码为静态文本）。 / @lang en The application status bar's three dynamic indicators (save state / character-word count / cursor; encoding is static). */
const statusbarSave = requiredElement<HTMLSpanElement>("#status-save");
const statusbarCount = requiredElement<HTMLSpanElement>("#status-count");
const statusbarCursor = requiredElement<HTMLSpanElement>("#status-cursor");
/** @lang zh-CN 文本通道格式标识，位于编码之前。 / @lang en Text-channel format label, just before the encoding. */
const statusbarFormat = requiredElement<HTMLSpanElement>("#status-format");
/** @lang zh-CN 状态栏元素路径项（W-hrt-P19 回填 W-hrt-P14 F4 移除项；仅 HTML 通道显示）。 / @lang en The status-bar element-path item (W-hrt-P19 restoring what W-hrt-P14 F4 removed; HTML channel only). */
const statusbarPath = requiredElement<HTMLSpanElement>("#status-path");
/** @lang zh-CN 草稿恢复提示条（W-hrt-P14 F7）：文案 + 恢复/丢弃按钮。 / @lang en The draft-recovery banner (W-hrt-P14 F7): copy plus restore/discard buttons. */
const draftBanner = requiredElement<HTMLDivElement>("#draft-banner");
const draftBannerText = requiredElement<HTMLSpanElement>("#draft-banner-text");
const draftRestoreButton = requiredElement<HTMLButtonElement>("#draft-restore");
const draftDiscardButton = requiredElement<HTMLButtonElement>("#draft-discard");
const explorerPanel = requiredElement<HTMLElement>("#explorer");
const explorerTree = requiredElement<HTMLDivElement>("#explorer-tree");
/** @lang zh-CN 侧栏头部标题（「资源管理」）；浏览范围说明以 Tooltip 挂在它上面。 / @lang en The sidebar head title; the browsing-scope note rides on it as a tooltip. */
const explorerHeadTitle = requiredElement<HTMLElement>("#explorer-head-title");
const explorerPreview = requiredElement<HTMLDivElement>("#explorer-preview");
const explorerBreadcrumb = requiredElement<HTMLElement>("#explorer-breadcrumb");
const explorerUpButton = requiredElement<HTMLButtonElement>("#explorer-up");
const explorerResizer = requiredElement<HTMLDivElement>("#explorer-resizer");
/** @lang zh-CN 侧栏三态的容器与面板引用（模式条 + 三个视图面板 + 大纲/搜索控件）。 / @lang en References for the sidebar's three modes (mode strip, the three view panes, outline/search controls). */
const explorerModes = requiredElement<HTMLElement>("#explorer-modes");
const explorerPaneFiles = requiredElement<HTMLElement>("#explorer-pane-files");
const explorerPaneOutline = requiredElement<HTMLElement>("#explorer-pane-outline");
const explorerPaneSearch = requiredElement<HTMLElement>("#explorer-pane-search");
const explorerOutline = requiredElement<HTMLDivElement>("#explorer-outline");
const explorerSearchInput = requiredElement<HTMLInputElement>("#explorer-search-input");
const explorerSearchResults = requiredElement<HTMLDivElement>("#explorer-search-results");
/** @lang zh-CN 源码视图三形态的容器与控件引用（分隔条 / 源码面板 / 源码编辑区 / 同步滚动开关；编辑窗格的整区隐藏由 CSS `data-source-view` 承担，无需 JS 引用）。 / @lang en References for the source view's three forms (separator / source pane / source textarea / sync-scroll toggle; the editor pane's full-mode hiding is handled by the CSS `data-source-view`, no JS reference needed). */
const sourceResizer = requiredElement<HTMLDivElement>("#source-resizer");
const sourcePane = requiredElement<HTMLElement>("#source-pane");
const sourceTextarea = requiredElement<HTMLTextAreaElement>("#source-editor");
const sourceSyncCheckbox = requiredElement<HTMLInputElement>("#source-sync-scroll");
const sourceSyncLabel = requiredElement<HTMLLabelElement>("#source-sync-label");
const settingsButton = requiredElement<HTMLButtonElement>("#settings-button");
const menubarElement = requiredElement<HTMLElement>("#menubar");
const toolbarElement = requiredElement<HTMLElement>("#toolbar");
const workbench = requiredElement<HTMLElement>("#workbench");
/** @lang zh-CN 纯文本面板供应原文、状态与受限图片预览。 / @lang en Text surface wired to raw source, status and scoped images. */
const plainText = new PlainTextView(
  requiredElement<HTMLElement>("#plain-text-pane"),
  applyPlainTextEdit,
  (count, cursor) => { statusbarCount.textContent = count; statusbarCursor.textContent = cursor; },
  (baseDir, relativePath) => invoke<string | null>("resolve_document_asset", { baseDir, relativePath })
);
const confirmScrim = requiredElement<HTMLDivElement>("#confirm-scrim");
/** @lang zh-CN 确认模态的无障碍标题，由调用场景提供文案。 / @lang en Accessible confirmation title, set for the calling action. */
const confirmTitle = requiredElement<HTMLHeadingElement>("#confirm-title");
const confirmMessage = requiredElement<HTMLParagraphElement>("#confirm-message");
const confirmCancelButton = requiredElement<HTMLButtonElement>("#confirm-cancel");
const confirmDiscardButton = requiredElement<HTMLButtonElement>("#confirm-discard");
let editor: Editor | null = null;
let tabs: TabState[] = [createUntitledTab()];
let activeIndex = 0;
let isReplacingContent = false;

/** @lang zh-CN 当前活动标签页的文档状态（只读视图；变更走 replaceActiveDocument 等。） / @lang en The active tab's document state (read-only view; mutations go through replaceActiveDocument etc.). */
function state(): DocumentState { return tabs[activeIndex].document; }

/** @lang zh-CN 活动标签是否接收 HugeRTE 操作。 / @lang en Whether the active tab receives HugeRTE operations. */
function activeUsesRichText(): boolean { return usesRichTextEditor(editorFormat(state().path)); }

function replaceActiveDocument(next: DocumentState): void {
  tabs = tabs.map((tab, index) => (index === activeIndex ? { ...tab, document: next } : tab));
}

/** @lang zh-CN 原生另存结果含路径与新的预览基目录。 / @lang en Native Save As returns both the path and the new preview base directory. */
interface SaveResult { path: string; baseDir: string; }

function requiredElement<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(tf("找不到必要的界面元素：{selector}", { selector }));
  return element;
}

function setStatus(message: string): void { documentStatus.textContent = message; }

/** @lang zh-CN 界面字号缩放比例的持久化键（`W-hrt-P12`；仅影响外壳，不影响编辑器正文）。 / @lang en Persistence key for the interface font scale (`W-hrt-P12`; shell only, never the editor body). */
const UI_FONT_SCALE_KEY = "hia-hugerte.ui-font-scale";

/**
 * @lang zh-CN
 * 应用界面字号缩放：写根元素内联变量 `--app-ui-font-scale`，外壳各处尺寸由 em 派生故整体缩放；
 * 编辑器正文（HugeRTE iframe）不受影响——它由「编辑字号」单独控制（维护者 2026-11-16 澄清）。
 * 非法值回落到标准比例（1）。
 * @lang en
 * Apply the interface font scale: writes the root element's inline `--app-ui-font-scale`; shell sizes
 * derive from em so the whole chrome scales. The editor body (HugeRTE iframe) is unaffected — it is
 * controlled separately by "editor font size" (maintainer clarification 2026-11-16). Invalid values
 * fall back to the standard scale (1).
 */
function applyUiFontScale(scale: string): void {
  const numeric = Number(scale);
  const safeScale = Number.isFinite(numeric) && numeric >= 0.75 && numeric <= 1.5 ? numeric : 1;
  document.documentElement.style.setProperty("--app-ui-font-scale", String(safeScale));
  localStorage.setItem(UI_FONT_SCALE_KEY, String(safeScale));
}

/**
 * @lang zh-CN
 * 「关于」窗口（维护者 2026-11-16 要求：与多数 Windows 程序一致，弹出小窗展示）。内容：程序名、
 * 版本、技术底座与许可、隐私边界一句话。复用确认模态的遮罩/卡片视觉语言，独立 DOM 不与确认流程
 * 互斥；Esc / 「关闭」/ 点击遮罩关闭，焦点回到触发元素。
 * @lang en
 * The About window (maintainer request 2026-11-16: a small dialog like most Windows programs). Shows
 * the product name, version, technical base and licence, plus a one-line privacy boundary. Reuses the
 * confirm modal's scrim/card visual language but has its own DOM so it never conflicts with the
 * confirm flow; closes on Esc / "Close" / scrim click, restoring focus to the trigger.
 */
async function showAboutDialog(): Promise<void> {
  /** @lang zh-CN 版本号来自 Rust 编译期常量（零网络）；取不到时显示占位。 / @lang en The version comes from Rust's compile-time constant (zero network); a placeholder shows if unavailable. */
  let version = "—";
  try {
    const info = await invoke<AppVersionInfoPayload>("app_version_info");
    version = info.version;
  } catch {
    version = "—";
  }
  const previousActive = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const scrim = document.createElement("div");
  scrim.className = "confirm-scrim confirm-scrim--active about-scrim";
  scrim.setAttribute("role", "presentation");
  const card = document.createElement("div");
  card.className = "confirm-card about-card";
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-modal", "true");
  card.setAttribute("aria-labelledby", "about-title");
  const title = document.createElement("h2");
  title.id = "about-title";
  title.textContent = "HIA HugeRTE";
  const lines = document.createElement("div");
  lines.className = "about-card__lines";
  for (const line of [
    tf("版本 {version}", { version }),
    t("基于 HugeRTE 与 Tauri 的 Windows 便携 HTML 编辑器"),
    t("MIT 许可证；第三方组件与图标许可见 THIRD_PARTY_NOTICES"),
    t("本地编辑：不联网检查更新，不上传文档内容")
  ]) {
    const row = document.createElement("p");
    row.textContent = line;
    lines.appendChild(row);
  }
  const actions = document.createElement("div");
  actions.className = "confirm-actions";
  const close = document.createElement("button");
  close.type = "button";
  close.className = "btn-primary";
  close.textContent = t("关闭");
  actions.appendChild(close);
  card.append(title, lines, actions);
  scrim.appendChild(card);
  document.body.appendChild(scrim);
  /** @lang zh-CN 关闭并恢复焦点（唯一出口，避免监听器残留）。 / @lang en Close and restore focus (single exit, no listener leaks). */
  const dismiss = (): void => {
    scrim.remove();
    window.removeEventListener("keydown", onKeyDown, true);
    previousActive?.focus();
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); dismiss(); }
  };
  close.addEventListener("click", dismiss);
  scrim.addEventListener("mousedown", (event) => { if (event.target === scrim) dismiss(); });
  window.addEventListener("keydown", onKeyDown, true);
  close.focus();
}

/** @lang zh-CN 应用级菜单项定义：点击动作或分隔线（原型稿 2「文件」菜单定案，其余菜单为提案）。 / @lang en Application menu item: a click action or a separator (the File menu is decided per prototype draft 2; the others are proposals). */
interface AppMenuItem {
  label: string;
  shortcut?: string;
  action: () => void;
  /** 中文：true 时该项在菜单中渲染为分隔线（label/action 忽略）。 / English: When true the entry renders as a separator (label/action ignored). */
  separator?: boolean;
}

/** @lang zh-CN 应用级菜单定义（标签 + 菜单项）。 / @lang en Application menu definition (label + items). */
interface AppMenu { label: string; items: () => AppMenuItem[]; }

/** @lang zh-CN 统一的菜单下拉关闭：走面板自带的关闭器（摘监听 + 移除节点），无面板时为空操作。 / @lang en Unified dropdown close: delegates to the panel's own closer (detaches listeners and removes the node); a no-op when no panel is open. */
function closeAppMenu(): void {
  const openPanel = document.querySelector<HTMLElement & { __close?: () => void }>(".app-menu[data-owner]");
  if (!openPanel) return;
  if (openPanel.__close) openPanel.__close();
  else openPanel.remove();
}

/**
 * @lang zh-CN
 * 应用级菜单栏（经典 Windows 外壳，2026-11-16 定案方案二）：文件/编辑/查看/插入/格式/工具/帮助。
 * 菜单内容——「文件」按定案稿实现（新建 Tab/打开/保存/另存为/清空历史 + 快捷键）；其余菜单在
 * 本次实现中给出**保守提案**（仅收录已有能力，不凭空发明功能），待维护者逐项确认后调整。
 * 交互：点击展开、点击外部或 Esc 关闭、点击项即执行并关闭；键盘可达（Tab 聚焦各菜单按钮，Enter 展开）。
 * @lang en
 * Application menu bar (classic Windows shell, option B decided 2026-11-16): File / Edit / View /
 * Insert / Format / Tools / Help. The File menu follows the decided draft (new tab / open / save /
 * save-as / clear history + shortcuts); the other menus contain **conservative proposals** in this
 * pass (only existing capabilities — nothing invented) pending item-by-item confirmation. Behaviour:
 * click to open, outside click or Esc closes, activating an item runs it and closes; keyboard
 * reachable (Tab moves across the menu buttons, Enter opens).
 */
/**
 * @lang zh-CN
 * 菜单栏三态模式（W-hrt-P14 F3，原型稿 5 + 评审 #5 定案「精简可行」）：`full` = 七菜单常显
 * （默认），`compact` = 折叠为「☰ 菜单」单入口（分组下拉），`hidden` = 整行隐藏。
 * 隐藏行以 0 高占位保持外壳栅格行数对齐（2026-11-16 行数错配教训——display:none 会让后续
 * 子元素前移、弹性行落错）。模式持久化到 localStorage。
 * @lang en
 * Menubar modes (W-hrt-P14 F3, prototype draft 5 + review #5 "compact is feasible"): `full` =
 * the seven menus always visible (default), `compact` = folded into a single "☰ Menu" entry
 * (grouped dropdown), `hidden` = the row hidden. The hidden row keeps a zero-height placeholder
 * for shell grid row alignment (the 2026-11-16 row-misalignment lesson — display:none would shift
 * subsequent children and misplace the flexible row). The mode persists to localStorage.
 */
type MenubarMode = "full" | "compact" | "hidden";

/** @lang zh-CN 菜单栏模式持久化键。 / @lang en Persistence key for the menubar mode. */
const MENUBAR_MODE_KEY = "hia-hugerte.menubar-mode";

/** @lang zh-CN 当前菜单栏模式（持久化；非法值回落 full）。 / @lang en The current menubar mode (persisted; invalid values fall back to full). */
let menubarMode: MenubarMode = (() => {
  const stored = localStorage.getItem(MENUBAR_MODE_KEY);
  return stored === "compact" || stored === "hidden" || stored === "full" ? stored : "full";
})();

/** @lang zh-CN 用户切换菜单栏模式（设置面板入口）：持久化并重渲，先关闭可能开着的外点关闭器。 / @lang en Switch the menubar mode by user action (settings-panel entry): persist and re-render, closing any open dropdown closer first. */
function setMenubarMode(mode: MenubarMode): void {
  if (mode === menubarMode) return;
  menubarMode = mode;
  localStorage.setItem(MENUBAR_MODE_KEY, mode);
  closeAppMenu();
  renderAppMenubar();
}

/**
 * @lang zh-CN
 * 应用级菜单定义（文件按定案稿，其余为保守提案；「编辑/插入/格式」为空提案占位——对应能力
 * 由编辑器内工具栏/HugeRTE 菜单承担）。独立函数供完整态按钮与精简态下拉共用（W-hrt-P14 F3）。
 * @lang en
 * Application menu definitions (File per the decided draft; the others are conservative proposals;
 * "Edit/Insert/Format" are empty proposal placeholders — those capabilities live in the in-editor
 * toolbar / HugeRTE menus). A standalone function shared by the full-mode buttons and the
 * compact-mode dropdown (W-hrt-P14 F3).
 */
/**
 * @lang zh-CN
 * 应用级快捷键分发（2026-11-20 修复）：契约 §2 承诺 `Ctrl+N/O/S/F` 生效，但此前**只有菜单文字的
 * 展示**，从未绑定键盘事件——壳层没有 keydown 监听、编辑器 iframe 也只转发了 mousedown，
 * 因此在编辑区内按 `Ctrl+S` 完全无反应（真实契约违背，被静态断言测试漏检：那条断言只校验
 * 字符串存在，不校验绑定）。本函数是唯一的分发点，壳层与编辑器 iframe 共用。
 *
 * 匹配规则：只认 `Ctrl`（或 macOS 的 `Cmd`）组合，且**忽略 Alt/Shift**——避免与
 * `Ctrl+Shift+S`（另存为）等未来扩展冲突。命中后 `preventDefault` 阻断 WebView 默认行为
 * （否则 `Ctrl+S` 会弹出浏览器保存网页对话框）。
 * @lang en
 * Application shortcut dispatcher (fixed 2026-11-20): contract §2 promises `Ctrl+N/O/S/F`, but
 * previously only the **menu label text** existed — no keyboard binding at all (the shell had no
 * keydown listener, and the editor iframe forwarded only mousedown), so `Ctrl+S` inside the editor
 * did nothing (a real contract breach the static assertion missed: it only verified the strings,
 * never the binding). This is the single dispatch point, shared by the shell and the editor iframe.
 *
 * Matching: `Ctrl` (or `Cmd` on macOS) only, with **Alt/Shift excluded** — so future extensions such
 * as `Ctrl+Shift+S` (save as) cannot collide. On a hit, `preventDefault` blocks the WebView default
 * (otherwise `Ctrl+S` opens the browser's save-page dialog).
 */
function handleAppShortcut(event: KeyboardEvent): void {
  // 中文：纯文本已显示整篇源码，保留视图及其焦点。
  // English: Plain text already shows the complete source; keep its view and focus.
  if (event.key === "F1" && !activeUsesRichText() && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
    event.preventDefault();
    setStatus(t("当前格式已在纯文本编辑区中打开。"));
    return;
  }
  // 中文：组合键必须恰好是 Ctrl（macOS 为 Cmd）且无 Alt/Shift，避免误吞用户输入。
  // English: The chord must be exactly Ctrl (Cmd on macOS) with no Alt/Shift, so ordinary typing is
  //          never swallowed.
  const primary = event.ctrlKey || event.metaKey;
  if (!primary || event.altKey || event.shiftKey) return;

  // 中文：按键归一化为小写单字符（event.key 在中文输入法下仍返回 's' 等拉丁字母）。
  // English: Normalise the key to a lowercase single character (event.key still yields 's' etc.
  //          under CJK input methods).
  const key = event.key.toLowerCase();
  const action = PRIMARY_SHORTCUTS[key];
  if (!action) return;

  event.preventDefault();
  event.stopPropagation();
  action();
}

/**
 * @lang zh-CN
 * 主修饰键（Ctrl/Cmd）快捷键的动作表。键为**小写单字符**，与 `handleAppShortcut` 的归一化约定一致。
 * 动作函数延迟求值（表在模块初始化时建立，而被调用的函数在同一模块中稍后声明）。
 * @lang en
 * The primary-modifier (Ctrl/Cmd) shortcut action table. Keys are **lowercase single characters**,
 * matching the normalisation in `handleAppShortcut`. The actions are resolved lazily (the table is
 * built at module init while the called functions are declared later in the same module).
 */
const PRIMARY_SHORTCUTS: Record<string, () => void> = {
  n: () => void createDocument(),
  o: () => void openWithDialog(),
  s: () => void saveDocument(false),
  f: () => execEditorCommand("SearchReplace")
};

/**
 * @lang zh-CN
 * 把快捷键监听同时绑定到**壳层文档**与**编辑器 iframe 文档**：编辑器获得焦点时按键事件只在
 * iframe 内部派发，壳层监听收不到（此前正是这个缺口导致编辑区内 Ctrl+S 失效）。
 * 两处都用 capture 阶段，确保早于 HugeRTE 自身的按键处理。
 * 通过 `MutationObserver` 跟踪 iframe 重建（切换界面语言会销毁并重建编辑器实例），
 * 重建后自动重新绑定，避免"切语言后快捷键再次失效"。
 * @lang en
 * Bind the shortcut listener to **both the shell document and the editor iframe document**: when the
 * editor has focus, key events dispatch only inside the iframe and shell listeners never see them
 * (exactly the gap that broke Ctrl+S inside the editor). Both use the capture phase so they run
 * before HugeRTE's own key handling. A `MutationObserver` watches for the iframe being rebuilt
 * (switching the interface language destroys and recreates the editor instance) and rebinds
 * automatically, so "shortcuts break again after a language switch" cannot happen.
 */
function installShortcutBindings(): void {
  // 中文：壳层文档监听（一次性安装）。
  // English: Shell document listener (installed once).
  window.addEventListener("keydown", handleAppShortcut, true);

  // 中文：已在哪些 iframe 文档上绑定过——用 WeakSet 防重复绑定（重建后的新文档是不同对象，
  //       会自然重新绑定）。
  // English: Iframe documents already bound — a WeakSet prevents double binding (a rebuilt document
  //          is a different object, so it binds naturally).
  const boundDocuments = new WeakSet<Document>();

  /** @lang zh-CN 尝试给当前编辑器 iframe 绑定快捷键；iframe 不存在或已绑定时为空操作。 / @lang en Bind shortcuts to the current editor iframe; a no-op when absent or already bound. */
  const bindEditorIframe = (): void => {
    const frame = document.querySelector<HTMLIFrameElement>("#hugerte-editor_ifr");
    const doc = frame?.contentDocument;
    if (!doc || boundDocuments.has(doc)) return;
    boundDocuments.add(doc);
    doc.addEventListener("keydown", handleAppShortcut, true);
  };

  bindEditorIframe();

  // 中文：编辑器实例重建（如切换界面语言）时，iframe 节点被替换——监听 DOM 变化重新绑定。
  //       观察 body 子树即可覆盖编辑器容器的重建。
  // English: When the editor instance is rebuilt (e.g. after a language switch) the iframe node is
  //          replaced — watch the DOM and rebind. Observing the body subtree covers the editor
  //          container being rebuilt.
  const observer = new MutationObserver(() => { bindEditorIframe(); });
  observer.observe(document.body, { childList: true, subtree: true });
}

function buildAppMenus(): AppMenu[] {
  return [
    {
      label: t("文件"),
      items: () => [
        { label: t("新建 Tab"), shortcut: "Ctrl+N", action: () => void createDocument() },
        { label: t("打开…"), shortcut: "Ctrl+O", action: () => void openWithDialog() },
        { label: t("保存"), shortcut: "Ctrl+S", action: () => void saveDocument(false) },
        { label: t("另存为…"), action: () => void saveDocument(true) },
        { separator: true, label: "", action: () => undefined },
        { label: t("最近打开…"), action: () => void toggleHistoryMenu() },
        { label: t("清空历史…"), action: () => void clearHistoryFromMenu() }
      ]
    },
    {
      label: t("编辑"),
      items: () => [
        { label: t("撤销"), shortcut: "Ctrl+Z", action: () => execEditorCommand("Undo") },
        { label: t("重做"), shortcut: "Ctrl+Y", action: () => execEditorCommand("Redo") },
        { separator: true, label: "", action: () => undefined },
        { label: t("查找与替换…"), shortcut: "Ctrl+F", action: () => execEditorCommand("SearchReplace") }
      ]
    },
    {
      label: t("查看"),
      items: () => [
        { label: t("显示/隐藏目录树"), action: () => toggleExplorerFromMenu() },
        // 中文：源码视图入口（W-hrt-P14 F1）——当前形态加 ✓ 前缀；再次点击同形态即退回模态（可视化）。
        //       第三形态（源代码对话框）保留在「格式 → 源代码」。
        // English: Source view entries (W-hrt-P14 F1) — the active form carries a ✓ prefix; clicking
        //          the active form again returns to the modal (visual) form. The third form (source
        //          dialog) remains under "Format → Source code".
        ...(activeUsesRichText() ? [
          { label: sourceViewMode === "split" ? `✓ ${t("源码并排双栏")}` : t("源码并排双栏"), action: () => void setSourceViewMode(sourceViewMode === "split" ? "modal" : "split") },
          { label: sourceViewMode === "full" ? `✓ ${t("源码整区切换")}` : t("源码整区切换"), action: () => void setSourceViewMode(sourceViewMode === "full" ? "modal" : "full") }
        ] : []),
        { separator: true, label: "", action: () => undefined },
        { label: t("编辑字号…"), action: () => void toggleSettingsPanel() },
        { separator: true, label: "", action: () => undefined },
        { label: t("全屏（编辑器）"), action: () => execEditorCommand("mceFullScreen") }
      ]
    },
    {
      label: t("插入"),
      items: () => [
        { label: t("图片…"), action: () => execEditorCommand("mceImage") },
        { label: t("链接…"), action: () => execEditorCommand("mceLink") },
        { label: t("表格…"), action: () => execEditorCommand("mceInsertTable") },
        { label: t("特殊字符…"), action: () => execEditorCommand("mceShowCharmap") }
      ]
    },
    {
      label: t("格式"),
      items: () => [
        { label: t("加粗"), action: () => execEditorCommand("Bold") },
        { label: t("斜体"), action: () => execEditorCommand("Italic") },
        { label: t("下划线"), action: () => execEditorCommand("Underline") },
        { separator: true, label: "", action: () => undefined },
        { label: t("清除格式"), action: () => execEditorCommand("RemoveFormat") },
        ...(activeUsesRichText() ? [{ label: t("源代码"), action: () => execEditorCommand("mceCodeEditor") }] : [])
      ]
    },
    {
      label: t("工具"),
      items: () => [
        { label: t("设置…"), action: () => void toggleSettingsPanel() },
        { label: t("打开方式注册…"), action: () => void toggleSettingsPanel() },
        { separator: true, label: "", action: () => undefined },
        { label: t("打开 Windows 默认应用设置"), action: () => void openDefaultAppsSettingsFromMenu() }
      ]
    },
    {
      label: t("帮助"),
      items: () => [
        { label: t("打开下载页"), action: () => void openReleasesPageFromMenu() },
        { label: t("关于 HIA HugeRTE"), action: () => void showAboutDialog() }
      ]
    }
  ];
}

/**
 * @lang zh-CN
 * 渲染菜单栏（W-hrt-P14 F3 三态）：`full` 渲染七个菜单按钮（点击展开/悬停切换/再次点击收起，
 * 行为同既有）；`compact` 渲染单个「☰ 菜单」按钮（点击弹出分组下拉）；`hidden` 清空内容并
 * 由 CSS 保留 0 高占位（栅格对齐，见 MenubarMode 说明）。
 * @lang en
 * Render the menubar (W-hrt-P14 F3, three modes): `full` renders the seven menu buttons (click to
 * open / hover to switch / click again to collapse, unchanged); `compact` renders a single
 * "☰ Menu" button (click opens a grouped dropdown); `hidden` empties the row while CSS keeps the
 * zero-height placeholder (grid alignment, see the MenubarMode notes).
 */
function renderAppMenubar(): void {
  closeAppMenu();
  menubarElement.textContent = "";
  menubarElement.dataset.mode = menubarMode;
  if (menubarMode === "hidden") return;
  if (menubarMode === "compact") {
    renderCompactMenubar();
    return;
  }
  for (const menu of buildAppMenus()) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "menubar__item";
    button.setAttribute("role", "menuitem");
    button.textContent = menu.label;
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      // 中文：再次点击同一菜单即收起（与 Windows 菜单行为一致）。
      // English: Clicking the same menu again collapses it (matching Windows behaviour).
      const openOwner = document.querySelector(".app-menu[data-owner]");
      if (openOwner?.getAttribute("data-owner") === menu.label) { closeAppMenu(); return; }
      closeAppMenu();
      openAppMenu(menu, button);
    });
    // 中文：悬停切换（维护者 2026-11-16 反馈，经典 Windows 菜单行为）——**已有菜单展开时**，
    //       鼠标移到相邻菜单上即自动切换到该菜单的下拉；菜单未展开时悬停不做任何事（不抢焦点、
    //       不误开菜单）。用 `mouseenter` 而非 `mouseover`：每个菜单按钮只触发一次，避免子元素冒泡抖动。
    // English: Hover switching (maintainer feedback 2026-11-16; classic Windows menu behaviour) —
    //       **while a menu is already open**, moving the pointer onto an adjacent menu switches to that
    //       menu's dropdown automatically; with nothing open, hovering does nothing (no focus steal, no
    //       accidental opening). `mouseenter` (not `mouseover`) fires once per button, avoiding jitter
    //       from child-element bubbling.
    button.addEventListener("mouseenter", () => {
      const openOwner = document.querySelector<HTMLElement>(".app-menu[data-owner]");
      if (!openOwner || openOwner.getAttribute("data-owner") === menu.label) return;
      // 中文：关闭旧下拉、打开新下拉，并把焦点留在菜单栏（便于继续用键盘）。
      // English: Close the old dropdown, open the new one, and keep focus on the menu bar (so keyboard
      //          navigation can continue).
      closeAppMenu();
      openAppMenu(menu, button, { focusFirstItem: false });
    });
    menubarElement.appendChild(button);
  }
}

/** @lang zh-CN 向菜单面板追加菜单项（分隔线/快捷键渲染共用；完整态与精简态同构）。 / @lang en Append menu entries to a panel (separator/shortcut rendering shared; identical for full and compact modes). */
function appendMenuItems(panel: HTMLElement, items: AppMenuItem[]): void {
  for (const item of items) {
    if (item.separator) {
      const separator = document.createElement("div");
      separator.className = "app-menu__sep";
      panel.appendChild(separator);
      continue;
    }
    const entry = document.createElement("button");
    entry.type = "button";
    entry.className = "app-menu__item";
    entry.setAttribute("role", "menuitem");
    const label = document.createElement("span");
    label.textContent = item.label;
    entry.appendChild(label);
    if (item.shortcut) {
      const shortcut = document.createElement("span");
      shortcut.className = "app-menu__shortcut";
      shortcut.textContent = item.shortcut;
      entry.appendChild(shortcut);
    }
    entry.addEventListener("click", () => { panel.remove(); item.action(); });
    panel.appendChild(entry);
  }
}

/** @lang zh-CN 挂接菜单面板的定位与关闭：fixed 定位锚定按钮下方、外点/Esc 关闭（捕获级，关闭自移除）、关闭器挂面板供 `closeAppMenu()` 统一调用（任何关闭路径都摘监听）、首项聚焦可选（悬停切换不抢焦点）。 / @lang en Wire a menu panel's positioning and closing: fixed anchoring under the button, outside-click/Esc close (capture phase, self-removing), the closer attached to the panel for the shared `closeAppMenu()` (every close path detaches listeners), optional first-item focus (hover switching never steals focus). */
function wireAppMenuPanel(panel: HTMLElement, anchor: HTMLElement, options: { focusFirstItem?: boolean } = {}): void {
  const rect = anchor.getBoundingClientRect();
  panel.style.left = `${Math.round(rect.left)}px`;
  panel.style.top = `${Math.round(rect.bottom + 2)}px`;
  document.body.appendChild(panel);
  const closeOnOutside = (event: MouseEvent): void => {
    if (!panel.contains(event.target as Node)) closeMenu();
  };
  const closeOnEscape = (event: KeyboardEvent): void => {
    if (event.key === "Escape") { event.preventDefault(); closeMenu(); }
  };
  const closeMenu = (): void => {
    panel.remove();
    document.removeEventListener("mousedown", closeOnOutside, true);
    document.removeEventListener("keydown", closeOnEscape, true);
    if (activeFloaterCloser === closeMenu) activeFloaterCloser = null;
  };
  (panel as HTMLElement & { __close?: () => void }).__close = closeMenu;
  document.addEventListener("mousedown", closeOnOutside, true);
  document.addEventListener("keydown", closeOnEscape, true);
  activeFloaterCloser = closeMenu;
  if (options.focusFirstItem !== false) {
    panel.querySelector<HTMLButtonElement>(".app-menu__item")?.focus();
  }
}

/** @lang zh-CN 在给定菜单按钮下方打开下拉（定位用 fixed，随滚动不漂移）。 / @lang en Open a dropdown under the given menu button (fixed positioning; does not drift on scroll). */
function openAppMenu(menu: AppMenu, anchor: HTMLElement, options: { focusFirstItem?: boolean } = {}): void {
  const panel = document.createElement("div");
  panel.className = "app-menu";
  panel.setAttribute("role", "menu");
  panel.setAttribute("data-owner", menu.label);
  appendMenuItems(panel, menu.items());
  wireAppMenuPanel(panel, anchor, options);
}

/** @lang zh-CN 渲染精简态菜单栏（W-hrt-P14 F3）：单个「☰ 菜单」按钮（图标+文字），点击弹出分组下拉；再次点击收起（与完整态菜单按钮一致）。 / @lang en Render the compact menubar (W-hrt-P14 F3): a single "☰ Menu" button (icon + label) opening a grouped dropdown; clicking again collapses it (same as the full-mode menu buttons). */
function renderCompactMenubar(): void {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "menubar__item menubar__compact";
  button.setAttribute("aria-haspopup", "menu");
  button.appendChild(createIcon("menu-2"));
  const label = document.createElement("span");
  label.textContent = t("菜单");
  button.appendChild(label);
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    const openOwner = document.querySelector(".app-menu[data-owner]");
    if (openOwner?.getAttribute("data-owner") === "compact") { closeAppMenu(); return; }
    closeAppMenu();
    openCompactMenu(button);
  });
  menubarElement.appendChild(button);
}

/**
 * @lang zh-CN
 * 精简态下拉（W-hrt-P14 F3，评审 #5 定案「折叠为 ☰ 菜单」）：单个面板按七个菜单分组展示全部
 * 项（组头只读、项可点击执行并关闭）——与 VS Code 汉堡菜单同构，全部能力保持可达。
 * @lang en
 * The compact dropdown (W-hrt-P14 F3, review #5 "fold into ☰ Menu"): a single panel lists every
 * entry grouped by the seven menus (group headers read-only, entries run and close) — structurally
 * the same as VS Code's hamburger menu, keeping every capability reachable.
 */
function openCompactMenu(anchor: HTMLElement): void {
  const panel = document.createElement("div");
  panel.className = "app-menu app-menu--grouped";
  panel.setAttribute("role", "menu");
  panel.setAttribute("data-owner", "compact");
  for (const menu of buildAppMenus()) {
    const group = document.createElement("div");
    group.className = "app-menu__group";
    group.textContent = menu.label;
    panel.appendChild(group);
    appendMenuItems(panel, menu.items());
  }
  wireAppMenuPanel(panel, anchor, {});
}

/** @lang zh-CN 菜单命令只发送到活动通道；纯文本使用原生撤销、重做。 / @lang en Route menu commands to the active surface; plain text uses native undo and redo. */
function execEditorCommand(command: string): void {
  if (!activeUsesRichText()) {
    if (command === "Undo" || command === "Redo") plainText.editHistory(command === "Undo" ? "undo" : "redo");
    else setStatus(t("当前格式暂不支持此编辑命令。"));
    return;
  }
  editor?.execCommand(command);
}

/** @lang zh-CN 菜单「显示/隐藏目录树」：翻转显隐意愿并持久化（与工具栏按钮同一状态源）。 / @lang en Menu "show/hide tree": flips and persists the visibility intent (same state source as the toolbar button). */
function toggleExplorerFromMenu(): void {
  explorerHiddenByUser = !explorerHiddenByUser;
  localStorage.setItem("hia-hugerte.explorer-hidden", explorerHiddenByUser ? "1" : "0");
  updateExplorerVisibility();
  renderAppToolbar();
}

/** @lang zh-CN 菜单「清空历史」：复用专用确认（与历史下拉同一路径）。 / @lang en Menu "clear history": reuses the dedicated confirmation (same path as the history dropdown). */
async function clearHistoryFromMenu(): Promise<void> {
  const confirmed = await confirmClearHistory();
  if (!confirmed) return;
  await invoke("recent_files_clear").catch(() => undefined);
  setStatus(t("已清空历史记录"));
}

/** @lang zh-CN 菜单「打开 Windows 默认应用设置」。 / @lang en Menu "open Windows default apps settings". */
async function openDefaultAppsSettingsFromMenu(): Promise<void> {
  try {
    await invoke("open_default_apps_settings");
    setStatus(t("已在系统「默认应用」设置中选择本程序"));
  } catch (error) {
    setStatus(tf("打开系统设置失败：{error}", { error: formatError(error) }));
  }
}

/** @lang zh-CN 菜单「打开下载页」。 / @lang en Menu "open download page". */
async function openReleasesPageFromMenu(): Promise<void> {
  try {
    await invoke<string>("open_releases_page");
    setStatus(t("已在浏览器中打开下载页"));
  } catch (error) {
    setStatus(tf("打开下载页失败：{error}", { error: formatError(error) }));
  }
}

/**
 * @lang zh-CN
 * 应用级工具栏（方案二定案）：新建/打开/保存/另存为/历史 ｜ 目录树（带 Tabler 图标，`src/ui/icons.ts`）。
 * 按钮语义由 `title` + 可见文字承担（图标仅视觉提示）；目录树按钮反映当前显隐状态（`aria-pressed`）。
 * 每次重绘以同步状态（如目录树显隐变化后）。
 * @lang en
 * Application toolbar (option B): new / open / save / save-as / history | tree (with Tabler icons from
 * `src/ui/icons.ts`). Button semantics come from `title` plus visible text (icons are visual hints);
 * the tree button reflects the current visibility via `aria-pressed`. It re-renders to stay in sync
 * with state (e.g. after the tree is toggled elsewhere).
 */
function renderAppToolbar(): void {
  toolbarButtons.textContent = "";
  /** @lang zh-CN 工具栏按钮定义（图标 + 文字 + 点击行为）。 / @lang en Toolbar button definition (icon + label + click handler). */
  // 中文：`entry` 是**与语言无关**的稳定标识——此前用 `definition.label === "历史"` 判定，英文态
  //       label 变成 "History"，`data-entry` 从不落上，历史下拉既失去按钮下方的锚定，也失去
  //       「点入口不触发外点关闭」的豁免（英文界面下的真实功能缺陷）。
  // English: `entry` is a **language-independent** stable id — this was previously decided by
  //          `definition.label === "历史"`, so in English (label "History") `data-entry` was never
  //          set, and the history dropdown lost both its anchor under the button and its exemption
  //          from outside-close (a real functional defect in the English UI).
  const buttons: Array<{ icon: Parameters<typeof createIcon>[0]; label: string; title: string; onClick: () => void; pressed?: boolean; entry?: string }> = [
    { icon: "file-plus", label: t("新建"), title: t("新建文档 (Ctrl+N)"), onClick: () => void createDocument() },
    { icon: "folder-open", label: t("打开"), title: t("打开文档 (Ctrl+O)"), onClick: () => void openWithDialog() },
    { icon: "device-floppy", label: t("保存"), title: t("保存当前文档 (Ctrl+S)"), onClick: () => void saveDocument(false) },
    { icon: "file-download", label: t("另存为"), title: t("另存为当前格式"), onClick: () => void saveDocument(true) },
    { icon: "history", label: t("历史"), title: t("最近打开的文件"), onClick: () => void toggleHistoryMenu(), entry: "history" },
    { icon: "layout-sidebar-left-collapse", label: t("目录树"), title: t("显示/隐藏目录树"), onClick: () => toggleExplorerFromMenu(), pressed: !explorerHiddenByUser }
  ];
  buttons.forEach((definition, index) => {
    // 中文：第 6 个按钮（目录树）前插入分隔线——与原型稿一致。
    // English: Insert a separator before the sixth button (tree) — matching the prototype.
    if (index === 5) {
      const separator = document.createElement("span");
      separator.className = "app-toolbar__sep";
      toolbarButtons.appendChild(separator);
    }
    const button = document.createElement("button");
    button.type = "button";
    button.className = "app-toolbar__btn";
    button.title = definition.title;
    // 中文：数据标记供浮层判定"点击入口按钮不触发外点关闭"（如历史下拉），值来自定义里的稳定标识。
    // English: A data marker lets floaters exempt "click on its entry button" from outside-close
    //          (e.g. the history dropdown); the value comes from the definition's stable id.
    if (definition.entry) button.dataset.entry = definition.entry;
    if (definition.pressed !== undefined) button.setAttribute("aria-pressed", String(definition.pressed));
    button.appendChild(createIcon(definition.pressed === false ? "layout-sidebar-left-expand" : definition.icon));
    const label = document.createElement("span");
    label.textContent = definition.label;
    button.appendChild(label);
    button.addEventListener("click", definition.onClick);
    toolbarButtons.appendChild(button);
  });
}

/**
 * @lang zh-CN
 * 刷新头部与 Tab 条：头部显示「N 个文档 · M 个未保存 + 活动文档名」摘要（ADR-0005 第 5 条），
 * Tab 条按 tabs/activeIndex 重绘（脏 ●、关闭 ✕、活动高亮、溢出收纳）。窗口标题跟随活动文档。
 * @lang en
 * Refresh the header and tab strip: the header shows the "N documents · M unsaved" summary plus
 * the active document name (ADR-0005 §5), and the strip re-renders from tabs/activeIndex
 * (dirty ●, close ✕, active highlight, overflow collapse). The window title follows the active doc.
 */
function refreshDocumentHeader(): void {
  const summary = summarizeTabs(tabs);
  const label = getDocumentLabel(state().path);
  // 中文：别名跟随（W-hrt-P14 F6 稿 3）——活动 Tab 有别名时显示「别名 (文件名)」；
  //       窗口标题与头部摘要同规则；文件名永不因此改动。
  // English: Alias follow-through (W-hrt-P14 F6 draft 3) — when the active tab has an alias it
  //       renders as "alias (file name)"; the window title and header summary share the rule; the
  //       on-disk file name is never touched.
  const activeAlias = tabs[activeIndex].alias;
  const display = activeAlias ? `${activeAlias} (${label})` : label;
  const summaryText = summary.total > 1 ? tf("{total} 个文档 · {dirty} 个未保存", { total: summary.total, dirty: summary.dirty }) : (summary.dirty > 0 ? tf("1 个文档 · 1 个未保存") : tf("1 个文档"));
  // 中文：摘要与文件名之间用字典里的分隔模板——此前硬拼全角「：」，英文态会出现
  //       "1 document：alpha.html"（2026-11-28 维护者反馈的残留之一）。
  // English: The summary and file name are joined through a dictionary template — it used to be a
  //       hard-concatenated full-width colon, which rendered "1 document：alpha.html" in English
  //       (one of the leaks the maintainer reported on 2026-11-28).
  const dirtyMark = summary.dirty > 0 && state().dirty ? "● " : "";
  documentPath.textContent = tf("{summary}：{name}", { summary: summaryText, name: `${dirtyMark}${display}` });
  document.title = `${state().dirty ? "● " : ""}${display} — HIA HugeRTE`;
  // 中文：状态栏「保存状态」跟随活动 Tab 的脏标记（W-hrt-P14 F4）。
  // English: The status bar's save state follows the active tab's dirty flag (W-hrt-P14 F4).
  statusbarSave.textContent = state().dirty ? t("● 未保存") : t("已保存");
  statusbarSave.classList.toggle("statusbar__save--dirty", state().dirty);
  const format = editorFormat(state().path);
  statusbarFormat.hidden = usesRichTextEditor(format);
  statusbarFormat.textContent = format === "markdown" ? "Markdown" : t("纯文本");
  // 中文：元素路径仅 HTML 通道显示（纯文本无元素结构）；切 Tab 时先隐藏，NodeChange 事件再填充。
  // English: The element path shows on the HTML channel only (plain text has no element structure);
  //       hidden on tab switch, then refilled by NodeChange events.
  statusbarPath.hidden = usesRichTextEditor(format) ? false : true;
  if (statusbarPath.hidden) statusbarPath.textContent = "";
  renderTabStrip();
}

/** @lang zh-CN Tab 显示文本：别名优先，否则文件名（Tab chip 首字符与 tooltip 同源）。 / @lang en Tab display text: alias first, else the file name (the pinned chip's first character and tooltips share this source). */
function getTabDisplayText(tab: TabState): string {
  return tab.alias ?? getDocumentLabel(tab.document.path);
}

/**
 * @lang zh-CN
 * Tab 别名内联编辑（W-hrt-P14 F6 稿 3，定案④）：双击 Tab 名称进入输入态——Enter/失焦确认、
 * Esc 取消；提交经 setTabAlias 规整（去空白/30 字符/空清除）。输入态拦截 click/keydown
 * 冒泡，防止触发 chip 的切换与快捷键。
 * @lang en
 * Inline tab-alias editing (W-hrt-P14 F6 draft 3, decision ④): double-click a tab's name to edit —
 * Enter/blur commits, Esc cancels; submission normalizes via setTabAlias (trim/30-char cap/blank
 * clears). The input stops click/keydown propagation so the chip's switch and shortcut handlers
 * never fire mid-edit.
 */
function startTabAliasEdit(tabId: string, nameSpan: HTMLElement): void {
  const tab = tabs.find((candidate) => candidate.id === tabId);
  if (!tab) return;
  const input = document.createElement("input");
  input.type = "text";
  input.className = "tab__edit";
  input.value = tab.alias ?? "";
  input.maxLength = TAB_ALIAS_MAX_LENGTH;
  input.setAttribute("aria-label", t("编辑标签页别名"));
  nameSpan.replaceWith(input);
  input.focus();
  input.select();
  // 中文：提交闸门——Esc 置 cancelled 后任何后续 blur 一律不提交（实测教训：先重绘再 blur
  //       会让 blur 处理器以旧值提交，把已取消的编辑写回）。Enter 走 blur → 正常提交。
  // English: A commit gate — once Esc sets `cancelled`, any later blur commits nothing (measured
  //       lesson: re-rendering before blur made the blur handler commit the cancelled value).
  //       Enter goes through blur and commits normally.
  let cancelled = false;
  const commit = (): void => {
    if (cancelled) return;
    // 中文：提交即封闸——随后可能到达的 blur 不再二次提交（Enter 与失焦两条路径合一）。
    // English: Commit closes the gate — a blur arriving afterwards never commits twice (the Enter
    //       and blur paths collapse into one).
    cancelled = true;
    // 中文：提交后经 setTabAlias 规整并整条刷新（Tab chip + 头部摘要 + 窗口标题跟随别名）。
    // English: On commit, normalize via setTabAlias and refresh the whole strip (chips plus the
    //       header summary and window title follow the alias).
    tabs = setTabAlias(tabs, tabId, input.value);
    refreshDocumentHeader();
    // 中文：别名属会话结构（F5）——改名即写会话存档。
    // English: Aliases are session structure (F5) — a rename writes the session archive.
    persistSession();
  };
  input.addEventListener("click", (event) => event.stopPropagation());
  input.addEventListener("mousedown", (event) => event.stopPropagation());
  input.addEventListener("dblclick", (event) => event.stopPropagation());
  input.addEventListener("keydown", (event) => {
    event.stopPropagation();
    // 中文：Enter 直接提交（不依赖 blur——输入框未真正聚焦时 blur 不会触发，实测教训）；
    //       提交后重绘自然移除输入框，随后的 blur 由 cancelled 之外的幂等路径吸收。
    // English: Enter commits directly (never rely on blur — it does not fire when the input never
    //       took real focus, a measured lesson); the re-render removes the input, and the following
    //       blur is absorbed by the idempotent path.
    if (event.key === "Enter") { event.preventDefault(); commit(); return; }
    if (event.key === "Escape") {
      event.preventDefault();
      cancelled = true;
      renderTabStrip();
    }
  });
  input.addEventListener("blur", commit);
}

/** @lang zh-CN 重绘 Tab 条；固定 Tab 始终可见（窄条形态），放不下才按实测宽度折叠。 / @lang en Re-render the tab strip; pinned tabs stay visible (narrow chips) and collapsing happens by measured width only when they genuinely do not fit. */
function renderTabStrip(): void {
  // 中文：**两阶段渲染（2026-11-28 溢出修复）**。旧实现按写死数量（4 个）折叠，与窗口宽度无关，
  //       且尾部对齐公式差一——维护者实测「宽窗口下 5 个 Tab 放得下却只显示 2 个」。
  //       现改为：先全部渲染 → 实测条宽 → 真放不下才按 planTabOverflow 折叠并补上 ⋯ 按钮。
  //       测量必须在入 DOM 之后进行，否则拿不到真实宽度（与树菜单同一条经验）。
  // English: **Two-phase render (2026-11-28 overflow fix)**. The old implementation collapsed by a
  //       hardcoded count (4) regardless of window width, and its tail-alignment formula was off by
  //       one — the maintainer measured "a wide window where all 5 tabs fit, yet only 2 appear".
  //       Now: render everything → measure the strip → collapse per planTabOverflow and add the ⋯
  //       button only when it genuinely overflows. Measurement must happen after insertion into the
  //       DOM or the real widths are unavailable (the same lesson as the tree menu).
  tabbar.textContent = "";
  tabs.forEach((tab, index) => {
    const chip = document.createElement("div");
    chip.className = `tab${index === activeIndex ? " tab--active" : ""}${tab.pinned ? " tab--pinned" : ""}`;
    chip.setAttribute("role", "tab");
    chip.setAttribute("aria-selected", String(index === activeIndex));
    chip.tabIndex = 0;
    const displayText = getTabDisplayText(tab);
    chip.title = tab.pinned ? tf("{text}（已固定）", { text: displayText }) : displayText;
    if (tab.document.dirty) {
      const dot = document.createElement("span");
      dot.className = "tab__dirty";
      dot.textContent = "●";
      chip.appendChild(dot);
    }
    if (tab.pinned) {
      // 中文：固定窄条（W-hrt-P14 F6 稿 2）——📌 点击解除（单一入口，定案③），首字符 + tooltip
      //       全路径；关闭 ✕ 不渲染（防误关）。
      // English: The pinned narrow chip (W-hrt-P14 F6 draft 2) — 📌 unpins (the single entry,
      //       decision ③), with the first character and a full-path tooltip; no ✕ (accidental
      //       closes are impossible).
      const unpin = document.createElement("button");
      unpin.type = "button";
      unpin.className = "tab__pin";
      unpin.textContent = "📌";
      unpin.title = t("解除固定");
      unpin.addEventListener("click", (event) => {
        event.stopPropagation();
        tabs = setTabPinned(tabs, tab.id, false);
        renderTabStrip();
        persistSession();
      });
      chip.appendChild(unpin);
      const char = document.createElement("span");
      char.className = "tab__name";
      char.textContent = displayText.charAt(0) || "？";
      chip.appendChild(char);
    } else {
      const name = document.createElement("span");
      name.className = "tab__name";
      if (tab.alias) {
        // 中文：别名 chip 形态（定案稿 3）：别名加粗 + 灰色括注文件名。
        // English: The aliased chip form (draft 3): the alias in bold plus a dimmed parenthesised
        //       file name.
        const aliasText = document.createElement("b");
        aliasText.textContent = tab.alias;
        const original = document.createElement("span");
        original.className = "tab__name-orig";
        original.textContent = ` (${getDocumentLabel(tab.document.path)})`;
        name.append(aliasText, original);
      } else {
        name.textContent = displayText;
      }
      name.addEventListener("dblclick", (event) => { event.stopPropagation(); startTabAliasEdit(tab.id, name); });
      chip.appendChild(name);
      // 中文：固定入口（定案稿 2）——chip 悬停时右上角显示 📌 小按钮，点击固定。
      // English: The pin entry (draft 2) — a 📌 mini-button appears at the chip's top-right corner
      //       on hover; clicking pins the tab.
      const pin = document.createElement("button");
      pin.type = "button";
      pin.className = "tab__pin tab__pin--hover";
      pin.textContent = "📌";
      pin.title = t("固定标签页");
      pin.addEventListener("click", (event) => {
        event.stopPropagation();
        tabs = setTabPinned(tabs, tab.id, true);
        renderTabStrip();
        persistSession();
      });
      chip.appendChild(pin);
      const close = document.createElement("button");
      close.type = "button";
      close.className = "tab__close";
      close.textContent = "✕";
      close.title = t("关闭标签页");
      close.addEventListener("click", (event) => { event.stopPropagation(); void closeTabByState(tab.id); });
      chip.appendChild(close);
    }
    chip.addEventListener("click", () => void switchToTab(index));
    chip.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); void switchToTab(index); } });
    tabbar.appendChild(chip);
  });
  // 中文：实测已挂载的标签，再移除折叠项；不能在清空 DOM 后立即测量。
  // English: Measure the mounted chips before removing collapsed ones; an empty strip cannot be measured.
  const collapsed = planCollapsedTabIndexes();
  if (collapsed.length > 0) {
    const chips = Array.from(tabbar.children);
    collapsed.forEach((index) => chips[index].remove());
    const more = document.createElement("button");
    more.type = "button";
    more.className = "tabbar__overflow";
    // 中文：计数 = 被折叠的 Tab 数（此前误用总数，5 个 Tab 折 3 个却显示「(5)」，加重了误解）。
    // English: The count is the number of collapsed tabs (it previously showed the total — collapsing
    //       3 of 5 while displaying "(5)" made the confusion worse).
    more.textContent = tf("▾ 更多标签（{count}）", { count: collapsed.length });
    more.addEventListener("click", () => {
      // 中文：溢出菜单 = 依次列出被收纳的 Tab（collapsed 集合按原始顺序），点击即切换。
      // English: The overflow menu lists collapsed tabs in order (the collapsed set, in original
      //       order); clicking one switches to it.
      const menu = document.createElement("div");
      menu.className = "tab-overflow-menu";
      collapsed.forEach((index) => {
        const tab = tabs[index];
        const item = document.createElement("button");
        item.type = "button";
        item.textContent = `${tab.document.dirty ? "● " : ""}${getTabDisplayText(tab)}`;
        item.addEventListener("click", () => { menu.remove(); void switchToTab(index); });
        menu.appendChild(item);
      });
      menu.addEventListener("click", (event) => { if (event.target === menu) menu.remove(); });
      document.body.appendChild(menu);
    });
    tabbar.appendChild(more);
  }
}

/**
 * @lang zh-CN
 * 计算应折叠的 Tab 下标集合：先全部渲染，再实测条宽。
 *
 * 测量细节（每一条都是踩过的坑）：
 * - **必须在入 DOM 后测量**——离屏元素没有布局宽度；
 * - 可用宽度要扣除**左右内边距与 gap**：`scrollWidth > clientWidth` 的比较对内边距不对称的
 *   场景会失真，直接用「chips 总宽 + 间距 ≤ 内容区宽」判定更可靠；
 * - ⋯ 按钮的宽度**实测**而非估常数（字体不同宽度不同），且只在真的会折叠时才计入——
 *   全部放得下时按钮不存在，不该白扣这一段宽度；
 * - 溢出判定失败（如条宽为 0，窗口最小化中）按"不折叠"处理：宁可暂时溢出，也不能把
 *   Tab 全部折进菜单。
 * @lang en
 * Compute the set of tab indexes to collapse: render everything first, then measure the strip.
 *
 * Measurement details (each one a lesson learned):
 * - **Measure after insertion into the DOM** — off-tree elements have no layout width;
 * - The available width must exclude **padding and gaps**: the `scrollWidth > clientWidth`
 *   comparison distorts with asymmetric padding, so "sum of chip widths + gaps ≤ content width"
 *   is the reliable test;
 * - The ⋯ button's width is **measured**, not a constant guess (fonts differ), and is counted only
 *   when collapsing will actually happen — when everything fits the button does not exist and that
 *   width must not be deducted;
 * - If measurement fails (e.g. zero-width strip while the window is minimized), treat as "no
 *   collapse": temporary overflow is preferable to folding every tab into the menu.
 */
function planCollapsedTabIndexes(): number[] {
  // 中文：先渲染所有 chip（本函数在 renderTabStrip 清空 tabbar 后、追加 chip 前不可用——
  //       故由调用方保证顺序：先追加全部 chip，再调这里）。为拿到宽度，此处直接查询现有 chip。
  // English: Render all chips first (this function runs after the caller appended them — the order is
  //       the caller's job). Chip widths are read from the live chips.
  const chips = Array.from(tabbar.querySelectorAll<HTMLElement>(".tab"));
  if (chips.length === 0) return [];
  const style = window.getComputedStyle(tabbar);
  const padLeft = Number.parseFloat(style.paddingLeft) || 0;
  const padRight = Number.parseFloat(style.paddingRight) || 0;
  const gap = Number.parseFloat(style.columnGap || style.gap) || 0;
  // 中文：内容区可用宽 = clientWidth − 左右内边距；gap 数 = chip 数 − 1（flex gap 只在项间生效）。
  // English: Usable content width = clientWidth − horizontal padding; gaps = chip count − 1 (a flex
  //          gap applies between items only).
  const availableBase = tabbar.clientWidth - padLeft - padRight;
  const widths = chips.map((chip) => chip.getBoundingClientRect().width);
  const chipsTotal = widths.reduce((sum, width) => sum + width, 0) + gap * Math.max(0, chips.length - 1);
  if (chipsTotal <= availableBase) return [];

  // 中文：真的放不下了——把 ⋯ 按钮临时加进 DOM 实测宽度，作为折叠后的固定开销。
  // English: They genuinely do not fit — temporarily add the ⋯ button to measure it as the fixed cost
  //          after collapsing.
  const probe = document.createElement("button");
  probe.type = "button";
  probe.className = "tabbar__overflow";
  probe.textContent = tf("▾ 更多标签（{count}）", { count: chips.length });
  probe.style.visibility = "hidden";
  tabbar.appendChild(probe);
  const buttonWidth = probe.getBoundingClientRect().width + gap;
  probe.remove();

  const pinned = tabs.map((tab) => tab.pinned);
  // 中文：宽度与下标对齐——chip 是按"非折叠"顺序渲染的，此时全部渲染，故 chips[i] 即 tabs[i]。
  //       gap 传给纯函数（flex 项间距计入判定）。
  // English: Widths align with indexes — chips render in tab order (all of them at this point), so
  //          chips[i] is tabs[i]. The gap goes to the pure function (flex item gaps count toward the
  //          decision).
  return planTabOverflow(widths, activeIndex, pinned, availableBase - buttonWidth, gap);
}

/** @lang zh-CN 从活动通道取得完整可保存的原文。 / @lang en Read the complete savable source from the active channel. */
function readEditorContent(): string {
  if (!activeUsesRichText()) return plainText.content;
  // 中文：编辑器未就绪（初始化前）时 textarea 持有原始完整文本，直接返回。
  // English: Before the editor is ready, the textarea holds the raw full text — return it as is.
  if (!editor) return editorTarget.value;
  restoreOriginalAssets();
  editor.save();
  // 中文：编辑器只承载 body（缺陷修复 2026-11-17，ADR-0006）——按前缀/后缀不变量重组完整文档，
  //       使保存/快照/源码视图始终拿到整页文本（doctype/head 不再丢失）。
  // English: The editor carries only the body (defect fix 2026-11-17, ADR-0006) — reassemble the
  //       full document via the prefix/suffix invariant so saving/snapshots/the source view always
  //       observe the whole page (doctype/head no longer lost).
  return state().documentPrefix + editor.getContent() + state().documentSuffix;
}

/** @lang zh-CN 文本输入同步更新活动文档及草稿，内容始终为原文表示。 / @lang en Sync text edits into the active document and drafts using the raw representation. */
function applyPlainTextEdit(content: string): void {
  replaceActiveDocument({ ...state(), content, dirty: true });
  refreshDocumentHeader();
  scheduleDraftWrite();
  setStatus(t("已修改，尚未保存"));
}

const ASSET_URL_SCHEME = /^(https?:|data:|asset:|blob:)/i;

/**
 * 中文：把 HTML 字符串中的相对资源引用在内存中映射为可显示的 data URI，便于
 * Tauri 的 `tauri://localhost` WebView 显示本地图片；绝不改写磁盘上的源文件。
 * 每个被改写的图片用 `data-original-src` 记录原始相对路径，供保存时还原。
 */
async function rewriteRelativeAssetsInHtml(html: string, baseDir: string | null): Promise<string> {
  if (!baseDir) return html;
  const parser = new DOMParser();
  const document = parser.parseFromString(html, "text/html");
  const images = Array.from(document.querySelectorAll<HTMLImageElement>("img[src]"));
  await Promise.all(
    images.map(async (image) => {
      if (image.hasAttribute("data-original-src")) return;
      const src = image.getAttribute("src") ?? "";
      let isRelative = false;
      try {
        new URL(src);
      } catch {
        isRelative = true;
      }
      if (!isRelative || src.startsWith("/") || ASSET_URL_SCHEME.test(src)) return;
      try {
        const dataUri = await invoke<string | null>("resolve_document_asset", { baseDir, relativePath: src });
        if (dataUri) {
          image.setAttribute("data-original-src", src);
          image.setAttribute("src", dataUri);
        }
      } catch {
        // 解析失败时保留原引用，不阻断编辑与显示。
      }
    })
  );
  // 中文：返回 body 内层 HTML——调用方（applyDocumentToEditor / 源码回写）注入编辑器的正是
  //       body 段；编辑器不承载 doctype/head，故不返回 outerHTML（缺陷修复 2026-11-17，ADR-0006）。
  // English: Return the body's inner HTML — the callers (applyDocumentToEditor / source apply-back)
  //       inject exactly the body section into the editor; the editor never carries doctype/head,
  //       so outerHTML is no longer returned (defect fix 2026-11-17, ADR-0006).
  return document.body?.innerHTML ?? html;
}

/** 中文：保存前把内存中改写的显示 URL 还原为原始相对路径，确保磁盘文件不被改动。 */
function restoreOriginalAssets(): void {
  if (!editor) return;
  const images = Array.from(editor.getBody().querySelectorAll<HTMLImageElement>("img[data-original-src]"));
  for (const image of images) {
    const original = image.getAttribute("data-original-src");
    if (original) image.setAttribute("src", original);
    image.removeAttribute("data-original-src");
  }
}

/**
 * @lang zh-CN 按格式装入相应编辑器；只有 HTML 需要拆分结构与显示资源转换。
 * @lang en Load the matching editing surface. Only HTML uses body wrappers and display-asset rewriting.
 */
async function applyDocumentToEditor(documentState: DocumentState): Promise<void> {
  const format = editorFormat(documentState.path);
  workbench.dataset.documentFormat = format;
  applySourceViewLayout();
  if (!usesRichTextEditor(format)) {
    plainText.show(format, documentState.content, documentState.baseDir);
    refreshOutlineIfVisible();
    refreshSearchIfVisible();
    return;
  }
  plainText.hide();
  if (!editor) {
    editorTarget.value = documentState.content;
    return;
  }
  // 中文：按前缀/后缀不变量切出 body 段注入编辑器（ADR-0006）——编辑器只承载 body，
  //       doctype/head 由 DocumentState 缓存，往返时重组。
  // English: Slice out the body section per the prefix/suffix invariant and inject it into the
  //       editor (ADR-0006) — the editor carries only the body while doctype/head live in the
  //       DocumentState caches and are reassembled on round-trips.
  const bodyContent = documentState.content.slice(documentState.documentPrefix.length, documentState.content.length - documentState.documentSuffix.length);
  const displayContent = await rewriteRelativeAssetsInHtml(bodyContent, documentState.baseDir);
  editor.setContent(displayContent);
  editor.undoManager.clear();
  editor.setDirty(false);
  // 中文：文档内容整体换入（切 Tab/保存/替换）后同步侧栏大纲与搜索——两函数内部按当前模式
  //       判定可见性，不可见时零开销。
  // English: After a wholesale content swap (tab switch/save/replace), refresh the sidebar
  //       outline and search — both check the current mode's visibility internally, costing
  //       nothing while hidden.
  refreshOutlineIfVisible();
  refreshSearchIfVisible();
  // 中文：内容整体换入后同步源码框——启动恢复不经过编辑事件，靠这里填充（缺陷修复 2026-11-17）。
  // English: Mirrors the source textarea after a wholesale content swap — startup restore never
  //       goes through edit events, so this is where the textarea gets filled (defect fix
  //       2026-11-17).
  primeSourceTextarea();
}

function applyEditorFontSize(): void {
  // 中文：字号选择器现在只存在于设置面板内（按需创建）；未打开面板时使用持久化值。
  // English: The size selector now only exists inside the settings panel (created on demand); when the
  //          panel has never opened, fall back to the persisted value.
  const selectedSize = fontSize?.value ?? localStorage.getItem("hia-hugerte.editor-font-size") ?? "16px";
  localStorage.setItem("hia-hugerte.editor-font-size", selectedSize);
  plainText.setFontSize(selectedSize);
  editor?.getBody().style.setProperty("font-size", selectedSize);
}

/** @lang zh-CN 行列计数的「另起一行」元素集合（近似渲染行：块级开标签与 <br>/<hr> 各计一行；ul/ol/table/tr 等容器不计，由其子块计）。 / @lang en Line-break elements for cursor metrics (approximate rendered lines: block open tags and <br>/<hr> each add one; containers like ul/ol/table/tr are skipped and counted via their child blocks). */
const CURSOR_LINE_ELEMENTS = new Set(["P", "H1", "H2", "H3", "H4", "H5", "H6", "DIV", "LI", "DT", "DD", "BLOCKQUOTE", "PRE", "FIGURE", "FIGCAPTION", "TD", "TH", "BR", "HR"]);

/**
 * @lang zh-CN
 * 计算活动 Tab 的光标行列并写入状态栏（W-hrt-P14 F4，近似语义）：沿 body 文档序走查到 caret
 * 边界，块级开标签与 `<br>`/`<hr>` 各起一行；列为当前行内已累计字符数（caret 在文本节点时
 * 加上偏移）。已知近似：嵌套容器（ul/ol/table）按子块计数，表格等复杂布局与渲染行可能略有
 * 出入；v1 取「文档文本行」语义——与 F1 源码视图的 HTML 源码行号是**不同坐标系**。
 * @lang en
 * Compute the active tab's cursor line-column into the status bar (W-hrt-P14 F4, approximate
 * semantics): walk the body in document order to the caret boundary; block open tags and
 * `<br>`/`<hr>` each start a line; the column is the character count within the current line (plus
 * the offset when the caret sits in a text node). Known approximation: nested containers
 * (ul/ol/table) count via their child blocks, so complex layouts like tables may deviate slightly
 * from rendered lines; v1 uses "document text line" semantics — a **different coordinate system**
 * from the F1 source view's HTML-source line numbers.
 */
function updateStatusCursor(): void {
  if (!editor || !activeUsesRichText()) return;
  const body = editor.getBody();
  const selectionRange = editor.selection.getRng();
  if (!body || !selectionRange) return;
  const ownerDocument = body.ownerDocument ?? document;
  const startContainer = selectionRange.startContainer;
  // 中文：caret 边界——文本节点即该节点本身；元素容器取偏移处的子节点（offset 等于子节点数时
  //       为 null，走查到底即视作文档末尾位置）。
  // English: The caret boundary — the text node itself; for an element container take the child at
  //       the offset (null when the offset equals the child count: the walk runs to the document
  //       end, i.e. the final position).
  const boundary = startContainer.nodeType === Node.TEXT_NODE
    ? startContainer
    : (startContainer.childNodes[selectionRange.startOffset] ?? null);
  const walker = ownerDocument.createTreeWalker(body, NodeFilter.SHOW_ALL);
  let line = 1;
  let column = 1;
  // 中文：首个块元素即第 1 行的开端，不再额外计一行（实测 off-by-one 修正：`<p>…</p>` 单段
  //       文档的 caret 应为 行1 而非 行2）。
  // English: The first block element OPENS line 1 rather than adding one (measured off-by-one fix:
  //       a single-`<p>` document must report line 1, not line 2).
  let firstNodeVisited = false;
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (node === boundary) {
      if (node.nodeType === Node.TEXT_NODE) column += selectionRange.startOffset;
      break;
    }
    if (node.nodeType === Node.TEXT_NODE) {
      column += (node.nodeValue ?? "").length;
      firstNodeVisited = true;
      continue;
    }
    const tagName = (node as Element).tagName;
    if (CURSOR_LINE_ELEMENTS.has(tagName)) {
      if (firstNodeVisited) {
        line += 1;
        column = 1;
      }
      firstNodeVisited = true;
    }
  }
  statusbarCursor.textContent = tf("行 {line} · 列 {column}", { line, column });
}

/**
 * @lang zh-CN
 * 把状态栏元素路径更新为光标所在位置的 DOM 祖先链（W-hrt-P19 回填 `W-hrt-P14` F4 移除项）。
 * 形如 `body > p > strong`，与 HugeRTE 内置元素路径的语义一致。
 *
 * - **仅 HTML 通道显示**：纯文本没有元素结构（`activeUsesRichText()` 为假时隐藏）；
 * - 选中多个块时以**选区起点**为准（与行列计数同源，两处数字所指一致）；
 * - `body` 自身省略（路径起点恒定，显示出来是噪声）。
 * @lang en
 * Update the status-bar element path to the DOM ancestor chain at the caret (W-hrt-P19 restoring
 * what `W-hrt-P14` F4 removed). Shaped like `body > p > strong`, matching HugeRTE's built-in element
 * path semantics.
 *
 * - **HTML channel only**: plain text has no element structure (hidden when `activeUsesRichText()`
 *   is false);
 * - With a multi-block selection the **selection start** wins (same source as the line-column
 *   counters, so both numbers refer to the same spot);
 * - `body` itself is omitted (a constant path start is noise).
 */
function updateStatusPath(): void {
  if (!editor || !activeUsesRichText()) {
    statusbarPath.hidden = true;
    return;
  }
  // 中文：起点节点 = 选区所在的深层节点；从它向上走到 body，倒序拼链。
  // English: Start node = the deepest node at the selection; walk up to body and join reversed.
  const startNode = editor.selection.getNode();
  if (!startNode) {
    statusbarPath.hidden = true;
    return;
  }
  const segments: string[] = [];
  let current: Node | null = startNode;
  while (current && current !== editor.getBody()) {
    if (current.nodeType === Node.ELEMENT_NODE) {
      segments.push((current as Element).tagName.toLowerCase());
    }
    current = current.parentNode;
  }
  if (segments.length === 0) {
    statusbarPath.hidden = true;
    return;
  }
  statusbarPath.hidden = false;
  const path = segments.reverse().join(" > ");
  statusbarPath.textContent = path;
  statusbarPath.title = path;
}

/**
 * @lang zh-CN
 * 构建编辑器初始化选项（W-hrt-P15 热切换改造）：抽成函数使**语言切换时可销毁重建编辑器实例**
 * ——`language` 是 init 选项，无法运行时修改；重建期间保留当前文档内容与光标（调用方负责）。
 * @lang en
 * Build the editor init options (W-hrt-P15 hot-switch rework): extracted into a function so a
 * **language switch can destroy and recreate the editor instance** — `language` is an init option
 * and cannot be changed at runtime; the caller preserves the current document and caret across the
 * rebuild.
 */
function buildEditorInitOptions(): Parameters<typeof hugerte.init>[0] {
  return {
    target: editorTarget, height: "100%", menubar: false, promotion: false, branding: false, resize: false, convert_urls: false,
    // 中文：contextmenu_never_use_native（维护者 2026-11-12 反馈）——编辑 iframe 内永不弹出 WebView2
    //       原生右键菜单；HugeRTE 自带的上下文菜单（默认作用于链接/图片/表格等元素）正常弹出。
    //       外壳区域的默认菜单由下方 document 级拦截负责。
    // English: contextmenu_never_use_native (maintainer feedback 2026-11-12) — the WebView2 native
    //       context menu never appears inside the editor iframe; HugeRTE's own context menu (by
    //       default active on links/images/tables) still pops up. The shell area's default menu is
    //       handled by the document-level interception below.
    contextmenu_never_use_native: true,
    // 中文：编辑器界面语言（W-hrt-P15）——按持久化语言传入（zh-Hans 语言包经副作用导入注册；
    //       英文为内置缺省无需包）。`language` 是 init 选项，运行时不可改，故语言切换时由
    //       `rebuildEditorForLanguage()` 销毁并重建实例（保留内容/光标/滚动）——用户无需重启。
    // English: Editor UI language (W-hrt-P15) — passed from the persisted language (the zh-Hans
    //       pack registers via the side-effect import; English is the built-in default and needs no
    //       pack). `language` is an init option with no runtime setter, so a language switch calls
    //       `rebuildEditorForLanguage()`, which destroys and recreates the instance (content, caret
    //       and scroll preserved) — no restart needed.
    language: getLanguage() === "en" ? undefined : "zh-Hans",
    skin_url: "default", content_css: "default",
    // 中文：关闭 HugeRTE 内置状态栏（W-hrt-P14 F4）——其职责（字数统计）由应用级状态栏
    //       (#statusbar) 整合承担；wordcount 插件仍在运行并派发 wordCountUpdate。
    // English: Disable HugeRTE's built-in status bar (W-hrt-P14 F4) — its duty (word count) is
    //       taken over by the application status bar (#statusbar); the wordcount plugin keeps
    //       running and dispatching wordCountUpdate.
    statusbar: false,
    object_resizing: "table",
    table_grid: true,
    table_resize_bars: true,
    mobile: { table_grid: true, object_resizing: "table", resize: false },
    contextmenu: "link image table",
    font_size_formats: HUGERTE_FONT_SIZE_FORMATS,
    font_family_formats: HUGERTE_FONT_FAMILY_FORMATS,
    charmap: buildDefaultCharacterMap(),
    plugins: HUGERTE_COMPATIBILITY_PLUGINS,
    toolbar: HUGERTE_COMPATIBILITY_TOOLBAR,
    content_style: HUGERTE_COMPATIBILITY_CONTENT_STYLE,
    setup(instance) {
      instance.on("Change Input Undo Redo", () => {
        if (isReplacingContent || !activeUsesRichText()) return;
        // 中文：编辑事件只作用于活动 Tab；编辑器只承载 body，故按前缀/后缀不变量重组完整文档
        //       后写回快照（缺陷修复 2026-11-17，ADR-0006——此前直接存 getContent() 的 body 片段，
        //       保存会丢失 doctype/head）。
        // English: Edit events affect only the active tab; the editor carries only the body, so
        //       reassemble the full document via the prefix/suffix invariant before writing the
        //       snapshot (defect fix 2026-11-17, ADR-0006 — storing the bare getContent() fragment
        //       previously lost doctype/head at save time).
        const currentDocument = state();
        replaceActiveDocument({ ...currentDocument, content: currentDocument.documentPrefix + instance.getContent() + currentDocument.documentSuffix, dirty: true });
        refreshDocumentHeader();
        // 中文：大纲/搜索随内容实时刷新（各自内部判断当前模式是否可见，不可见时零开销）；
        //       源码视图开启时镜像到源码框（源码框聚焦中则跳过，防 caret 冲突）。
        // English: Outline/search refresh live with the content (each internally checks whether
        //       its mode is visible; zero cost while hidden); with the source view active the text
        //       mirrors into the textarea (skipped while the textarea is focused, avoiding caret
        //       conflicts).
        refreshOutlineIfVisible();
        refreshSearchIfVisible();
        refreshSourceTextFromEditor();
        // 中文：编辑即排草稿写盘（防抖 1s，F7 定案⑤）。
        // English: Edits schedule a draft write (1s debounce, F7 decision ⑤).
        scheduleDraftWrite();
        setStatus(t("已修改，尚未保存"));
      });
    }
  };
}

/**
 * @lang zh-CN
 * 编辑器初始化 / 重建的**唯一装配点**：初始化 HugeRTE 实例并接好全部后续监听（iframe 外点
 * 关闭、滚动同步、字数、光标行列）。语言热切换时先 `remove()` 旧实例再调用本函数重建，
 * 保证所有监听只挂一次、不重复累积。
 * @lang en
 * The **single wiring point** for editor init/rebuild: initializes the HugeRTE instance and attaches
 * every follow-up listener (iframe outside-close, scroll sync, word count, cursor line-column). A
 * language hot switch removes the old instance and calls this again, so listeners attach exactly
 * once and never accumulate.
 */
async function createEditorInstance(): Promise<Editor> {
  registerCompatibilityChecklistPlugin();
  const instances = await hugerte.init(buildEditorInitOptions());
  const created = instances[0] ?? null;
  if (!created) throw new Error(t("HugeRTE 未能创建编辑器实例。"));
  editor = created;
  // 中文：编辑器可访问名必须在这里贴——`applyShellLanguage()` 只作用于**当次**的 DOM，而
  //       HugeRTE 初始化会把目标 textarea 藏起来并按模板重建周边节点；语言切换时的顺序是
  //       「先 applyShellLanguage（设成英文）→ 再 rebuildEditorForLanguage（重建实例）」，重建
  //       会把 aria-label 还原成骨架模板里的中文（2026-11-28 维护者反馈的残留之一）。
  //       把设置放在实例创建之后，两条路径（首次启动 / 语言切换）都能拿到当前语言。
  // English: The editor's accessible name must be applied here — `applyShellLanguage()` only touches
  //       the DOM as it exists at that moment, while HugeRTE's init hides the target textarea and
  //       rebuilds surrounding nodes from the template. A language switch runs
  //       "applyShellLanguage (sets English) → rebuildEditorForLanguage (recreates)", and the
  //       recreation restores the aria-label from the Chinese skeleton template (one of the leaks the
  //       maintainer reported on 2026-11-28). Applying it after instance creation covers both paths
  //       (first start and switch) with the current language.
  editorTarget.setAttribute("aria-label", t("HTML 文档编辑器"));
  created.getBody()?.setAttribute("aria-label", t("HTML 文档编辑器"));
  // 中文：编辑 iframe 内的 mousedown 转发给活动浮层关闭器——iframe 是独立文档，外壳级外点监听
  //       收不到里面的点击；用户点击编辑区时浮动面板（历史/设置/面包屑下拉）必须关闭
  //       （2026-11-14 外点关闭修复的 iframe 缺口）。
  // English: Forward mousedowns inside the editor iframe to the active-floater closer — the iframe
  //       is its own document and shell-level outside listeners never see clicks there; floating
  //       surfaces (history/settings/crumb dropdown) must close when the user clicks the editor
  //       (the iframe gap in the 2026-11-14 outside-click fix).
  document.querySelector<HTMLIFrameElement>("#hugerte-editor_ifr")?.contentDocument
    ?.addEventListener("mousedown", () => { activeFloaterCloser?.(); });
  // 中文：编辑器滚动 → 源码框比例同步（capture 级监听：滚动事件不冒泡，capture 才能收到
  //       body/html 元素上的滚动）。W-hrt-P14 F1，评审 #4 定案为设置项（默认开）。
  // English: Editor scroll → proportional source-textarea sync (capture-level listener: scroll
  //       events do not bubble, so capture is required to see body/html scrolling). W-hrt-P14 F1;
  //       review #4 decided it is a setting (on by default).
  editor.getDoc()?.addEventListener("scroll", syncScrollFromEditorToSource, true);
  // 中文：字数统计接入应用级状态栏（W-hrt-P14 F4）——wordcount 插件派发的 wordCountUpdate
  //       携带 words/characters；词数语义：每个 CJK 字符计为一个词，字符数含空格。
  // English: Word counts feed the application status bar (W-hrt-P14 F4) — the wordcount plugin's
  //       wordCountUpdate event carries words/characters; semantics: each CJK character counts as
  //       one word, and the character count includes spaces.
  editor.on("wordCountUpdate", (event: { wordCount: { words: number; characters: number } }) => {
    if (!activeUsesRichText()) return;
    statusbarCount.textContent = tf("字符 {chars} · 词 {words}", { chars: event.wordCount.characters, words: event.wordCount.words });
  });
  // 中文：光标行列接入状态栏（W-hrt-P14 F4）——NodeChange 覆盖选区/节点变化，keyup/click 覆盖
  //       同节点内移动，SetContent 覆盖内容整体换入后的初始定位。
  // English: Cursor line-column feeds the status bar (W-hrt-P14 F4) — NodeChange covers selection/
  //       node changes, keyup/click cover movement inside one node, SetContent covers the initial
  //       position after wholesale content swaps.
  created.on("NodeChange keyup click focus SetContent", updateStatusCursor);
  // 中文：元素路径与行列同事件驱动（W-hrt-P19 回填）——同一批事件里两个指示器同步刷新。
  // English: The element path shares the cursor events (W-hrt-P19 restoration) — both indicators
  //          refresh within the same event batch.
  created.on("NodeChange keyup click focus SetContent", updateStatusPath);
  return created;
}

/** @lang zh-CN 关闭已打开的设置面板（走面板自身关闭器，摘净监听）；无面板时为空操作。 / @lang en Close the settings panel if open (via the panel's own closer, detaching listeners); a no-op when absent. */
function closeSettingsPanelIfOpen(): void {
  const panel = document.querySelector<HTMLElement & { __close?: () => void }>(".settings-panel");
  if (panel?.__close) panel.__close();
  else panel?.remove();
}

/**
 * @lang zh-CN
 * **编辑器语言热切换**（用户反馈闭环 2026-11-18）：`language` 是 HugeRTE 的 init 选项、运行时
 * 不可修改，因此切换界面语言时销毁并重建实例。为让用户"感觉不到重建"，重建前后保留：
 * 完整文档内容（经 `readEditorContent()`，含 docectye/head 前缀后缀）、光标位置
 * （`selection.getBookmark`）与滚动位置；同时重建后重新应用正文字号与源码框镜像。
 * 失败时如实上报状态（不静默吞掉），并保持 `editor = null` 以便后续操作报错可见。
 * @lang en
 * **Editor language hot switch** (closing the loop on user feedback, 2026-11-18): `language` is a
 * HugeRTE init option with no runtime setter, so switching the interface language destroys and
 * recreates the instance. To make the rebuild invisible it preserves, across the swap: the full
 * document content (via `readEditorContent()`, doctype/head prefix and suffix included), the caret
 * (`selection.getBookmark`) and the scroll position; the body font size and source-textarea mirror
 * are re-applied afterwards. Failures surface in the status line (never silently swallowed) and
 * leave `editor = null` so later operations fail visibly.
 */
async function rebuildEditorForLanguage(): Promise<void> {
  if (!editor) return;
  const tabId = tabs[activeIndex].id;
  const rich = activeUsesRichText();
  /** 中文：显式类型标注——`editor` 是 `Editor | null`，直接赋值会让后续收窄成 never。 / English: Explicit type — `editor` is `Editor | null`; a bare copy would narrow to never below. */
  const previousEditor: Editor = editor;
  // 中文：先把最新内容与视图位置取出来——重建会丢弃旧实例的一切运行时状态。
  // English: Capture the latest content and view state first — the rebuild discards every runtime
  //          aspect of the old instance.
  const content = rich ? readEditorContent() : null;
  let caretBookmark: unknown = null;
  if (rich) {
    try { caretBookmark = previousEditor.selection.getBookmark(2, true); } catch { caretBookmark = null; }
  }
  const scrollTop = rich ? previousEditor.getDoc()?.scrollingElement?.scrollTop ?? 0 : 0;
  // 中文：移除旧实例（同时摘掉其 DOM 与事件），再按当前语言重建。
  // English: Remove the old instance (its DOM and events go with it), then recreate for the current
  //       language.
  try {
    previousEditor.remove();
  } catch (error) {
    setStatus(tf("编辑器语言切换失败：{error}", { error: formatError(error) }));
    return;
  }
  editor = null;
  if (content !== null) replaceActiveDocument({ ...state(), content });
  try {
    // 中文：重建结果取局部变量——模块级 `editor` 在 `await` 后会被 TS 判为 null（收窄）。
    // English: Keep the rebuilt instance in a local — the module-level `editor` is narrowed to null
    //          across the `await`.
    const rebuilt: Editor = await createEditorInstance();
    if (activeUsesRichText()) await applyDocumentToEditor(state());
    // 中文：恢复光标与滚动——重建后用户视点不应跳回文档开头。
    // English: Restore caret and scroll — the user's viewpoint must not jump back to the top.
    if (caretBookmark && tabs[activeIndex].id === tabId) {
      try { rebuilt.selection.moveToBookmark(caretBookmark as never); } catch { /* 书签失效时保持默认位置 */ }
    }
    const scrollingElement = rebuilt.getDoc()?.scrollingElement;
    if (scrollingElement && rich && tabs[activeIndex].id === tabId) scrollingElement.scrollTop = scrollTop;
    applyEditorFontSize();
  } catch (error) {
    setStatus(tf("编辑器语言切换失败：{error}", { error: formatError(error) }));
  }
}

/**
 * @lang zh-CN
 * 首次启动的编辑器初始化：创建实例 → 载入活动文档 → 应用正文字号。
 * @lang en
 * First-launch editor initialization: create the instance → load the active document → apply the
 * body font size.
 */
async function initializeEditor(): Promise<void> {
  // 中文：先恢复工作目录再建编辑器——它决定首次渲染时浏览根取自哪棵树，晚于渲染会闪一下错误的根。
  // English: Restore the working directory before creating the editor — it decides which tree the
  //       browsing root comes from on the first render; doing it later makes the wrong root flash.
  await restoreWorkingDirectory();
  await createEditorInstance();
  await replaceDocument(tabs[activeIndex].document);
  applyEditorFontSize();
  // 中文：把"当前打开文档集合"同步给原生侧（"已打开禁止重命名/删除"的权威判定依据）。
  // English: Sync the "currently open documents" set to the native side (the authoritative basis for
  //       "an open document cannot be renamed/deleted").
  syncOpenDocumentsToNative();
}

/**
 * @lang zh-CN
 * 替换活动 Tab 的文档（新建/打开/确认丢弃后的落点）：先快照当前编辑内容到活动 Tab，
 * 再整体换入 nextState（isReplacingContent 防止 Change 事件误标脏），刷新头部。
 * @lang en
 * Replace the active tab's document (destination of new/open/confirmed discard): snapshot the
 * current editor content into the tab first, then swap in nextState wholesale (isReplacingContent
 * prevents stray Change events from flagging dirty), and refresh the header.
 */
async function replaceDocument(nextState: DocumentState): Promise<void> {
  isReplacingContent = true;
  replaceActiveDocument(nextState);
  await applyDocumentToEditor(nextState);
  isReplacingContent = false;
  refreshDocumentHeader();
  // 中文：文档整体换入（新建/打开）后强制镜像源码框（即使聚焦也刷新，防旧文本回写进新文档）。
  // English: After a wholesale document swap (new/open), force the source-textarea mirror (even
  //       while focused, so the previous text cannot be written back into the new document).
  refreshSourceTextFromEditor(true);
  resetExplorerFor(nextState);
  await renderExplorerTree();
}

/**
 * @lang zh-CN
 * 文档切换时复位资源树。
 *
 * **原型 v1 §① 定案：保持工作目录**——若已设定工作目录，浏览根不随文档变化（用户显式指定的
 * "我的项目"不该因为切了个标签就跳走，否则工作目录形同虚设）。未设定工作目录时维持原有行为：
 * 浏览根回到新文档所在目录。展开与选中状态始终清空（它们属于上一个文档的视图上下文）。
 * @lang en
 * Reset the explorer on document change.
 *
 * **Prototype v1 §1 decided: keep the working directory** — when one is set, the browsing root does
 * not follow the document (an explicitly chosen "my project" must not jump away because a tab
 * changed, otherwise the working directory is pointless). With no working directory the previous
 * behaviour holds: the browsing root returns to the new document's directory. Expansion and
 * selection are always cleared — they belong to the previous document's view context.
 */
function resetExplorerFor(documentState: DocumentState): void {
  // 中文：baseDir 是 Rust canonicalize 的结果（带 `\\?\` 前缀），先归一化再用于面包屑与路径拼接。
  // English: baseDir is Rust's canonicalized result (with the `\\?\` prefix); normalize it before
  //       it feeds the breadcrumb and path joining.
  const documentDir = documentState.baseDir ? normalizeWindowsPath(documentState.baseDir) : "";
  // 中文：有工作目录则保持它（且只在当前根为空时才接管，避免每次切文档都把用户手动导航到的
  //       子目录重置回工作目录根——那同样是"视图被抢走"）。
  // English: With a working directory, keep it — and only take over when the current root is empty,
  //          so each tab switch does not reset a subtree the user navigated into by hand (that would
  //          equally be "the view being taken away").
  if (workingDirectoryPath && !explorerRootPath) {
    explorerRootPath = workingDirectoryPath;
  } else if (!workingDirectoryPath) {
    explorerRootPath = documentDir;
  }
  expandedDirs.clear();
  if (explorerRootPath) expandedDirs.add(explorerRootPath);
  selectedTreePath = null;
}

/**
 * @lang zh-CN
 * 切换到指定 Tab（ADR-0005 第 2 条：单实例内容交换）：先经 readEditorContent 把出栈 Tab
 * 的资源引用还原并快照内容，再载入目标 Tab 内容并按其 baseDir 重新内联资源；undo 栈清空
 * 是记录在案的取舍。index 非法或即活动 Tab 时为空操作。
 * @lang en
 * Switch to the given tab (ADR-0005 §2, single-instance content swap): first snapshot the
 * outgoing tab via readEditorContent (which restores asset refs), then load the target tab's
 * content and re-inline assets per its baseDir; clearing the undo stack is a recorded trade-off.
 * Invalid index or the active tab is a no-op.
 */
async function switchToTab(index: number): Promise<void> {
  if (index < 0 || index >= tabs.length || index === activeIndex) return;
  // 中文：源码视图开着先落盘源码编辑——下方快照读的是编辑器内容，不 flush 会读到过期文本。
  // English: With the source view open, flush source edits first — the snapshot below reads the
  //       editor's content, which would be stale without the flush.
  await flushSourceEdits();
  // 中文：切离前立即写一次出栈 Tab 的草稿——防抖未落的编辑不丢（F7）。
  // English: Write the outgoing tab's draft immediately before switching away — debounced edits
  //          are never lost (F7).
  await flushDraftWrite();
  isReplacingContent = true;
  if (editor) {
    const content = readEditorContent();
    replaceActiveDocument({ ...state(), content });
  }
  activeIndex = index;
  await applyDocumentToEditor(state());
  isReplacingContent = false;
  refreshDocumentHeader();
  applyEditorFontSize();
  // 中文：换 Tab 后强制镜像源码框（见 replaceDocument 同款理由）。
  // English: After a tab switch, force the source-textarea mirror (same rationale as in
  //       replaceDocument).
  refreshSourceTextFromEditor(true);
  resetExplorerFor(state());
  await renderExplorerTree();
  setStatus(t("已切换标签页"));
  persistSession();
}

/**
 * @lang zh-CN
 * 关闭 Tab：脏 Tab 先过确认模态；随后交由 closeTab 规约计算新数组与活动索引，
 * 若关闭的正是活动 Tab 则交换编辑器内容到新的活动 Tab。未确认（取消）时不动。
 * @lang en
 * Close a tab: dirty tabs pass through the confirm modal first; the closeTab reducer then
 * computes the new array and active index, and if the closed tab was active the editor swaps
 * to the new active tab. No changes when the user cancels.
 */
async function closeTabByState(id: string): Promise<void> {
  const index = tabs.findIndex((tab) => tab.id === id);
  if (index === -1) return;
  // 中文：脏确认前先落盘源码编辑——防抖未落的内容也要计入"未保存修改"并参与确认。
  // English: Flush source edits before the dirty check — debounced-but-unapplied text must count
  //       as unsaved work and join the confirmation.
  await flushSourceEdits();
  if (tabs[index].document.dirty && !(await confirmDiscardChanges())) return;
  if (index === activeIndex && editor) {
    const content = readEditorContent();
    replaceActiveDocument({ ...state(), content });
  }
  const reduced = closeTab(tabs, id, activeIndex);
  if (!reduced) return;
  tabs = reduced.tabs;
  activeIndex = reduced.activeIndex;
  await applyDocumentToEditor(state());
  refreshDocumentHeader();
  applyEditorFontSize();
  // 中文：换入新活动 Tab 后强制镜像源码框（见 replaceDocument 同款理由）。
  // English: After the new active tab loads, force the source-textarea mirror (same rationale as
  //       in replaceDocument).
  refreshSourceTextFromEditor(true);
  // 中文：关闭 Tab = 结构变化 + 其草稿作废（F5/F7）。
  // English: Closing a tab changes structure and voids its draft (F5/F7).
  discardDraftForTab(id);
  persistSession();
  setStatus(tabs.length > 1 ? t("已关闭标签页") : t("已新建文档"));
}

/**
 * @lang zh-CN
 * 显示「放弃未保存修改」的确认模态并等待用户选择。实现 DEF-1 方案 B：替代发行构建中
 * 不可用的 `window.confirm`。键盘语义：Esc/取消按钮 = 保留文档（返回 false，安全默认）；
 * 「放弃修改并继续」= 返回 true。模态打开时默认焦点落在「取消」，使误触回车不会丢数据；
 * 关闭后焦点回落到触发按钮以保持键盘连续性。
 * @lang en
 * Show the discard-changes confirmation modal and await the user's choice. Implements DEF-1
 * option B: replaces `window.confirm`, which is unavailable in release builds. Keyboard
 * semantics: Esc or the Cancel button keeps the document (returns false, the safe default);
 * "Discard and continue" returns true. Default focus sits on Cancel while the modal is open so
 * an accidental Enter cannot lose data; focus returns to the invoking button on close to keep
 * keyboard flow continuous.
 */
function confirmDiscardChanges(): Promise<boolean> {
  if (!state().dirty) return Promise.resolve(true);
  return showConfirmModal(buildDiscardConfirmMessage(state().path));
}

/**
 * @lang zh-CN
 * 打开文档载荷（对话框/路径/启动参数共同落点，ADR-0005 第 3 条）：活动 Tab 脏时先确认；
 * 随后开新 Tab 并切换过去——单文档时代的"替换当前文档"语义升级为"新开标签页"。
 * @lang en
 * Open a document payload (common destination of dialog/path/startup-arg, ADR-0005 §3): confirm
 * when the active tab is dirty, then append a tab and switch to it — the single-document
 * "replace current" semantics became "open in a new tab".
 */
async function openPayload(payload: DocumentPayload): Promise<void> {
  // 中文：快照前先落盘源码编辑（与 switchToTab 同款闸口）。
  // English: Flush source edits before the snapshot (same gate as switchToTab).
  await flushSourceEdits();
  if (!(await confirmDiscardChanges())) return;
  if (editor) {
    const content = readEditorContent();
    replaceActiveDocument({ ...state(), content });
  }
  const appended = appendDocumentTab(tabs, documentFromPayload(payload));
  if (!appended) { setStatus(tf("标签页已达上限（{max}），请先关闭部分标签页。", { max: MAX_TABS })); return; }
  tabs = appended;
  await switchToTab(tabs.length - 1);
  if (!historyDisabled && payload.path) void invoke("recent_files_record", { path: payload.path }).catch(() => undefined);
  persistSession();
  setStatus(t("已打开"));
}

async function openWithDialog(): Promise<void> {
  try {
    const payload = await invoke<DocumentPayload | null>("open_document_dialog");
    if (payload) await openPayload(payload);
  } catch (error) { setStatus(tf("打开失败：{error}", { error: formatError(error) })); }
}

async function openFromPath(path: string): Promise<void> {
  try { await openPayload(await invoke<DocumentPayload>("open_document_path", { path })); }
  catch (error) { setStatus(tf("无法打开文件：{error}", { error: formatError(error) })); }
}

/**
 * @lang zh-CN
 * 新建文档（ADR-0005 第 3 条）：不再要求确认当前文档（新文档进新 Tab，不覆盖任何内容）；
 * 达到上限时提示。
 * @lang en
 * New document (ADR-0005 §3): no longer requires confirming the current document (the new doc
 * lives in its own tab and overwrites nothing); shows a notice when the cap is reached.
 */
async function createDocument(): Promise<void> {
  const appended = appendDocumentTab(tabs, createNewDocument());
  if (!appended) { setStatus(tf("标签页已达上限（{max}），请先关闭部分标签页。", { max: MAX_TABS })); return; }
    tabs = appended;
    await switchToTab(tabs.length - 1);
    persistSession();
    setStatus(t("已新建文档"));
}

/**
 * @lang zh-CN
 * 「历史 ▾」下拉（设计基线稿 3 / ADR-0004）：列出最近打开（失效路径灰显标"文件不存在"，
 * 点击提示重新定位）、底部为实际存储位置说明、「不记录模式」开关与「清空历史」（复用 DEF-1
 * 确认模态——不可逆操作）。点击其他区域或再次点击按钮关闭。
 * @lang en
 * The "History ▾" dropdown (draft 3 / ADR-0004): lists recent files (missing ones dimmed with
 * a "file missing" tag; clicking offers relocation), a footer note with the real storage
 * location, the no-record toggle, and "clear history" (reusing the DEF-1 confirm modal — an
 * irreversible action). Clicking elsewhere or the button again closes it.
 */
async function toggleHistoryMenu(): Promise<void> {
  const existing = document.querySelector(".history-menu");
  if (existing) {
    // 中文：经菜单**自身**挂载的关闭器移除（同设置面板修复——activeFloaterCloser 可被覆盖）。
    // English: Close via the closer mounted **on the menu itself** (same fix as the settings panel —
    //          activeFloaterCloser can be overwritten).
    (existing as HTMLElement & { __close?: () => void }).__close?.();
    return;
  }
  if (isTauriRuntimeCheck()) {
    const menu = document.createElement("div");
    menu.className = "history-menu";
    const head = document.createElement("div");
    head.className = "history-menu__head";
    const title = document.createElement("span");
    title.textContent = t("最近打开（本地记录）");
    const actions = document.createElement("span");
    const clear = document.createElement("button");
    clear.type = "button";
    clear.textContent = t("清空历史");
    clear.addEventListener("click", async () => {
      // 中文：清空不可逆——先经专用确认模态（复用 DEF-1 模态壳），确认后再执行并关闭菜单。
      // English: Clearing is irreversible — go through the dedicated confirm modal (DEF-1 shell
      //       reuse) first, then clear and close the menu.
      menu.remove();
      const confirmed = await confirmClearHistory();
      if (confirmed) {
        await invoke("recent_files_clear").catch(() => undefined);
        setStatus(t("已清空历史记录"));
      }
    });
    const toggleLabel = document.createElement("button");
    toggleLabel.type = "button";
    toggleLabel.textContent = historyDisabled ? t("开启记录") : t("不记录模式");
    toggleLabel.addEventListener("click", () => {
      historyDisabled = !historyDisabled;
      localStorage.setItem("hia-hugerte.history-disabled", historyDisabled ? "1" : "0");
      menu.remove();
      setStatus(historyDisabled ? t("已开启不记录模式（新打开的文件不再记录）") : t("已恢复历史记录"));
    });
    actions.append(clear, toggleLabel);
    head.append(title, actions);
    menu.appendChild(head);
    let entries: RecentFileEntryPayload[] = [];
    try { entries = await invoke<RecentFileEntryPayload[]>("recent_files_load"); } catch { entries = []; }
    if (entries.length === 0) {
      const empty = document.createElement("div");
      empty.className = "history-item";
      empty.textContent = historyDisabled ? t("（不记录模式已开启）") : t("暂无历史记录");
      menu.appendChild(empty);
    }
    for (const entry of entries) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "history-item";
      const pathSpan = document.createElement("span");
      pathSpan.className = "history-item__path";
      pathSpan.textContent = entry.path;
      pathSpan.title = entry.path;
      const meta = document.createElement("span");
      meta.className = "history-item__meta";
      // 中文：失效条目灰显并标注「文件不存在」（池 5）——点击仍允许：文件可能临时不可见
      //       （网络盘、拔出的可移动介质），openFromPath 的错误状态就是用户的反馈通道；
      //       存在性由 Rust 端 load 时统一 stat（见 RecentFileEntryPayload）。
      // English: Missing entries render dimmed with a "missing" badge (pool 5) — clicking stays
      //       possible: the file may be temporarily invisible (network drive, unplugged removable
      //       media) and openFromPath's error status is the user's feedback channel. Existence is
      //       stat-ed once in Rust at load time (see RecentFileEntryPayload).
      if (!entry.exists) {
        meta.textContent = t("文件不存在");
        row.classList.add("history-item--missing");
        row.title = t("文件不存在");
      } else {
        meta.textContent = formatOpenedAt(entry.openedAt);
      }
      row.append(pathSpan, meta);
      row.addEventListener("click", () => { menu.remove(); void openFromPath(entry.path); });
      menu.appendChild(row);
    }
    const footer = document.createElement("div");
    footer.className = "history-menu__foot";
    footer.textContent = t("记录仅保存在本机（便携目录优先；不可写时 %APPDATA%\\HIA-HugeRTE）");
    menu.appendChild(footer);
    menu.addEventListener("click", (event) => { if (event.target === menu) menu.remove(); });
    document.body.appendChild(menu);
    // 中文：锚定到工具栏「历史」按钮下方（`W-hrt-P12` 后入口在工具栏，CSS 的固定 top/right 不再适用）。
    // English: Anchor under the toolbar's History button (after `W-hrt-P12` the entry lives in the
    //          toolbar, so the CSS fixed top/right no longer applies).
    const historyEntry = toolbarElement.querySelector<HTMLElement>('[data-entry="history"]');
    if (historyEntry) {
      const entryRect = historyEntry.getBoundingClientRect();
      menu.style.left = `${Math.round(entryRect.left)}px`;
      menu.style.right = "auto";
      menu.style.top = `${Math.round(entryRect.bottom + 2)}px`;
    }
    // 中文：外点关闭（2026-11-14 维护者反馈修复——此前只有再点入口才会消失）。mousedown 捕获级
    //       监听：目标不在菜单内且不在入口按钮上（入口自身的切换由 click 处理，避免"关了又开"）
    //       即关闭。菜单经其他路径移除后，本监听会在下一次外点时自清理（对已脱离节点 no-op）。
    // English: Close on outside click (fix for maintainer feedback 2026-11-14 — previously only
    //       re-clicking the entry closed it). A capture-phase mousedown listener closes the menu when
    //       the target is neither inside the menu nor on the entry button (the entry's own toggle is
    //       handled by click, avoiding a close-then-reopen race). If the menu is removed via another
    //       path, the listener self-cleans on the next outside mousedown (no-op on the detached node).
    const closeHistoryOnOutside = (event: MouseEvent): void => {
      const target = event.target as Node;
      // 中文：入口判定作用在工具栏「历史」按钮上（`W-hrt-P12` 后入口从 Banner 移入工具栏）。
      // English: The entry check targets the toolbar's History button (after `W-hrt-P12` the entry
      //          moved from the Banner into the toolbar).
      const entry = toolbarElement.querySelector<HTMLElement>('[data-entry="history"]');
      if (!menu.contains(target) && !entry?.contains(target)) {
        closeHistoryMenu();
      }
    };
    // 中文：关闭器 = 移除菜单 + 清外点监听 + 注销活动浮层引用。
    // English: The closer = remove the menu + detach the outside listener + unregister the active floater.
    const closeHistoryMenu = (): void => {
      menu.remove();
      document.removeEventListener("mousedown", closeHistoryOnOutside, true);
      document.removeEventListener("keydown", closeOnEscape, true);
      if (activeFloaterCloser === closeHistoryMenu) activeFloaterCloser = null;
    };
    // 中文：Esc 关闭（契约冻结 §2：Esc 关闭打开的下拉——与 app-menu 下拉一致）。
    // English: Esc closes (contract freeze §2: Esc closes the open dropdown — consistent with the
    //          app-menu dropdowns).
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === "Escape") { event.preventDefault(); closeHistoryMenu(); }
    };
    // 中文：关闭器同时挂到菜单元素（同设置面板修复）。
    // English: The closer also mounts on the menu element (same fix as the settings panel).
    (menu as HTMLElement & { __close?: () => void }).__close = closeHistoryMenu;
    document.addEventListener("mousedown", closeHistoryOnOutside, true);
    document.addEventListener("keydown", closeOnEscape, true);
    activeFloaterCloser = closeHistoryMenu;
  }
}

/** @lang zh-CN 运行时判定（拖放节同款）；历史按钮在浏览器验证模式下隐藏。 / @lang en Runtime check (same as the drop section); the history button hides in browser verification mode. */
function isTauriRuntimeCheck(): boolean { return "__TAURI_INTERNALS__" in window; }

/** @lang zh-CN 状态载荷（Rust `AssociationStatus`）。 / @lang en The status payload (Rust `AssociationStatus`). */
interface AssociationStatusPayload { registered: boolean; currentExe: string; }

/** @lang zh-CN 版本信息载荷（Rust `AppVersionInfo`；版本为编译期常量，运行期不变）。 / @lang en Version info payload (Rust `AppVersionInfo`; the version is a compile-time constant and never changes at runtime). */
interface AppVersionInfoPayload { version: string; releasesUrl: string; }

/**
 * @lang zh-CN
 * 设置面数据的会话级缓存（维护者 2026-11-14 定案：首次打开查询，后续直接读缓存，消除每次开面板
 * 拉起 `reg.exe` 的卡顿）。`null` = 本次会话尚未查询。注册/移除操作成功后用返回值回写，保证面板
 * 内操作即时反映。已知取舍：会话期间若在应用外手工改动注册表，面板要重启才会刷新——ADR 红线
 * （不写 `UserChoice`、不设默认）不受影响，故可接受。
 * @lang en
 * Session-level caches for the settings surface (maintainer decision 2026-11-14: query on first
 * open, read from cache afterwards, removing the per-open `reg.exe` spawn stutter). `null` means not
 * yet queried this session. Register/remove write their results back so in-panel actions reflect
 * immediately. Accepted trade-off: registry changes made outside the app only show after a restart —
 * the ADR red lines (no `UserChoice`, no default takeover) are unaffected, so this is acceptable.
 */
let associationCache: AssociationStatusPayload | null = null;
let versionInfoCache: AppVersionInfoPayload | null = null;

/**
 * @lang zh-CN
 * 当前活动浮层（历史下拉/设置面板/面包屑下拉）的关闭器。编辑 iframe 是独立文档，外壳级
 * mousedown 监听收不到 iframe 内的点击——iframe 侧的 mousedown 调用本关闭器，让浮动面板在
 * "点击编辑区"时关闭（2026-11-14 外点关闭修复的 iframe 缺口）。
 * @lang en
 * Closer for the currently active floater (history dropdown / settings panel / crumb dropdown). The
 * editor iframe is its own document, so shell-level mousedown listeners never see clicks inside it —
 * the iframe side calls this closer on mousedown, closing floating surfaces when the user clicks the
 * editor (the iframe gap in the 2026-11-14 outside-click fix).
 */
let activeFloaterCloser: (() => void) | null = null;

/**
 * @lang zh-CN
 * 「设置 ▾」面板（设计基线稿 v1，2026-11-13 维护者确认）：`打开方式` 区展示注册状态并提供显式
 * 注册/移除（ADR-0001 2026-11-12 修订条目 1：每用户、可撤销、不写 `UserChoice`、不设默认），
 * 另提供「打开 Windows 默认应用设置」引导；`版本` 区显示当前版本与「打开下载页」（零网络形态，
 * 修订条目 2：只提示不下载）。点击其他区域或再次点击入口关闭；操作期间按钮禁用防重入。
 * 数据经**会话级缓存**（维护者 2026-11-14 定案）：首次打开查询 `open_with_status`/`app_version_info`
 * 并写缓存，后续打开直接渲染缓存（消除每次拉起 `reg.exe` 的卡顿）；注册/移除成功后回写缓存。
 * 已知取舍：应用外改动注册表需重启应用才会在面板刷新。
 * @lang en
 * The "Settings ▾" panel (baseline draft v1, confirmed by the maintainer 2026-11-13): the
 * `Open with` section shows the registration state with explicit register/remove actions
 * (ADR-0001 2026-11-12 revision item 1: per-user, reversible, never writes `UserChoice`, never sets
 * a default) plus a "open Windows default apps settings" helper; the `Version` section shows the
 * current version and "open download page" (zero-network form, revision item 2: notify only, never
 * download). Clicking elsewhere or the entry again closes it; buttons disable during an operation to
 * prevent re-entry.
 */
async function toggleSettingsPanel(): Promise<void> {
  const existing = document.querySelector(".settings-panel");
  if (existing) {
    // 中文：经面板**自身**挂载的关闭器移除——activeFloaterCloser 会被后打开的浮层覆盖，
    //       依赖它会让设置面板的开关失效（使用者旅程实测缺陷 2026-11-18）。
    // English: Close via the closer mounted **on the panel itself** — activeFloaterCloser gets
    //       overwritten by later floaters, which would break the settings toggle (measured in the
    //       user-journey test, 2026-11-18).
    (existing as HTMLElement & { __close?: () => void }).__close?.();
    return;
  }
  if (!isTauriRuntimeCheck()) return;

  /** @lang zh-CN 面板容器（与历史下拉同层的轻量浮层）。 / @lang en Panel container (lightweight popover on the same layer as the history dropdown). */
  const panel = document.createElement("div");
  panel.className = "settings-panel";

  /** @lang zh-CN 头部：标题 + 版本号（版本号来自 Rust 的编译期常量）。 / @lang en Header: title plus the version from Rust's compile-time constant. */
  const head = document.createElement("div");
  head.className = "settings-panel__head";
  const headTitle = document.createElement("span");
  headTitle.textContent = t("设置");
  const headVersion = document.createElement("span");
  headVersion.className = "settings-panel__version";
  headVersion.textContent = "";
  head.append(headTitle, headVersion);
  panel.appendChild(head);

  // 中文：打开方式区——状态点 + 主按钮；状态来自 open_with_status（只读查询）。
  // English: The Open with section — state dot plus primary button; state from open_with_status.
  const assocSection = document.createElement("div");
  assocSection.className = "settings-panel__section";
  const assocTitle = document.createElement("div");
  assocTitle.className = "settings-panel__title";
  assocTitle.textContent = t("打开方式");
  const assocNote = document.createElement("div");
  assocNote.className = "settings-panel__note";
  assocNote.textContent = t("注册后本应用会出现在 Windows「打开方式」列表中。不会设为默认打开程序，也不修改系统的默认应用设置。");
  const assocRow = document.createElement("div");
  assocRow.className = "settings-panel__row";
  const assocState = document.createElement("span");
  assocState.className = "settings-panel__state";
  const assocAction = document.createElement("button");
  assocAction.type = "button";
  assocAction.className = "settings-panel__action";
  const assocHelper = document.createElement("button");
  assocHelper.type = "button";
  assocHelper.className = "settings-panel__quiet";
  assocHelper.textContent = t("打开 Windows 默认应用设置");
  assocHelper.addEventListener("click", async () => {
    // 中文：引导用户在系统界面自行选择默认程序（本应用不设默认）。打开系统「默认应用」页。
    // English: Guide the user to pick a default in the system UI (this app never sets one). Opens the
    //       Windows "Default apps" settings page.
    try {
      await invoke("open_default_apps_settings");
      setStatus(t("已在系统「默认应用」设置中选择本程序"));
    } catch (error) {
      setStatus(tf("打开系统设置失败：{error}", { error: formatError(error) }));
    }
  });
  const assocPath = document.createElement("div");
  assocPath.className = "settings-panel__path";
  assocRow.append(assocState, assocAction, assocHelper);
  assocSection.append(assocTitle, assocNote, assocRow, assocPath);
  panel.appendChild(assocSection);

  /**
   * @lang zh-CN
   * 渲染关联状态：已注册显示绿点 + 「移除注册」+ 实际 exe 路径；未注册显示灰点 + 「注册到打开方式列表」。
   * @lang en
   * Render the association state: registered shows a green dot, "remove registration" and the actual
   * executable path; unregistered shows a grey dot and "register into the Open with list".
   */
  const renderAssociation = (registered: boolean, currentExe: string): void => {
    assocState.textContent = "";
    const dot = document.createElement("span");
    dot.className = `settings-panel__dot${registered ? " settings-panel__dot--on" : ""}`;
    assocState.append(dot, document.createTextNode(registered ? t("已注册") : t("未注册")));
    assocAction.textContent = registered ? t("移除注册") : t("注册到打开方式列表");
    assocAction.dataset.action = registered ? "unregister" : "register";
    // 中文：加载占位阶段会临时隐藏主按钮，渲染即恢复可见。
    // English: The loading placeholder temporarily hides the primary button; rendering restores it.
    assocAction.hidden = false;
    assocPath.textContent = registered && currentExe ? currentExe : "";
    assocPath.hidden = !(registered && currentExe);
    assocNote.textContent = registered
      ? t("已注册到 Windows「打开方式」列表（未设为默认）。在系统中选择本应用时，Windows 会把文件路径传给本程序。")
      : t("注册后本应用会出现在 Windows「打开方式」列表中。不会设为默认打开程序，也不修改系统的默认应用设置。");
  };

  /** @lang zh-CN 状态载荷（Rust `AssociationStatus`；见模块级缓存说明）。 / @lang en The status payload (Rust `AssociationStatus`; see the module-level cache note). */
  // （类型已上移到模块级，供缓存变量使用。 / Type moved to module level for the cache variables.）

  assocAction.addEventListener("click", async () => {
    const command = assocAction.dataset.action === "unregister" ? "open_with_unregister" : "open_with_register";
    assocAction.disabled = true;
    try {
      const result = await invoke<AssociationStatusPayload>(command);
      // 中文：操作结果回写缓存——面板下次打开直接呈现最新状态。
      // English: Write the operation result back to the cache — the next panel open shows it directly.
      associationCache = result;
      renderAssociation(result.registered, result.currentExe);
      setStatus(result.registered ? t("已注册到「打开方式」列表（可在系统设置中选择）") : t("已移除「打开方式」注册"));
    } catch (error) {
      // 中文：失败保留在面板内提示，不关闭面板（便于用户重试或查看原因）。
      // English: Keep the failure visible inside the panel and do not close it (so the user can retry
      //       or read the reason).
      assocNote.textContent = tf("操作失败：{error}", { error: formatError(error) });
    } finally {
      assocAction.disabled = false;
    }
  });
  panel.appendChild(assocSection);

  // 中文：编辑器外观区——**界面字号**（外壳：菜单/工具栏/面板）与**编辑字号**（编辑器正文）分开。
  //       维护者 2026-11-16 澄清：界面字号不得改动编辑器内文字。两者各自持久化。
  // English: Editor appearance — **interface font size** (shell: menu/toolbar/panels) and **editor font
  //          size** (editor body) are separate. Maintainer clarification 2026-11-16: the interface size
  //          must never change the editor's text. Each persists independently.
  const appearanceSection = document.createElement("div");
  appearanceSection.className = "settings-panel__section";
  const appearanceTitle = document.createElement("div");
  appearanceTitle.className = "settings-panel__title";
  appearanceTitle.textContent = t("界面与编辑器");
  const appearanceRow = document.createElement("div");
  appearanceRow.className = "settings-panel__row";

  // 中文：界面字号——写根内联变量，仅缩放外壳（em 派生），不影响 iframe 内正文。
  // English: Interface size — writes the root inline variable; scales only the shell (em-derived) and
  //          never the iframe content.
  const uiSizeLabel = document.createElement("label");
  uiSizeLabel.className = "settings-panel__state";
  uiSizeLabel.textContent = t("界面字号 ");
  const uiSizeSelect = document.createElement("select");
  for (const [value, text] of [["1", t("标准")], ["1.125", t("较大")], ["1.25", t("大")], ["0.9", t("紧凑")]] as const) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = text;
    uiSizeSelect.appendChild(option);
  }
  uiSizeSelect.value = localStorage.getItem(UI_FONT_SCALE_KEY) ?? "1";
  uiSizeSelect.addEventListener("change", () => applyUiFontScale(uiSizeSelect.value));
  uiSizeLabel.appendChild(uiSizeSelect);

  // 中文：编辑字号——只作用于编辑器正文（HugeRTE iframe body）。
  // English: Editor size — applies only to the editor body (HugeRTE iframe body).
  const fontSizeLabel = document.createElement("label");
  fontSizeLabel.className = "settings-panel__state";
  fontSizeLabel.textContent = t("编辑字号 ");
  fontSize = document.createElement("select");
  fontSize.id = "editor-font-size";
  for (const size of ["14px", "16px", "18px", "20px"]) {
    const option = document.createElement("option");
    option.value = size;
    option.textContent = size.replace("px", "");
    fontSize.appendChild(option);
  }
  const savedSize = localStorage.getItem("hia-hugerte.editor-font-size");
  fontSize.value = savedSize && Array.from(fontSize.options).some((o) => o.value === savedSize) ? savedSize : "16px";
  fontSize.addEventListener("change", applyEditorFontSize);
  fontSizeLabel.appendChild(fontSize);

  // 中文：菜单栏三态（W-hrt-P14 F3）——显示/精简/隐藏；隐藏行保留 0 高占位（外壳栅格对齐）。
  // English: Menubar three modes (W-hrt-P14 F3) — full/compact/hidden; the hidden row keeps a
  //          zero-height placeholder (shell grid alignment).
  const menubarLabel = document.createElement("label");
  menubarLabel.className = "settings-panel__state";
  menubarLabel.textContent = t("菜单栏 ");
  const menubarSelect = document.createElement("select");
  for (const [value, text] of [["full", t("显示")], ["compact", t("精简")], ["hidden", t("隐藏")]] as const) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = text;
    menubarSelect.appendChild(option);
  }
  menubarSelect.value = menubarMode;
  menubarSelect.addEventListener("change", () => setMenubarMode(menubarSelect.value as MenubarMode));
  menubarLabel.appendChild(menubarSelect);
  // 中文：字体栈（W-hrt-P16）——在语言切换重建后重新应用。
  applyFontStack();
  // 中文：界面语言（W-hrt-P15）——切换即时重建壳文案；编辑器语言包随重启生效（init 选项）。
  const languageLabel = document.createElement("label");
  languageLabel.className = "settings-panel__state";
  languageLabel.textContent = t("语言 ");
  const languageSelect = document.createElement("select");
  languageSelect.id = "ui-language";
  for (const option of [["zh-Hans", t("中文")], ["en", t("English")]] as const) {
    const optionElement = document.createElement("option");
    optionElement.value = option[0];
    optionElement.textContent = option[1];
    languageSelect.appendChild(optionElement);
  }
  languageSelect.value = getLanguage();
  languageSelect.addEventListener("change", () => {
    const nextLanguage = languageSelect.value === "en" ? "en" : "zh-Hans";
    if (!setUiLanguage(nextLanguage)) return;
    // 中文：闭环处理用户反馈（2026-11-18）——①**设置面板自身也要立刻变**：关闭并用新语言重开
    //       面板（重开即重新构建全部文案），避免"切了语言但设置界面没变"；②**编辑器热切换**：
    //       销毁并重建 HugeRTE 实例（`language` 是 init 选项，运行时不可改），保留当前文档内容、
    //       光标位置与滚动位置。两条都在同一 handler 内完成，不留"重启才生效"的尾巴。
    // English: Closes the loop on maintainer feedback (2026-11-18) — ① **the settings panel itself
    //       must switch immediately**: close it and reopen in the new language (reopening rebuilds
    //       all its copy), so "language switched but the panel did not" cannot happen; ② **hot-switch
    //       the editor**: destroy and recreate the HugeRTE instance (`language` is an init option and
    //       cannot change at runtime) while preserving the current document, caret and scroll.
    //       Both happen in this handler — no "restart required" tail.
    const reopenSettings = (): void => { void toggleSettingsPanel(); };
    const floatingCloser = activeFloaterCloser;
    rebuildShellChrome();
    void rebuildEditorForLanguage().finally(() => {
      // 中文：面板可能已被重开流程关闭；先确保关闭（走关闭器摘净监听）再重开。
      if (floatingCloser) floatingCloser();
      else closeSettingsPanelIfOpen();
      setStatus(t("界面语言已切换"));
      reopenSettings();
    });
  });
  languageLabel.appendChild(languageSelect);

  // 中文：主题选择项（W-hrt-P16）——18 套固定主题 + 跟随系统；切换即时生效（壳 CSS 变量 +
  //       编辑器覆盖样式表同步更新，无需重建编辑器实例）。
  const themeLabel = document.createElement("label");
  themeLabel.className = "settings-panel__state";
  themeLabel.textContent = t("主题 ");
  const themeSelect = document.createElement("select");
  themeSelect.id = "ui-theme";
  for (const option of [["system", t("跟随系统")], ...THEMES.map((theme) => [theme.id, getThemeLabel(theme)] as const)] as const) {
    const optionElement = document.createElement("option");
    optionElement.value = option[0];
    optionElement.textContent = option[1];
    themeSelect.appendChild(optionElement);
  }
  themeSelect.value = getThemeSetting();
  themeSelect.addEventListener("change", () => {
    setThemeSetting(themeSelect.value);
    applyThemeSetting();
    rebuildShellChrome();
    setStatus(t("主题已切换"));
  });
  themeLabel.appendChild(themeSelect);

  // 中文：字体栈两档（W-hrt-P16）——系统默认 / HIA 字体栈；经 --font-ui 变量即时生效。
  const fontLabel = document.createElement("label");
  fontLabel.className = "settings-panel__state";
  fontLabel.textContent = t("字体 ");
  const fontSelect = document.createElement("select");
  fontSelect.id = "ui-font-stack";
  for (const option of [["system", t("系统默认")], ["hia", t("HIA 字体栈")]] as const) {
    const optionElement = document.createElement("option");
    optionElement.value = option[0];
    optionElement.textContent = option[1];
    fontSelect.appendChild(optionElement);
  }
  fontSelect.value = getFontStack();
  fontSelect.addEventListener("change", () => {
    setFontStack(fontSelect.value === "hia" ? "hia" : "system");
    applyFontStack();
    setStatus(t("字体已切换"));
  });
  fontLabel.appendChild(fontSelect);
  appearanceRow.append(uiSizeLabel, fontSizeLabel, menubarLabel, languageLabel, themeLabel, fontLabel);
  appearanceRow.append(uiSizeLabel, fontSizeLabel, menubarLabel, languageLabel);
  appearanceSection.append(appearanceTitle, appearanceRow);
  panel.appendChild(appearanceSection);

  // 中文：数据与恢复区（W-hrt-P14 F5/F7）——会话恢复与自动保存草稿两个开关，并说明数据落点。
  //       关闭会话恢复即清除存档；关闭自动保存即清空草稿（不留无人管理的明文副本）。
  // English: The data-and-recovery section (W-hrt-P14 F5/F7) — session-restore and autosave-draft
  //          switches plus where the data lives. Turning restore off clears the archive; turning
  //          autosave off clears drafts (no unmanaged plaintext copies remain).
  const dataSection = document.createElement("div");
  dataSection.className = "settings-panel__section";
  const dataTitle = document.createElement("div");
  dataTitle.className = "settings-panel__title";
  dataTitle.textContent = t("数据与恢复");
  const sessionLabel = document.createElement("label");
  sessionLabel.className = "settings-panel__check";
  const sessionCheckbox = document.createElement("input");
  sessionCheckbox.type = "checkbox";
  sessionCheckbox.id = "session-restore-toggle";
  sessionCheckbox.checked = sessionRestoreEnabled;
  sessionCheckbox.addEventListener("change", () => {
    sessionRestoreEnabled = sessionCheckbox.checked;
    localStorage.setItem(SESSION_RESTORE_KEY, sessionRestoreEnabled ? "1" : "0");
    if (sessionRestoreEnabled) persistSession();
    else if (isTauriRuntimeCheck()) void invoke("session_clear").catch(() => undefined);
  });
  sessionLabel.append(sessionCheckbox, document.createTextNode(t(" 会话恢复（重启后恢复上次的标签页）")));
  const autosaveLabel = document.createElement("label");
  autosaveLabel.className = "settings-panel__check";
  const autosaveCheckbox = document.createElement("input");
  autosaveCheckbox.type = "checkbox";
  autosaveCheckbox.id = "autosave-toggle";
  autosaveCheckbox.checked = autosaveEnabled;
  autosaveCheckbox.addEventListener("change", () => {
    autosaveEnabled = autosaveCheckbox.checked;
    localStorage.setItem(AUTOSAVE_KEY, autosaveEnabled ? "1" : "0");
    if (!autosaveEnabled && isTauriRuntimeCheck()) {
      tabDraftIds.clear();
      pendingDrafts = [];
      renderDraftBanner();
      void invoke("autosave_clear").catch(() => undefined);
    }
  });
  autosaveLabel.append(autosaveCheckbox, document.createTextNode(t(" 自动保存草稿（崩溃后恢复未保存内容）")));
  const dataNote = document.createElement("div");
  dataNote.className = "settings-panel__note";
  dataNote.textContent = t("会话与草稿仅保存在本机（便携目录 data/ 优先；不可写时 %APPDATA%\\HIA-HugeRTE），不上传、不联网。");
  dataSection.append(dataTitle, sessionLabel, autosaveLabel, dataNote);
  panel.appendChild(dataSection);

  // 中文：版本区——当前版本 + 「打开下载页」（零网络：不在应用内请求远端）。
  // English: Version section — current version plus "open download page" (zero network: nothing is
  // requested from inside the app).
  const versionSection = document.createElement("div");
  versionSection.className = "settings-panel__section";
  const versionTitle = document.createElement("div");
  versionTitle.className = "settings-panel__title";
  versionTitle.textContent = t("版本");
  const versionNote = document.createElement("div");
  versionNote.className = "settings-panel__note";
  versionNote.textContent = t("本程序不联网检查更新、不会自动下载或替换自身；有新版本时请前往下载页手动替换。");
  const versionRow = document.createElement("div");
  versionRow.className = "settings-panel__row";
  const versionState = document.createElement("span");
  versionState.className = "settings-panel__state";
  versionState.textContent = t("当前版本 —");
  const versionAction = document.createElement("button");
  versionAction.type = "button";
  versionAction.className = "settings-panel__action";
  versionAction.textContent = t("打开下载页");
  versionAction.addEventListener("click", async () => {
    versionAction.disabled = true;
    try {
      await invoke<string>("open_releases_page");
      setStatus(t("已在浏览器中打开下载页"));
    } catch (error) {
      setStatus(tf("打开下载页失败：{error}", { error: formatError(error) }));
    } finally {
      versionAction.disabled = false;
    }
  });
  versionRow.append(versionState, versionAction);
  versionSection.append(versionTitle, versionNote, versionRow);
  panel.appendChild(versionSection);

  // 中文：点击面板外或再次点入口关闭（与历史下拉一致）。
  // English: Close on click outside or on the entry again (same as the history dropdown).
  panel.addEventListener("click", (event) => { if (event.target === panel) panel.remove(); });
  document.body.appendChild(panel);
  // 中文：外点关闭（2026-11-14 维护者反馈，与历史下拉同法）——mousedown 捕获级监听，目标不在
  //       面板内且不在入口按钮上即关闭；其他路径移除面板后监听自清理。
  // English: Close on outside click (maintainer feedback 2026-11-14, same as the history dropdown) —
  //       a capture-phase mousedown listener closes the panel when the target is neither inside the
  //       panel nor on the entry button; the listener self-cleans after other removal paths.
  const closeSettingsOnOutside = (event: MouseEvent): void => {
    const target = event.target as Node;
    if (!panel.contains(target) && !settingsButton.contains(target)) {
      closeSettingsPanel();
    }
  };
  // 中文：关闭器 = 移除面板 + 清外点监听 + 注销活动浮层引用。
  // English: The closer = remove the panel + detach the outside listener + unregister the active floater.
  const closeSettingsPanel = (): void => {
    panel.remove();
    document.removeEventListener("mousedown", closeSettingsOnOutside, true);
    document.removeEventListener("keydown", closeOnEscape, true);
    if (activeFloaterCloser === closeSettingsPanel) activeFloaterCloser = null;
  };
  // 中文：Esc 关闭（契约冻结 §2 措辞的一致性延伸：面板与模态/下拉同规则）。
  // English: Esc closes (a consistency extension of contract freeze §2: panels follow the same
  //          rule as modals/dropdowns).
  const closeOnEscape = (event: KeyboardEvent): void => {
    if (event.key === "Escape") { event.preventDefault(); closeSettingsPanel(); }
  };
  // 中文：关闭器同时挂到面板元素——开关路径不再依赖可被覆盖的全局引用。
  // English: The closer also mounts on the panel element — the toggle path no longer depends on
  //          the overwritable global reference.
  (panel as HTMLElement & { __close?: () => void }).__close = closeSettingsPanel;
  document.addEventListener("mousedown", closeSettingsOnOutside, true);
  document.addEventListener("keydown", closeOnEscape, true);
  activeFloaterCloser = closeSettingsPanel;

  // 中文：数据加载改走会话缓存（维护者 2026-11-14 定案）——有缓存直接渲染（零延迟）；无缓存
  //       （本会话首次打开）才各做一次查询并写入缓存。加载中的占位文案避免出现空白按钮。
  // English: Data loading now goes through the session cache (maintainer decision 2026-11-14) — with
  //       a cache the panel renders immediately (zero delay); without one (first open this session)
  //       a single query per value runs and populates the cache. Loading placeholders avoid empty
  //       buttons mid-load.
  if (associationCache) {
    renderAssociation(associationCache.registered, associationCache.currentExe);
  } else {
    assocState.textContent = t("读取中…");
    assocAction.hidden = true;
    try {
      const status = await invoke<AssociationStatusPayload>("open_with_status");
      associationCache = status;
      renderAssociation(status.registered, status.currentExe);
    } catch {
      assocState.textContent = t("状态未知");
      assocNote.textContent = t("无法读取当前注册状态。");
    }
  }
  if (versionInfoCache) {
    headVersion.textContent = `v${versionInfoCache.version}`;
    versionState.textContent = tf("当前版本 {version}", { version: versionInfoCache.version });
  } else {
    try {
      const info = await invoke<AppVersionInfoPayload>("app_version_info");
      versionInfoCache = info;
      headVersion.textContent = `v${info.version}`;
      versionState.textContent = tf("当前版本 {version}", { version: info.version });
    } catch {
      versionState.textContent = t("当前版本未知");
    }
  }
}

/** @lang zh-CN 清空历史时复用确认模态，并提供清空操作的文案。 / @lang en Reuse the confirmation dialog with copy for the clear-history action. */
function confirmClearHistory(): Promise<boolean> {
  return showConfirmModal(t("将删除本机全部历史记录，且无法撤销。确定清空？"), {
    action: t("清空历史")
  });
}

/**
 * @lang zh-CN 显示已翻译的确认说明、标题和按钮。默认使用弃改文案。Esc 或取消返回 false，确认返回 true。
 * @lang en Show localized confirmation details, title and action. Defaults to discard copy. Esc or Cancel returns false, confirm returns true.
 */
function showConfirmModal(message: string, {
  title = t("放弃未保存的修改？"),
  action = t("放弃修改并继续")
} = {}): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let decided = false;
    const previousActive = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const finish = (discarded: boolean) => {
      if (decided) return;
      decided = true;
      confirmScrim.classList.remove("confirm-scrim--active");
      window.removeEventListener("keydown", onKeyDown, true);
      previousActive?.focus();
      resolve(discarded);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); finish(false); }
    };
    /** @lang zh-CN 在打开前设置本次操作的标题、说明和按钮。 / @lang en Set this action's title, details and button before showing the dialog. */
    confirmTitle.textContent = title;
    confirmMessage.textContent = message;
    confirmDiscardButton.textContent = action;
    confirmScrim.classList.add("confirm-scrim--active");
    window.addEventListener("keydown", onKeyDown, true);
    confirmCancelButton.focus();
    confirmCancelButton.addEventListener("click", () => finish(false), { once: true });
    confirmDiscardButton.addEventListener("click", () => finish(true), { once: true });
  });
}

/** @lang zh-CN 把 RFC3339 时间戳转成菜单里的相对/日期短文案。 / @lang en Render an RFC3339 stamp as the menu's short relative/date text. */
function formatOpenedAt(stamp: string): string {
  const date = new Date(stamp);
  if (Number.isNaN(date.getTime())) return "";
  const now = Date.now();
  const diffMinutes = Math.round((now - date.getTime()) / 60000);
  // 中文：相对时间三档走字典——此前硬编码中文，英文态历史菜单会整片中文。
  // English: The three relative-time buckets go through the dictionary — they used to be hard-coded
  //          Chinese, leaving a whole Chinese block in the English history menu.
  if (diffMinutes < 1) return t("刚刚");
  if (diffMinutes < 60) return tf("{minutes} 分钟前", { minutes: diffMinutes });
  if (diffMinutes < 60 * 24) return tf("{hours} 小时前", { hours: Math.round(diffMinutes / 60) });
  return date.toISOString().slice(0, 10);
}

/** @lang zh-CN 每个标签在途的保存，防止同一文档的写入乱序。 / @lang en In-flight saves by tab to prevent out-of-order writes for one document. */
const savingTabs = new Set<string>();

/**
 * @lang zh-CN
 * 保存捕获时的原文。另存目标只由原生对话框提供，返回结果按标签 id 写回，期间的新输入仍为未保存。
 * @lang en
 * Save the captured source. Save As obtains its target from the native picker only; results apply
 * to the captured tab ID and subsequent edits remain dirty.
 */
async function saveDocument(forceSaveAs: boolean): Promise<void> {
  const tabId = tabs[activeIndex].id;
  if (savingTabs.has(tabId)) return;
  savingTabs.add(tabId);
  try {
    // 中文：HTML 源码框的防抖编辑先回写。纯文本已同步写入缓冲。
    // English: Flush debounced HTML source edits. Plain text already lives in its buffer.
    const rich = activeUsesRichText();
    if (rich) await flushSourceEdits();
    if (tabs[activeIndex].id !== tabId) return;

    const original = state();
    const content = readEditorContent();
    let path = original.path;
    let baseDir = original.baseDir;
    if (forceSaveAs || !path) {
      const label = getDocumentLabel(path);
      const result = await invoke<SaveResult | null>("save_document_as", {
        content,
        suggestedName: rich ? ensureHtmlExtension(label) : label,
        sourcePath: path,
        english: getLanguage() === "en"
      });
      if (!result) return;
      path = result.path;
      if (!rich) baseDir = result.baseDir;
    } else {
      await invoke("save_document", { path, content });
    }

    // 中文：写盘期间切标签或继续输入时，保存结果仍属于原标签和原快照。
    // English: A tab switch or further typing does not change the saved tab or snapshot.
    const index = tabs.findIndex((tab) => tab.id === tabId);
    if (index < 0) return;
    const current = tabs[index].document;
    const changed = current.content !== original.content;
    const saved = { ...current, content: changed ? current.content : content, path, baseDir, dirty: changed };
    tabs = tabs.map((tab) => tab.id === tabId ? { ...tab, document: saved } : tab);
    if (!changed) discardDraftForTab(tabId);
    if (index === activeIndex) {
      if (rich && !changed) await applyDocumentToEditor(saved);
      if (!rich && path !== original.path) {
        plainText.rebase(baseDir);
        resetExplorerFor(saved);
        await renderExplorerTree();
      }
      refreshDocumentHeader();
      setStatus(t(changed ? "已修改，尚未保存" : "已保存"));
    } else {
      renderTabStrip();
    }
    persistSession();
  } catch (error) {
    setStatus(tf("保存失败：{error}", { error: formatError(error) }));
  } finally {
    savingTabs.delete(tabId);
  }
}


/** @lang zh-CN 把稳定的原生错误码映射为界面提示。 / @lang en Map stable native error codes to localized UI messages. */
function formatError(error: unknown): string {
  if (error === "[file.format_mismatch]") return t("另存为仅支持与当前文档格式相同的扩展名。");
  return typeof error === "string" ? error : t("发生未知错误。");
}

/** @lang zh-CN 目录树条目的 Rust 序列化形态（list_directory_tree 返回，camelCase）。 / @lang en Rust shape of a tree entry (from list_directory_tree, camelCase). */
interface TreeEntryPayload { name: string; isDir: boolean; size: number; isSupportedAsset: boolean; }

/** @lang zh-CN 历史记录条目（recent_files_load 返回；path 为打开时刻的完整路径）。 / @lang en A recent-file entry (from recent_files_load; path is the full path at open time). */
interface RecentFileEntryPayload { path: string; openedAt: string; exists: boolean; }

/** @lang zh-CN 「不记录模式」开关（ADR-0004 第 3 条）：开启后不写新记录也不删除旧记录。 / @lang EN "No-record mode" (ADR-0004 §3): when on, neither new records are written nor old ones removed. */
let historyDisabled = localStorage.getItem("hia-hugerte.history-disabled") === "1";

/** @lang zh-CN 已展开文件夹的**绝对路径**集合（文档切换或浏览目录变化时重置为当前根）。 / @lang en Set of expanded folders by **absolute path** (reset to the current root when the document or browsing directory changes). */
const expandedDirs = new Set<string>();

/**
 * @lang zh-CN
 * 资源树当前浏览目录（绝对路径），初始为打开文档所在目录。面包屑与「向上」按钮直接修改它，
 * 与 Windows 资源管理器一致（ADR-0003 修订版）。
 * @lang en
 * The explorer's current browsing directory (absolute path), initially the opened document's
 * directory. The breadcrumb and Up button modify it directly, matching Windows Explorer
 * (ADR-0003 revised).
 */
let explorerRootPath = "";

/**
 * @lang zh-CN
 * 工作目录（ADR-0007 方案 C 的作用域来源，原型 v1 §① 定案「保持工作目录」）。空串表示未设定。
 *
 * 语义分层（务必区分，这是 ADR-0007 刻意分开的两件事）：
 * - **浏览**：有工作目录且浏览根为空时，侧栏以它为根；
 * - **写授权**：权威判定在 Rust 侧（`working_directory` 状态 + `authorize_write_target`），
 *   本变量只用于 UI 呈现（根来源标签、是否显示「回到文档目录」）。
 * 前端这份值不参与授权判断——否则改一行前端状态就能扩大写权限。
 * @lang en
 * The working directory (a scope source under ADR-0007 option C; prototype v1 §1 decided "keep the
 * working directory"). An empty string means unset.
 *
 * Two layers, deliberately separate per ADR-0007:
 * - **Browsing**: with a working directory and an empty browsing root, the sidebar roots there;
 * - **Write authorisation**: the authoritative check lives in Rust (`working_directory` state plus
 *   `authorize_write_target`); this variable is for UI presentation only (the root-source label,
 *   whether to show "back to document directory").
 * This frontend value never participates in authorisation — otherwise editing one line of frontend
 * state would widen write permission.
 */
let workingDirectoryPath = "";

/**
 * @lang zh-CN
 * 工作目录的持久化键。属于**新增**契约键（`docs/contract-freeze.md` §5 允许新增，禁止静默改名）。
 * 只存一个路径字符串；路径失效（目录被删/移动）时由侧栏空态提示重新指定，与 ADR-0004 的
 * 失效语义一致。
 * @lang en
 * Persistence key for the working directory. This is a **new** contract key (§5 allows additions and
 * forbids silent renames). It stores a single path string; when the path becomes invalid (directory
 * deleted or moved) the sidebar's empty state asks the user to pick another, matching ADR-0004's
 * invalidation semantics.
 */
const WORKING_DIRECTORY_KEY = "hia-hugerte.working-directory";

/**
 * @lang zh-CN
 * 用户对目录树的显隐选择（维护者 2026-11-10 需求：右上切换按钮）。持久化到 localStorage
 * 落实 ADR-0003 第 6 条「折叠状态记入用户数据」——与历史「不记录模式」同一机制，随
 * WebView2 用户数据目录持久化；仅表达用户意愿，「有无文档」仍由浏览目录决定。
 * @lang en
 * The user's show/hide choice for the tree (maintainer request 2026-11-10: the top-right toggle).
 * Persisted to localStorage to honour ADR-0003 §6 "collapse state goes into user data" — the same
 * mechanism as the history no-record switch, persisted via the WebView2 user-data folder. It only
 * carries user intent; whether a document exists is still decided by the browsing directory.
 */
let explorerHiddenByUser = localStorage.getItem("hia-hugerte.explorer-hidden") === "1";

/** @lang zh-CN 侧栏宽度边界与默认值（px）：170 保证「向上」按钮与面包屑可读；520 之外编辑区已不可用。 / @lang en Sidebar width bounds and default (px): 170 keeps the Up button and breadcrumb readable; beyond 520 the editor is unusable. */
const EXPLORER_MIN_WIDTH = 170;
const EXPLORER_MAX_WIDTH = 520;
const EXPLORER_DEFAULT_WIDTH = 260;

/** @lang zh-CN 拖拽中的会话状态：pointerId、起点横坐标与起始宽度（pointer capture 下移动事件持续到达）。 / @lang en In-drag session state: pointerId, start X and start width (move events keep arriving under pointer capture). */
let explorerResizeDrag: { pointerId: number; startX: number; startWidth: number } | null = null;

/** @lang zh-CN 持久化的侧栏宽度（非法或缺失时回退默认 260）。 / @lang en The persisted sidebar width (falls back to the 260 default when missing or invalid). */
const storedExplorerWidth = Number(localStorage.getItem("hia-hugerte.explorer-width"));
let explorerWidth = Number.isFinite(storedExplorerWidth) && storedExplorerWidth >= EXPLORER_MIN_WIDTH ? storedExplorerWidth : EXPLORER_DEFAULT_WIDTH;

/**
 * @lang zh-CN
 * 把侧栏宽度夹进合法区间：固定 [170, 520] 再叠加动态上限「工作台宽 − 280」，保证编辑区
 * 始终保留约 280px；窗口极窄时下限优先（侧栏不会被夹成 0）。
 * @lang en
 * Clamp the sidebar width into its legal range: the fixed [170, 520] plus the dynamic cap
 * "workbench width − 280" so the editor always keeps roughly 280px; on very narrow windows the
 * floor wins (the sidebar never collapses to zero).
 */
function clampExplorerWidth(width: number): number {
  const dynamicMax = Math.max(EXPLORER_MIN_WIDTH, Math.min(EXPLORER_MAX_WIDTH, workbench.clientWidth - 280));
  return Math.min(dynamicMax, Math.max(EXPLORER_MIN_WIDTH, Math.round(width)));
}

/**
 * @lang zh-CN
 * 把当前宽度应用到侧栏布局并同步分隔条 separator 的 ARIA 值域；持久化由拖拽/键盘调整结束时
 * 统一写入 localStorage，避免拖拽期间每个 move 事件都落盘。
 * @lang en
 * Apply the current width to the sidebar layout and sync the resizer separator's ARIA range;
 * persistence is written once when a drag/keyboard adjustment ends, not on every move event.
 */
function applyExplorerWidth(): void {
  explorerPanel.style.flex = `0 0 ${explorerWidth}px`;
  explorerResizer.setAttribute("aria-valuemin", String(EXPLORER_MIN_WIDTH));
  explorerResizer.setAttribute("aria-valuemax", String(EXPLORER_MAX_WIDTH));
  explorerResizer.setAttribute("aria-valuenow", String(explorerWidth));
}

/**
 * @lang zh-CN
 * 同步「侧栏 / 分隔条 / 右上切换按钮」三者的显隐一致状态：浏览目录为空（无文档）时侧栏与
 * 分隔条隐藏、按钮禁用；用户手动隐藏优先于「有文档即显示」。按钮文案表达它将执行的动作。
 * @lang en
 * Keep the sidebar, resizer and top-right toggle mutually consistent: with an empty browsing
 * directory (no document) the sidebar and resizer hide and the button disables; a manual hide
 * outweighs "show when a document is open". The button label states the action it will perform.
 */
function updateExplorerVisibility(): void {
  const shouldShow = explorerRootPath !== "" && !explorerHiddenByUser;
  explorerPanel.hidden = !shouldShow;
  explorerResizer.hidden = !shouldShow;
  // 中文：显隐状态变化后同步工具栏的「目录树」按钮（图标形态 + aria-pressed）。
  // English: After the visibility changes, keep the toolbar's tree button in sync (icon shape +
  //          aria-pressed).
  renderAppToolbar();
}

/**
 * @lang zh-CN
 * 渲染资源树（ADR-0003 修订版 + 设计基线 v1.3）：模型为**绝对路径导航**，与 Windows 资源
 * 管理器一致。树以当前浏览目录为根，子行懒加载；目录行首是真实展开/收缩按钮（键盘可达），
 * 文件行单击选中、双击打开。面包屑与「向上」按钮直接改浏览目录；无文档时不显示侧栏。
 * @lang en
 * Render the explorer tree (ADR-0003 revised + design baseline v1.3): the model is **absolute
 * path navigation**, matching Windows Explorer. The tree is rooted at the current browsing
 * directory with lazily loaded children; directory rows carry a real expand/collapse button
 * (keyboard-reachable), files select on click and open on double click. The breadcrumb and the
 * Up button change the browsing directory directly; the sidebar hides when no document is open.
 */
async function renderExplorerTree(): Promise<void> {
  explorerTree.textContent = "";
  explorerPreview.hidden = true;
  const baseDir = state().baseDir;
  // 中文：有工作目录时即使没有打开文档也应能浏览（工作目录就是"先定工作区再建文档"的前提）。
  //       这正是原型 v1 §① 第三种态（未设定工作目录时才是"必须有文档"）。
  // English: With a working directory the tree must be browsable even with no document open (that is
  //       exactly what "define the workspace, then create the first document" needs). This is the
  //       prototype v1 §1 third state — only the *unset* case requires an open document.
  if (!baseDir && !workingDirectoryPath) {
    updateExplorerVisibility();
    return;
  }
  updateExplorerVisibility();
  renderRootSource();
  renderBreadcrumb();
  const rootRow = buildTreeRow(
    { name: pathLeafName(explorerRootPath), isDir: true, size: 0, isSupportedAsset: false },
    explorerRootPath,
    expandedDirs.has(explorerRootPath)
  );
  rootRow.classList.add("tree__row--active");
  explorerTree.appendChild(rootRow);
  if (!expandedDirs.has(explorerRootPath)) {
    const hint = document.createElement("div");
    hint.className = "tree__empty";
    hint.textContent = t("点行首按钮展开目录");
    explorerTree.appendChild(hint);
    return;
  }
  await appendTreeChildren(explorerTree, explorerRootPath, 1);
}

/**
 * @lang zh-CN
 * 渲染「浏览根来源」指示条（原型 v1 §①）：明确告诉用户侧栏现在看的是**工作目录**还是**文档目录**，
 * 并提供一键互换的链接。
 *
 * 为什么必须有这条：ADR-0003 修订版让浏览根可自由导航，加上工作目录后同一个侧栏可能有三个来源
 * （工作目录 / 文档目录 / 用户手动导航到别处）。没有指示条时用户无法判断"我现在删的这个文件
 * 到底在哪棵树下"——而删除是不可逆的（虽然有回收站）。来源可见是写能力的配套要求，不是装饰。
 * @lang en
 * Render the "browsing root source" indicator (prototype v1 §1): it tells the user plainly whether
 * the sidebar is showing the **working directory** or the **document directory**, and offers a
 * one-click swap.
 *
 * Why it must exist: ADR-0003's revised browsing model allows free navigation, and with a working
 * directory the same sidebar can have three sources (working directory / document directory / wherever
 * the user navigated). Without the indicator a user cannot tell which tree the file they are about to
 * delete lives in — and deletion is irreversible (the Recycle Bin notwithstanding). Visible provenance
 * is a prerequisite of write capability, not decoration.
 */
function renderRootSource(): void {
  const host = explorerPanel.querySelector<HTMLElement>(".explorer__rootsource");
  if (!host) return;
  host.textContent = "";
  const baseDir = state().baseDir;
  const documentDir = baseDir === null || baseDir === "" ? "" : normalizeWindowsPath(baseDir);
  // 中文：判定"当前根是不是工作目录"——用归一化比较，避免尾分隔符差异造成误判。
  // English: Decide whether the current root is the working directory — compare normalised forms so a
  //          trailing-separator difference cannot misjudge it.
  const isWorkingRoot = workingDirectoryPath !== "" && normalizeForCompare(explorerRootPath) === normalizeForCompare(workingDirectoryPath);
  const tag = document.createElement("span");
  tag.className = `explorer__rootsource-tag ${isWorkingRoot ? "explorer__rootsource-tag--work" : "explorer__rootsource-tag--doc"}`;
  tag.textContent = isWorkingRoot ? t("工作目录") : t("文档目录");
  host.appendChild(tag);
  const name = document.createElement("span");
  name.className = "explorer__rootsource-name";
  name.textContent = pathLeafName(explorerRootPath);
  name.title = explorerRootPath;
  host.appendChild(name);
  // 中文：互换链接——两个根都存在时才提供，只有一个根时提供"设定工作目录…"。
  // English: The swap link — offered only when both roots exist; with a single root it offers "set
  //          working directory…" instead.
  const switchLink = document.createElement("button");
  switchLink.type = "button";
  switchLink.className = "explorer__rootsource-switch";
  if (workingDirectoryPath === "") {
    switchLink.textContent = t("设定工作目录…");
    switchLink.addEventListener("click", () => { void chooseWorkingDirectory(); });
  } else if (isWorkingRoot) {
    switchLink.textContent = t("回到文档目录");
    switchLink.disabled = documentDir === "";
    switchLink.addEventListener("click", () => { void setExplorerRoot(documentDir); });
  } else {
    switchLink.textContent = t("回到工作目录");
    switchLink.addEventListener("click", () => { void setExplorerRoot(workingDirectoryPath); });
  }
  host.appendChild(switchLink);
}

/** @lang zh-CN 路径比较用的归一化（分隔符统一、大小写折叠、去尾部分隔符）；仅用于前端展示判断。 / @lang en Normalisation for path comparison in the UI (unified separators, folded case, trailing separator removed); presentation checks only. */
function normalizeForCompare(value: string): string {
  return value.replace(/[\\/]+$/, "").replace(/\//g, "\\").toLowerCase();
}

/** @lang zh-CN 取路径末段名（盘符根回退为盘符本身，如 "C:\" → "C:"）。 / @lang en Last path segment (drive roots fall back to the drive itself, e.g. "C:\" → "C:"). */
function pathLeafName(absolutePath: string): string {
  const trimmed = absolutePath.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : absolutePath;
}

/**
 * @lang zh-CN
 * 计算从 `fromDir` 到 `targetPath` 的相对引用路径（以反斜杠分隔、`..` 逐级上溯），
 * 供"插入相对引用"使用；两者不在同一盘符时退回绝对路径（无法用相对引用表达）。
 * @lang en
 * Compute the relative reference path from `fromDir` to `targetPath` (backslash-separated,
 * `..` per level) for "insert reference"; when they are on different drives it falls back to the
 * absolute path (no relative form exists).
 */
function relativePathFrom(fromDir: string, targetPath: string): string {
  const splitParts = (value: string) => value.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
  const fromParts = splitParts(fromDir);
  const targetParts = splitParts(targetPath);
  // 中文：首段是盘符；不同盘符直接返回绝对路径。
  // English: The first segment is the drive; different drives return the absolute path.
  if (fromParts[0]?.toLowerCase() !== targetParts[0]?.toLowerCase()) return targetPath;
  let common = 0;
  while (common < fromParts.length && common < targetParts.length - 1 && fromParts[common].toLowerCase() === targetParts[common].toLowerCase()) {
    common += 1;
  }
  const ups = fromParts.length - common;
  const rest = targetParts.slice(common);
  return [...Array(ups).fill(".."), ...rest].join("/") || ".";
}

/**
 * @lang zh-CN
 * 归一化 Windows 路径：去掉 canonicalize 产生的 `\\?\` 扩展长度前缀与多余的尾部分隔符。
 * 该前缀是 Rust 侧内部形态，仅对文件系统 API 有意义；面包屑与路径拼接需要常规 `C:\...` 形式。
 * @lang en
 * Normalize a Windows path: strip the `\\?\` extended-length prefix produced by canonicalize and
 * trailing separators. That prefix is an internal Rust-side shape meaningful only to filesystem
 * APIs; breadcrumb rendering and path joining need the ordinary `C:\...` form.
 */
function normalizeWindowsPath(value: string): string {
  let normalized = value.replace(/^\\\\\?\\/, "");
  // 中文：UNC 的扩展形式（\\?\UNC\server\share）还原为 \\server\share。
  // English: Restore the UNC extended form (\\?\UNC\server\share) to \\server\share.
  if (/^UNC\\/i.test(normalized)) normalized = `\\\\${normalized.slice(4)}`;
  return normalized.replace(/[\\/]+$/, "");
}

/** @lang zh-CN 取父目录路径；已在盘符根时返回 null（向上按钮据此禁用）。 / @lang en Parent path, or null at a drive root (the Up button disables on null). */
function parentPath(absolutePath: string): string | null {
  const trimmed = absolutePath.replace(/[\\/]+$/, "");
  // 中文：盘符根（C: 或 C:\）没有可上的父级。
  // English: A drive root (C: or C:\) has no parent to ascend to.
  if (/^[A-Za-z]:$/.test(trimmed)) return null;
  const index = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  if (index < 0) return null;
  const parent = trimmed.slice(0, index);
  return parent === "" ? null : parent.endsWith(":") ? `${parent}\\` : parent;
}

/**
 * @lang zh-CN
 * 把绝对路径拆成面包屑段：`🖥 › C: › Users › admin › …`，每段携带其完整路径。
 * @lang en
 * Split an absolute path into breadcrumb segments: `🖥 › C: › Users › admin › …`, each carrying
 * its full path.
 */
function splitBreadcrumb(absolutePath: string): Array<{ name: string; path: string }> {
  const normalized = absolutePath.replace(/[\\/]+$/, "");
  const driveMatch = normalized.match(/^([A-Za-z]:)(.*)$/);
  if (!driveMatch) return [{ name: absolutePath, path: absolutePath }];
  const segments: Array<{ name: string; path: string }> = [{ name: driveMatch[1], path: `${driveMatch[1]}\\` }];
  let current = driveMatch[1];
  for (const part of driveMatch[2].split(/[\\/]/).filter(Boolean)) {
    current = `${current}\\${part}`;
    segments.push({ name: part, path: current });
  }
  return segments;
}

/**
 * @lang zh-CN
 * 渲染仿 Win11 资源管理器面包屑（维护者 2026-11-10 需求）：每段**可点击**（该段即变成浏览目录），
 * 并带**下拉箭头**——点击箭头列出该段的同级文件夹（Win11 行为）以便横向跳转；当前浏览目录段
 * 为选中态且不带下拉。同时维护「向上」按钮：到达盘符根时禁用。
 * @lang en
 * Render the Win11-Explorer-style breadcrumb (maintainer request 2026-11-10): every segment is
 * **clickable** (it becomes the browsing directory) and carries a **dropdown arrow** — clicking
 * the arrow lists that segment's sibling folders (Win11 behaviour) for lateral jumps; the current
 * browsing segment is marked current and has no dropdown. The Up button disables at a drive root.
 */
function renderBreadcrumb(): void {
  explorerBreadcrumb.textContent = "";
  const device = document.createElement("span");
  device.className = "explorer__crumb-device";
  // 中文：设备段用文字"此电脑"（对齐中文版 Win11；emoji 🖥 在中文系统字体栈下会渲染成方块）。
  // English: The device segment shows "此电脑" (matching Chinese Windows 11; the 🖥 emoji renders as a
  //       tofu box under the CJK system font stack).
  device.textContent = t("此电脑");
  explorerBreadcrumb.appendChild(device);
  const segments = splitBreadcrumb(explorerRootPath);
  segments.forEach((segment) => {
    const isCurrent = segment.path.replace(/[\\/]+$/, "") === explorerRootPath.replace(/[\\/]+$/, "");
    const item = document.createElement("span");
    item.className = `explorer__crumb-item${isCurrent ? " explorer__crumb-item--current" : ""}`;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "explorer__crumb";
    button.textContent = segment.name;
    button.title = segment.path;
    button.addEventListener("click", () => { void setExplorerRoot(segment.path); });
    item.appendChild(button);
    if (!isCurrent) {
      // 中文：下拉箭头——列出该段所在目录的兄弟文件夹（Win11 的下拉行为）。
      // English: The dropdown arrow lists sibling folders of that segment's parent (Win11 behaviour).
      const caret = document.createElement("button");
      caret.type = "button";
      caret.className = "explorer__crumb-caret";
      caret.textContent = "▾";
      caret.title = t("显示同级文件夹");
      caret.addEventListener("click", (event) => { event.stopPropagation(); void openCrumbDropdown(caret, segment.path); });
      item.appendChild(caret);
    }
    explorerBreadcrumb.appendChild(item);
  });
  explorerUpButton.disabled = parentPath(explorerRootPath) === null;
  // 中文：地址栏内容可能超宽——渲染后把当前段（最右）滚入视野，对齐 Win11 导航后的定位行为。
  // English: The bar can overflow — after rendering, scroll the current (rightmost) segment into
  //       view, matching Win11's post-navigation positioning.
  explorerBreadcrumb.scrollLeft = explorerBreadcrumb.scrollWidth;
}

/**
 * @lang zh-CN
 * 面包屑段的下拉：列出该段父目录下的所有文件夹（Win11 用下拉做横向跳转）。点击条目即把该
 * 文件夹设为浏览目录；点击其他地方或再次点击箭头关闭。
 * @lang en
 * Breadcrumb-segment dropdown: lists every folder under that segment's parent (Win11 uses the
 * dropdown for lateral jumps). Clicking an entry makes it the browsing directory; clicking
 * elsewhere or the arrow again closes it.
 */
async function openCrumbDropdown(anchor: HTMLElement, segmentPath: string): Promise<void> {
  document.querySelector(".explorer__dropdown")?.remove();
  const parent = parentPath(segmentPath) ?? segmentPath;
  let entries: TreeEntryPayload[] = [];
  try {
    entries = await invoke<TreeEntryPayload[]>("list_directory_tree", { absolutePath: parent });
  } catch {
    entries = [];
  }
  const folders = entries.filter((entry) => entry.isDir);
  const menu = document.createElement("div");
  menu.className = "explorer__dropdown";
  if (folders.length === 0) {
    const empty = document.createElement("div");
    empty.className = "explorer__dropdown-empty";
    empty.textContent = t("（无同级文件夹）");
    menu.appendChild(empty);
  }
  for (const folder of folders) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "explorer__dropdown-item" + (folder.name === pathLeafName(segmentPath) ? " explorer__dropdown-item--active" : "");
    item.textContent = `📁 ${folder.name}`;
    item.addEventListener("click", () => {
      menu.remove();
      const next = parent.endsWith("\\") ? `${parent}${folder.name}` : `${parent}\\${folder.name}`;
      void setExplorerRoot(next);
    });
    menu.appendChild(item);
  }
  const rect = anchor.getBoundingClientRect();
  menu.style.left = `${Math.round(rect.left)}px`;
  menu.style.top = `${Math.round(rect.bottom + 4)}px`;
  document.body.appendChild(menu);
  // 中文：点击别处关闭（一次性监听，避免累积）；同时注册为活动浮层——编辑 iframe 内的点击
  //       经 activeFloaterCloser 关闭本下拉（iframe 缺口同法修补）。
  // English: Close on outside click (one-shot listener, no accumulation); also registered as the
  //       active floater so a click inside the editor iframe closes this dropdown via
  //       activeFloaterCloser (same iframe-gap remedy).
  const close = (event: MouseEvent) => {
    if (!menu.contains(event.target as Node)) {
      menu.remove();
      document.removeEventListener("mousedown", close, true);
      if (activeFloaterCloser === closeCrumbDropdownMenu) activeFloaterCloser = null;
    }
  };
  const closeCrumbDropdownMenu = (): void => {
    menu.remove();
    document.removeEventListener("mousedown", close, true);
    if (activeFloaterCloser === closeCrumbDropdownMenu) activeFloaterCloser = null;
  };
  setTimeout(() => {
    document.addEventListener("mousedown", close, true);
    activeFloaterCloser = closeCrumbDropdownMenu;
  }, 0);
}

/**
 * @lang zh-CN
 * 切换浏览目录（绝对路径）：重置展开集合与选中项后重绘。目标是已存在的目录才会生效
 * （Rust 侧同样校验，这里提前避免无谓重绘）。
 * @lang en
 * Switch the browsing directory (absolute path): reset expansion and selection, then re-render.
 * Only existing directories take effect (Rust validates too; this avoids pointless re-renders).
 */
async function setExplorerRoot(absolutePath: string): Promise<void> {
  if (absolutePath === explorerRootPath) return;
  expandedDirs.clear();
  expandedDirs.add(absolutePath);
  explorerRootPath = absolutePath;
  selectedTreePath = null;
  await renderExplorerTree();
}

/**
 * @lang zh-CN
 * 向容器追加某目录一层的子行（懒加载一层；子目录再次展开时再取）。读取失败显示空态文案。
 * @lang en
 * Append one level of child rows for a directory (lazy per level; subdirectories fetch on
 * expand). Read failures render the empty-state text.
 */
async function appendTreeChildren(container: HTMLElement, directoryPath: string, indent: number): Promise<void> {
  let entries: TreeEntryPayload[] = [];
  try {
    entries = await invoke<TreeEntryPayload[]>("list_directory_tree", { absolutePath: directoryPath });
  } catch {
    entries = [];
  }
  if (entries.length === 0) {
    const empty = document.createElement("div");
    empty.className = "tree__empty";
    empty.textContent = indent === 1 ? t("目录为空或不可读") : t("（空）");
    container.appendChild(empty);
    return;
  }
  for (const entry of entries) {
    // 中文：子行一律用绝对路径标识——与浏览目录模型一致，双击打开、展开状态与预览都无需再换算。
    // English: Child rows are identified by absolute path — consistent with the browsing-directory
    //       model, so open-on-double-click, expansion and preview need no further conversion.
    const childPath = directoryPath.endsWith("\\") ? `${directoryPath}${entry.name}` : `${directoryPath}\\${entry.name}`;
    const row = buildTreeRow(entry, childPath, expandedDirs.has(childPath));
    row.classList.add(`tree__indent-${Math.min(indent, 3)}`);
    container.appendChild(row);
    if (entry.isDir && expandedDirs.has(childPath)) {
      await appendTreeChildren(container, childPath, indent + 1);
    }
  }
}

/**
 * @lang zh-CN
 * 构造单行（交互语义，维护者 2026-11-10 定案）：**单击 = 高亮选中**（tree__row--selected，
 * 目录与文件皆可；文件同时弹资源预览），**双击 = 直接打开**该文件为新 Tab（openFromPath，
 * 含脏确认与历史记录）；键盘 Enter = 选中态下的"打开"（无障碍等价双击）。
 * 目录行行首仍有真实展开/收缩按钮（不与选中冲突）。
 * @lang en
 * Build one row (interaction semantics, maintainer 2026-11-10): **single click = select/highlight**
 * (tree__row--selected, both dirs and files; files also show the asset preview), **double click =
 * open the file in a new tab** (openFromPath, which runs the dirty confirm and records history);
 * keyboard Enter opens the selected row (accessible double-click equivalent). Directory rows keep
 * their real expand/collapse button, independent of selection.
 */
function buildTreeRow(entry: TreeEntryPayload, entryPath: string, expanded: boolean): HTMLDivElement {
  const row = document.createElement("div");
  row.className = `tree__row${entry.isSupportedAsset ? " tree__row--asset" : ""}`;
  row.dataset.path = entryPath;
  if (selectedTreePath === entryPath) row.classList.add("tree__row--selected");
  row.setAttribute("role", "treeitem");
  row.tabIndex = 0;
  if (entry.isDir) {
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "tree__caret";
    toggle.textContent = expanded ? "▾" : "▸";
    toggle.title = expanded ? t("收起目录") : t("展开目录");
    toggle.setAttribute("aria-expanded", String(expanded));
    toggle.addEventListener("click", (event) => { event.stopPropagation(); void toggleExpandDir(entryPath); });
    row.appendChild(toggle);
  } else {
    const spacer = document.createElement("span");
    spacer.className = "tree__caret";
    row.appendChild(spacer);
  }
  const icon = document.createElement("span");
  icon.textContent = entry.isDir ? "📁" : entry.isSupportedAsset ? "🖼" : "📄";
  row.appendChild(icon);
  /** @lang zh-CN 条目名称。行内重命名时由输入框占用其位置。 / @lang en The entry label, replaced visually by its field during inline rename. */
  const name = document.createElement("span");
  name.className = "tree__entry-name";
  name.textContent = entry.name;
  row.appendChild(name);
  // 中文：单击选中（重绘使高亮稳定持久，不靠 :hover）；双击打开——click 与 dblclick 并存时
  //       单击会先触发一次，属预期行为（先高亮再打开）。
  // English: Single click selects (re-render keeps the highlight stable, not :hover-dependent);
  //       double click opens — with both handlers the first click of a double click fires once,
  //       which is the expected select-then-open flow.
  row.addEventListener("click", () => {
    selectedTreePath = entryPath;
    if (entry.isSupportedAsset) void showAssetPreview(entryPath);
    else explorerPreview.hidden = true;
    renderTreeSelection();
  });
  row.addEventListener("dblclick", () => {
    if (entry.isDir) { void toggleExpandDir(entryPath); return; }
    // 中文：双击文件 = 以绝对路径打开为新 Tab（openFromPath 内含脏确认与历史记录）。
    // English: Double-click a file opens it in a new tab by absolute path (openFromPath runs the
    //       dirty confirm and records history).
    void openFromPath(entryPath);
  });
  row.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      selectedTreePath = entryPath;
      renderTreeSelection();
      if (!entry.isDir) void openFromPath(entryPath);
    }
  });
  // 中文：右键打开树管理菜单（W-hrt-P17 原型 v1 §③ 定案的唯一管理入口）。外壳已全局屏蔽原生
  //       右键菜单，因此这里不会与 WebView2 默认菜单冲突。
  // English: Right-click opens the tree management menu (the only management entry, decided in
  //       prototype v1 §3). The shell suppresses the native context menu globally, so this cannot
  //       collide with WebView2's default menu.
  row.addEventListener("contextmenu", (event) => { openTreeMenu(event, entryPath, entry.isDir); });
  return row;
}

/** @lang zh-CN 树内当前选中项的绝对路径（会话内状态；文档切换或浏览目录变化时清空）。 / @lang en Absolute path of the selected tree entry (session state; cleared when the document or browsing directory changes). */
let selectedTreePath: string | null = null;

/**
 * @lang zh-CN
 * 只更新选中高亮（不整树重绘，避免双击时因重绘吞掉第二次 click 的体验波动）：
 * 按 `data-path` 精确匹配清除旧选中、点亮新选中。
 * @lang en
 * Update only the selection highlight (no full re-render, so the second click of a double click
 * is not swallowed by a repaint): clear and light rows by exact `data-path` match.
 */
function renderTreeSelection(): void {
  explorerTree.querySelectorAll(".tree__row--selected").forEach((row) => row.classList.remove("tree__row--selected"));
  if (selectedTreePath === null) return;
  explorerTree.querySelector(`.tree__row[data-path="${CSS.escape(selectedTreePath)}"]`)?.classList.add("tree__row--selected");
}

// ===== 资源树管理操作（W-hrt-P17；ADR-0007 定案，原型 v1 §③⑤ 定案） =====
//
// 中文：本段是写能力的**前端入口**。安全边界全部在 Rust 层（`create_explorer_directory` /
// `create_explorer_document` / `rename_explorer_entry` / `delete_explorer_entry`），这里只做
// 「收集用户意图 → 传父目录 + 单段名字 → 显示结果」。前端不拼装任意绝对写目标。
// English: This section is the **frontend entry** for write capability. Every safety boundary lives in
// Rust (`create_explorer_directory` / `create_explorer_document` / `rename_explorer_entry` /
// `delete_explorer_entry`); here we only "collect the user's intent → pass parent directory + a single
// segment name → show the outcome". The frontend never assembles an arbitrary absolute write target.

/** @lang zh-CN 当前打开着的右键菜单；同一时刻只允许一个（与浮层机制同约定）。 / @lang en The currently open context menu; only one at a time (same convention as the floater mechanism). */
let activeTreeMenu: HTMLElement | null = null;

/** @lang zh-CN 关闭树右键菜单并摘掉其外点/Esc 监听。 / @lang en Close the tree context menu and detach its outside-click/Esc listeners. */
function closeTreeMenu(): void {
  if (!activeTreeMenu) return;
  activeTreeMenu.remove();
  activeTreeMenu = null;
  document.removeEventListener("mousedown", handleTreeMenuOutsideClick, true);
  document.removeEventListener("keydown", handleTreeMenuKeyDown, true);
  if (activeFloaterCloser === closeTreeMenu) activeFloaterCloser = null;
}

/** @lang zh-CN 外点关闭：点击菜单外任何位置即关。 / @lang en Outside-click dismissal: any click outside the menu closes it. */
function handleTreeMenuOutsideClick(event: MouseEvent): void {
  if (activeTreeMenu && !activeTreeMenu.contains(event.target as Node)) closeTreeMenu();
}

/** @lang zh-CN Esc 关闭（契约 §2 冻结项：浮层须能被 Esc 关掉）。 / @lang en Esc dismisses (contract §2 frozen item: floating surfaces must close on Esc). */
function handleTreeMenuKeyDown(event: KeyboardEvent): void {
  if (event.key === "Escape") { event.preventDefault(); closeTreeMenu(); }
}

/**
 * @lang zh-CN
 * 为一个树条目构造菜单项定义。目录与文件的可选项不同——这正是原型 v1 选择右键菜单而非行内按钮的
 * 理由之一：行内按钮必须常驻一套，无法按类型区分。
 * @lang en
 * Build the menu-item definitions for one tree entry. Directories and files differ — one reason the
 * prototype chose a context menu over inline buttons: inline buttons must render one fixed set and
 * cannot vary by entry type.
 */
function buildTreeMenuItems(entryPath: string, isDir: boolean): Array<{ label: string; disabled?: boolean; danger?: boolean; separator?: boolean; run?: () => void }> {
  const parentDir = isDir ? entryPath : (parentPath(entryPath) ?? entryPath);
  const blocked = isEntryBlockedByOpenDocument(entryPath, openDocumentAbsolutePaths());
  const items: Array<{ label: string; disabled?: boolean; danger?: boolean; separator?: boolean; run?: () => void }> = [];
  if (isDir) {
    for (const kind of CREATABLE_DOCUMENT_KINDS) {
      // 中文：默认名走 `t()`——与「新建文件夹」一致；英文界面新建即得 "New document.htm"。
      // English: The default name goes through `t()` like "新建文件夹"; the English UI therefore
      //          creates "New document.htm".
      items.push({ label: t(kind.labelKey), run: () => { void createEntryInDirectory(parentDir, "document", t(kind.defaultName)); } });
    }
    items.push({ label: t("新建文件夹"), run: () => { void createEntryInDirectory(parentDir, "directory", t("新建文件夹")); } });
    items.push({ separator: true, label: "" });
  }
  const renameLabel = blockReasonLabel(blocked, t("重命名"));
  items.push({ label: renameLabel, disabled: blocked, run: () => { void renameEntry(entryPath); } });
  items.push({ separator: true, label: "" });
  const deleteLabel = blockReasonLabel(blocked, t("删除（移入回收站）"));
  items.push({ label: deleteLabel, disabled: blocked, danger: true, run: () => { void deleteEntry(entryPath); } });
  // 中文：插入本地图片只在「当前有文档」时可用——它要落到**当前文档**的 assets/ 下，
  //       没有活动文档就没有落点。灰掉而非隐藏：让用户知道这是"先打开文档"而不是"没这功能"。
  // English: Insert-local-image is available only with a document open — it lands in the **active
  //          document's** assets/, so with no document there is no destination. Greyed out rather than
  //          hidden, so the user reads "open a document first" instead of "this feature does not exist".
  const noDocument = state().baseDir === null;
  items.push({
    label: noDocument ? tf("{label}（需先打开文档）", { label: t("插入本地图片…") }) : t("插入本地图片…"),
    disabled: noDocument || !activeUsesRichText(),
    run: () => { void insertLocalImage(); }
  });
  return items;
}

/** @lang zh-CN 被「已打开」拦下时给菜单项加上可读的原因，避免用户对着灰项猜。入参已是译文，本函数只负责拼接。 / @lang en When blocked by "is open", annotate the menu item with a readable reason so the user need not guess at a greyed entry. The argument is already translated; this function only composes. */
function blockReasonLabel(blocked: boolean, label: string): string {
  return blocked ? tf("{label}（正被打开，请先关闭标签）", { label }) : label;
}

/**
 * @lang zh-CN
 * 在指定坐标弹出树条目右键菜单。
 *
 * 明确定位为**唯一管理入口**（原型 v1 §③ 定案）：外壳已全局 `preventDefault` 原生右键菜单，
 * 所以这里不会与 WebView2 的默认菜单冲突；HugeRTE 编辑区内的右键由其自身的
 * `contextmenu_never_use_native` 选项管辖，两处互不干扰。
 * @lang en
 * Open the tree-entry context menu at the given coordinates.
 *
 * Deliberately the **only management entry** (prototype v1 §3 decision): the shell already
 * `preventDefault`s the native context menu globally, so this cannot collide with WebView2's default
 * menu; right-clicks inside the HugeRTE editing area are governed by its own
 * `contextmenu_never_use_native` option, and the two never interfere.
 */
function openTreeMenu(event: MouseEvent, entryPath: string, isDir: boolean): void {
  event.preventDefault();
  event.stopPropagation();
  closeTreeMenu();
  selectedTreePath = entryPath;
  renderTreeSelection();

  const menu = document.createElement("div");
  menu.className = "tree-menu";
  menu.setAttribute("role", "menu");
  for (const definition of buildTreeMenuItems(entryPath, isDir)) {
    if (definition.separator) {
      const separator = document.createElement("div");
      separator.className = "tree-menu__sep";
      menu.appendChild(separator);
      continue;
    }
    const item = document.createElement("button");
    item.type = "button";
    item.className = `tree-menu__item${definition.danger ? " tree-menu__item--danger" : ""}`;
    item.textContent = definition.label;
    item.setAttribute("role", "menuitem");
    if (definition.disabled) item.disabled = true;
    else item.addEventListener("click", () => { closeTreeMenu(); definition.run?.(); });
    menu.appendChild(item);
  }
  // 中文：先入 DOM 再测量，否则拿不到尺寸——用视口边界夹取，避免菜单溢出屏幕外。
  // English: Must be in the DOM before measuring or it has no size — clamp to the viewport so the menu
  //          cannot spill off-screen.
  document.body.appendChild(menu);
  const rect = menu.getBoundingClientRect();
  const left = Math.min(event.clientX, window.innerWidth - rect.width - 8);
  const top = Math.min(event.clientY, window.innerHeight - rect.height - 8);
  menu.style.left = `${Math.max(8, left)}px`;
  menu.style.top = `${Math.max(8, top)}px`;
  activeTreeMenu = menu;
  document.addEventListener("mousedown", handleTreeMenuOutsideClick, true);
  document.addEventListener("keydown", handleTreeMenuKeyDown, true);
  // 中文：登记为活动浮层——编辑 iframe 内的点击经 activeFloaterCloser 关闭本菜单（iframe 缺口同法修补）。
  // English: Register as the active floater so a click inside the editor iframe closes this menu through
  //          activeFloaterCloser (the same iframe-gap remedy used elsewhere).
  activeFloaterCloser = closeTreeMenu;
  menu.querySelector<HTMLButtonElement>(".tree-menu__item:not(:disabled)")?.focus();
}

/** @lang zh-CN 全部已打开文档的绝对路径（供管理操作的作用域提示）。 / @lang en Absolute paths of every open document (for the management hint). */
function openDocumentAbsolutePaths(): string[] {
  return tabs
    .map((tab) => tab.document.path)
    .filter((path): path is string => typeof path === "string" && path !== "")
    .map((path) => normalizeWindowsPath(path));
}

/**
 * @lang zh-CN
 * 新建条目（文件夹或文档）后重绘并提示。文档类新建成功后直接打开它——用户点"新建文档"
 * 的意图就是立刻开始写，多一步双击是多余的。
 * @lang en
 * Create an entry (folder or document), then re-render and report. A newly created document is opened
 * immediately — clicking "new document" means "start writing now", so requiring a double click would be
 * a wasted step.
 */
async function createEntryInDirectory(parentDir: string, kind: "directory" | "document", defaultName: string): Promise<void> {
  const name = await promptForEntryName(explorerTree, defaultName, t("名称"));
  if (!name) return;
  try {
    if (kind === "directory") {
      await invoke<string>("create_explorer_directory", { parentDir, name });
      expandedDirs.add(parentDir);
      setStatus(tf("已新建文件夹 {name}", { name }));
    } else {
      const created = await invoke<string>("create_explorer_document", {
        parentDir,
        name,
        content: initialContentForNewDocument(name)
      });
      expandedDirs.add(parentDir);
      setStatus(tf("已新建文档 {name}", { name }));
      await renderExplorerTree();
      await openFromPath(created);
      return;
    }
  } catch (error) {
    setStatus(formatError(error));
  }
  await renderExplorerTree();
}

/**
 * @lang zh-CN
 * 重命名条目（同目录内改名，绝不移动）。就地编辑：把该行的名字换成输入框。
 *
 * 输入框插在行内而非弹窗——原型 v1 §⑤ 定案。若该行此刻不在 DOM 中（例如切换了目录），
 * 退回到无初始值的行内输入会无处可放，因此先确保条目可见再改名。
 * @lang en
 * Rename an entry (within its directory, never moving it). Inline editing: the row's name becomes an
 * input.
 *
 * The input goes inside the row rather than a dialog (prototype v1 §5 decision). If the row is not in
 * the DOM right now (say the directory changed), there is nowhere to place the input, so make the entry
 * visible first.
 */
async function renameEntry(entryPath: string): Promise<void> {
  const parentDir = parentPath(entryPath) ?? explorerRootPath;
  const currentName = pathLeafName(entryPath);
  const row = explorerTree.querySelector<HTMLElement>(`.tree__row[data-path="${CSS.escape(entryPath)}"]`);
  const host = row ?? explorerTree;
  const newName = await promptForEntryName(host, currentName, t("名称"));
  if (!newName || newName === currentName) return;
  try {
    const renamed = await invoke<string>("rename_explorer_entry", { parentDir, name: currentName, newName });
    setStatus(tf("已重命名为 {name}", { name: newName }));
    // 中文：重命名后把选中切到新路径，避免旧的 selectedTreePath 指向已不存在的条目。
    // English: Move the selection to the new path so `selectedTreePath` cannot point at an entry that no
    //          longer exists.
    selectedTreePath = normalizeWindowsPath(renamed);
  } catch (error) {
    setStatus(formatError(error));
  }
  await renderExplorerTree();
}

/**
 * @lang zh-CN
 * 删除条目：先确认，再移入回收站。确认文案必须写清「回收站」而不是"删除"，因为用户对
 * "删除"的第一反应是不可逆——实际可恢复，说清楚能减少一次犹豫。
 * @lang en
 * Delete an entry: confirm, then move to the Recycle Bin. The confirmation copy must say "Recycle Bin"
 * rather than "delete", because a user's first reaction to "delete" is irreversibility — it is actually
 * recoverable, and saying so removes one moment of hesitation.
 */
async function deleteEntry(entryPath: string): Promise<void> {
  const parentDir = parentPath(entryPath) ?? explorerRootPath;
  const name = pathLeafName(entryPath);
  /** @lang zh-CN 告知将移入回收站的具体条目与恢复方式。 / @lang en Identify the item to recycle and how it can be restored. */
  const message = tf("将把 {name} 移入回收站。需要时可以从此电脑的回收站还原。", { name });
  if (!(await showConfirmModal(message, {
    title: t("删除到回收站？"),
    action: t("移入回收站")
  }))) return;
  try {
    await invoke("delete_explorer_entry", { parentDir, name });
    setStatus(tf("已将 {name} 移入回收站", { name }));
    if (selectedTreePath === entryPath) selectedTreePath = null;
  } catch (error) {
    setStatus(formatError(error));
  }
  await renderExplorerTree();
}

/**
 * @lang zh-CN
 * 插入本地图片（ADR-0007 定案 + 原型 v1 §⑥）：系统选图 → Rust 复制进 `assets/` → 插入相对引用。
 *
 * **前端不读图片字节**：复制与落盘全在 Rust 侧流式完成。大图转 base64 会把整份内容压进 JS 字符串，
 * 而插图是"写一份"、不是预览里的"看一张"。
 *
 * 插入前先刷新预览镜像（`restoreOriginalAssets`）：编辑器里显示的是内存改写过的 data URI，
 * 直接插进去会把内联数据写进文档——必须确保插入操作只与相对路径打交道。
 * @lang en
 * Insert a local image (ADR-0007 decision + prototype v1 §6): system picker → Rust copies into
 * `assets/` → insert the relative reference.
 *
 * **The frontend never reads image bytes**: copying and writing happen streamed in Rust. Base64-encoding
 * a large image would cram the payload into a JS string, and inserting is "writing one file", not
 * "showing one" as in a preview.
 *
 * The display mirror is refreshed first (`restoreOriginalAssets`): what the editor shows are data URIs
 * rewritten in memory, and inserting from that state would write inline data into the document — the
 * insert must deal only in relative paths.
 */
async function insertLocalImage(): Promise<void> {
  if (!activeUsesRichText()) return;
  const documentDir = state().baseDir;
  if (!documentDir) {
    setStatus(t("请先打开或保存一个文档，再插入图片。"));
    return;
  }
  try {
    const result = await invoke<{ path: string; fileName: string; relativePath: string } | null>(
      "insert_local_image",
      { documentDir }
    );
    if (!result) return;
    // 中文：插入前把编辑器里的内联 data URI 还原为原始相对路径，避免把 base64 写进文档。
    // English: Restore the editor's inline data URIs to their original relative paths before inserting,
    //          so base64 never ends up in the document.
    restoreOriginalAssets();
    editor?.insertContent(`<img src="${result.relativePath}" alt="">`);
    editor?.nodeChanged();
    setStatus(tf("已插入图片 {name}（{relativePath}）", { name: result.fileName, relativePath: result.relativePath }));
    // 中文：插入后刷新树，让用户看到新建的 assets/ 与图片——否则会怀疑"到底存哪了"。
    // English: Refresh the tree afterwards so the user sees the new assets/ and image — otherwise they
    //          wonder where it actually went.
    await renderExplorerTree();
  } catch (error) {
    setStatus(formatError(error));
  }
}

/**
 * @lang zh-CN
 * 通过系统目录对话框设定工作目录（ADR-0007 方案 C 的作用域来源）。 *
 * 路径由原生对话框产生并已 canonicalize；前端拿不到"自己指定一个路径"的机会。设定成功后
 * 把浏览根切到工作目录——用户刚选了一个项目根，紧接着当然想看它。
 * @lang en
 * Set the working directory through the system directory picker (a scope source under ADR-0007
 * option C).
 *
 * The path originates in the native dialog and is already canonicalized; the frontend never gets a
 * chance to supply one. On success the browsing root switches to the working directory — having just
 * picked a project root, the user naturally wants to see it.
 */
async function chooseWorkingDirectory(): Promise<void> {
  try {
    const chosen = await invoke<string | null>("choose_working_directory");
    if (!chosen) return;
    workingDirectoryPath = normalizeWindowsPath(chosen);
    localStorage.setItem(WORKING_DIRECTORY_KEY, workingDirectoryPath);
    setStatus(tf("工作目录已设为 {name}", { name: pathLeafName(workingDirectoryPath) }));
    await setExplorerRoot(workingDirectoryPath);
  } catch (error) {
    setStatus(formatError(error));
  }
}

/**
 * @lang zh-CN
 * 启动时恢复持久化的工作目录，并把它同步给 Rust 写作用域状态。
 *
 * **两侧都要设**：前端这份用于 UI（根来源标签），Rust 那份用于授权判定。只设前端会导致
 * 「看起来在工作目录里但保存被拒」，只设 Rust 则标签显示错误——两者必须一致。
 * @lang en
 * Restore the persisted working directory at startup and sync it into the Rust write-scope state.
 *
 * **Both sides must be set**: the frontend copy drives the UI (root-source label), the Rust copy drives
 * authorisation. Setting only the frontend yields "it looks like I'm in the working directory but saving
 * is refused"; setting only Rust makes the label wrong — the two must agree.
 */
async function restoreWorkingDirectory(): Promise<void> {
  const saved = localStorage.getItem(WORKING_DIRECTORY_KEY);
  if (!saved) return;
  try {
    // 中文：`set_working_directory` 会 canonicalize 并在目录已失效时报错——正好当作有效性校验，
    //       失效则清掉持久化值（对齐 ADR-0004 的失效语义：不静默保留死路径）。
    // English: `set_working_directory` canonicalizes and errors when the directory is gone — that doubles
    //          as a validity check; on failure the persisted value is cleared (matching ADR-0004's
    //          invalidation semantics: never silently keep a dead path).
    const applied = await invoke<string | null>("set_working_directory", { absolutePath: saved });
    if (applied) workingDirectoryPath = normalizeWindowsPath(applied);
  } catch {
    localStorage.removeItem(WORKING_DIRECTORY_KEY);
    workingDirectoryPath = "";
  }
}

/**
 * @lang zh-CN
 * 把「当前打开文档集合」上报给 Rust（供"已打开文档禁止重命名/删除"的权威判定）。
 *
 * 先清空再整体上报是有意的：`sync_open_documents` 接收完整集合而非增量，天然幂等，
 * 不会因为漏发一次关闭事件而永久记住一个已关闭的文件。
 * @lang en
 * Report the "currently open documents" set to Rust (the authoritative basis for "an open document
 * cannot be renamed/deleted").
 *
 * Clearing then reporting the whole set is deliberate: `sync_open_documents` takes a complete set rather
 * than a delta, so it is naturally idempotent and cannot permanently remember a closed file because a
 * close event was missed.
 */
function syncOpenDocumentsToNative(): void {
  if (!isTauriRuntime) return;
  const paths = openDocumentAbsolutePaths();
  void invoke("sync_open_documents", { paths }).catch(() => undefined);
}

/**
 * @lang zh-CN
 * 把树内相对路径解析为绝对路径（树的相对基准 = 文档目录，与资源解析不同——资源允许
 * ../，树的根就是文档目录，双击打开需要完整路径供 open_document_path 校验）。
 * @lang en
 * Resolve a tree-relative path to an absolute one (the tree's base is the document directory,
 * unlike asset resolution which allows ../; opening needs the full path for open_document_path
 * validation).
 */
/**
 * @lang zh-CN
 * 展开/收缩一个目录：更新集合后整树重绘（数据量小，重绘简单可靠且保持展开状态）。
 * @lang en
 * Expand or collapse one directory: update the set and re-render the whole tree (small data;
 * re-render is simple, reliable and preserves expansion state).
 */
async function toggleExpandDir(entryPath: string): Promise<void> {
  if (expandedDirs.has(entryPath)) expandedDirs.delete(entryPath);
  else expandedDirs.add(entryPath);
  await renderExplorerTree();
}

/**
 * @lang zh-CN
 * 资源预览卡（绝对路径入参）：显示名称、**相对活动文档目录的引用路径**与大小；「插入相对
 * 引用」把该相对路径插入编辑器（convert_urls:false 契约下由 HugeRTE 原样保留）。
 * 注意：预览读取走 `resolve_document_asset`，仍受文档目录作用域约束——作用域外的资源
 * 可在树中看到但预览为空（ADR-0003 修订版第 4 条）。
 * @lang en
 * Asset preview card (absolute path input): name, the **path relative to the active document's
 * directory**, and size; "insert reference" places that relative path into the editor (kept
 * verbatim under the convert_urls:false contract). Note: the preview read goes through
 * `resolve_document_asset` and stays bound by the document-directory scope — assets outside it
 * are visible in the tree but preview empty (ADR-0003 revised, §4).
 */
async function showAssetPreview(absolutePath: string): Promise<void> {
  const baseDir = state().baseDir;
  if (!baseDir) return;
  const tabId = tabs[activeIndex].id;
  const relativePath = relativePathFrom(baseDir, absolutePath);
  try {
    const dataUri = await invoke<string | null>("resolve_document_asset", { baseDir, relativePath });
    if (!dataUri || tabs[activeIndex].id !== tabId) return;
    const size = Math.round((dataUri.length - dataUri.indexOf(",") - 1) * 3 / 4 / 1024);
    explorerPreview.hidden = false;
    explorerPreview.textContent = "";
    const title = document.createElement("b");
    title.textContent = pathLeafName(absolutePath);
    const ref = document.createElement("div");
    ref.className = "explorer__ref";
    ref.textContent = tf("相对引用：{relativePath} · 约 {size} KB", { relativePath, size });
    const insert = document.createElement("button");
    insert.type = "button";
    insert.textContent = t("插入相对引用");
    insert.disabled = !activeUsesRichText();
    insert.addEventListener("click", () => {
      if (!activeUsesRichText() || tabs[activeIndex].id !== tabId) return;
      editor?.insertContent(`<img src="${relativePath}" alt="">`);
      editor?.nodeChanged();
    });
    explorerPreview.append(title, ref, insert);
  } catch {
    explorerPreview.hidden = true;
  }
}

/**
 * @lang zh-CN
 * 侧栏三态模式（W-hrt-P14 F2，调研报告 §4「一栏多态」结论 + 维护者 2026-11-16 定案）：
 * `files` = 既有资源树（文件浏览），`outline` = 文档大纲（标题层级），`search` = 搜索结果
 * （跨已打开 Tab）。当前版本无多语言机制，文字为中文；英文文案取最短词的适配规则
 * （`Files / Outline / Search`）已随方案 B 定案登记，待多语言周期启用。
 * @lang en
 * Sidebar modes (W-hrt-P14 F2, per the survey §4 "one column, multiple states" conclusion and
 * the maintainer's 2026-11-16 decision): `files` = the existing explorer tree, `outline` = the
 * document heading outline, `search` = results across all open tabs. The current build has no
 * i18n so labels are Chinese; the shortest-word English adaptation (`Files / Outline / Search`)
 * is already registered with the option-B decision and awaits the i18n cycle.
 */
type SidebarMode = "files" | "outline" | "search";

/** @lang zh-CN 侧栏模式持久化键（与目录树显隐、侧栏宽度同一 localStorage 机制）。 / @lang en Persistence key for the sidebar mode (same localStorage mechanism as tree visibility and sidebar width). */
const SIDEBAR_MODE_KEY = "hia-hugerte.sidebar-mode";

/** @lang zh-CN 模式条定义：图标 + 文字（方案 B 定案稿④：文案取最短词；title/aria-label 恒为全称）。 / @lang en Mode-strip definitions: icon + label (option-B final draft §4: shortest words; title/aria-label always carry the full word). */
const SIDEBAR_MODE_DEFS: ReadonlyArray<{ mode: SidebarMode; icon: IconName; label: () => string }> = [
  { mode: "files", icon: "folders", label: () => t("资源") },
  { mode: "outline", icon: "list", label: () => t("大纲") },
  { mode: "search", icon: "search", label: () => t("搜索") }
];

/**
 * @lang zh-CN
 * 当前侧栏模式：从 localStorage 读取并在非法值时回落 `files`。持久化让"下次启动还在上次的
 * 视图"（与侧栏宽度/显隐同一用户数据机制，ADR-0003 第 6 条精神）。
 * @lang en
 * The current sidebar mode: read from localStorage with `files` as the fallback for invalid
 * values. Persisting means the next launch reopens the last view (same user-data mechanism as
 * the sidebar width/visibility, in the spirit of ADR-0003 §6).
 */
let sidebarMode: SidebarMode = (() => {
  const stored = localStorage.getItem(SIDEBAR_MODE_KEY);
  return stored === "outline" || stored === "search" || stored === "files" ? stored : "files";
})();

/**
 * @lang zh-CN
 * 渲染侧栏模式条（方案 B 定案形态：`图标(flex:none) + 文字(min-width:0 省略)`、不换行）。
 * 语义用 `role=tablist/tab` + `aria-selected`；文字仅在视觉上可能被省略，`title` 恒为全称。
 * @lang en
 * Render the sidebar mode strip (option-B final form: `icon (flex:none) + label (min-width:0,
 * ellipsis)`, no wrapping). Semantics via `role=tablist/tab` + `aria-selected`; the label may be
 * visually ellipsized but `title` always carries the full word.
 */
/**
 * @lang zh-CN
 * 应用静态骨架的可见文案按当前语言刷新（W-hrt-P15）：innerHTML 模板里的中文（面板标题、
 * 按钮文案、aria-label、placeholder 等）不是可重渲函数的产物，切换语言后由本函数逐元素
 * 更新。动态文案（菜单/工具栏/Tab 条/状态栏/面板）由各自的重渲函数在 rebuildShellChrome
 * 中统一调用。
 * @lang en
 * Refresh the static skeleton's visible copy by the current language (W-hrt-P15): Chinese text
 * inside the innerHTML template (panel titles, button copy, aria-labels, placeholders) is not
 * produced by re-renderable functions, so this function updates it element by element after a
 * language switch. Dynamic copy (menus/toolbar/tab strip/status bar/panels) is refreshed by
 * their re-render functions, invoked together from rebuildShellChrome.
 */
/**
 * @lang zh-CN
 * 把当前主题应用到 DOM（W-hrt-P16）：写入 12 个基础 token（`--t-*`）到根元素、设置
 * `data-theme` 属性（驱动 CSS 里的特殊覆盖），并更新**编辑器覆盖样式表**（HugeRTE 皮肤
 * 无 CSS 变量，故用同一套 token 生成覆盖文本注入 `<style>`；主题切换时只更新内容——
 * 编辑器实例不重建，切换即时生效）。
 * @lang en
 * Apply the current theme to the DOM (W-hrt-P16): writes the 12 base tokens (`--t-*`) onto the
 * root element, sets the `data-theme` attribute (driving special CSS overrides), and updates the
 * **editor override stylesheet** (the HugeRTE skin has no CSS variables, so the same tokens
 * generate override text injected into a `<style>`; on switch only the text updates — the editor
 * instance is never rebuilt, so switching is instant).
 */
function applyThemeToDom(theme: ThemeDef): void {
  // 中文：JS 直接设置根元素的 12 个基础 token 为内联样式——保证壳全部元素拿到主题色
  //       （实测教训：只设 data-theme 属性依赖 CSS 选择器优先级在部分场景不生效——
  //       2026-11-19 维护者反馈"壳没有变"）。
  // English: Set the 12 base tokens as inline styles on the root element — this guarantees the
  //       shell picks up the theme colours (measured lesson: relying on data-theme CSS selectors
  //       alone failed in practice — 2026-11-19 maintainer feedback "shell didn't change").
  const root = document.documentElement;
  root.dataset.theme = theme.id;
  // 中文：color-scheme 跟随主题明暗——原生控件（select 弹层、滚动条、复选框）按 UA 暗色/亮色
  //       方案渲染，避免暗色主题下原生弹层出现黑字白选中项（2026-11-19 维护者反馈）。
  // English: color-scheme follows the theme's lightness — native controls (select popups,
  //       scrollbars, checkboxes) render with the UA dark/light scheme, avoiding black-on-dark
  //       text and white selected rows in native popups under dark themes (2026-11-19 feedback).
  root.style.setProperty("color-scheme", theme.dark ? "dark" : "light");
  // 中文：资源树派生色使用同一明暗判断，兼容尚不支持 light-dark() 的 WebView。
  // English: Feed the same theme kind to explorer colors on WebViews without light-dark().
  root.classList.toggle("theme-dark", theme.dark);
  const tokens = theme.tokens;
  root.style.setProperty("--t-bg", tokens.bg);
  root.style.setProperty("--t-bg2", tokens.bg2);
  root.style.setProperty("--t-bg3", tokens.bg3);
  root.style.setProperty("--t-fg", tokens.fg);
  root.style.setProperty("--t-fg2", tokens.fg2);
  root.style.setProperty("--t-fg3", tokens.fg3);
  root.style.setProperty("--t-accent", tokens.accent);
  root.style.setProperty("--t-accent-fg", tokens.bg2);
  root.style.setProperty("--t-sel", tokens.sel);
  root.style.setProperty("--t-bd", tokens.bd);
  root.style.setProperty("--t-bd2", tokens.bd2);
  root.style.setProperty("--t-banner", tokens.banner);
  root.style.setProperty("--t-banner-fg", tokens.bannerFg);
  // 中文：暗色主题的补充覆盖（--c-danger / --c-draft-bg / --c-mark-bg 需在暗底下取不同色值）。
  // English: Dark-theme-specific overrides for danger/draft/mark colours (these need different
  //       values on a dark background).
  if (theme.dark) {
    root.style.setProperty("--c-danger", "#e05c74");
    root.style.setProperty("--c-danger-strong", "#c24558");
    root.style.setProperty("--c-success", "#3fb377");
    root.style.setProperty("--c-draft-bg", `color-mix(in srgb, #fff8e6 8%, ${tokens.bg})`);
    root.style.setProperty("--c-draft-border", `color-mix(in srgb, #e5c46a 45%, ${tokens.bg})`);
    root.style.setProperty("--c-mark-bg", `color-mix(in srgb, #ffe9a8 28%, ${tokens.bg})`);
  } else {
    root.style.removeProperty("--c-danger");
    root.style.removeProperty("--c-danger-strong");
    root.style.removeProperty("--c-success");
    root.style.removeProperty("--c-draft-bg");
    root.style.removeProperty("--c-draft-border");
    root.style.removeProperty("--c-mark-bg");
  }
  // 中文：更新编辑器工具栏/菜单覆盖样式（同一套 token 生成覆盖 CSS）。
  //       **只覆盖工具栏/菜单/边框**——iframe 内的文档正文样式不改（文档有自己的样式）。
  // English: Update the editor toolbar/menu override stylesheet (generated from the same tokens).
  //       **Only toolbar/menus/borders are overridden** — the iframe document's own styles are
  //       never touched (documents carry their own styles).
  const override = document.getElementById("editor-theme-override") ?? document.createElement("style");
  override.id = "editor-theme-override";
  override.textContent = editorThemeCss(theme.tokens);
  if (!override.isConnected) document.head.appendChild(override);
}


/**
 * @lang zh-CN
 * 按当前界面语言取主题的显示名（W-hrt-P15 × W-hrt-P16 交叉修正）：`ThemeDef` 同时携带
 * `label`（中文）与 `labelEn`（英文），主题下拉必须随语言切换取对应一侧——此前直接用
 * `theme.label`，导致英文界面下仍显示「Solarized 浅色」等中文名（2026-11-19 维护者反馈）。
 * @lang en
 * Pick a theme's display name by the current interface language (cross-fix between W-hrt-P15 and
 * W-hrt-P16): `ThemeDef` carries both `label` (Chinese) and `labelEn` (English), so the theme
 * dropdown must select the matching side when the language changes — it previously used
 * `theme.label` unconditionally, leaving Chinese names such as "Solarized 浅色" in the English
 * interface (2026-11-19 maintainer feedback).
 */
function getThemeLabel(theme: ThemeDef): string {
  return getLanguage() === "en" ? theme.labelEn : theme.label;
}

/** @lang zh-CN 当前生效主题（解析 `system` 档位后的具体主题）。 / @lang en The currently effective theme (after resolving the `system` setting). */
function currentTheme(): ThemeDef {
  return resolveTheme(getThemeSetting());
}

/** @lang zh-CN 应用当前主题档位并登记系统主题变化监听（跟随系统档位实时跟随）。 / @lang en Apply the current theme setting and register a system-theme change listener (the system setting follows live). */
function applyThemeSetting(): void {
  const theme = currentTheme();
  applyThemeToDom(theme);
  const media = matchMedia("(prefers-color-scheme: dark)");
  media.addEventListener("change", () => {
    if (getThemeSetting() !== "system") return;
    applyThemeToDom(resolveTheme("system"));
  });
}

function applyShellLanguage(): void {
  // 中文：源码栏标题与同步滚动文案。
  const sourceTitle = document.querySelector(".source-pane__title");
  if (sourceTitle) sourceTitle.textContent = t("源代码");
  const syncText = document.getElementById("source-sync-text");
  if (syncText) syncText.textContent = t("同步滚动");
  // 中文：草稿提示条按钮。
  const restoreButton = document.getElementById("draft-restore");
  if (restoreButton) restoreButton.textContent = t("恢复为 Tab");
  const discardButton = document.getElementById("draft-discard");
  if (discardButton) discardButton.textContent = t("全部丢弃");
  // 中文：拖放提示。
  const drop = document.getElementById("drop-indicator");
  if (drop) drop.textContent = t("释放以打开文档");
  /** @lang zh-CN 确认卡共享的取消文案，标题与确认文案随操作设置。 / @lang en Localize Cancel, shared by all confirmation flows. Each action supplies the other copy. */
  confirmCancelButton.textContent = t("取消");
  // 中文：状态栏初始文案（动态值随运行事件覆盖）。
  const save = document.getElementById("status-save");
  if (save) save.textContent = t("已保存");
  // 中文：工具栏右端的静态初始状态（骨架模板写死"准备就绪"，此前漏翻——2026-11-19 维护者反馈）。
  //       注意只在初始状态时覆盖：若已有运行期消息（如"已修改，尚未保存"）则保持不动。
  // English: The toolbar's static initial status (the shell template hardcodes "准备就绪"; previously
  //       untranslated — 2026-11-19 maintainer feedback). Only overwritten while still in the initial
  //       state: a runtime message (e.g. "modified, unsaved") is left untouched.
  const documentStatusElement = document.getElementById("document-status");
  if (documentStatusElement) {
    const current = documentStatusElement.textContent?.trim() ?? "";
    if (current === "" || current === "准备就绪" || current === "Ready") {
      documentStatusElement.textContent = t("准备就绪");
    }
  }  const count = document.getElementById("status-count");
  if (count) count.textContent = t("字符 0 · 词 0");
  const cursor = document.getElementById("status-cursor");
  if (cursor) cursor.textContent = t("行 1 · 列 1");
  // 中文：状态栏与草稿提示条的 aria（标记里的静态文案）。
  const statusbarElement = document.getElementById("statusbar");
  if (statusbarElement) statusbarElement.setAttribute("aria-label", t("状态栏"));
  const draftRegion = document.getElementById("draft-banner");
  if (draftRegion) draftRegion.setAttribute("aria-label", t("未保存草稿"));
  // 中文：设置齿轮标题。
  settingsButton.title = t("设置");
  settingsButton.setAttribute("aria-label", t("设置"));
  // 中文：结构化 aria-label（菜单/工具栏/Tab 条/侧栏/源码栏/编辑器）。
  menubarElement.setAttribute("aria-label", t("主菜单"));
  toolbarElement.setAttribute("aria-label", t("文档操作"));
  tabbar.setAttribute("aria-label", t("打开的文档"));
  explorerPanel.setAttribute("aria-label", t("文档侧栏"));
  explorerModes.setAttribute("aria-label", t("侧栏视图"));
  explorerOutline.setAttribute("aria-label", t("文档大纲"));
  const searchInput = document.getElementById("explorer-search-input") as HTMLInputElement | null;
  if (searchInput) {
    searchInput.placeholder = t("在所有打开的文档中查找…");
    searchInput.setAttribute("aria-label", t("在所有打开的文档中查找"));
  }
  const editorArea = document.getElementById("hugerte-editor");
  if (editorArea) editorArea.setAttribute("aria-label", t("HTML 文档编辑器"));
  const sourceArea = document.getElementById("source-editor");
  if (sourceArea) sourceArea.setAttribute("aria-label", t("HTML 源码编辑区"));
  // 中文：源码面板容器自身的 aria-label 此前漏翻（模板写死「源码视图」，字典里连键都没有）。
  // English: The source pane container's own aria-label was missed (the template hard-coded
  //          "源码视图" and the dictionary did not even carry the key).
  sourcePane.setAttribute("aria-label", t("源码视图"));
  // 中文：侧栏头部「资源管理」文字与它的 Tooltip（浏览范围说明），以及刷新按钮标题。
  // English: The sidebar head title, its tooltip (the browsing-scope note), and the refresh label.
  explorerHeadTitle.textContent = t("资源管理");
  explorerHeadTitle.title = t("浏览：可逐级导航（文档内容引用仍限于文档目录作用域）");
  const refreshTitle = explorerPanel.querySelector("#explorer-refresh") as HTMLElement | null;
  if (refreshTitle) refreshTitle.title = t("刷新目录树");
  // 中文：面包屑行的「向上」按钮标题。
  const upButton = document.getElementById("explorer-up");
  if (upButton) {
    upButton.title = t("向上（浏览上一级目录）");
    upButton.setAttribute("aria-label", t("向上"));
  }
  const breadcrumb = document.getElementById("explorer-breadcrumb");
  if (breadcrumb) breadcrumb.setAttribute("aria-label", t("目录路径"));
  // 中文：分隔条标题/aria（资源树与源码栏）。
  explorerResizer.setAttribute("aria-label", t("调整资源管理器宽度"));
  explorerResizer.title = t("拖动调整资源管理器宽度（聚焦后可用左右方向键微调）");
  sourceResizer.setAttribute("aria-label", t("调整源码栏宽度"));
  sourceResizer.title = t("拖动调整源码栏宽度（聚焦后可用左右方向键微调）");
}

/**
 * @lang zh-CN
 * 语言切换后的壳重建总入口：静态骨架文案 + 全部可重渲动态区域（菜单/工具栏/Tab 条/状态栏
 * /模式条/侧栏可见视图）。
 * @lang en
 * The rebuild entry after a language switch: static skeleton copy plus every re-renderable
 * dynamic area (menus/toolbar/tab strip/status bar/mode strip/visible sidebar views).
 */
function rebuildShellChrome(): void {
  applyShellLanguage();
  renderAppMenubar();
  renderAppToolbar();
  renderTabStrip();
  refreshDocumentHeader();
  plainText.localize();
  renderSidebarModeStrip();
  refreshOutlineIfVisible();
  refreshSearchIfVisible();
  // 中文：侧栏资源视图的**已渲染内容**也要重建——面包屑（「此电脑」「显示同级文件夹」）、根来源
  //       指示条（「文档目录」「设定工作目录…」）与树的展开/收起 caret 标题都由渲染时取词生成，
  //       不在 `applyShellLanguage` 的逐元素覆盖清单内；不重建就会整片停在中文字面量上
  //       （2026-11-28 维护者反馈）。树只在有浏览根时重渲，未设定时保持隐藏。
  // English: The files view's **rendered content** must be rebuilt too — the breadcrumb ("This PC",
  //       "Show sibling folders"), the root-source strip ("Document folder", "Set working folder…")
  //       and the tree's expand/collapse caret titles are produced by their renderers, so they are
  //       not covered by applyShellLanguage's element-by-element pass; without this rebuild they stay
  //       on the Chinese literals (maintainer feedback 2026-11-28). The tree re-renders only when a
  //       browsing root exists; otherwise it stays hidden.
  if (explorerRootPath !== "") {
    renderRootSource();
    renderBreadcrumb();
    void renderExplorerTree();
  }
}

function renderSidebarModeStrip(): void {
  explorerModes.textContent = "";
  for (const definition of SIDEBAR_MODE_DEFS) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "explorer__mode";
    button.dataset.mode = definition.mode;
    button.setAttribute("role", "tab");
    button.title = definition.label();
    button.setAttribute("aria-label", definition.label());
    button.setAttribute("aria-selected", String(definition.mode === sidebarMode));
    if (definition.mode === sidebarMode) button.classList.add("explorer__mode--active");
    button.appendChild(createIcon(definition.icon));
    const label = document.createElement("span");
    label.className = "explorer__mode-text";
    label.textContent = definition.label();
    button.appendChild(label);
    explorerModes.appendChild(button);
  }
}

/**
 * @lang zh-CN
 * 应用当前侧栏模式到 DOM：切换三个面板的 `hidden`、同步模式条选中态；`outline`/`search`
 * 模式在进入时各重渲染一次（保证内容与当前文档一致）。不写 localStorage（写入只发生在
 * setSidebarMode 的用户切换路径，启动恢复不覆写已存值）。
 * @lang en
 * Apply the current sidebar mode to the DOM: toggle the three panes' `hidden`, sync the strip's
 * selected states; the `outline`/`search` modes re-render once on entry (keeping their content
 * consistent with the current document). No localStorage write — persisting happens only in the
 * user-initiated setSidebarMode path, so startup restore never overwrites the stored value.
 */
function applySidebarMode(): void {
  explorerPaneFiles.hidden = sidebarMode !== "files";
  explorerPaneOutline.hidden = sidebarMode !== "outline";
  explorerPaneSearch.hidden = sidebarMode !== "search";
  for (const button of explorerModes.querySelectorAll<HTMLButtonElement>(".explorer__mode")) {
    const active = button.dataset.mode === sidebarMode;
    button.classList.toggle("explorer__mode--active", active);
    button.setAttribute("aria-selected", String(active));
  }
  if (sidebarMode === "outline") renderDocumentOutline();
  if (sidebarMode === "search") runSidebarSearch();
}

/**
 * @lang zh-CN
 * 用户切换侧栏模式（模式条点击）：持久化意愿后应用；重复点击同一模式为空操作（避免无谓
 * 重渲染打断搜索输入焦点）。
 * @lang en
 * Switch the sidebar mode by user action (mode-strip click): persist the choice, then apply;
 * re-clicking the active mode is a no-op (avoids pointless re-renders disturbing search input
 * focus).
 */
function setSidebarMode(mode: SidebarMode): void {
  if (mode === sidebarMode) return;
  sidebarMode = mode;
  localStorage.setItem(SIDEBAR_MODE_KEY, mode);
  applySidebarMode();
}

/** @lang zh-CN 大纲折叠集合：以**编辑器 body 内的活节点**为键（WeakSet）——输入时未改动的标题节点保持折叠状态，文档切换后旧节点被回收、状态自然失效。 / @lang en Outline collapse set keyed by the **live nodes in the editor body** (WeakSet) — untouched heading nodes keep their collapsed state while typing; after a document switch the old nodes are garbage-collected and their state expires naturally. */
const outlineCollapsedNodes = new WeakSet<Element>();

/** @lang zh-CN 大纲条目的中间形态：层级（1–6）、标题文本与对应的活节点（跳转用；编辑器未就绪时为 null，仅展示）。 / @lang en The intermediate outline entry: level (1–6), heading text and its live node (for jumping; null when the editor is not ready — display only). */
interface OutlineEntry { level: number; text: string; node: Element | null; }

/**
 * @lang zh-CN
 * 收集活动文档的标题大纲：优先取**编辑器 body 内的活节点**（`h1`–`h6`，文档序，跳转与折叠
 * 状态都以同一节点对象为锚）；编辑器未就绪时回退为解析 `state().content`（只展示、不可跳转）。
 * 空标题显示占位文案。依赖"Change/Input/Undo/Redo 后 state().content 与 body 同步"的既有事实。
 * @lang en
 * Collect the active document's heading outline: prefer the **live nodes in the editor body**
 * (`h1`–`h6` in document order — jumps and collapse state anchor to the same node objects);
 * when the editor is not ready, fall back to parsing `state().content` (display only, no jump).
 * Empty headings show placeholder text. Relies on the existing invariant that state().content
 * and the body stay in sync after Change/Input/Undo/Redo.
 */
function collectOutlineEntries(): OutlineEntry[] {
  if (editor) {
    return Array.from(editor.getBody().querySelectorAll("h1,h2,h3,h4,h5,h6"), (node) => ({
      level: Number(node.tagName.charAt(1)),
      text: (node.textContent ?? "").trim() || t("（空标题）"),
      node
    }));
  }
  // 中文：浏览器验证早期（编辑器尚未挂载）的兜底路径——解析静态内容，仅保证大纲可见。
  // English: Fallback for the early browser-verification phase (editor not mounted yet) — parse
  //          the static content so the outline is still visible.
  const parsed = new DOMParser().parseFromString(state().content, "text/html");
  return Array.from(parsed.querySelectorAll("h1,h2,h3,h4,h5,h6"), (node) => ({
    level: Number(node.tagName.charAt(1)),
    text: (node.textContent ?? "").trim() || t("（空标题）"),
    node: null
  }));
}

/**
 * @lang zh-CN
 * 渲染文档大纲（维护者 2026-11-16 定案：需要层级参考线与可折叠）：
 * - 每行按标题层级缩进（CSS 变量 `--outline-level` 驱动缩进与参考线）；
 * - 有下级标题的行渲染真实折叠按钮（`aria-expanded`），折叠状态存于 WeakSet；
 * - 单击行跳转编辑器内对应标题（caret 置于标题开头并滚动到视野）；
 * - 折叠父级时其所有后代行隐藏（按"最近的更小层级祖先"链推导）。
 * @lang en
 * Render the document outline (maintainer decision 2026-11-16: needs hierarchy guides and
 * collapsibility):
 * - rows indent by heading level (CSS variable `--outline-level` drives indent and guides);
 * - rows with deeper headings render a real collapse button (`aria-expanded`); collapsed state
 *   lives in the WeakSet;
 * - clicking a row jumps to that heading in the editor (caret at the heading start, scrolled
 *   into view);
 * - a collapsed parent hides all its descendant rows (derived along the "nearest smaller-level
 *   ancestor" chain).
 */
function renderDocumentOutline(): void {
  explorerOutline.textContent = "";
  const rich = activeUsesRichText();
  const entries = rich ? collectOutlineEntries() : [];
  if (entries.length === 0) {
    const empty = document.createElement("div");
    empty.className = "outline__empty";
    empty.textContent = rich ? t("文档没有标题（h1–h6），无法生成大纲") : t("当前格式暂不支持大纲。");
    explorerOutline.appendChild(empty);
    return;
  }
  // 中文：折叠可见性推导——每项的"最近更小层级前项"是其父级；父级隐藏或折叠则本项隐藏。
  //       标题数量级小（典型 < 100），O(n²) 回看足够且无额外数据结构。
  // English: Collapsed-visibility derivation — for each entry the nearest previous entry with a
  //          smaller level is its parent; a hidden or collapsed parent hides this entry. Heading
  //          counts are small (typically < 100), so the O(n²) look-back suffices without extra
  //          data structures.
  const hiddenFlags: boolean[] = new Array(entries.length).fill(false);
  for (let index = 1; index < entries.length; index += 1) {
    let parentIndex = -1;
    for (let lookback = index - 1; lookback >= 0; lookback -= 1) {
      if (entries[lookback].level < entries[index].level) { parentIndex = lookback; break; }
    }
    // 中文：父级节点取局部变量——TS 对可变索引的属性收窄不跨表达式，局部化后 WeakSet.has 才可类型安全。
    // English: Extract the parent node into a local — TS does not carry property narrowing across
    //          expressions on a mutable index; the local makes WeakSet.has type-safe.
    const parentNode = parentIndex >= 0 ? entries[parentIndex].node : null;
    hiddenFlags[index] = parentIndex >= 0 && (hiddenFlags[parentIndex] || (parentNode !== null && outlineCollapsedNodes.has(parentNode)));
  }
  entries.forEach((entry, index) => {
    if (hiddenFlags[index]) return;
    // 中文：有下级 = 紧随其后的条目层级更深（大纲的直接子级），据此渲染折叠按钮或占位。
    // English: Has children = the immediately following entry is deeper (a direct child in the
    //          outline), which decides between a collapse button and a spacer.
    const hasChildren = index + 1 < entries.length && entries[index + 1].level > entry.level;
    const collapsed = entry.node !== null && outlineCollapsedNodes.has(entry.node);
    const row = document.createElement("div");
    row.className = "outline__row";
    row.style.setProperty("--outline-level", String(entry.level));
    row.setAttribute("role", "treeitem");
    row.tabIndex = 0;
    if (hasChildren) {
      const caret = document.createElement("button");
      caret.type = "button";
      caret.className = "outline__caret";
      caret.textContent = collapsed ? "▸" : "▾";
      caret.title = collapsed ? t("展开此节") : t("折叠此节");
      caret.setAttribute("aria-expanded", String(!collapsed));
      caret.addEventListener("click", (event) => {
        event.stopPropagation();
        if (entry.node === null) return;
        if (outlineCollapsedNodes.has(entry.node)) outlineCollapsedNodes.delete(entry.node);
        else outlineCollapsedNodes.add(entry.node);
        renderDocumentOutline();
      });
      row.appendChild(caret);
    } else {
      const spacer = document.createElement("span");
      spacer.className = "outline__caret";
      row.appendChild(spacer);
    }
    const label = document.createElement("span");
    label.className = "outline__text";
    label.textContent = entry.text;
    label.title = entry.text;
    row.appendChild(label);
    const jump = (): void => { if (entry.node) jumpToHeading(entry.node); };
    row.addEventListener("click", jump);
    row.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); jump(); }
    });
    explorerOutline.appendChild(row);
  });
}

/**
 * @lang zh-CN
 * 跳转到编辑器内的标题节点：直接把 Range 设在标题元素内部起点（`(node, 0)`）——caret 落在
 * 标题**内部**，继续输入会写进标题（实测教训：`select(node)`/`select(node, false)` 的折叠点
 * 落在父级的标题之前，输入会插到标题外）。随后滚动该标题进入视野并聚焦编辑器。
 * @lang en
 * Jump to a heading node in the editor: place the Range directly at the heading element's
 * internal start (`(node, 0)`) so the caret sits **inside** the heading and typing continues
 * within it (measured lesson: the collapse points of `select(node)` / `select(node, false)` land
 * in the parent before the node, so typing would insert outside the heading). Then scroll the
 * heading into view and focus the editor.
 */
function jumpToHeading(node: Element): void {
  if (!editor) return;
  editor.focus();
  const ownerDocument = node.ownerDocument ?? document;
  const range = ownerDocument.createRange();
  range.setStart(node, 0);
  range.collapse(true);
  editor.selection.setRng(range);
  editor.selection.scrollIntoView();
}

/** @lang zh-CN 大纲模式可见时重渲染（编辑事件与文档切换的统一刷新入口；不可见时零开销）。 / @lang en Re-render when the outline mode is visible (the unified refresh entry for edit events and document switches; zero cost while hidden). */
function refreshOutlineIfVisible(): void {
  if (sidebarMode === "outline") renderDocumentOutline();
}

/** @lang zh-CN 搜索面板的单文件命中行上限（超出以"仅显示前 N 行命中"提示，避免长文档刷爆面板）。 / @lang en Per-file hit-row cap for the search panel (excess shows a "first N rows" notice so a long document cannot flood the panel). */
const SEARCH_MAX_HITS_PER_FILE = 20;

/**
 * @lang zh-CN
 * 渲染侧栏搜索结果（维护者 2026-11-16 定案：范围为**所有已打开 Tab**；全局搜索另列后期）。
 * 对每个 Tab 的 `document.content` 做纯扫描（`scanContentLineHits`，行号 = HTML 源码行，与
 * F1 源码视图同坐标系），按文件分组展示：组头为文件名 + 命中行数；命中行展示"行号 + 上下文
 * 片段（命中高亮）"。单击命中行：切换到该 Tab 并尝试把命中定位到编辑器正文（caret + 滚动）；
 * 命中不在正文文本（标签/属性）时仅切换并说明。活动 Tab 的 content 由编辑事件实时同步，
 * 后台 Tab 的 content 在切离时快照，二者均可直接扫描。
 * @lang en
 * Render the sidebar search results (maintainer decision 2026-11-16: scope = **all open tabs**;
 * a global search stays deferred). Each tab's `document.content` is scanned purely
 * (`scanContentLineHits`; line numbers = HTML source lines, the same coordinate system as the
 * F1 source view) and grouped by file: the group head shows the file name plus hit count, and
 * each hit row shows "line number + context snippet (match highlighted)". Clicking a hit row
 * switches to that tab and tries to reveal the match in the editor body (caret + scroll); when
 * the match lives in tags/attributes rather than body text, the tab switches with an
 * explanatory status. The active tab's content is synced live by edit events and background
 * tabs snapshot theirs on switch-away, so both are directly scannable.
 */
function runSidebarSearch(): void {
  explorerSearchResults.textContent = "";
  renderSearchScopes();
  const rich = activeUsesRichText();
  // 中文：磁盘范围的输入框恒可用（搜索不依赖活动文档格式）；标签页范围维持现状
  // ——非 HTML 活动文档时隐藏（跨 Tab 扫描只覆盖 HTML）。
  // English: The on-disk scope keeps the input always available (searching never depends on the
  //       active document's format); the tabs scope keeps the status quo — the input hides when the
  //       active document is not HTML (cross-tab scanning covers HTML only).
  explorerSearchInput.hidden = searchScope !== "workspace" && !rich;
  if (searchScope === "workspace") {
    explorerSearchInput.placeholder = t("在工作目录的全部文档中查找…");
  } else {
    explorerSearchInput.placeholder = t("在所有打开的文档中查找…");
  }
  const query = explorerSearchInput.value;
  // 中文：空查询显示引导文案（不显示"未找到"，避免误解为搜索无果）。
  // English: A blank query shows the guidance text (not "no results", which would imply a real
  //          search came up empty).
  if (query.trim().length === 0) {
    const hint = document.createElement("div");
    hint.className = "explorer__search-empty";
    hint.textContent = searchScope === "workspace"
      ? t("输入关键字，在工作目录的全部文档中查找")
      : rich ? t("输入关键字，在所有打开的 HTML 文档中查找") : t("当前格式暂不支持搜索。");
    explorerSearchResults.appendChild(hint);
    return;
  }
  if (searchScope === "workspace") {
    // 中文：磁盘范围走防抖异步——Rust 流式扫描 + 有界结果，前端不持有任何全文。
    // English: The on-disk scope runs debounced and async — Rust streams the scan and returns
    //          bounded results; the frontend never holds any raw text.
    scheduleGlobalSearch(query);
    return;
  }
  if (!rich) {
    const hint = document.createElement("div");
    hint.className = "explorer__search-empty";
    hint.textContent = t("当前格式暂不支持搜索。");
    explorerSearchResults.appendChild(hint);
    return;
  }
  let groupsWithHits = 0;
  tabs.forEach((tab, index) => {
    if (!usesRichTextEditor(editorFormat(tab.document.path))) return;
    const scan = scanContentLineHits(tab.document.content, query, SEARCH_MAX_HITS_PER_FILE);
    if (scan.hits.length === 0) return;
    groupsWithHits += 1;
    const group = document.createElement("div");
    group.className = "explorer__search-group";
    const head = document.createElement("div");
    head.className = "explorer__search-group-head";
    const name = document.createElement("span");
    name.className = "explorer__search-group-name";
    name.textContent = `${index === activeIndex ? "● " : ""}${getDocumentLabel(tab.document.path)}`;
    name.title = getDocumentLabel(tab.document.path);
    const count = document.createElement("span");
    count.className = "explorer__search-group-count";
    count.textContent = scan.truncated ? tf("{hits}+ 行", { hits: scan.hits.length }) : tf("{hits} 行", { hits: scan.hits.length });
    head.append(name, count);
    group.appendChild(head);
    for (const hit of scan.hits) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "explorer__search-hit";
      const lineBadge = document.createElement("span");
      lineBadge.className = "explorer__search-line";
      lineBadge.textContent = String(hit.line);
      const snippet = document.createElement("span");
      snippet.className = "explorer__search-snippet";
      // 中文：片段用 textContent/mark 三段拼装——不拼 HTML，杜绝把文档内容当标记注入。
      // English: The snippet assembles three text-bearing parts (textContent/mark) — no HTML
      //          concatenation, so document content can never be injected as markup.
      if (hit.before) snippet.appendChild(document.createTextNode(hit.before));
      const mark = document.createElement("mark");
      mark.textContent = hit.match;
      snippet.appendChild(mark);
      if (hit.after) snippet.appendChild(document.createTextNode(hit.after));
      row.append(lineBadge, snippet);
      row.addEventListener("click", () => {
        // 中文：跳转 = 切换 Tab + 正文定位；先切 Tab（异步换内容），再找正文文本命中。
        // English: Jump = switch tab + reveal in body; switch first (async content swap), then
        //          look for the match inside the body text.
        void switchToTab(index).then(() => {
          const revealed = revealFirstTextMatch(query);
          setStatus(revealed ? tf("已定位第 {line} 行命中（源码行号）", { line: hit.line }) : t("已切换文档；该命中位于标签或属性中，未定位正文"));
        });
      });
      group.appendChild(row);
    }
    if (scan.truncated) {
      const more = document.createElement("div");
      more.className = "explorer__search-more";
      more.textContent = tf("仅显示前 {max} 行命中", { max: SEARCH_MAX_HITS_PER_FILE });
      group.appendChild(more);
    }
    explorerSearchResults.appendChild(group);
  });
  if (groupsWithHits === 0) {
    const empty = document.createElement("div");
    empty.className = "explorer__search-empty";
    empty.textContent = t("未找到命中");
    explorerSearchResults.appendChild(empty);
  }
}

// ===== 搜索范围与磁盘检索（W-hrt-P18，ADR-0009） =====
//
// 中文：范围 = 「打开的标签页」（前端内存扫描，现状）与「工作目录」（Rust 流式扫描，新增）。
//       两种范围的结果同构（同一分组/行号/上下文形状），点击跳转各走对应编辑面。
// English: Scope = "open tabs" (the existing in-memory scan) and "working folder" (the new streamed
//       Rust scan). Both scopes yield isomorphic results (same group/line/context shape), and a click
//       jumps through the matching editing surface.

/** @lang zh-CN Rust `search_documents` 返回的分组形状（serde camelCase 对齐）。 / @lang en The group shape returned by Rust's `search_documents` (serde camelCase aligned). */
interface GlobalSearchGroup {
  /** @lang zh-CN 命中文件的绝对路径（供打开跳转）。 / @lang en The hit file's absolute path (for open-and-jump). */
  path: string;
  /** @lang zh-CN 相对扫描根的展示路径。 / @lang en Display path relative to the scan root. */
  relativePath: string;
  /** @lang zh-CN 命中行数（含被截断的部分）。 / @lang en The hit-line count (including truncated ones). */
  hitCount: number;
  /** @lang zh-CN 该文件命中超出单文件上限。 / @lang en Whether this file's hits exceeded its per-file cap. */
  truncated: boolean;
  /** @lang zh-CN 命中列表。 / @lang en The hit list. */
  hits: Array<{ line: number; before: string; match: string; after: string }>;
}

/** @lang zh-CN 整次扫描结果（计数供空态解释"为什么没搜到"）。 / @lang en The whole scan outcome (the counters explain "why nothing matched" in the empty state). */
interface SearchOutcome {
  groups: GlobalSearchGroup[];
  scannedFiles: number;
  skippedBinary: number;
  skippedSize: number;
  skippedEncoding: number;
  truncated: boolean;
}

/** @lang zh-CN 搜索范围持久化键（契约 §5 增量；值 = tabs / workspace）。 / @lang en Persistence key for the search scope (a contract §5 addition; values = tabs / workspace). */
const SEARCH_SCOPE_KEY = "hia-hugerte.search-scope";

/** @lang zh-CN 当前搜索范围（持久化；非法值回落 tabs——现状行为优先）。 / @lang en The current search scope (persisted; invalid values fall back to tabs — the status quo wins). */
let searchScope: "tabs" | "workspace" = (() => {
  const stored = localStorage.getItem(SEARCH_SCOPE_KEY);
  return stored === "workspace" ? "workspace" : "tabs";
})();

/** @lang zh-CN 在途磁盘搜索的序号——新查询使旧响应作废（防抖之外的竞态保险）。 / @lang en Sequence for in-flight disk searches — a new query invalidates older responses (a race guard beyond debouncing). */
let globalSearchSequence = 0;

/** @lang zh-CN 磁盘搜索防抖计时器。 / @lang en Debounce timer for the disk search. */
let globalSearchTimer: number | null = null;

/**
 * @lang zh-CN
 * 渲染范围分段控件（原型 §①：不加第四侧栏态）。每次搜索刷新时重建——文案随界面语言更新，
 * 且不触碰输入框（焦点不丢）。
 * @lang en
 * Render the scope segmented control (prototype §1: no fourth sidebar mode). Rebuilt on every search
 * refresh so the copy follows the interface language, without touching the input (focus is kept).
 */
function renderSearchScopes(): void {
  const host = requiredElement<HTMLElement>("#explorer-search-scopes");
  host.textContent = "";
  host.setAttribute("aria-label", t("搜索范围"));
  for (const scope of ["tabs", "workspace"] as const) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `explorer__search-scope${searchScope === scope ? " explorer__search-scope--active" : ""}`;
    button.setAttribute("role", "radio");
    button.setAttribute("aria-checked", String(searchScope === scope));
    button.textContent = scope === "tabs" ? t("打开的标签页") : t("工作目录");
    button.addEventListener("click", () => {
      if (searchScope === scope) return;
      searchScope = scope;
      localStorage.setItem(SEARCH_SCOPE_KEY, searchScope);
      // 中文：切换范围即以当前查询重跑——用户点「工作目录」的预期是立刻看到磁盘结果。
      // English: Switching the scope re-runs with the current query — clicking "working folder"
      //          means the user expects on-disk results right away.
      runSidebarSearch();
    });
    host.appendChild(button);
  }
}

/**
 * @lang zh-CN
 * 磁盘范围搜索：确定扫描根（工作目录优先，回退活动文档目录）、防抖 250ms 后调 Rust，
 * 序号比对保证只渲染最新一次的结果。
 * @lang en
 * On-disk search: resolve the scan root (working folder first, falling back to the active document's
 * directory), debounce 250 ms, then call Rust; sequence comparison ensures only the latest result
 * renders.
 */
function scheduleGlobalSearch(query: string): void {
  const sequence = ++globalSearchSequence;
  const activeBaseDir = state().baseDir;
  const root = workingDirectoryPath !== "" ? workingDirectoryPath : (activeBaseDir === null || activeBaseDir === "" ? "" : normalizeWindowsPath(activeBaseDir));
  if (root === "") {
    // 中文：两个来源都为空（无工作目录且无文档）——给去路而不是报错（ADR-0004 失效语义）。
    // English: Both sources empty (no working folder and no document) — offer a way out instead of an
    //          error (ADR-0004 invalidation semantics).
    const hint = document.createElement("div");
    hint.className = "explorer__search-empty";
    hint.textContent = t("尚未设定工作目录。在资源树头部「设定工作目录…」后，可搜索其中所有文档。");
    explorerSearchResults.appendChild(hint);
    return;
  }
  if (globalSearchTimer !== null) window.clearTimeout(globalSearchTimer);
  globalSearchTimer = window.setTimeout(() => {
    globalSearchTimer = null;
    const trimmed = query.trim();
    void invoke<SearchOutcome>("search_documents", { root, query: trimmed })
      .then((outcome) => {
        // 中文：序号过期（用户又改了查询）→ 丢弃，绝不覆盖新结果。
        // English: A stale sequence (the query changed again) → discard; never overwrite newer results.
        if (sequence !== globalSearchSequence) return;
        renderGlobalSearchOutcome(outcome, trimmed);
      })
      .catch((error) => {
        if (sequence !== globalSearchSequence) return;
        setStatus(formatError(error));
      });
  }, 250);
}

/**
 * @lang zh-CN
 * 渲染磁盘搜索结果：分组形状与跨 Tab 搜索一致（组头 = 相对路径 + 行数；未打开的文件带 📄），
 * 点击 = 打开该文件并按格式定位（md/txt 选中行；HTML 切并排源码视图定位）。
 * @lang en
 * Render on-disk results: the group shape matches cross-tab search (head = relative path + line
 * count; unopened files carry 📄), and a click opens the file and reveals per format (md/txt selects
 * the line; HTML switches to the side-by-side source view).
 */
function renderGlobalSearchOutcome(outcome: SearchOutcome, query: string): void {
  explorerSearchResults.textContent = "";
  if (outcome.groups.length === 0) {
    const hint = document.createElement("div");
    hint.className = "explorer__search-empty";
    // 中文：把跳过计数写进空态——用户能知道"为什么没搜到"（比如全是二进制）而不是只看到"无"。
    // English: Surface the skip counters in the empty state — the user learns "why nothing matched"
    //          (e.g. everything was binary) instead of a bare "none".
    const skips: string[] = [];
    if (outcome.skippedBinary > 0) skips.push(tf("{count} 个二进制", { count: outcome.skippedBinary }));
    if (outcome.skippedSize > 0) skips.push(tf("{count} 个超大", { count: outcome.skippedSize }));
    if (outcome.skippedEncoding > 0) skips.push(tf("{count} 个非 UTF-8", { count: outcome.skippedEncoding }));
    hint.textContent = skips.length > 0
      ? tf("未找到命中（已扫描 {scanned} 个文档；跳过 {skips}）", { scanned: outcome.scannedFiles, skips: skips.join(listSeparator()) })
      : t("未找到命中");
    explorerSearchResults.appendChild(hint);
    return;
  }
  let renderedLines = 0;
  for (const group of outcome.groups) {
    renderedLines += group.hitCount;    const opened = tabs.some((tab) => tab.document.path !== null && normalizeWindowsPath(tab.document.path) === normalizeWindowsPath(group.path));
    const element = document.createElement("div");
    element.className = "explorer__search-group";
    const head = document.createElement("div");
    head.className = "explorer__search-group-head";
    const name = document.createElement("span");
    name.className = "explorer__search-group-name";
    name.textContent = `${opened ? "● " : "📄 "}${group.relativePath}`;
    name.title = group.path;
    const count = document.createElement("span");
    count.className = "explorer__search-group-count";
    count.textContent = group.truncated ? tf("{hits}+ 行", { hits: group.hitCount }) : tf("{hits} 行", { hits: group.hitCount });
    head.append(name, count);
    element.appendChild(head);
    for (const hit of group.hits) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "explorer__search-hit";
      const lineBadge = document.createElement("span");
      lineBadge.className = "explorer__search-line";
      lineBadge.textContent = String(hit.line);
      const snippet = document.createElement("span");
      snippet.className = "explorer__search-snippet";
      // 中文：三段 textContent/mark 拼装——文档内容永不当标记注入（与跨 Tab 搜索同纪律）。
      // English: Three text-bearing parts (textContent/mark) — document content is never injected as
      //          markup (the same discipline as cross-tab search).
      if (hit.before) snippet.appendChild(document.createTextNode(hit.before));
      const mark = document.createElement("mark");
      mark.textContent = hit.match;
      snippet.appendChild(mark);
      if (hit.after) snippet.appendChild(document.createTextNode(hit.after));
      row.append(lineBadge, snippet);
      row.addEventListener("click", () => { void revealGlobalHit(group.path, hit.line, query); });
      element.appendChild(row);
    }
    if (group.truncated) {
      const more = document.createElement("div");
      more.className = "explorer__search-more";
      more.textContent = tf("仅显示前 {max} 行命中", { max: 50 });
      element.appendChild(more);
    }
    explorerSearchResults.appendChild(element);
  }
  if (outcome.truncated) {
    const notice = document.createElement("div");
    notice.className = "explorer__search-more";
    notice.textContent = t("结果已达上限，请换更具体的关键字");
    explorerSearchResults.appendChild(notice);
  }
}

/**
 * @lang zh-CN
 * 打开命中的文件并定位到行（跳转语义 = 原型 §③ 定案）：
 * - md/txt：纯文本面 `revealLine`——滚动到行并选中（行号即投影行号）；
 * - html：**方案甲**——自动切并排源码视图并在源码栏定位该行（行号即源码坐标）。
 * 打开失败（文件已被删）给状态提示而非静默。
 * @lang en
 * Open the hit file and reveal the line (jump semantics per prototype §3):
 * - md/txt: the plain-text `revealLine` — scroll and select (the line number is the projection's);
 * - html: **option A** — switch to the side-by-side source view and reveal the line in the source
 *   pane (the line number is a source coordinate).
 * A failed open (file deleted meanwhile) reports in the status line instead of failing silently.
 */
async function revealGlobalHit(path: string, line: number, query: string): Promise<void> {
  const format = getDocumentFormat(path) ?? "html";
  try {
    await openFromPath(path);
  } catch (error) {
    setStatus(formatError(error));
    return;
  }
  if (usesRichTextEditor(format)) {
    // 中文：方案甲——切并排源码视图（持久化，与设置面板同一入口），随后在源码栏定位行。
    // English: Option A — switch to the side-by-side source view (persisted, same entry as the
    //          settings panel), then reveal the line in the source pane.
    await setSourceViewMode("split");
    const lines = sourceTextarea.value.split("\n");
    const target = Math.max(1, Math.min(line, lines.length));
    let offset = 0;
    for (let index = 0; index < target - 1; index += 1) offset += lines[index].length + 1;
    sourceTextarea.focus();
    sourceTextarea.setSelectionRange(offset, offset + (lines[target - 1]?.length ?? 0));
    setStatus(tf("已打开并定位第 {line} 行（源码行号）", { line }));
    return;
  }
  plainText.revealLine(line);
  setStatus(tf("已定位第 {line} 行命中（源码行号）", { line }));
  void query;
}

/**
 * @lang zh-CN
 * 在编辑器正文中查找查询的首个文本命中并定位：遍历 body 的文本节点（大小写不敏感），
 * 命中后聚焦编辑器、用原生 Range 选中文本并滚动到视野。仅匹配**正文文本**——标签名/属性值
 * 中的命中定位不到（调用方据此给出说明性状态）。
 * @lang en
 * Find the first text hit of the query in the editor body and reveal it: walk the body's text
 * nodes (case-insensitive); on a hit, focus the editor, select the text with a native Range and
 * scroll it into view. Only **body text** matches — hits inside tag names/attribute values
 * cannot be revealed (the caller explains that in the status line).
 */
function revealFirstTextMatch(query: string): boolean {
  if (!editor) return false;
  const trimmed = query.trim();
  if (trimmed.length === 0) return false;
  const body = editor.getBody();
  const ownerDocument = body.ownerDocument ?? document;
  const walker = ownerDocument.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const lowerQuery = trimmed.toLowerCase();
  for (let current = walker.nextNode(); current !== null; current = walker.nextNode()) {
    const text = current.nodeValue ?? "";
    const at = text.toLowerCase().indexOf(lowerQuery);
    if (at < 0) continue;
    // 中文：先聚焦再设选区（聚焦可能重置选区），最后滚动——顺序保证定位稳定。
    // English: Focus first, then set the selection (focusing may reset it), scroll last — the
    //          order keeps the reveal stable.
    editor.focus();
    const range = ownerDocument.createRange();
    range.setStart(current, at);
    range.setEnd(current, at + trimmed.length);
    editor.selection.setRng(range);
    editor.selection.scrollIntoView();
    return true;
  }
  return false;
}

/** @lang zh-CN 搜索模式可见时重扫（编辑事件与文档切换的统一刷新入口；保留输入框内容与焦点）。 / @lang en Re-scan when the search mode is visible (the unified refresh entry for edit events and document switches; keeps the input's value and focus). */
function refreshSearchIfVisible(): void {
  if (sidebarMode === "search") runSidebarSearch();
}

/**
 * @lang zh-CN
 * 源码视图三形态（W-hrt-P14 F1，原型 v1 稿 4/稿 5 + 评审 #4/#5 定案）：`modal` = HugeRTE
 * code 插件的模态对话框（现状默认），`split` = 并排双栏（左可视化右源码、分隔条可拖、
 * 同步滚动为设置项默认开），`full` = 整区切换（源码占满编辑区，可视化窗格隐藏）。
 * 模式持久化到 localStorage（与侧栏模式同一机制）。
 * @lang en
 * Source view forms (W-hrt-P14 F1, prototype v1 drafts 4/5 + review decisions #4/#5): `modal` =
 * HugeRTE code plugin's modal dialog (the current default), `split` = side by side (visual left,
 * source right, draggable separator, sync scroll as a setting on by default), `full` = full-area
 * switch (source fills the editor region, visual pane hidden). The mode persists to localStorage
 * (same mechanism as the sidebar mode).
 */
type SourceViewMode = "modal" | "split" | "full";

/** @lang zh-CN 源码视图模式持久化键。 / @lang en Persistence key for the source view mode. */
const SOURCE_VIEW_KEY = "hia-hugerte.source-view";
/** @lang zh-CN 源码栏宽度持久化键。 / @lang en Persistence key for the source pane width. */
const SOURCE_WIDTH_KEY = "hia-hugerte.source-width";
/** @lang zh-CN 同步滚动设置持久化键（评审 #4：设置项，默认开）。 / @lang en Persistence key for the sync-scroll setting (review #4: a setting, on by default). */
const SOURCE_SYNC_SCROLL_KEY = "hia-hugerte.source-sync-scroll";

/** @lang zh-CN 源码栏宽度边界与默认值（px）：220 保证源码可读；再为可视化窗格保留至少 320px。 / @lang en Source pane width bounds and default (px): 220 keeps the source readable; at least 320px stays reserved for the visual pane. */
const SOURCE_MIN_WIDTH = 220;
const SOURCE_DEFAULT_WIDTH = 340;

/** @lang zh-CN 当前源码视图模式（持久化；非法值回落 modal）。 / @lang en The current source view mode (persisted; invalid values fall back to modal). */
let sourceViewMode: SourceViewMode = (() => {
  const stored = localStorage.getItem(SOURCE_VIEW_KEY);
  return stored === "split" || stored === "full" || stored === "modal" ? stored : "modal";
})();

/** @lang zh-CN 持久化的源码栏宽度（非法或缺失时回退默认 340）。 / @lang en The persisted source pane width (falls back to the 340 default when missing or invalid). */
const storedSourceWidth = Number(localStorage.getItem(SOURCE_WIDTH_KEY));
let sourceWidth = Number.isFinite(storedSourceWidth) && storedSourceWidth >= SOURCE_MIN_WIDTH ? storedSourceWidth : SOURCE_DEFAULT_WIDTH;

/** @lang zh-CN 同步滚动设置（默认开；checkbox 即时改写并持久化）。 / @lang en The sync-scroll setting (on by default; the checkbox flips and persists it immediately). */
let sourceSyncScrollEnabled = localStorage.getItem(SOURCE_SYNC_SCROLL_KEY) !== "0";

/** @lang zh-CN 源码栏拖拽会话状态（与侧栏分隔条同一 pointer-capture 模式）。 / @lang en In-drag session state for the source separator (same pointer-capture pattern as the explorer's). */
let sourceResizeDrag: { pointerId: number; startX: number; startWidth: number } | null = null;

/** @lang zh-CN 把源码栏宽度夹进合法区间：固定 [220, 工作台−320]，窗口极窄时下限优先。 / @lang en Clamp the source pane width into its legal range: fixed [220, workbench−320]; the floor wins on very narrow windows. */
function clampSourceWidth(width: number): number {
  const dynamicMax = Math.max(SOURCE_MIN_WIDTH, workbench.clientWidth - 320);
  return Math.min(dynamicMax, Math.max(SOURCE_MIN_WIDTH, Math.round(width)));
}

/**
 * @lang zh-CN
 * 把当前源码视图模式应用到 DOM：`data-source-view` 驱动 CSS（full 隐藏编辑窗格）、面板/分隔条
 * 显隐、宽度 flex（split 固定值 / full 吃满）、同步滚动开关仅 split 有意义故随之显隐；分隔条
 * ARIA 值域同步。
 * @lang en
 * Apply the current source view mode to the DOM: `data-source-view` drives the CSS (full hides the
 * editor pane), pane/separator visibility, the width flex (fixed for split / filling for full), and
 * the sync-scroll toggle (only meaningful in split, so it hides elsewhere); separator ARIA values
 * stay in sync.
 */
function applySourceViewLayout(): void {
  const mode = activeUsesRichText() ? sourceViewMode : "modal";
  workbench.dataset.sourceView = mode;
  sourcePane.hidden = mode === "modal";
  sourceResizer.hidden = mode !== "split";
  sourcePane.style.flex = mode === "full" ? "1 1 auto" : `0 0 ${sourceWidth}px`;
  sourceSyncLabel.hidden = mode !== "split";
  sourceResizer.setAttribute("aria-valuemin", String(SOURCE_MIN_WIDTH));
  sourceResizer.setAttribute("aria-valuemax", String(Math.max(SOURCE_MIN_WIDTH, workbench.clientWidth - 320)));
  sourceResizer.setAttribute("aria-valuenow", String(sourceWidth));
}

/** @lang zh-CN 源码回写的异步序号：仅最新一次 apply 允许落到编辑器（防快速输入时旧异步覆盖新内容）。 / @lang en Sequence for source apply-backs: only the latest apply may land in the editor (prevents a slower older async from overwriting newer text). */
let sourceApplySequence = 0;

/** @lang zh-CN 防抖计时器与在途回写 Promise（flush 用其等待在途回写完成）。 / @lang en Debounce timer and the in-flight apply promise (flush awaits it). */
let sourceApplyTimer: number | null = null;
let sourceApplyInFlight: Promise<void> | null = null;

/**
 * @lang zh-CN
 * 把源码框文本回写到编辑器（防抖的落点）：先把内容与脏标记写入活动 Tab 快照，再经
 * `rewriteRelativeAssetsInHtml` 生成可显示内容注入编辑器（资源引用还原为 data URI 供 WebView
 * 显示），随后手工恢复 dirty（applyDocumentToEditor 的 setDirty(false) 会清掉）并刷新头部。
 * 已知取舍：`undoManager.clear()` 使回写后编辑器 undo 栈清空（与切 Tab 同款）。
 * @lang en
 * Write the source textarea's text back into the editor (the debounce target): first record the
 * content and dirty flag into the active tab's snapshot, then build displayable content via
 * `rewriteRelativeAssetsInHtml` (asset refs re-inlined as data URIs for the WebView) and inject it,
 * then manually restore dirty (applyDocumentToEditor's setDirty(false) clears it) and refresh the
 * header. Recorded trade-off: `undoManager.clear()` empties the editor's undo stack after a
 * write-back (same as tab switching).
 */
function applySourceTextToEditor(): Promise<void> {
  if (!editor || !activeUsesRichText() || sourceViewMode === "modal") return Promise.resolve();
  const text = sourceTextarea.value;
  const sequence = ++sourceApplySequence;
  isReplacingContent = true;
  // 中文：源码视图允许编辑 head/doctype——回写前对整页文本重新拆分，刷新前缀/后缀缓存
  //       （保持「前缀+body+后缀 === content」不变量，ADR-0006）。
  // English: The source view may edit head/doctype — re-split the full-page text on apply-back to
  //       refresh the prefix/suffix caches (keeping the "prefix + body + suffix === content"
  //       invariant, ADR-0006).
  const parts = splitDocumentParts(text);
  replaceActiveDocument({ ...state(), content: text, documentPrefix: parts.prefix, documentSuffix: parts.suffix, dirty: true });
  const run = async (): Promise<void> => {
    try {
      const displayContent = await rewriteRelativeAssetsInHtml(parts.body, state().baseDir);
      // 中文：回写期间用户可能继续输入（新序号已开）——旧异步到此作废，避免整段覆盖新文本。
      // English: The user may keep typing during the write-back (a newer sequence exists) — the
      //          older async aborts here so it cannot overwrite the newer text wholesale.
      if (sequence !== sourceApplySequence || !editor) return;
      editor.setContent(displayContent);
      editor.undoManager.clear();
      editor.setDirty(false);
      replaceActiveDocument({ ...state(), dirty: true });
      refreshDocumentHeader();
      refreshOutlineIfVisible();
      refreshSearchIfVisible();
    } finally {
      // 中文：仅最新一次回写负责复位 isReplacingContent（被更新的回写接手时不复位，防漏保护窗口）。
      // English: Only the latest apply resets isReplacingContent (a superseded apply leaves it set
      //          for its successor, keeping the guard window intact).
      if (sequence === sourceApplySequence) {
        sourceApplyInFlight = null;
        isReplacingContent = false;
      }
    }
  };
  sourceApplyInFlight = run();
  return sourceApplyInFlight;
}

/** @lang zh-CN 源码输入的 300ms 防抖：连续键入只在停顿后回写一次（大文档整段 setContent 的开销可控）。 / @lang en A 300ms debounce for source typing: continuous keystrokes write back once after the pause (keeps whole-text setContent cost bounded on large documents). */
function scheduleSourceApply(): void {
  if (sourceApplyTimer !== null) window.clearTimeout(sourceApplyTimer);
  sourceApplyTimer = window.setTimeout(() => {
    sourceApplyTimer = null;
    void applySourceTextToEditor();
  }, 300);
}

/**
 * @lang zh-CN
 * 立即落盘源码编辑（保存/切 Tab/关 Tab/打开/退出源码视图前的统一闸口）：有待执行防抖则取消并
 * 立即回写；有在途回写则等它完成——保证后续 `readEditorContent()` 读到源码框的最新文本。
 * @lang en
 * Flush pending source edits (the single gate before save/tab-switch/tab-close/open/leaving the
 * source view): cancel and run a pending debounce immediately, and await any in-flight apply —
 * so the following `readEditorContent()` observes the textarea's latest text.
 */
async function flushSourceEdits(): Promise<void> {
  if (sourceApplyTimer !== null) {
    window.clearTimeout(sourceApplyTimer);
    sourceApplyTimer = null;
    await applySourceTextToEditor();
    return;
  }
  if (sourceApplyInFlight) await sourceApplyInFlight;
}

/**
 * @lang zh-CN
 * 编辑器 → 源码框镜像（可视化窗格编辑时保持源码框同步）：`force` 用于文档整体换入
 * （切 Tab/新建/打开——必须刷新，即使源码框仍聚焦，否则旧文档文本会被下一次回写误写进新文档）；
 * 常规编辑镜像跳过聚焦中的源码框（防 caret 冲突），并保留滚动位置。
 * @lang en
 * Editor → source-textarea mirror (keeps the source in sync while editing the visual pane): `force`
 * serves wholesale document swaps (tab switch/new/open — must refresh even when the textarea is
 * focused, otherwise the previous document's text would be written into the new one by the next
 * apply-back); ordinary mirrors skip a focused textarea (caret conflict) and preserve scroll.
 */
function refreshSourceTextFromEditor(force = false): void {
  if (sourceViewMode === "modal" || !editor || !activeUsesRichText()) return;
  if (!force && document.activeElement === sourceTextarea) return;
  const previousScrollTop = sourceTextarea.scrollTop;
  sourceTextarea.value = state().content;
  sourceTextarea.scrollTop = previousScrollTop;
}

/**
 * @lang zh-CN
 * 切换源码视图形态（「查看」菜单入口）：离开源码形态先 flush（模态下不读源码框）；进入
 * split/full 用 `readEditorContent()`（含资源引用还原）填充源码框并聚焦；模式持久化。
 * @lang en
 * Switch the source view form (View-menu entries): leaving a source form flushes first (the modal
 * form never reads the textarea); entering split/full fills the textarea via `readEditorContent()`
 * (asset refs restored) and focuses it; the mode persists.
 */
async function setSourceViewMode(mode: SourceViewMode): Promise<void> {
  if (mode === sourceViewMode || !activeUsesRichText()) return;
  if (sourceViewMode !== "modal") await flushSourceEdits();
  sourceViewMode = mode;
  localStorage.setItem(SOURCE_VIEW_KEY, mode);
  applySourceViewLayout();
  if (mode !== "modal") {
    sourceTextarea.value = readEditorContent();
    sourceTextarea.focus();
  }
}

/** @lang zh-CN 启动/恢复时按当前形态填充源码框（W-hrt-P14 缺陷修复 2026-11-17）：`applySourceViewLayout` 只切布局不写内容，上次停在 split/full 时重启会让源码栏空白。 / @lang en Fill the source textarea for the current form at startup/restore (W-hrt-P14 defect fix 2026-11-17): `applySourceViewLayout` only switches layout and writes no content, so restarting while split/full was active left the source pane blank. */
function primeSourceTextarea(): void {
  if (sourceViewMode === "modal" || !editor) return;
  sourceTextarea.value = readEditorContent();
}

/** @lang zh-CN 同步滚动的互斥锁：程序化滚动触发的事件在下一帧前被忽略，防两向映射互相追问。 / @lang en The sync-scroll mutex: programmatic scrolls ignore resulting events until the next frame, so the two mappings cannot feed back into each other. */
let sourceScrollSyncLock = false;

/** @lang zh-CN 把编辑器滚动位置按比例映射到源码框（split 且开关打开时）。 / @lang en Map the editor's scroll position onto the source textarea proportionally (in split with the toggle on). */
function syncScrollFromEditorToSource(): void {
  if (!sourceSyncScrollEnabled || sourceViewMode !== "split" || sourceScrollSyncLock || !activeUsesRichText()) return;
  const editorScrollElement = editor?.getDoc()?.scrollingElement ?? null;
  if (!editorScrollElement) return;
  const maxEditor = editorScrollElement.scrollHeight - editorScrollElement.clientHeight;
  const maxSource = sourceTextarea.scrollHeight - sourceTextarea.clientHeight;
  if (maxEditor <= 0 || maxSource <= 0) return;
  sourceScrollSyncLock = true;
  sourceTextarea.scrollTop = (editorScrollElement.scrollTop / maxEditor) * maxSource;
  // 中文：用短计时器释放互斥锁而非 rAF——滚动事件在渲染步派发（先于计时器），真实浏览器同样
  //       安全；rAF 在部分嵌入式环境会被节流导致锁死（2026-11-17 探针实测）。
  // English: Release the mutex with a short timer instead of rAF — scroll events dispatch in the
  //       rendering step (before timers), so this stays safe in real browsers; rAF gets throttled
  //       in some embedded environments and would deadlock the lock (measured in the 2026-11-17
  //       probe).
  window.setTimeout(() => { sourceScrollSyncLock = false; }, 30);
}

/** @lang zh-CN 把源码框滚动位置按比例映射回编辑器（split 且开关打开时）。 / @lang en Map the source textarea's scroll position back onto the editor proportionally (in split with the toggle on). */
function syncScrollFromSourceToEditor(): void {
  if (!sourceSyncScrollEnabled || sourceViewMode !== "split" || sourceScrollSyncLock) return;
  const editorScrollElement = editor?.getDoc()?.scrollingElement ?? null;
  if (!editorScrollElement) return;
  const maxEditor = editorScrollElement.scrollHeight - editorScrollElement.clientHeight;
  const maxSource = sourceTextarea.scrollHeight - sourceTextarea.clientHeight;
  if (maxEditor <= 0 || maxSource <= 0) return;
  sourceScrollSyncLock = true;
  editorScrollElement.scrollTop = (sourceTextarea.scrollTop / maxSource) * maxEditor;
  // 中文：同上——计时器释放互斥锁，兼容 rAF 被节流的环境。
  // English: Same as above — release the mutex with a timer, tolerating environments where rAF is
  //       throttled.
  window.setTimeout(() => { sourceScrollSyncLock = false; }, 30);
}

// ===== 会话恢复（W-hrt-P14 F5，稿 1 / 定案①②）与自动保存草稿（F7，稿 4 / 定案⑤⑥⑦） =====

/** @lang zh-CN 「会话恢复」设置开关（默认开）。关闭即不写不读，并清除已有存档。 / @lang en The "session restore" setting (on by default). Turning it off stops writes and reads and clears the existing archive. */
const SESSION_RESTORE_KEY = "hia-hugerte.session-restore";
let sessionRestoreEnabled = localStorage.getItem(SESSION_RESTORE_KEY) !== "0";

/** @lang zh-CN 「自动保存草稿」设置开关（默认开）。关闭即清空现有草稿。 / @lang en The "autosave drafts" setting (on by default). Turning it off clears existing drafts. */
const AUTOSAVE_KEY = "hia-hugerte.autosave";
let autosaveEnabled = localStorage.getItem(AUTOSAVE_KEY) !== "0";

/** @lang zh-CN 草稿防抖计时器（定案⑤：编辑防抖 1s 写盘）。 / @lang en Draft debounce timer (decision ⑤: 1s debounce on edits). */
const AUTOSAVE_DEBOUNCE_MS = 1000;
let autosaveTimer: number | null = null;

/** @lang zh-CN 以 Tab id 为键的草稿 id 映射（同一 Tab 的草稿跨保存持续复用，不重复占用配额）。 / @lang en Tab-id → draft-id mapping (one tab's draft keeps its id across writes, never consuming extra quota). */
const tabDraftIds = new Map<string, string>();

/** @lang zh-CN 启动时读到的未处理草稿（提示条数据源；恢复/丢弃后清空）。 / @lang en Drafts loaded at startup awaiting a decision (the banner's data source; cleared after restore/discard). */
let pendingDrafts: DraftRecord[] = [];

/**
 * @lang zh-CN
 * 写会话存档（F5）：把当前 Tab 组的有路径 Tab（含固定/别名）整份交给原生层原子写入。
 * 触发时机 = Tab 结构变化（打开/关闭/切换/固定/改名/另存为）——崩溃安全；关闭设置项时
 * 改为清除存档。失败静默（会话不是关键路径，与最近文件同策略）。
 * @lang en
 * Write the session archive (F5): hand every path-bearing tab (with pinned/alias) to the native
 * layer for an atomic write. Triggered by tab-structure changes (open/close/switch/pin/rename/
 * save-as) — crash-safe; with the setting off, the archive is cleared instead. Failures stay
 * silent (the session is not a critical path, the same policy as recent files).
 */
function persistSession(): void {
  // 中文：Tab 结构一变就同步"已打开集合"给原生侧——`persistSession` 正是这类变化的统一出口
  //       （打开/关闭/切换/固定/改名/另存为），挂在这里比在每个调用点重复更可靠。
  //       放在 `isTauriRuntimeCheck` 之前：浏览器验证模式下它是空操作（函数内部自守卫）。
  // English: Sync the "open set" to the native side whenever the tab structure changes —
  //       `persistSession` is the single outlet for exactly those changes (open/close/switch/pin/
  //       rename/save-as), so hooking here is more reliable than repeating it at each call site.
  //       Placed before `isTauriRuntimeCheck`: it is a no-op in browser verification mode (the
  //       function guards itself).
  syncOpenDocumentsToNative();
  if (!isTauriRuntimeCheck()) return;
  if (!sessionRestoreEnabled) {
    void invoke("session_clear").catch(() => undefined);
    return;
  }
  const record = buildSessionRecord(tabs, activeIndex);
  // 中文：存档路径去掉 `\\?\` 前缀再写盘——会话文件是用户可见的本地数据，保持常规形态；
  //       恢复时同样归一化（见 restoreSession）。
  // English: Strip the `\\?\` prefix before writing — the session file is user-visible local data
  //       and keeps the ordinary shape; restore normalizes as well (see restoreSession).
  const portableTabs = record.tabs.map((tab) => ({ ...tab, path: normalizeWindowsPath(tab.path) }));
  // 中文：空记录时原生层会删除存档（无文件 Tab 即无需恢复）。
  // English: With an empty record the native layer removes the archive (no file tabs → nothing to
  //          restore).
  void invoke("session_save", { tabs: portableTabs, activeIndex: record.activeIndex }).catch(() => undefined);
}

/**
 * @lang zh-CN
 * 恢复会话（F5，定案①：启动参数优先——调用方只在无启动参数时调用）：读存档 → 规整 →
 * 逐个按路径打开（失效文件跳过并计数）→ 恢复固定/别名 → 切到存档中的活动 Tab。
 * 返回是否有任何 Tab 被恢复（调用方据此决定是否继续草稿提示）。
 * @lang en
 * Restore the session (F5, decision ①: startup arguments win — the caller only invokes this when
 * none were supplied): load → normalize → open each path (missing files skip and count) → restore
 * pinned/alias → switch to the archived active tab. Returns whether any tab was restored (the
 * caller uses that to decide about the draft banner).
 */
async function restoreSession(): Promise<boolean> {
  if (!sessionRestoreEnabled) return false;
  let raw: unknown = null;
  try { raw = await invoke<unknown>("session_load"); } catch { raw = null; }
  const record: SessionRecord | null = normalizeSessionRecord(raw);
  if (!record) return false;

  // 中文：先决定初始未命名 Tab 的去留，**再**逐个打开——顺序反了会让所有恢复下标错位一位
  //       （实测缺陷 2026-11-17：重启后活动 Tab 指到相邻文档、内容显示成另一篇）。
  //       未被触碰的初始 Tab 丢弃（避免多出一片空白 Tab）；用户已编辑过则保留（内容已在
  //       编辑事件里写回其 DocumentState，不会丢）。
  // English: Decide the initial untitled tab's fate **before** opening anything — the reverse
  //       order shifts every restored index by one (measured defect 2026-11-17: after a restart
  //       the active tab pointed at a neighbouring document and showed another file's content).
  //       An untouched seed tab is dropped (no stray blank tab); an edited one is kept (its content
  //       was already written back by edit events, so nothing is lost).
  const seedUntouched = tabs.length === 1 && !tabs[0].document.dirty && tabs[0].document.path === null;
  let nextTabs: TabState[] = seedUntouched ? [] : [...tabs];
  /** @lang zh-CN 成功恢复的 Tab id（按存档顺序；失效文件不入列——固定/别名与活动索引都据此定位，不再用下标推算）。 / @lang en Ids of successfully restored tabs (in archive order; missing files stay out — pinned/alias and the active index locate through these ids instead of index arithmetic). */
  const restoredTabIds: string[] = [];
  /** @lang zh-CN 与 record.tabs 逐项对齐的成功标记（交给纯函数定位活动序号）。 / @lang en Success flags aligned one-to-one with record.tabs (fed to the pure function that locates the active ordinal). */
  const restoredFlags: boolean[] = [];
  let skipped = 0;
  for (const entry of record.tabs) {
    try {
      // 中文：存档路径可能带 canonicalize 的 `\\?\` 前缀——交给 open_document_path 前归一化。
      // English: Archived paths may carry canonicalize's `\\?\` prefix — normalize before handing
      //       it to open_document_path.
      const payload = await invoke<DocumentPayload>("open_document_path", { path: normalizeWindowsPath(entry.path) });
      const appended = appendDocumentTab(nextTabs, documentFromPayload(payload));
      if (!appended) { skipped += 1; restoredFlags.push(false); continue; }
      nextTabs = appended;
      restoredFlags.push(true);
      // 中文：固定/别名**就地**回填到刚追加的这一片——不依赖下标映射，中途失效也不会串位。
      // English: Pinned/alias fill in **inline** on the tab just appended — no index mapping, so a
      //       mid-list failure cannot shift them onto a neighbouring tab.
      const tabId = nextTabs[nextTabs.length - 1].id;
      if (entry.pinned) nextTabs = setTabPinned(nextTabs, tabId, true);
      if (entry.alias) nextTabs = setTabAlias(nextTabs, tabId, entry.alias);
      restoredTabIds.push(tabId);
    } catch {
      // 中文：失效路径（已删除/无权限）逐个跳过——恢复不是关键路径，绝不阻断启动。
      // English: Missing paths (deleted/no permission) skip individually — restoring is not a
      //          critical path and must never block startup.
      skipped += 1;
      restoredFlags.push(false);
    }
  }
  if (restoredTabIds.length === 0) return false;

  // 中文：活动 Tab 由纯函数定位（`resolveRestoredActiveOrdinal`，与单测同源）——存档活动序号
  //       夹取到成功序列内，再按 id 反查最终下标；失效跳过与初始 Tab 去留都不影响结果。
  // English: The active tab is located by the pure function (`resolveRestoredActiveOrdinal`, the
  //       same code the unit tests exercise) — the archived active ordinal clamps inside the
  //       successful sequence, then the final index comes from an id lookup; neither skips nor the
  //       seed-tab decision can shift it.
  const activeOrdinal = resolveRestoredActiveOrdinal(restoredFlags, record.activeIndex);
  const targetId = activeOrdinal >= 0 ? restoredTabIds[activeOrdinal] : null;
  const targetIndex = nextTabs.findIndex((tab) => tab.id === targetId);
  tabs = nextTabs;
  activeIndex = targetIndex >= 0 ? targetIndex : 0;
  // 中文：直接换入目标内容——不走 switchToTab：其首步会用 `state()` 的前缀/后缀去快照编辑器
  //       里**启动模板**的正文，从而把模板内容写进恢复文档（实测缺陷）；启动阶段编辑器里没有
  //       需要保留的编辑，直接载入即可。
  // English: Load the target content directly instead of going through switchToTab — its first
  //       step would snapshot the **startup template** body out of the editor using the restored
  //       document's prefix/suffix, writing template content into the restored file (a measured
  //       defect). At startup the editor holds no edits worth preserving, so load straight away.
  await applyDocumentToEditor(state());
  refreshDocumentHeader();
  applyEditorFontSize();
  resetExplorerFor(state());
  await renderExplorerTree();
  setStatus(skipped > 0 ? tf("已恢复 {restored} 个文档；{skipped} 个已失效被跳过", { restored: restoredTabIds.length, skipped }) : tf("已恢复 {restored} 个文档", { restored: restoredTabIds.length }));
  return true;
}

/**
 * @lang zh-CN
 * 写活动 Tab 的草稿（F7）：未保存的文档才写（干净文档已有磁盘副本）；草稿 id 按 Tab 复用；
 * 首次写入时按现有草稿清单分配新 id。失败静默。
 * @lang en
 * Write the active tab's draft (F7): only unsaved documents write (clean documents already have a
 * disk copy); the draft id is reused per tab, and the first write allocates one via the existing
 * draft list. Failures stay silent.
 */
async function writeActiveDraft(): Promise<void> {
  if (!isTauriRuntimeCheck() || !autosaveEnabled) return;
  const tab = tabs[activeIndex];
  if (!tab || !tab.document.dirty) {
    // 中文：干净文档不必再保草稿——若此前存过则删除（避免恢复出已被保存的旧内容）。
    // English: A clean document needs no draft — delete any earlier one (so a restore never
    //          resurrects content that has since been saved).
    const staleId = tabDraftIds.get(tab?.id ?? "");
    if (staleId) {
      tabDraftIds.delete(tab!.id);
      void invoke("autosave_delete", { id: staleId }).catch(() => undefined);
    }
    return;
  }
  let draftId = tabDraftIds.get(tab.id);
  if (!draftId) {
    let existing: DraftRecord[] = [];
    try { existing = await invoke<DraftRecord[]>("autosave_list"); } catch { existing = []; }
    draftId = nextDraftId(existing);
    tabDraftIds.set(tab.id, draftId);
  }
  const origin = tab.document.path;
  void invoke("autosave_write", { id: draftId, origin, title: draftTitle(origin), content: tab.document.content }).catch(() => undefined);
}

/** @lang zh-CN 草稿写盘防抖（定案⑤）：编辑事件与 Tab 切离都走此入口，1s 内合并。 / @lang en Draft debounce (decision ⑤): edit events and tab switch-away share this entry, coalescing within 1s. */
function scheduleDraftWrite(): void {
  if (autosaveTimer !== null) window.clearTimeout(autosaveTimer);
  autosaveTimer = window.setTimeout(() => {
    autosaveTimer = null;
    void writeActiveDraft();
  }, AUTOSAVE_DEBOUNCE_MS);
}

/** @lang zh-CN 立即写草稿（Tab 切离/关闭/退出前；一并清除计时器）。 / @lang en Write the draft immediately (before tab switch-away/close/exit; clears the timer). */
async function flushDraftWrite(): Promise<void> {
  if (autosaveTimer !== null) {
    window.clearTimeout(autosaveTimer);
    autosaveTimer = null;
  }
  await writeActiveDraft();
}

/** @lang zh-CN 删除某 Tab 的草稿（保存成功/Tab 关闭时）。 / @lang en Delete a tab's draft (after a successful save / when the tab closes). */
function discardDraftForTab(tabId: string): void {
  const draftId = tabDraftIds.get(tabId);
  if (!draftId) return;
  tabDraftIds.delete(tabId);
  if (isTauriRuntimeCheck()) void invoke("autosave_delete", { id: draftId }).catch(() => undefined);
}

/**
 * @lang zh-CN
 * 渲染草稿提示条（F7 稿 4，定案⑥）：有未处理草稿才显示，文案说明份数与来源（有来源的文件名
 * / 未命中文档），并提供「恢复为 Tab」「全部丢弃」。「丢弃」经确认模态（不可逆）。
 * @lang en
 * Render the draft banner (F7 draft 4, decision ⑥): visible only with pending drafts; the copy
 * names the count and origins (file names / untitled documents) and offers "restore as tabs" and
 * "discard all". Discarding goes through the confirm modal (irreversible).
 */
function renderDraftBanner(): void {
  if (pendingDrafts.length === 0) {
    draftBanner.hidden = true;
    return;
  }
  const named = pendingDrafts.filter((draft) => draft.origin !== null).map((draft) => draftTitle(draft.origin));
  const untitledCount = pendingDrafts.length - named.length;
  const parts: string[] = [];
  if (named.length > 0) parts.push(named.slice(0, 3).join(listSeparator()) + (named.length > 3 ? t(" 等") : ""));
  if (untitledCount > 0) parts.push(tf("{untitled} 份未命名文档", { untitled: untitledCount }));
  draftBannerText.textContent = tf("检测到 {count} 份上次会话的未保存草稿（{list}）", { count: pendingDrafts.length, list: parts.join(listSeparator()) });
  draftBanner.hidden = false;
}

/**
 * @lang zh-CN
 * 恢复草稿为脏 Tab（F7 定案⑥）：有来源路径且该文件已作为 Tab 打开 → 用草稿内容覆盖该 Tab 并
 * 置脏；否则新开一个脏 Tab（来源路径的 Tab 不存在时也走这里，内容可靠且不丢）。恢复后清空
 * 清单并结束提示。**永不静默覆盖已打开文件的磁盘内容**——只在内存里标记未保存。
 * @lang en
 * Restore drafts as dirty tabs (F7 decision ⑥): when an origin file is already open as a tab, the
 * draft content overwrites that tab in memory and marks it dirty; otherwise a new dirty tab opens
 * (an origin whose tab is absent takes this path — content is reliable and never lost). The list
 * clears and the banner ends. **The on-disk file is never silently overwritten** — only the
 * in-memory tab becomes unsaved.
 */
async function restoreDrafts(): Promise<void> {
  const drafts = pendingDrafts;
  pendingDrafts = [];
  renderDraftBanner();
  for (const draft of drafts) {
    const content = draft.content ?? "";
    const origin = draft.origin;
    if (content.length === 0 && !origin) continue;
    const existingIndex = origin
      ? tabs.findIndex((tab) => tab.document.path !== null && normalizeWindowsPath(tab.document.path) === normalizeWindowsPath(origin))
      : -1;
    if (existingIndex >= 0) {
      // 中文：先切到该 Tab（switchToTab 会 flush 当前内容），再换内容并置脏。
      // English: Switch to that tab first (switchToTab flushes the current content), then swap in
      //          the draft and mark it dirty.
      await switchToTab(existingIndex);
      tabs = tabs.map((tab, index) => (index === existingIndex
        ? { ...tab, document: { ...documentFromContent(content, tab.document.path, tab.document.baseDir), dirty: true } }
        : tab));
      await applyDocumentToEditor(state());
      refreshDocumentHeader();
      continue;
    }
    // 中文：重开原文件以恢复本会话写授权及相对图基目录。文件消失时仍可另存草稿。
    // English: Reopen the origin to restore session write access and its image base. A missing origin can still be saved as a new file.
    let restored = documentFromContent(content, origin, null);
    if (origin && !usesRichTextEditor(editorFormat(origin))) {
      try {
        const payload = await invoke<DocumentPayload>("open_document_path", { path: normalizeWindowsPath(origin) });
        restored = documentFromPayload({ ...payload, content });
      } catch (error) {
        setStatus(tf("无法打开文件：{error}", { error: formatError(error) }));
      }
    }
    const appended = appendDocumentTab(tabs, { ...restored, dirty: true });
    if (!appended) { setStatus(tf("标签页已达上限（{max}），部分草稿未恢复。", { max: MAX_TABS })); break; }
    tabs = appended;
    await switchToTab(tabs.length - 1);
    // 中文：恢复出的 Tab 保留草稿 id——后续编辑继续写回同一草稿，不必重新分配。
    // English: The restored tab keeps the draft id so further edits write to the same draft
    //          instead of allocating a new one.
    tabDraftIds.set(tabs[tabs.length - 1].id, draft.id);
  }
  if (isTauriRuntimeCheck()) void invoke("autosave_clear").catch(() => undefined);
  setStatus(t("已恢复未保存草稿"));
}

/** @lang zh-CN 丢弃全部草稿（经确认模态，不可逆）。 / @lang en Discard every draft (through the confirm modal; irreversible). */
async function discardDrafts(): Promise<void> {
  if (!(await showConfirmModal(tf("将丢弃 {count} 份上次会话的未保存草稿，且无法撤销。确定丢弃？", { count: pendingDrafts.length })))) return;
  pendingDrafts = [];
  renderDraftBanner();
  if (isTauriRuntimeCheck()) void invoke("autosave_clear").catch(() => undefined);
  setStatus(t("已丢弃未保存草稿"));
}

/** @lang zh-CN 启动时加载待处理草稿并渲染提示条（F7 定案⑥）。 / @lang en Load pending drafts at startup and render the banner (F7 decision ⑥). */
async function loadPendingDrafts(): Promise<void> {
  if (!sessionRestoreEnabled && !autosaveEnabled) return;
  if (!isTauriRuntimeCheck()) return;
  try { pendingDrafts = await invoke<DraftRecord[]>("autosave_list"); } catch { pendingDrafts = []; }
  // 中文：已有同路径 Tab 时草稿仍提示（恢复会覆盖内存内容并置脏，磁盘不动）——保持显式。
  // English: Drafts always prompt even when the same path is already open (restoring overwrites
  //          the in-memory content and marks it dirty; the disk stays untouched) — keep it explicit.
  renderDraftBanner();
}

/**
 * @lang zh-CN
 * 启动参数多文件（ADR-0005 第 3 条）：全部开为 Tab（首个活动），解除初版"仅开第一个"限制；
 * 达上限时对剩余文件提示。
 * @lang en
 * Startup multi-file (ADR-0005 §3): every file opens as a tab (first active), lifting the
 * initial "first file only" limit; remaining files get a notice when the cap is hit.
 * 返回是否有启动参数文件被处理（W-hrt-P14 F5 定案①：启动参数优先于会话恢复）。
 * Returns whether any startup-argument file was handled (W-hrt-P14 F5 decision ①: startup
 * arguments win over session restore).
 */
async function openStartupDocuments(): Promise<boolean> {
  try {
    const documents = await invoke<DocumentPayload[]>("get_startup_documents");
    if (documents.length === 0) return false;
    if (editor) {
      const content = readEditorContent();
      replaceActiveDocument({ ...state(), content });
    }
    let nextTabs = tabs;
    let skipped = 0;
    for (const payload of documents) {
      const appended = appendDocumentTab(nextTabs, documentFromPayload(payload));
      if (!appended) { skipped += 1; continue; }
      nextTabs = appended;
      // 中文：启动参数打开同样计入历史（ADR-0004：「打开过」即记录；openPayload 之外的打开路径
      //       也必须落记录，否则启动文件的快捷重开缺失——回归冒烟发现的缺陷）。
      // English: Startup-arg opens count toward history too (ADR-0004: "opened" means recorded;
      //       open paths outside openPayload must record as well, otherwise quick reopen of
      //       startup files is missing — defect surfaced by the release smoke).
      if (!historyDisabled && payload.path) void invoke("recent_files_record", { path: payload.path }).catch(() => undefined);
    }
    // 中文：丢弃未被触碰的初始未命名 Tab（与 F5 会话恢复同规则，使用者旅程实测发现的既有
    //       瑕疵：启动后残留一片空白 Tab）——启动阶段它不可能已被编辑，防御性判断保留。
    // English: Drop the untouched initial untitled tab (the same rule as F5 session restore; a
    //       pre-existing quirk found by the user-journey test: a blank tab lingered after
    //       startup) — it cannot have been edited at startup; the defensive check stays.
    if (!tabs[0].document.dirty && tabs[0].document.path === null) {
      nextTabs = nextTabs.filter((_, index) => index !== 0);
    }
    tabs = nextTabs;
    activeIndex = 0;
    // 中文：直接载入第一个文件——switchToTab 在目标下标等于当前活动下标时会早退，编辑器
    //       仍显示启动模板（与 restoreSession 同款陷阱）。
    // English: Load the first file directly — switchToTab early-returns when the target equals the
    //       current active index, leaving the startup template on screen (the same trap as
    //       restoreSession).
    await applyDocumentToEditor(state());
    refreshDocumentHeader();
    applyEditorFontSize();
    refreshSourceTextFromEditor(true);
    resetExplorerFor(state());
    await renderExplorerTree();
    persistSession();
    setStatus(skipped > 0 ? tf("已打开 {opened} 个传入文件；{skipped} 个因标签页上限被跳过", { opened: documents.length - skipped, skipped }) : documents.length > 1 ? tf("已通过系统文件入口打开 {count} 个文件", { count: documents.length }) : t("已通过系统文件入口打开"));
    return true;
  } catch (error) { setStatus(tf("启动文件打开失败：{error}", { error: formatError(error) })); return false; }
}

// 中文：应用级菜单栏与工具栏（`W-hrt-P12` 定案方案二）——顶部结构为 Banner / 菜单栏 / 工具栏 / Tab 条。
//       齿轮图标作设置入口；文档操作全部由工具栏与「文件」菜单承担（Banner 内不再有按钮行）。
// English: Application menu bar and toolbar (`W-hrt-P12`, decided option B) — the top structure is
//       Banner / menu bar / toolbar / tab strip. The gear icon is the settings entry; all document
//       actions live in the toolbar and the File menu (no button row inside the Banner any more).
settingsButton.appendChild(createIcon("settings", 20));
settingsButton.addEventListener("click", () => void toggleSettingsPanel());
// 中文：启动时应用持久化的界面字号（只影响外壳）。编辑器正文字号在编辑器初始化后单独应用。
// English: Apply the persisted interface font scale at startup (shell only). The editor body size is
//          applied separately after the editor initialises.
applyUiFontScale(localStorage.getItem(UI_FONT_SCALE_KEY) ?? "1");
renderAppMenubar();
renderAppToolbar();
// 中文：侧栏三态（W-hrt-P14 F2）——渲染模式条、恢复持久化模式，并绑定切换与搜索输入事件。
// English: Sidebar three modes (W-hrt-P14 F2) — render the mode strip, restore the persisted
//       mode, and bind the switch and search-input events.
renderSidebarModeStrip();
applyShellLanguage();
applyThemeSetting();
applySidebarMode();
explorerModes.addEventListener("click", (event) => {
  // 中文：closest 取按钮（点击落在图标/文字子元素上也能命中）；dataset.mode 缺失时忽略。
  // English: closest() reaches the button even when the click lands on the icon/label child;
  //          a missing dataset.mode is ignored.
  const target = (event.target as HTMLElement).closest<HTMLElement>(".explorer__mode");
  if (target?.dataset.mode === "files" || target?.dataset.mode === "outline" || target?.dataset.mode === "search") {
    setSidebarMode(target.dataset.mode);
  }
});
// 中文：搜索输入即扫（scanContentLineHits 为线性纯扫描，20 个 Tab 内可接受；如后续大文档
//       造成卡顿再引入节流——记录为已知取舍）。
// English: Scan as the user types (scanContentLineHits is a linear pure scan, acceptable for up
//          to 20 tabs; add throttling later only if large documents stutter — a recorded
//          trade-off).
explorerSearchInput.addEventListener("input", () => refreshSearchIfVisible());
// 中文：源码视图（W-hrt-P14 F1）接线——同步滚动开关（即时持久化）、源码输入防抖回写、
//       源码框滚动反向映射、分隔条拖拽与键盘微调、启动恢复布局与宽度。
// English: Source view (W-hrt-P14 F1) wiring — the sync-scroll toggle (persisted immediately),
//       debounced apply-back on source input, reverse scroll mapping, separator drag and keyboard
//       nudges, and startup restore of layout and width.
sourceSyncCheckbox.checked = sourceSyncScrollEnabled;
sourceSyncCheckbox.addEventListener("change", () => {
  sourceSyncScrollEnabled = sourceSyncCheckbox.checked;
  localStorage.setItem(SOURCE_SYNC_SCROLL_KEY, sourceSyncScrollEnabled ? "1" : "0");
});
sourceTextarea.addEventListener("input", () => scheduleSourceApply());
sourceTextarea.addEventListener("scroll", syncScrollFromSourceToEditor);
// 中文：源码栏在右侧——拖分隔条向左（dx<0）才是加宽，方向与左侧的资源管理器分隔条相反；
//       键盘同理（←加宽、→收窄）。
// English: The source pane sits on the right — dragging the separator left (dx<0) widens it, the
//       opposite of the explorer's left-side separator; keyboard mirrors that (← widens, → narrows).
sourceResizer.addEventListener("pointerdown", (event) => {
  if (sourceResizer.hidden) return;
  sourceResizeDrag = { pointerId: event.pointerId, startX: event.clientX, startWidth: sourceWidth };
  sourceResizer.setPointerCapture(event.pointerId);
  document.body.classList.add("source-resizing");
});
sourceResizer.addEventListener("pointermove", (event) => {
  if (!sourceResizeDrag || event.pointerId !== sourceResizeDrag.pointerId) return;
  sourceWidth = clampSourceWidth(sourceResizeDrag.startWidth - (event.clientX - sourceResizeDrag.startX));
  applySourceViewLayout();
});
const endSourceResize = (event: PointerEvent): void => {
  if (!sourceResizeDrag || event.pointerId !== sourceResizeDrag.pointerId) return;
  sourceResizeDrag = null;
  document.body.classList.remove("source-resizing");
  localStorage.setItem(SOURCE_WIDTH_KEY, String(sourceWidth));
};
sourceResizer.addEventListener("pointerup", endSourceResize);
sourceResizer.addEventListener("pointercancel", endSourceResize);
sourceResizer.addEventListener("keydown", (event) => {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  event.preventDefault();
  sourceWidth = clampSourceWidth(sourceWidth + (event.key === "ArrowLeft" ? 16 : -16));
  applySourceViewLayout();
  localStorage.setItem(SOURCE_WIDTH_KEY, String(sourceWidth));
});
  sourceWidth = clampSourceWidth(sourceWidth);
  applySourceViewLayout();
// 中文：F5/F7 接线（W-hrt-P14）——启动流程见文件末的 initializeEditor 链；此处绑定提示条按钮
//       与「页面卸载前」的草稿兜底（WebView 关闭时最后一秒的编辑也不丢）。
// English: F5/F7 wiring (W-hrt-P14) — the startup chain lives at the file's end; here we bind the
//       banner buttons plus a page-unload draft fallback (edits in the final second survive a
//       WebView close).
draftRestoreButton.addEventListener("click", () => void restoreDrafts());
draftDiscardButton.addEventListener("click", () => void discardDrafts());
window.addEventListener("beforeunload", () => {
  // 中文：同步路径——卸载中无法 await；把当前脏 Tab 的草稿直接交给原生层（尽力而为）。
  // English: Synchronous path — unloading cannot await; hand the dirty tab's draft to the native
  //          layer directly (best effort).
  if (!isTauriRuntimeCheck() || !autosaveEnabled) return;
  const tab = tabs[activeIndex];
  if (!tab?.document.dirty) return;
  const draftId = tabDraftIds.get(tab.id);
  if (!draftId) return;
  void invoke("autosave_write", { id: draftId, origin: tab.document.path, title: draftTitle(tab.document.path), content: tab.document.content }).catch(() => undefined);
});
explorerUpButton.addEventListener("click", () => {
  const parent = parentPath(explorerRootPath);
  if (parent) void setExplorerRoot(parent);
});
// 中文：屏蔽外壳区域的 WebView2 默认右键菜单（维护者 2026-11-12 反馈）：外壳不是浏览器——
//       返回/刷新/打印/另存为等动作与编辑器外壳语义冲突（「刷新」还会整页重载外壳丢状态）。
//       范围仅限外壳；编辑 iframe 内由 HugeRTE 的 contextmenu_never_use_native 选项负责
//       （原生菜单永不弹、HugeRTE 自带菜单保留）。不提供自定义右键菜单（未要求）。
// English: Suppress the WebView2 default context menu over the shell (maintainer feedback
//       2026-11-12): the shell is not a browser — Back/Reload/Print/Save-as conflict with
//       editor-shell semantics ("Reload" would also reload the shell and drop state). Scope is
//       the shell only; inside the editor iframe HugeRTE's contextmenu_never_use_native option
//       takes care of it (native menu never shows, HugeRTE's own menu is preserved). No custom
//       context menu is provided (not requested).
document.addEventListener("contextmenu", (event) => event.preventDefault());
// 中文：地址栏鼠标滚轮横向滚动——纵向增量转为 scrollLeft；触控板与 shift+滚轮的 deltaX 走原生
//       路径不动，无横向溢出时不拦截事件（维护者 2026-11-10 反馈：地址栏超长无法滚动）。
//       【插桩】wheel 事件数据写入状态栏供 2026-11-12 失效排查，定位根因后移除。
// English: Wheel-to-horizontal scrolling for the address bar — the vertical delta maps onto
//       scrollLeft; touchpad and shift+wheel deltaX keep the native path, and with no horizontal
//       overflow the event is not intercepted (maintainer feedback 2026-11-10: an overlong
//       address bar could not be scrolled).
//       [INSTRUMENTATION] wheel event data is written to the status bar for the 2026-11-12
//       failure investigation; remove once the root cause is fixed.
explorerBreadcrumb.addEventListener("wheel", (event) => {
  if (event.deltaY === 0 || explorerBreadcrumb.scrollWidth <= explorerBreadcrumb.clientWidth) return;
  event.preventDefault();
  explorerBreadcrumb.scrollLeft += event.deltaY;
}, { passive: false });
// 中文：拖拽分隔条调整侧栏宽度（维护者 2026-11-10 需求）：pointerdown 记录起点并捕获指针，
//       指针移出 6px 条后拖拽继续；pointerup 才把最终宽度写入 localStorage。
// English: Drag the resizer to set the sidebar width (maintainer request 2026-11-10):
//       pointerdown records the origin and captures the pointer so dragging continues after the
//       pointer leaves the 6px strip; pointerup writes the final width to localStorage.
explorerResizer.addEventListener("pointerdown", (event) => {
  if (explorerResizer.hidden) return;
  explorerResizeDrag = { pointerId: event.pointerId, startX: event.clientX, startWidth: explorerWidth };
  explorerResizer.setPointerCapture(event.pointerId);
  document.body.classList.add("explorer-resizing");
});
explorerResizer.addEventListener("pointermove", (event) => {
  if (!explorerResizeDrag || event.pointerId !== explorerResizeDrag.pointerId) return;
  explorerWidth = clampExplorerWidth(explorerResizeDrag.startWidth + (event.clientX - explorerResizeDrag.startX));
  applyExplorerWidth();
});
const endExplorerResize = (event: PointerEvent): void => {
  if (!explorerResizeDrag || event.pointerId !== explorerResizeDrag.pointerId) return;
  explorerResizeDrag = null;
  document.body.classList.remove("explorer-resizing");
  localStorage.setItem("hia-hugerte.explorer-width", String(explorerWidth));
};
explorerResizer.addEventListener("pointerup", endExplorerResize);
explorerResizer.addEventListener("pointercancel", endExplorerResize);
explorerResizer.addEventListener("keydown", (event) => {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  // 中文：分隔条键盘可达（与树内按钮同一可及性基线）：方向键按 16px 微调，右=变宽、左=变窄。
  // English: The resizer is keyboard-reachable (same accessibility bar as the in-tree buttons):
  //       arrow keys adjust by 16px — Right widens, Left narrows.
  event.preventDefault();
  explorerWidth = clampExplorerWidth(explorerWidth + (event.key === "ArrowRight" ? 16 : -16));
  applyExplorerWidth();
  localStorage.setItem("hia-hugerte.explorer-width", String(explorerWidth));
});
// 中文：初始应用持久化的宽度与显隐状态（浏览器验证模式下同样安全：无文档 → 按钮禁用、侧栏隐藏）。
// English: Apply the persisted width and visibility once at startup (safe in browser verification
//       mode too: no document → button disabled, sidebar hidden).
explorerWidth = clampExplorerWidth(explorerWidth);
applyExplorerWidth();
updateExplorerVisibility();
window.addEventListener("resize", () => {
  // 中文：窗口变窄时把宽度重新夹回合法区间，防止侧栏挤压编辑区（拖拽进行中不打断）。
  // English: Re-clamp the width when the window shrinks so the sidebar cannot squeeze the editor
  //       (an in-flight drag is not interrupted).
  if (explorerResizeDrag) return;
  const clamped = clampExplorerWidth(explorerWidth);
  if (clamped !== explorerWidth) {
    explorerWidth = clamped;
    applyExplorerWidth();
  }
  // 中文：Tab 折叠按实测宽度判定——窗口尺寸变了，「放不放得下」的答案就变了，必须重算
  //       （2026-11-28 溢出修复的一部分；缺了它，拉宽窗口后折叠不会自动展开）。
  // English: Tab collapsing is decided from measured width — once the window resizes, the answer to
  //       "do they fit" changes and must be recomputed (part of the 2026-11-28 overflow fix; without
  //       this, widening the window would never un-collapse the tabs).
  renderTabStrip();
});
// 中文：字号选择器在设置面板内按需创建并自行绑定 change（见 toggleSettingsPanel），此处不再绑定。
// English: The size selector is created on demand inside the settings panel and binds its own change
//          handler (see toggleSettingsPanel); no binding here.

const isTauriRuntime = "__TAURI_INTERNALS__" in window;

// 中文：安装应用级快捷键（契约 §2：Ctrl+N/O/S/F）。必须早于编辑器初始化——编辑器 iframe 创建后
//       即需要绑定；同时壳层监听立即生效，保证焦点在工具栏/侧栏时快捷键也可用。
// English: Install application shortcuts (contract §2: Ctrl+N/O/S/F). Must run before the editor is
//       initialised — the iframe needs binding as soon as it exists — and the shell listener takes
//       effect immediately so shortcuts also work while focus is in the toolbar or sidebar.
installShortcutBindings();

if (!isTauriRuntime) {
  // 中文：浏览器兼容性验证模式下无原生历史存储与设置命令，隐藏设置齿轮（菜单/工具栏中的相应项
  //       在点击时会自然失败并给出状态提示，不额外隐藏——保持结构可验证）。
  // English: No native history storage or settings commands in browser verification mode, so hide
  //       the settings gear (matching menu/toolbar entries simply fail with a status message when
  //       clicked — they stay visible so the structure remains verifiable).
  settingsButton.hidden = true;
}

if (isTauriRuntime) {
  void getCurrentWindow().onDragDropEvent(async (event) => {
    if (event.payload.type === "over") { dropIndicator.classList.add("drop-indicator--active"); return; }
    if (event.payload.type === "leave") { dropIndicator.classList.remove("drop-indicator--active"); return; }
    dropIndicator.classList.remove("drop-indicator--active");
    if (event.payload.type === "drop") {
      // 中文：拖放多文件 → 依次各开一 Tab（ADR-0005 第 3 条）；openPayload 内部含脏确认与上限提示。
      // English: Multi-file drop → one tab per file, in order (ADR-0005 §3); openPayload handles
      //       the dirty confirm and the cap notice internally.
      for (const path of event.payload.paths) {
        await openFromPath(path);
      }
    }
  });
}

void initializeEditor()
  .then(async () => {
    if (!isTauriRuntime) { setStatus(t("浏览器兼容性验证模式")); return; }
    // 中文：启动顺序（W-hrt-P14 F5 定案①）——启动参数优先；无启动参数才恢复会话；最后提示草稿。
    // English: Startup order (W-hrt-P14 F5 decision ①) — startup arguments win; the session is
    //       restored only when none were supplied; drafts prompt last.
    const startupHandled = await openStartupDocuments();
    if (!startupHandled) await restoreSession();
    await loadPendingDrafts();
    // 中文：会话首写（结构变化即写的第一个落点——启动稳定后的当前形态）。
    // English: The first session write (the first landing point of "write on structure change" —
    //          the settled shape right after startup).
    persistSession();
  })
  .catch((error: unknown) => setStatus(tf("编辑器初始化失败：{error}", { error: formatError(error) })));
