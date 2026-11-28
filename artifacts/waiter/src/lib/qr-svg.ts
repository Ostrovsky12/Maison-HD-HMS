import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QRCodeSVG } from "qrcode.react";

/** Inline SVG QR for print windows — generated locally, nothing leaves the device. */
export function qrSvg(value: string, size = 96): string {
  if (!value) return "";
  return renderToStaticMarkup(createElement(QRCodeSVG, { value, size, level: "M" }));
}
