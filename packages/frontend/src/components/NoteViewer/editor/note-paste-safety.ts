
const removableElements = "script, style, iframe, object, embed, link, base, meta, svg, video, audio, source, track";
const removableAttributes = new Set(["src", "srcset", "poster", "background", "style", "xlink:href"]);

export function sanitizePastedHtml(html: string): string {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  parsed.body.querySelectorAll(removableElements).forEach((element) => element.remove());

  parsed.body.querySelectorAll("img").forEach((image) => {
    const label = image.getAttribute("alt")?.trim();
    image.replaceWith(parsed.createTextNode(label ? `[图片: ${label}]` : "[图片]"));
  });

  parsed.body.querySelectorAll("*").forEach((element) => {
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase();
      const value = attribute.value.trim().toLowerCase();
      if (name.startsWith("on") || removableAttributes.has(name)) {
        element.removeAttribute(attribute.name);
      } else if (name === "href" && /^(javascript|vbscript|file|data):/.test(value)) {
        element.removeAttribute(attribute.name);
      }
    }
  });

  return parsed.body.innerHTML;
}
