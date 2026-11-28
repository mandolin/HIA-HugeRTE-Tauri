import { describe, expect, it } from "vitest";
import mainSource from "./main.ts?raw";
import stringsSource from "./ui/strings.ts?raw";
import themesSource from "./ui/themes.ts?raw";
import documentSource from "./document.ts?raw";
import formatSource from "./document-format.ts?raw";
import markdownRenderSource from "./markdown/render.ts?raw";
import plainTextViewSource from "./ui/plain-text-view.ts?raw";
import rustSource from "../src-tauri/src/lib.rs?raw";

/**
 * @lang zh-CN
 * 契约冻结的**静态断言**（W-hrt-P14 F8，`docs/contract-freeze.md`）：直接读取源码文本，校验
 * 公开承诺的常量与键名仍然存在。目的不是覆盖行为（行为由各自单测与 WIN 用例覆盖），而是在
 * 有人重命名/删除受冻结的键或快捷键时立刻失败——契约破裂必须是有意识的版本决策，而不是
 * 顺手改动。允许新增，禁止静默改名。
 * @lang en
 * **Static assertions** for the contract freeze (W-hrt-P14 F8, `docs/contract-freeze.md`):
 * read the source text and assert the publicly promised constants and key names still exist. The
 * goal is not behavioural coverage (unit tests and the Windows suite cover behaviour) but failing
 * immediately when someone renames or drops a frozen key or shortcut — breaking a contract must be
 * a deliberate version decision, never an incidental edit. Additions are allowed; silent renames
 * are not.
 */

/** @lang zh-CN 说明：源码文本经 Vite `?raw` 导入（项目未引入 @types/node，不做文件系统读取）。 / @lang en Note: source text comes in via Vite's `?raw` import (the project has no @types/node, so no filesystem reads). */

describe("契约冻结：界面状态键（docs/contract-freeze.md §5）", () => {
  // 中文：语言键封装在 strings.ts（main.ts 只经 t()/tf() 间接使用）——冻结检查覆盖两个源。
  const frozenKeys = [
    "hia-hugerte.ui-font-scale",
    "hia-hugerte.editor-font-size",
    "hia-hugerte.explorer-hidden",
    "hia-hugerte.explorer-width",
    "hia-hugerte.sidebar-mode",
    "hia-hugerte.source-view",
    "hia-hugerte.source-width",
    "hia-hugerte.source-sync-scroll",
    "hia-hugerte.menubar-mode",
    "hia-hugerte.history-disabled",
    "hia-hugerte.session-restore",
    "hia-hugerte.autosave",
    "hia-hugerte.language",
    "hia-hugerte.theme",
    "hia-hugerte.font-stack",
    // 中文：W-hrt-P17 新增（2.0.0）——工作目录路径。属增量键，不在 1.0.x 承诺之内。
    // English: Added by W-hrt-P17 (2.0.0) — the working-directory path. An additive key, outside the
    //          1.0.x promise.
    "hia-hugerte.working-directory",
    "hia-hugerte.markdown-split",
    // 中文：W-hrt-P18 新增（2.0.0）——侧栏搜索范围（tabs / workspace）。
    // English: Added by W-hrt-P18 (2.0.0) — the sidebar search scope (tabs / workspace).
    "hia-hugerte.search-scope"
  ];

  it.each(frozenKeys)("冻结键仍被使用：%s", (key) => {
    expect(
      mainSource.includes(key) || stringsSource.includes(key) || themesSource.includes(key) || plainTextViewSource.includes(key)
    ).toBe(true);
  });
});

describe("契约冻结：快捷键（docs/contract-freeze.md §2）", () => {

  it("菜单冻结的四个快捷键仍绑定到对应动作", () => {
    // 中文：Ctrl+N/O/S 与 Ctrl+F 的菜单条目文案（含快捷键字符串）必须仍在；动作映射由菜单
    //       定义保证——此处只固定"承诺存在"，语义改动需走版本决策。
    // English: The Ctrl+N/O/S and Ctrl+F menu entries (including their shortcut strings) must
    //          remain; the action mapping lives in the menu definition — this pins "the promise
    //          exists", and semantic changes go through a version decision.
    expect(mainSource).toContain('shortcut: "Ctrl+N"');
    expect(mainSource).toContain('shortcut: "Ctrl+O"');
    expect(mainSource).toContain('shortcut: "Ctrl+S"');
    expect(mainSource).toContain('shortcut: "Ctrl+F"');
  });

  // 中文：2026-11-20 补强——上一条只断言**字符串存在**，结果契约承诺了 Ctrl+N/O/S/F 却从未
  //       绑定键盘事件（维护者实测编辑区内 Ctrl+S 无反应）。本条断言真实绑定：分发器存在、
  //       四个动作进入快捷键表、壳层与编辑器 iframe 都挂了监听。
  // English: 2026-11-20 hardening — the previous assertion only checked the **strings**, so the
  //       contract promised Ctrl+N/O/S/F while no keyboard binding existed at all (the maintainer
  //       found Ctrl+S inert inside the editor). This asserts the real binding: the dispatcher
  //       exists, all four actions sit in the shortcut table, and both the shell and the editor
  //       iframe carry listeners.
  it("快捷键已真实绑定（分发器 + 动作表 + 双文档监听）", () => {
    // 分发器与动作表存在。
    expect(mainSource).toContain("function handleAppShortcut");
    expect(mainSource).toContain("const PRIMARY_SHORTCUTS");
    // 四个动作都进入快捷键表（Ctrl+N/O/S/F）。
    expect(mainSource).toMatch(/PRIMARY_SHORTCUTS[\s\S]*?n:\s*\(\)\s*=>\s*void createDocument\(\)/);
    expect(mainSource).toMatch(/PRIMARY_SHORTCUTS[\s\S]*?o:\s*\(\)\s*=>\s*void openWithDialog\(\)/);
    expect(mainSource).toMatch(/PRIMARY_SHORTCUTS[\s\S]*?s:\s*\(\)\s*=>\s*void saveDocument\(false\)/);
    expect(mainSource).toMatch(/PRIMARY_SHORTCUTS[\s\S]*?f:\s*\(\)\s*=>\s*execEditorCommand\("SearchReplace"\)/);
    // 壳层监听 + 编辑器 iframe 监听（后者是 Ctrl+S 在编辑区内生效的关键）。
    expect(mainSource).toContain('window.addEventListener("keydown", handleAppShortcut, true)');
    expect(mainSource).toContain('doc.addEventListener("keydown", handleAppShortcut, true)');
    // 安装点在启动路径上（编辑器初始化之前）。
    expect(mainSource).toContain("installShortcutBindings();");
  });
});

describe("契约冻结：数据文件（docs/contract-freeze.md §4）", () => {

  it("会话与草稿文件路径与上限仍与契约一致", () => {
    expect(rustSource).toContain('"session.json"');
    expect(rustSource).toContain('"drafts.json"');
    expect(rustSource).toContain('"recent-files.json"');
    expect(rustSource).toContain("const SESSION_TAB_LIMIT: usize = 20;");
    expect(rustSource).toContain("const DRAFT_LIMIT: usize = 20;");
    expect(rustSource).toContain("const RECENT_FILES_LIMIT: usize = 50;");
  });

  it("草稿 id 白名单仍在原生层执行", () => {
    // 中文：路径相关的唯一前端输入仍受白名单约束——这是 §4 安全边界的实现锚点。
    // English: The only path-adjacent frontend input stays whitelisted — the implementation anchor
    //          of the §4 security boundary.
    expect(rustSource).toContain("fn is_valid_draft_id");
    expect(rustSource).toContain('strip_prefix("draft-")');
  });
});

describe("契约冻结：文档格式（docs/contract-freeze.md §1）", () => {

  it("整页拆分不变量仍存在", () => {
    expect(documentSource).toContain("export function splitDocumentParts");
    expect(documentSource).toContain("documentPrefix");
    expect(documentSource).toContain("documentSuffix");
  });

  it("扩展名白名单由单一事实源持有，且 document.ts 不得另立定义", () => {
    // 中文：W-hrt-P21 起白名单迁至 document-format.ts（单一事实源）。此处同时锁定两件事：
    //       ① 常量仍在（未静默改名/删除）；② document.ts 只**重新导出**而不自行定义，
    //       否则两处白名单可能漂移，出现「前端认为可打开、原生拒绝」的错配。
    // English: Since W-hrt-P21 the whitelist lives in document-format.ts (single source of truth).
    //       This pins two things: (1) the constant still exists (no silent rename/removal), and
    //       (2) document.ts only **re-exports** it instead of defining its own copy — otherwise the
    //       two whitelists can drift, causing "frontend opens it, native refuses it" mismatches.
    expect(formatSource).toContain('export const HTML_DOCUMENT_EXTENSIONS = ["htm", "html"] as const;');
    expect(documentSource).toContain('export { HTML_DOCUMENT_EXTENSIONS } from "./document-format";');
    expect(documentSource).not.toContain('export const HTML_DOCUMENT_EXTENSIONS = ["htm", "html"]');
  });

  it("§1 承诺的三格式扩展名仍在三处一致（前端声明 / 原生白名单 / 契约文档）", () => {
    // 中文：契约 §1 在 v2.0.0 改为承诺三格式。承诺必须与**两侧白名单**同时成立，否则文档在撒谎：
    //       前端声称能打开、原生却拒绝（或反之）是本项目最隐蔽的一类不一致。
    //       前端侧断言扩展名分组常量；原生侧断言 match 分支里的字面量（信任边界必须自己判断）。
    // English: Contract §1 now promises three formats for v2.0.0. That promise only holds if **both**
    //       whitelists agree — otherwise the document lies: the frontend claims it can open something
    //       the native layer rejects (or the reverse) is this project's most insidious inconsistency.
    //       The frontend side asserts the extension-group constants; the native side asserts the
    //       literals in its match arm (a trust boundary must decide for itself).
    expect(formatSource).toContain('export const MARKDOWN_DOCUMENT_EXTENSIONS = ["md", "markdown"] as const;');
    expect(formatSource).toContain('export const TEXT_DOCUMENT_EXTENSIONS = ["txt", "text", "log"] as const;');
    expect(rustSource).toContain('extensions: &["html", "htm"]');
    expect(rustSource).toContain('extensions: &["md", "markdown"]');
    expect(rustSource).toContain('extensions: &["txt", "text", "log"]');
  });

  it("§1 承诺的换行保真仍有测试支撑", () => {
    // 中文：契约写明「换行与 BOM 原样保留，永不规范化」。这条由 Rust 侧的往返测试守住，
    //       此处确保那条测试没有被删掉——契约里的每个承诺都应有可执行的证据。
    // English: The contract states line endings and BOM are preserved verbatim and never normalised.
    //       The Rust round-trip test guards it; this ensures that test has not been deleted — every
    //       promise in the contract should have executable evidence.
    expect(rustSource).toContain("fn markdown_文档的换行与无尾换行原样往返");
  });

  it("打开与保存按格式分流，纯文本只读取原文缓冲", () => {
    // 中文：分流保护代替打开闸门，原文不会经过 HTML 重新序列化。
    // English: Format routing replaces the open gate and protects raw text from HTML serialization.
    expect(mainSource).toContain("appendDocumentTab(tabs, documentFromPayload(payload))");
    expect(mainSource).toMatch(/if \(!usesRichTextEditor\(format\)\) \{\s*plainText\.show\(format, documentState\.content, documentState\.baseDir\);/);
    expect(mainSource).toContain("if (!activeUsesRichText()) return plainText.content;");
    expect(documentSource).toContain('? splitDocumentParts(content) : { prefix: "", suffix: "" }');
    expect(rustSource).toContain("let path = save_as_path(selected, format)?;");
  });

  it("Markdown 渲染器保持默认安全配置（html:false 等四项）", () => {
    // 中文：这条是对「打开的文档是不可信内容」的可执行承诺。任何开启 raw HTML、自动链接、
    //       排版替换或强制断行的改动都会在此失败——那必须是显式的安全决策，不能是顺手改动。
    // English: An executable promise that "an opened document is untrusted content". Any change
    //       enabling raw HTML, auto-linking, typographic substitution or forced line breaks fails
    //       here — that must be an explicit security decision, never an incidental edit.
    expect(markdownRenderSource).toContain("html: false");
    expect(markdownRenderSource).toContain("linkify: false");
    expect(markdownRenderSource).toContain("typographer: false");
    expect(markdownRenderSource).toContain("breaks: false");
  });
});
