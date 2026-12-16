// Upgrade only visible Mermaid fences, including those added after navigation.
(() => {
  const ru = document.documentElement.lang === "ru";
  let frame, channel;
  let queue = Promise.resolve();

  function render(text) {
    return new Promise((resolve, reject) => {
      const { port1, port2 } = new MessageChannel();
      const timer = setTimeout(() => {
        port1.close();
        channel.close();
        frame.remove();
        frame = null;
        reject();
      }, 15000);
      port1.onmessage = ({ data }) => {
        clearTimeout(timer);
        port1.close();
        if (typeof data === "string") resolve(data);
        else reject();
      };
      const send = () => channel.postMessage(text, [port2]);
      if (frame) return send();
      frame = document.createElement("iframe");
      // Mermaid measures live SVG labels. display:none would yield zero sizes.
      frame.className = "diagram-renderer";
      frame.tabIndex = -1;
      frame.setAttribute("aria-hidden", "true");
      frame.sandbox = "allow-scripts";
      frame.src = "/diagram.html";
      // Give the opaque frame a dedicated channel. Only the initial handshake
      // uses a wildcard origin, never send content to a navigated window.
      const connection = new MessageChannel();
      channel = connection.port1;
      frame.addEventListener(
        "load",
        () => {
          frame.contentWindow.postMessage(null, "*", [connection.port2]);
          send();
        },
        { once: true },
      );
      document.body.append(frame);
    });
  }

  async function upgrade(pre) {
    if (!pre.isConnected) return;
    const source = pre.textContent;
    try {
      const svg = await render(source);
      if (!pre.isConnected) return;
      // An image document cannot run scripts or load external resources.
      const image = new Image();
      image.alt = ru ? "Диаграмма Mermaid" : "Mermaid diagram";
      const url = URL.createObjectURL(
        new Blob([svg], { type: "image/svg+xml" }),
      );
      try {
        image.src = url;
        await image.decode();
      } finally {
        URL.revokeObjectURL(url);
      }
      if (!pre.isConnected) return;
      const box = document.createElement("div");
      box.className = "diagram";
      const view = document.createElement("div");
      view.className = "diagram-view";
      view.tabIndex = 0;
      view.append(image);
      const toggle = document.createElement("button");
      toggle.type = "button";
      function showSource(visible) {
        pre.hidden = !visible;
        view.hidden = visible;
        toggle.textContent = visible
          ? ru
            ? "Схема"
            : "Diagram"
          : ru
            ? "Исходник"
            : "Source";
      }
      toggle.onclick = () => showSource(pre.hidden);
      showSource(false);
      pre.replaceWith(box);
      box.append(toggle, view, pre);
    } catch {
      const note = document.createElement("small");
      note.className = "diagram-error";
      note.textContent = ru
        ? "Не удалось показать схему Mermaid. Ниже её исходник."
        : "Could not display the Mermaid diagram. Source shown below.";
      pre.before(note);
    }
  }

  const visible = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      visible.unobserve(entry.target);
      processed.add(entry.target);
      queue = queue.then(() => upgrade(entry.target));
    }
  });
  const processed = new WeakSet();
  function scan(root) {
    if (root.nodeType !== Node.ELEMENT_NODE) return;
    for (const code of root.querySelectorAll(
      'pre > code[class~="language-mermaid" i]',
    )) {
      const pre = code.parentElement;
      if (processed.has(pre)) continue;
      visible.observe(pre);
    }
  }
  scan(document.body);
  new MutationObserver((changes) => {
    for (const change of changes) {
      for (const node of change.removedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        if (node.matches("pre")) visible.unobserve(node);
        node.querySelectorAll("pre").forEach((pre) => visible.unobserve(pre));
      }
      change.addedNodes.forEach(scan);
    }
  }).observe(document.body, { childList: true, subtree: true });
})();
