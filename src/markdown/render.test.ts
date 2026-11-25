import { describe, expect, it } from "vitest";
import { getMarkdownRendererConfig, renderMarkdown } from "./render";

/**
 * 本文件的核心职责不是"Markdown 语法是否渲染正确"（那是库的事），而是**钉住安全不变量**：
 * 一旦有人把 `html` 改成 true、加了插件，或上游默认值变化导致配置漂移，这里必须变红。
 */
describe("Markdown 渲染器安全配置", () => {
  it("默认配置拒绝原始 HTML、不自动链接、不做排版替换、不断行", () => {
    expect(getMarkdownRendererConfig()).toEqual({
      html: false,
      linkify: false,
      typographer: false,
      breaks: false
    });
  });

  it("配置快照是冻结副本，调用方改不动单例", () => {
    const config = getMarkdownRendererConfig();
    expect(Object.isFrozen(config)).toBe(true);
  });
});

describe("原始 HTML 不进入输出", () => {
  it("块级原始 HTML 被转义为文本而非生成元素", () => {
    const html = renderMarkdown('<div class="x">raw</div>');
    // 中文：断言"没有真的 div 元素被生成"——输出里只允许出现转义后的字面量。
    // English: Assert no real div element is produced — only the escaped literal may appear.
    expect(html).not.toContain("<div class=");
    expect(html).toContain("&lt;div");
  });

  it("脚本标签被转义，无法形成可执行标签", () => {
    const html = renderMarkdown('<script>alert(1)</script>');
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("内联事件处理器属性不会成为真实属性", () => {
    const html = renderMarkdown('<img src=x onerror="alert(1)">');
    expect(html).not.toContain("onerror=\"alert(1)\"");
    expect(html).toContain("&lt;img");
  });
});

describe("链接协议白名单", () => {
  // 中文：断言的正确靶子是「有没有生成可点击元素 / href 属性」，不是「输出里是否出现该协议字符串」——
  //       被拒绝的链接语法会退化为**普通文本**，协议字符串当然还在（以纯文本形式）。断言字符串不存在
  //       会写出一个必然失败的测试，而它看起来像是在测安全。
  // English: The right target is "was a clickable element / href produced", NOT "does the scheme
  //          string appear in the output" — a rejected link syntax degrades to **plain text**, so the
  //          scheme string is still there, harmlessly. Asserting its absence writes a test that must
  //          fail while looking like it checks security.
  it("javascript: 链接不生成 href", () => {
    const html = renderMarkdown("[click](javascript:alert(1))");
    expect(html).not.toContain("<a ");
    expect(html).not.toContain("href=");
    // 中文：退化为普通文本后仍是可读的字面量——这是预期行为，不是缺陷。
    // English: Degrading to plain text keeps it as a literal string — expected, not a defect.
    expect(html).toContain("javascript:alert(1)");
  });

  it("vbscript: 与 file: 链接不生成 href", () => {
    for (const source of ["[a](vbscript:x)", "[a](file:///C:/Windows/win.ini)"]) {
      const html = renderMarkdown(source);
      expect(html).not.toContain("<a ");
      expect(html).not.toContain("href=");
    }
  });

  it("http(s) 链接正常保留", () => {
    const html = renderMarkdown("[site](https://example.com)");
    expect(html).toContain('href="https://example.com"');
  });

  it("内嵌 data: 图片被允许，但非图片 data: 不生成 img", () => {
    const allowed = renderMarkdown("![x](data:image/png;base64,AAAA)");
    expect(allowed).toContain('src="data:image/png;base64,AAAA"');

    // 中文：非图片 data: 必须不生成 <img>；同样按"无元素"断言而非"无字符串"。
    // English: A non-image data: must not produce <img>; again assert "no element", not "no string".
    const dropped = renderMarkdown("![x](data:text/html;base64,AAAA)");
    expect(dropped).not.toContain("<img");
    expect(dropped).not.toContain("src=");
  });
});

describe("常规 Markdown 语法正常渲染", () => {
  it("标题、强调、列表、代码块", () => {
    expect(renderMarkdown("# 标题")).toContain("<h1>标题</h1>");
    expect(renderMarkdown("**粗体**")).toContain("<strong>粗体</strong>");
    expect(renderMarkdown("- 一\n- 二")).toContain("<li>一</li>");
    expect(renderMarkdown("```\ncode\n```")).toContain("<code>code");
  });

  it("渲染是纯函数：同输入同输出", () => {
    const input = "# t\n\n- a\n- b";
    expect(renderMarkdown(input)).toBe(renderMarkdown(input));
  });
});