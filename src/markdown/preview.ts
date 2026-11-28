/** @lang zh-CN 将 Markdown 渲染结果约束为只读的同容器预览。 / @lang en Constrain rendered Markdown to a read-only, same-container preview. */
import { tf, t } from "../ui/strings";
import { renderMarkdown } from "./render";

/** @lang zh-CN 由原生层校验相对路径并返回内联图片。 / @lang en Resolve a relative path through the native boundary as an inline image. */
export type PreviewImageResolver = (baseDir: string, relativePath: string) => Promise<string | null>;

/** @lang zh-CN 从 Markdown URL 提取本地相对图片路径，协议、绝对路径和非法编码均无须读盘。 / @lang en Extract a local relative image path; schemes, absolute paths and malformed escapes require no read. */
function relativeImagePath(reference: string): string | null {
  try {
    const path = decodeURIComponent(reference.split(/[?#]/, 1)[0]);
    return !/^(?:[a-z][a-z\d+.-]*:|[\\/])/i.test(path) && /\.(?:png|jpe?g|gif|webp|svg|bmp|ico)$/i.test(path) ? path : null;
  } catch {
    return null;
  }
}

/** @lang zh-CN 展示缺图原因及原引用；文档文字只作为文本节点进入 DOM。 / @lang en Show a missing-image label and original reference, inserting document data as text nodes. */
function missingImage(image: HTMLImageElement, reference: string): HTMLElement {
  const placeholder = document.createElement("span");
  placeholder.className = "markdown-preview__missing";
  placeholder.textContent = image.alt ? tf("图片不可用 · {alt}", { alt: image.alt }) : t("图片不可用");
  const path = document.createElement("small");
  path.textContent = reference;
  placeholder.append(path);
  return placeholder;
}

/**
 * @lang zh-CN
 * 在惰性模板内处理渲染结果，移除链接导航并在挂载前替换图片 URL。未解析资源不会发请求。
 * @lang en
 * Process renderer output inside an inert template. Disable navigation and replace image URLs before
 * mounting so unresolved resources never load.
 */
export async function buildMarkdownPreview(
  markdown: string,
  baseDir: string | null,
  resolve: PreviewImageResolver
): Promise<DocumentFragment> {
  const template = document.createElement("template");
  template.innerHTML = renderMarkdown(markdown);
  // 中文：保留链接文案与内嵌节点，不给 URL 生成可聚焦或可点击的入口。
  // English: Retain the label and inline children without a focusable or navigable URL.
  for (const link of template.content.querySelectorAll("a")) {
    const label = document.createElement("span");
    label.className = "markdown-preview__link";
    label.title = t("预览中无法打开链接");
    label.append(...link.childNodes);
    link.replaceWith(label);
  }

  // 中文：调用方只在异步处理完成后挂载片段，模板中的原始 src 不会接触实时 DOM。
  // English: The caller mounts only after resolution; original src values never reach the live DOM.
  await Promise.all(Array.from(template.content.querySelectorAll<HTMLImageElement>("img[src]"), async (image) => {
    const reference = image.getAttribute("src")!;
    const path = relativeImagePath(reference);
    const resolved = baseDir && path ? await resolve(baseDir, path).catch(() => null) : null;
    if (resolved?.startsWith("data:image/")) image.src = resolved;
    else image.replaceWith(missingImage(image, reference));
  }));
  return template.content;
}
