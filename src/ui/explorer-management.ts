/**
 * @lang zh-CN
 * 资源树的**管理操作 UI**（W-hrt-P17，2026-11-25）。集中放置右键菜单、新建/重命名/删除的交互与
 * 状态文案，避免 `main.ts` 继续膨胀（它已 4,300 行）。
 *
 * 设计边界（ADR-0007 定案，原型 v1 §③⑤ 定案）：
 * - **右键菜单**为唯一管理入口：不挤压 232px 侧栏里的文件名；外壳已全局屏蔽原生右键菜单
 *   （`main.ts` 的 `contextmenu` 拦截），因此右键位置是"空的"，不会与 HugeRTE 编辑区内的
 *   HugeRTE 自有右键菜单冲突。
 * - **行内编辑**：新建与重命名都在树里就地变成输入框，复用 Tab 别名的交互语言
 *   （Enter 提交 / Esc 取消 / 失焦提交）。**Esc 必须先于 blur 处理**——台账记过「Esc blur 提交」
 *   的教训：若只靠 blur 提交，按 Esc 取消会被随后的 blur 提交覆盖。
 * - 本模块**只做 UI 与调用**：所有路径校验、写作用域判断、回收站删除都在 Rust 层
 *   （`create_explorer_*` / `rename_explorer_entry` / `delete_explorer_entry`）。前端传的是
 *   「父目录 + 单段名字」，永远不是任意绝对写目标。
 * @lang en
 * **Management UI for the explorer tree** (W-hrt-P17, 2026-11-25). Collects the context menu and the
 * new/rename/delete interactions and status copy so `main.ts` (already 4,300 lines) does not keep
 * growing.
 *
 * Design boundary (ADR-0007 and prototype v1 §3/§5, both decided):
 * - The **context menu is the only management entry**: it does not squeeze filenames in a 232px
 *   sidebar, and the shell already suppresses the native context menu (`main.ts`'s `contextmenu`
 *   interception), so the right-click slot is free and cannot collide with HugeRTE's own context
 *   menu inside the editing area.
 * - **Inline editing**: both "new" and "rename" turn into an input box inside the tree, reusing the
 *   tab-alias interaction language (Enter commits / Esc cancels / blur commits). **Esc must be
 *   handled before blur** — the ledger records the "Esc blur commits" lesson: relying on blur alone
 *   means an Esc cancel gets overwritten by the blur commit that follows.
 * - This module **only does UI and invocation**: every path check, write-scope decision and
 *   Recycle-Bin deletion happens in Rust (`create_explorer_*` / `rename_explorer_entry` /
 *   `delete_explorer_entry`). The frontend sends "parent directory + single-segment name", never an
 *   arbitrary absolute write target.
 */

/**
 * @lang zh-CN 管理模块依赖的外部能力。以参数注入而非直接引用 `main.ts` 的内部状态，避免循环依赖，
 * 也让本模块可被单测直接驱动（不依赖整个应用启动）。
 * @lang en Host capabilities the module depends on. Injected as parameters rather than reaching into
 * `main.ts` internals — this avoids a circular dependency and lets tests drive the module directly
 * without booting the whole app.
 */
export interface ExplorerManagementHost {
  /** @lang zh-CN 调用原生命令。 / @lang en Invoke a native command. */
  invoke: <T>(command: string, args: Record<string, unknown>) => Promise<T>;
  /** @lang zh-CN 状态栏提示。 / @lang en Status-bar message. */
  setStatus: (message: string) => void;
  /** @lang zh-CN 取词（当前界面语言）。 / @lang en Translate a key into the current interface language. */
  t: (key: string) => string;
  /** @lang zh-CN 复用既有确认模态；返回用户是否确认。 / @lang en Reuse the existing confirm modal; resolves true when confirmed. */
  confirm: (message: string) => Promise<boolean>;
  /** @lang zh-CN 树结构变化后重绘。 / @lang en Re-render after the tree structure changed. */
  refreshTree: () => Promise<void>;
  /** @lang zh-CN 已打开文档的绝对路径集合（用于前端侧的即时提示；权威判定在 Rust）。 / @lang en Absolute paths of open documents (for an immediate hint; the authoritative check is in Rust). */
  openDocumentPaths: () => string[];
  /** @lang zh-CN 打开一个文档（双击文件/新建后）。 / @lang en Open a document (after a double click or a create). */
  openPath: (path: string) => Promise<void>;
}

/**
 * @lang zh-CN 一种可新建的文档类型（原型 v1 §⑦ Q2 定案：右键给三个子项，默认 HTML）。
 * @lang en A creatable document kind (prototype v1 §7 Q2 decision: three submenu entries, HTML default).
 */
export interface CreatableDocumentKind {
  /** @lang zh-CN 菜单文案键。 / @lang en Menu label key. */
  labelKey: string;
  /** @lang zh-CN 新建文件的默认名字（含扩展名）。 / @lang en Default file name including extension. */
  defaultName: string;
}

/**
 * @lang zh-CN 三种可新建的文档类型，顺序即菜单顺序（HTML 在首位 = 默认）。
 *
 * 内容按格式给初始模板：HTML 给最小完整文档（与 `createNewDocument` 一致，含 doctype/head，
 * 否则 ADR-0006 的 head 保留机制没有东西可保留）；Markdown 与纯文本给空文件——给它们塞模板
 * 等于把「我以为你会这样写」强加给用户，而这两种格式的价值恰恰是"我写什么就是什么"。
 * @lang en The three creatable document kinds, in menu order (HTML first, i.e. the default).
 *
 * Content depends on the format: HTML gets a minimal complete document (matching `createNewDocument`,
 * doctype/head included — otherwise ADR-0006's head preservation has nothing to preserve); Markdown
 * and plain text get empty files — seeding them with a template would impose "I assumed you'd write
 * it this way", while their whole value is "what I write is what is stored".
 */
export const CREATABLE_DOCUMENT_KINDS: readonly CreatableDocumentKind[] = [
  // 中文：`defaultName` 同时是**英译字典的键**——默认文件名会显示在树里、Tab 上和行内输入框里，
  //       属界面产物而不是数据；英文界面下新建文件却叫「新建文档.htm」会立刻露馅（2026-11-28
  //       英文态审计抓到）。与「新建文件夹」用 `t()` 的做法保持一致。
  // English: `defaultName` doubles as the **English dictionary key** — the default file name shows in
  //       the tree, the tab and the inline input, so it is interface output rather than data; a file
  //       created in the English UI but named 新建文档.htm gives the game away immediately (caught by
  //       the 2026-11-28 English-mode audit). This matches how "新建文件夹" already goes through `t()`.
  { labelKey: "新建 HTML 文档", defaultName: "新建文档.htm" },
  { labelKey: "新建 Markdown 文档", defaultName: "新建文档.md" },
  { labelKey: "新建文本文档", defaultName: "新建文档.txt" }
];

/**
 * @lang zh-CN
 * 新建文档的初始内容。HTML 用最小完整文档；其余格式为空串（理由见 `CREATABLE_DOCUMENT_KINDS`）。
 * @lang en
 * Initial content for a new document. HTML gets a minimal complete document; the other formats get
 * an empty string (see `CREATABLE_DOCUMENT_KINDS` for the reason).
 */
export function initialContentForNewDocument(fileName: string): string {  const lower = fileName.toLowerCase();
  if (lower.endsWith(".htm") || lower.endsWith(".html")) {
    return "<!doctype html>\n<html>\n<head>\n  <meta charset=\"utf-8\" />\n  <title>未命名文档</title>\n</head>\n<body>\n  <p></p>\n</body>\n</html>\n";
  }
  return "";
}

/**
 * @lang zh-CN
 * 在指定容器里就地插入一个输入框，返回用户输入的名字（取消时返回 `null`）。
 *
 * 「Esc 先于 blur」的实现要点：Esc 处理函数先把 `settled` 置位再移除输入框，于是随后的 blur
 * 事件看到 `settled === true` 直接返回——这是台账里「Esc blur 提交」教训的直接对策。
 *
 * 空白名字按取消处理：用户清空输入框再回车，意图是"算了"，不该报一个"名字不能为空"的错误。
 * @lang en
 * Insert an input box in place inside the given container, resolving to the entered name (`null` on
 * cancel).
 *
 * The "Esc before blur" detail: the Esc handler sets `settled` before removing the input, so the blur
 * that follows sees `settled === true` and returns — the direct countermeasure to the ledger's
 * "Esc blur commits" lesson.
 *
 * A blank name counts as cancel: clearing the box and pressing Enter means "never mind", and should
 * not produce a "name cannot be empty" error.
 */
export function promptForEntryName(container: HTMLElement, initialValue: string, label = "名称"): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    // 中文：`settled` 保证只结算一次——Enter、Esc、blur 三条路径竞争，先到者胜。
    // English: `settled` guarantees a single resolution — Enter, Esc and blur compete, first wins.
    let settled = false;
    const input = document.createElement("input");
    input.type = "text";
    input.className = "tree__inline-input";
    input.value = initialValue;
    input.setAttribute("aria-label", label);

    const finish = (value: string | null): void => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(value);
    };

    input.addEventListener("keydown", (event) => {
      // 中文：**先处理 Esc**——阻止默认并按取消结算，随后的 blur 因 settled 已置位而失效。
      // English: **Handle Esc first** — prevent default and resolve as cancelled; the blur that
      //          follows is neutralised because `settled` is already set.
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        finish(null);
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        const trimmed = input.value.trim();
        finish(trimmed === "" ? null : trimmed);
      }
    });
    // 中文：失焦提交（点击别处 = 确认）。名字为空同样按取消。
    // English: Commit on blur (clicking elsewhere = confirm). A blank name also counts as cancel.
    input.addEventListener("blur", () => {
      const trimmed = input.value.trim();
      finish(trimmed === "" ? null : trimmed);
    });

    container.appendChild(input);
    input.focus();
    // 中文：选中主文件名（不含扩展名），用户可直接改名而不用手动定位——与资源管理器一致。
    // English: Select the stem (extension excluded) so the user can retype the name directly, matching
    //          Explorer's behaviour.
    const dotIndex = initialValue.lastIndexOf(".");
    input.setSelectionRange(0, dotIndex > 0 ? dotIndex : initialValue.length);
  });
}

/**
 * @lang zh-CN
 * 判断某个树条目是否因「正在打开」而不能重命名/删除。
 *
 * **这只是前端即时提示**：权威判定在 Rust 层（`sync_open_documents` 维护的集合 + 命令内校验）。
 * 前端这份判断用来在菜单里把不可用项灰掉，避免用户点了才被拒——两层都保留，因为它们防的是
 * 不同时机：前端防"误点"，后端防"绕过"。
 * @lang en
 * Whether a tree entry cannot be renamed/deleted because it is open.
 *
 * **This is only an immediate UI hint**: the authoritative check lives in Rust (the set maintained by
 * `sync_open_documents` plus the in-command validation). The frontend copy greys out unusable menu
 * items so the user is not rejected after clicking — both layers stay, because they guard different
 * moments: the frontend prevents a mis-click, the backend prevents a bypass.
 */
export function isEntryBlockedByOpenDocument(entryPath: string, openPaths: readonly string[]): boolean {
  // 中文：路径比较归一化分隔符与大小写（Windows 不区分大小写），否则同一路径的两种写法会漏判。
  // English: Normalise separators and case (Windows is case-insensitive), or two spellings of the same
  //          path would slip through.
  const normalize = (value: string): string => value.replace(/[\\/]+$/, "").replace(/\//g, "\\").toLowerCase();
  const target = normalize(entryPath);
  return openPaths.some((openPath) => {
    const open = normalize(openPath);
    // 中文：文件自身命中，或该条目是包含该打开文档的目录（前缀判定，补分隔符避免 C:\ab 误判 C:\abc）。
    // English: The file itself matches, or the entry is a directory containing the open document
    //          (prefix check, separator appended so C:\ab does not swallow C:\abc).
    return open === target || open.startsWith(`${target}\\`);
  });
}