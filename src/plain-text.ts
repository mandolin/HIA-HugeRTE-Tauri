/** @lang zh-CN LF 编辑投影与 UTF-8 文档原文之间的映射。 / @lang en Map between the LF editing projection and the original UTF-8 document text. */

/** @lang zh-CN 浏览器编辑前的选区，以 textarea 的 UTF-16 偏移表示。 / @lang en Pre-edit selection in the textarea's UTF-16 offsets. */
export interface TextSelection {
  start: number;
  end: number;
}

/** @lang zh-CN 文档原文上的可逆替换，供原生撤销和重做回放。 / @lang en Reversible replacement on the original text for native undo and redo. */
interface TextEdit {
  start: number;
  removed: string;
  inserted: string;
}

/** @lang zh-CN 去掉编码标记并投影换行，显示文本不含独立的 BOM。 / @lang en Hide the encoding mark and project line endings for the editing surface. */
function project(content: string, bomLength: number): string {
  return content.slice(bomLength).replace(/\r\n?/g, "\n");
}

/** @lang zh-CN 将投影偏移映射到原文，越过 BOM 和 CRLF 额外占用的码元。 / @lang en Map a projected offset to the original, accounting for the BOM and extra CRLF code units. */
function sourceOffset(content: string, bomLength: number, offset: number): number {
  // 中文：边界每越过一个 CRLF，就向后多走一个原文码元。
  // English: Advance the raw boundary by one extra code unit for each CRLF it passes.
  let boundary = bomLength + offset;
  for (const pair of content.matchAll(/\r\n/g)) {
    if (pair.index >= boundary) break;
    boundary++;
  }
  return boundary;
}

/**
 * @lang zh-CN
 * 单次挂载中的纯文本缓冲。未改动的字符和换行逐字保留，新增换行采用原文首个分隔符（空文档为 LF）。
 * 在浏览器原生撤销/重做时回放实际替换，避免被删掉的混合换行恢复成统一格式。
 * @lang en
 * Plain-text buffer for one mounted document. Untouched characters and separators stay verbatim.
 * New breaks use the first original separator (LF for a file without breaks). Replay exact edits
 * for native undo/redo so restored mixed separators retain their original form.
 */
export class PlainTextBuffer {
  /** @lang zh-CN 把文档开头的 BOM 独立于可见文本保留。 / @lang en Keep the initial BOM separate from the visible text. */
  private readonly bomLength: number;
  /** @lang zh-CN 仅用于编辑新增的换行。 / @lang en Separator for newly edited line breaks only. */
  private readonly lineEnding: string;
  /** @lang zh-CN 原始换行形式的文档快照。 / @lang en Current document with its original separator forms. */
  private original: string;
  /** @lang zh-CN 与 textarea 同步的 LF 投影。 / @lang en LF projection synchronized with the textarea. */
  private projected: string;
  /** @lang zh-CN 只存被替换片段，以支持浏览器把多个输入合并到同一次撤销。 / @lang en Store only replaced runs so a browser undo can span multiple input events. */
  private readonly edits: TextEdit[] = [];
  /** @lang zh-CN 已应用的替换数，其后的记录可重做。 / @lang en Number of applied edits; subsequent entries can be redone. */
  private applied = 0;

  /** @lang zh-CN 以完整 UTF-8 文本建立原文与编辑值。 / @lang en Initialize the original and editable values from complete UTF-8 text. */
  constructor(content: string) {
    this.bomLength = content.startsWith("\uFEFF") ? 1 : 0;
    this.lineEnding = /\r\n|\r|\n/.exec(content)?.[0] ?? "\n";
    this.original = content;
    this.projected = project(content, this.bomLength);
  }

  /** @lang zh-CN 供磁盘保存、快照及草稿共用。 / @lang en Value for disk saves, snapshots and drafts. */
  get content(): string { return this.original; }

  /** @lang zh-CN 供 textarea 和预览使用。 / @lang en Value for the textarea and preview. */
  get value(): string { return this.projected; }

  /**
   * @lang zh-CN 应用 textarea 输入及其编辑前选区。没有选区（如部分输入法）时比较首尾公共区段。
   * @lang en Apply textarea input with its pre-edit selection, falling back to matching ends when it is unavailable, as with some IMEs.
   */
  update(value: string, inputType: string, selection?: TextSelection): void {
    if (value === this.projected) return;
    if (inputType === "historyUndo" || inputType === "historyRedo") {
      if (this.replay(value, inputType === "historyUndo" ? -1 : 1)) return;
    }

    // 中文：选区限定共同前后缀，区分相邻的相同字符或不同字节形式的换行。
    // English: The selection bounds the common ends, distinguishing adjacent identical characters or differently encoded breaks.
    let start = 0;
    const before = this.projected;
    const backwardDeletion = selection && selection.start === selection.end && inputType.endsWith("Backward")
      ? Math.max(0, before.length - value.length) : 0;
    const prefixLimit = Math.min(before.length, value.length, Math.max(0, (selection?.start ?? before.length) - backwardDeletion));
    while (start < prefixLimit && before[start] === value[start]) start++;
    let suffixLength = 0;
    const suffixLimit = before.length - Math.max(start, selection?.end ?? start);
    while (suffixLength < suffixLimit && suffixLength < value.length - start
      && before[before.length - suffixLength - 1] === value[value.length - suffixLength - 1]) suffixLength++;

    // 中文：只替换受影响的原文区段，接合处保持每个逻辑换行可独立识别。
    // English: Replace just the affected raw run and keep logical line breaks distinct at its boundaries.
    const rawStart = sourceOffset(this.original, this.bomLength, start);
    const rawEnd = sourceOffset(this.original, this.bomLength, before.length - suffixLength);
    const left = this.original.slice(0, rawStart);
    const right = this.original.slice(rawEnd);
    let inserted = value.slice(start, value.length - suffixLength).replaceAll("\n", this.lineEnding);
    if (inserted.endsWith("\r") && right.startsWith("\n")) inserted += "\r";
    if (left.endsWith("\r") && (inserted || right).startsWith("\n")) inserted = "\r" + inserted;
    const edit: TextEdit = { start: rawStart, removed: this.original.slice(rawStart, rawEnd), inserted };
    this.edits.splice(this.applied, this.edits.length - this.applied, edit);
    this.applied++;
    this.original = left + inserted + right;
    this.projected = value;
  }

  /** @lang zh-CN 以浏览器完成撤销后的值定位一次或多次输入，命中才提交历史位置。 / @lang en Locate one or more edits from the browser's post-undo value and commit only on a match. */
  private replay(value: string, direction: -1 | 1): boolean {
    let position = this.applied;
    let candidate = this.original;
    while (direction === -1 ? position > 0 : position < this.edits.length) {
      const edit = this.edits[direction === -1 ? position - 1 : position];
      const replaced = direction === -1 ? edit.inserted : edit.removed;
      const replacement = direction === -1 ? edit.removed : edit.inserted;
      candidate = candidate.slice(0, edit.start) + replacement + candidate.slice(edit.start + replaced.length);
      position += direction;
      if (project(candidate, this.bomLength) !== value) continue;
      this.applied = position;
      this.original = candidate;
      this.projected = value;
      return true;
    }
    return false;
  }
}
