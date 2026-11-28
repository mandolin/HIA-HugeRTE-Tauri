/** @lang zh-CN 原生文本框和可切换的 Markdown 预览，共享应用外壳状态。 / @lang en Native text input and switchable Markdown preview within the app shell. */
import type { DocumentFormat } from "../document-format";
import { buildMarkdownPreview, type PreviewImageResolver } from "../markdown/preview";
import { PlainTextBuffer, type TextSelection } from "../plain-text";
import { getLanguage, t, tf } from "./strings";

/** @lang zh-CN 持久化 Markdown 原文占分栏宽度的百分比。 / @lang en Persist the Markdown source pane's split percentage. */
export const MARKDOWN_SPLIT_KEY = "hia-hugerte.markdown-split";

/** @lang zh-CN 按已确认原型给出整区阈值和分栏边界。 / @lang en Compact threshold and split bounds from the confirmed prototype. */
const COMPACT_WIDTH = 590;
const MIN_SPLIT = 36;
const MAX_SPLIT = 64;

/** @lang zh-CN 绑定纯文本事件并管理原生编辑面的生命周期。 / @lang en Bind text events and manage the native editing surface's lifecycle. */
export class PlainTextView {
  /** @lang zh-CN 编辑器 DOM 在换文档时更新以重置浏览器撤销历史。 / @lang en Replace the editor node on document changes to reset browser undo history. */
  private input: HTMLTextAreaElement;
  private readonly title: HTMLElement;
  private readonly toggle: HTMLButtonElement;
  private readonly panes: HTMLElement;
  private readonly divider: HTMLElement;
  private readonly preview: HTMLElement;
  private readonly previewTitle: HTMLElement;
  private readonly previewContent: HTMLElement;
  private buffer = new PlainTextBuffer("");
  private selection?: TextSelection;
  private format: DocumentFormat = "html";
  private baseDir: string | null = null;
  private previewOpen: boolean | null = null;
  private split = Number(localStorage.getItem(MARKDOWN_SPLIT_KEY)) || 52;
  private renderRevision = 0;
  private renderTimer: number | null = null;

  /**
   * @lang zh-CN 外壳传入原文变更回写、状态指标与原生图片读取；面板自身不写文档磁盘。
   * @lang en The shell supplies content and status callbacks and the native image resolver. The pane never writes files.
   */
  constructor(
    private readonly root: HTMLElement,
    private readonly onChange: (content: string) => void,
    private readonly onMetrics: (count: string, cursor: string) => void,
    private readonly resolveImage: PreviewImageResolver
  ) {
    // 中文：固定骨架无文档数据，渲染片段由预览边界另行挂载。
    // English: Fixed markup contains no document data; previews mount through their own boundary.
    root.innerHTML = '<div class="plain-text__head"><strong></strong><button id="markdown-preview-toggle" type="button" aria-controls="markdown-preview"></button></div>'
      + '<div class="plain-text__panes"><textarea id="plain-text-editor" class="plain-text__input" spellcheck="false"></textarea>'
      + '<div class="plain-text__divider" id="markdown-resizer" role="separator" tabindex="0" aria-orientation="vertical" aria-controls="markdown-preview"></div>'
      + '<section class="markdown-preview" id="markdown-preview" aria-labelledby="markdown-preview-title"><p class="markdown-preview__head" id="markdown-preview-title"></p><article></article></section></div>';
    this.input = root.querySelector("textarea")!;
    this.title = root.querySelector("strong")!;
    this.toggle = root.querySelector("button")!;
    this.panes = root.querySelector(".plain-text__panes")!;
    this.divider = root.querySelector(".plain-text__divider")!;
    this.preview = root.querySelector(".markdown-preview")!;
    this.previewTitle = this.preview.querySelector("p")!;
    this.previewContent = this.preview.querySelector("article")!;

    // 中文：事件留在面板上，换入新文本框后沿用同一组监听。
    // English: Delegate events to the pane so replacement textareas reuse the same listeners.
    root.addEventListener("beforeinput", (event) => {
      if (event.target !== this.input) return;
      this.selection = { start: this.input.selectionStart, end: this.input.selectionEnd };
    });
    root.addEventListener("input", (event) => {
      if (event.target !== this.input) return;
      const previous = this.buffer.content;
      this.buffer.update(this.input.value, (event as InputEvent).inputType ?? "", this.selection);
      this.selection = undefined;
      if (this.buffer.content !== previous) {
        this.onChange(this.buffer.content);
        this.schedulePreview();
      }
      this.refreshMetrics();
    });
    for (const eventName of ["select", "keyup", "click"]) {
      root.addEventListener(eventName, (event) => { if (event.target === this.input) this.refreshMetrics(); });
    }

    // 中文：预览显隐保留用户选择；窗口尺寸只决定并排或整区。
    // English: Keep the user's visibility choice; window size selects split versus full preview.
    this.toggle.addEventListener("click", () => {
      this.previewOpen = Boolean(this.preview.hidden);
      this.layout();
      if (this.previewOpen) this.schedulePreview(true);
      else this.input.focus();
    });
    this.divider.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      this.setSplit(this.split + (event.key === "ArrowRight" ? 3 : -3));
    });
    this.divider.addEventListener("pointerdown", (event) => this.divider.setPointerCapture(event.pointerId));
    this.divider.addEventListener("pointermove", (event) => {
      if (!this.divider.hasPointerCapture(event.pointerId)) return;
      const bounds = this.panes.getBoundingClientRect();
      this.setSplit(100 * (event.clientX - bounds.left) / bounds.width);
    });
    new ResizeObserver(() => {
      if (this.root.hidden) return;
      const wasHidden = this.preview.hidden;
      this.layout();
      if (wasHidden && !this.preview.hidden) this.schedulePreview(true);
    }).observe(root);
    this.applySplit();
  }

  /** @lang zh-CN 换入新文档，保留原始字节表示，并使旧文档的异步预览失效。 / @lang en Mount a new document, preserving its raw representation and invalidating old preview work. */
  show(format: DocumentFormat, content: string, baseDir: string | null): void {
    this.format = format;
    this.baseDir = baseDir;
    this.buffer = new PlainTextBuffer(content);
    this.selection = undefined;
    const input = this.input.cloneNode() as HTMLTextAreaElement;
    this.input.replaceWith(input);
    this.input = input;
    input.value = this.buffer.value;
    input.setSelectionRange(0, 0);
    this.root.hidden = false;
    this.previewContent.replaceChildren();
    this.preview.scrollTop = 0;
    this.localize();
  }

  /** @lang zh-CN 离开文本通道，使任何在途预览失效。 / @lang en Leave the text channel and invalidate any in-flight preview. */
  hide(): void {
    this.format = "html";
    this.root.hidden = true;
    this.schedulePreview();
  }

  /** @lang zh-CN 保存和切换时取原文快照。 / @lang en Get the raw snapshot for saving or switching. */
  get content(): string { return this.buffer.content; }

  /** @lang zh-CN 另存后从新的文档目录解析图片，编辑焦点及撤销历史保留。 / @lang en Resolve images from the new directory after Save As while retaining the caret and undo history. */
  rebase(baseDir: string | null): void {
    this.baseDir = baseDir;
    this.schedulePreview(true);
  }

  /** @lang zh-CN 编辑菜单转发原生撤销与重做。 / @lang en Forward Edit menu actions to native undo and redo. */
  editHistory(command: "undo" | "redo"): void {
    if (this.input.hidden) return;
    this.input.focus();
    document.execCommand(command);
  }

  /**
   * @lang zh-CN
   * 把指定行滚入视野并选中该行（全局搜索跳转的纯文本侧）。行号按 LF 投影计——换行形式的
   * 投影不改变行数（CRLF→LF），因此磁盘扫描的行号在此直接可用。
   * @lang en
   * Scroll the given line into view and select it (the plain-text side of global-search jumps).
   * Line numbers count the LF projection — projecting line endings never changes the line count
   * (CRLF→LF), so on-disk scan line numbers apply here directly.
   */
  revealLine(line: number): void {
    if (this.root.hidden || this.input.hidden) return;
    const lines = this.input.value.split("\n");
    const target = Math.max(1, Math.min(line, lines.length));
    let offset = 0;
    for (let index = 0; index < target - 1; index += 1) offset += lines[index].length + 1;
    this.input.focus();
    this.input.setSelectionRange(offset, offset + lines[target - 1].length);
  }

  /** @lang zh-CN 复用用户编辑字号，预览按同一基准排版。 / @lang en Use the configured editor size as the base for both panes. */
  setFontSize(size: string): void { this.root.style.setProperty("--plain-text-size", size); }

  /** @lang zh-CN 更新当前语言的控件、计数与预览提示，无需重建编辑面。 / @lang en Localize controls, metrics and preview messages without rebuilding the textarea. */
  localize(): void {
    if (this.root.hidden) return;
    this.input.setAttribute("aria-label", t("纯文本编辑区"));
    this.divider.setAttribute("aria-label", t("调整预览宽度"));
    this.previewTitle.textContent = t("Markdown 预览 · 只读");
    this.layout();
    this.refreshMetrics();
    this.schedulePreview(true);
  }

  /** @lang zh-CN 按实际编辑区宽度控制预览、分隔条及编辑面的显示。 / @lang en Lay out the preview, splitter and editor based on the available width. */
  private layout(): void {
    const markdown = this.format === "markdown";
    const compact = this.root.clientWidth <= COMPACT_WIDTH;
    const open = markdown && (this.previewOpen ?? !compact);
    const full = compact && open;
    this.input.hidden = full;
    this.preview.hidden = !open;
    this.divider.hidden = !open || compact;
    this.toggle.hidden = !markdown;
    this.toggle.setAttribute("aria-pressed", String(open));
    this.toggle.textContent = compact
      ? (open ? t("返回编辑") : t("查看预览"))
      : (open ? t("隐藏预览") : t("显示预览"));
    this.title.textContent = markdown ? (full ? "Markdown" : t("Markdown 原文")) : t("纯文本");
    this.panes.dataset.layout = full ? "full" : open ? "split" : "edit";
  }

  /** @lang zh-CN 统计可见原文与原生光标，略去编码标记和逻辑换行。 / @lang en Count visible source and native caret positions, omitting the encoding mark and line breaks. */
  private refreshMetrics(): void {
    const value = this.buffer.value;
    const lines = value.slice(0, this.input.selectionStart).split("\n");
    const segments = new Intl.Segmenter(getLanguage(), { granularity: "word" }).segment(value);
    const words = Array.from(segments).filter((segment) => segment.isWordLike).length;
    this.onMetrics(
      tf("字符 {chars} · 词 {words}", { chars: [...value.replaceAll("\n", "")].length, words }),
      tf("行 {line} · 列 {column}", { line: lines.length, column: [...lines[lines.length - 1]].length + 1 })
    );
  }

  /** @lang zh-CN 夹紧分栏比例并记住用户调整。 / @lang en Clamp and remember the user's split adjustment. */
  private setSplit(value: number): void {
    this.split = Math.round(Math.min(MAX_SPLIT, Math.max(MIN_SPLIT, value)));
    this.applySplit();
    localStorage.setItem(MARKDOWN_SPLIT_KEY, String(this.split));
  }

  /** @lang zh-CN 分栏 CSS 与分隔条无障碍范围共用同一比例。 / @lang en Share a split value between layout and separator accessibility. */
  private applySplit(): void {
    this.split = Math.min(MAX_SPLIT, Math.max(MIN_SPLIT, this.split));
    this.panes.style.setProperty("--plain-text-split", this.split + "%");
    this.divider.setAttribute("aria-valuemin", String(MIN_SPLIT));
    this.divider.setAttribute("aria-valuemax", String(MAX_SPLIT));
    this.divider.setAttribute("aria-valuenow", String(this.split));
  }

  /** @lang zh-CN 输入防抖，只有当前文档的最新预览可挂载。 / @lang en Debounce edits and mount only the latest preview of the active document. */
  private schedulePreview(immediate = false): void {
    if (this.renderTimer !== null) window.clearTimeout(this.renderTimer);
    this.renderTimer = null;
    const revision = ++this.renderRevision;
    if (this.format !== "markdown" || this.preview.hidden) return;
    const markdown = this.buffer.value;
    if (!markdown.trim()) {
      this.previewContent.textContent = t("文档为空");
      return;
    }
    const render = async (): Promise<void> => {
      const fragment = await buildMarkdownPreview(markdown, this.baseDir, this.resolveImage);
      if (revision !== this.renderRevision || this.preview.hidden) return;
      this.previewContent.replaceChildren(fragment);
    };
    if (immediate) void render();
    else this.renderTimer = window.setTimeout(() => { this.renderTimer = null; void render(); }, 180);
  }
}
