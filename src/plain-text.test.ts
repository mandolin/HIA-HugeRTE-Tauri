/** @lang zh-CN 文本编辑区与磁盘之间的保真回归。 / @lang en Fidelity regressions between the text editor and disk. */
import { describe, expect, it } from "vitest";
import { PlainTextBuffer } from "./plain-text";

describe("plain-text buffer", () => {
  it("projects line endings and the BOM for editing while retaining the original bytes", () => {
    const original = "\uFEFFone\r\ntwo\rthree\nfour";
    const buffer = new PlainTextBuffer(original);
    expect(buffer.value).toBe("one\ntwo\nthree\nfour");
    expect(buffer.content).toBe(original);
  });

  it("keeps mixed separators outside the edited range and uses the original style for new lines", () => {
    const buffer = new PlainTextBuffer("\uFEFFone\r\ntwo\rthree\nfour");
    buffer.update("one\ntwo\nnew\nthree\nfour", "insertFromPaste", { start: 8, end: 8 });
    expect(buffer.content).toBe("\uFEFFone\r\ntwo\rnew\r\nthree\nfour");
    buffer.update("ONE\ntwo\nnew\nthree\nfour", "insertText", { start: 0, end: 3 });
    expect(buffer.content).toBe("\uFEFFONE\r\ntwo\rnew\r\nthree\nfour");
  });

  it("uses the native selection to distinguish identical adjacent line breaks", () => {
    const buffer = new PlainTextBuffer("one\r\n\n\rlast");
    buffer.update("one\n\nlast", "deleteContentForward", { start: 4, end: 4 });
    expect(buffer.content).toBe("one\r\n\rlast");
    buffer.update("one\n\n\nlast", "historyUndo");
    expect(buffer.content).toBe("one\r\n\n\rlast");
    buffer.update("one\n\nlast", "historyRedo");
    expect(buffer.content).toBe("one\r\n\rlast");
    const backward = new PlainTextBuffer("one\r\n\n\rlast");
    backward.update("one\n\nlast", "deleteContentBackward", { start: 4, end: 4 });
    expect(backward.content).toBe("one\n\rlast");
  });

  it("restores original bytes across grouped native undo and redo", () => {
    const buffer = new PlainTextBuffer("a\r\nb\rc");
    buffer.update("ab\nc", "deleteContentBackward", { start: 2, end: 2 });
    buffer.update("ab\ncd", "insertText", { start: 4, end: 4 });
    buffer.update("a\nb\nc", "historyUndo");
    expect(buffer.content).toBe("a\r\nb\rc");
    buffer.update("ab\ncd", "historyRedo");
    expect(buffer.content).toBe("ab\rcd");
  });

  it("keeps two displayed breaks when a removed character brings CR and LF together", () => {
    const buffer = new PlainTextBuffer("one\rtwo\nlast");
    buffer.update("one\n\nlast", "deleteContentBackward", { start: 4, end: 7 });
    expect(buffer.content).toBe("one\r\r\nlast");
    buffer.update("one\ntwo\nlast", "historyUndo");
    expect(buffer.content).toBe("one\rtwo\nlast");
    const inserted = new PlainTextBuffer("one\rtwo\nlast");
    inserted.update("one\ntwo\n\nlast", "insertLineBreak", { start: 7, end: 7 });
    expect(inserted.content).toBe("one\rtwo\r\r\nlast");
  });

  it("retains a BOM-only document and restores trailing newline changes", () => {
    const buffer = new PlainTextBuffer("\uFEFF");
    buffer.update("a\n", "insertText");
    expect(buffer.content).toBe("\uFEFFa\n");
    buffer.update("a", "deleteContentBackward");
    expect(buffer.content).toBe("\uFEFFa");
    buffer.update("a\n", "historyUndo");
    expect(buffer.content).toBe("\uFEFFa\n");
  });
});
