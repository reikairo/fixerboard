// Runs only in an opaque sandbox. Never add diagram markup to the host page.
mermaid.initialize({
  startOnLoad: false,
  securityLevel: "strict",
  suppressErrorRendering: true,
  htmlLabels: false,
  maxEdges: 250,
  maxTextSize: 20000,
});
window.addEventListener(
  "message",
  ({ source, ports }) => {
    if (source === parent && ports[0]) ports[0].onmessage = draw;
  },
  { once: true },
);

async function draw({ data, ports }) {
  const port = ports[0];
  try {
    // Diagrams cannot supply initialization settings or front matter.
    if (data.length > 20000 || /%%\s*\{|^\s*---/.test(data)) throw Error();
    const { svg } = await mermaid.render("drawing", data);
    const root = new DOMParser().parseFromString(
      svg,
      "image/svg+xml",
    ).documentElement;
    if (root.localName !== "svg") throw Error();
    const { width, height } = root.viewBox.baseVal;
    if (!(width > 0 && height > 0 && width * height < 32000000)) throw Error();
    root.removeAttribute("style");
    root.setAttribute("width", Math.ceil(width));
    root.setAttribute("height", Math.ceil(height));
    port.postMessage(new XMLSerializer().serializeToString(root));
  } catch {
    port.postMessage(null);
  } finally {
    port.close();
  }
}
