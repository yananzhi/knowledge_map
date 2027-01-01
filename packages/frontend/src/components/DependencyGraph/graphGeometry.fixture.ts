import { vi } from "vitest";

/** jsdom 缺少 SVG 尺寸；画布首次自适应时 d3-zoom 会读取 baseVal。 */
export function stubGraphGeometry(width: number, height: number): void {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, width, height));
  Object.defineProperties(SVGSVGElement.prototype, {
    viewBox: { configurable: true, get: () => ({ baseVal: { x: 0, y: 0, width, height } }) },
    width: { configurable: true, get: () => ({ baseVal: { value: width } }) },
    height: { configurable: true, get: () => ({ baseVal: { value: height } }) },
  });
}
