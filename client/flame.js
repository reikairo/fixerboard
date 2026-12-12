// Each frame is a contiguous interval in one request, or a stack total
// across all requests. Only the individual view has a time axis.
function traceGraph(panel, data, state, loadPage) {
  const { count, items, offset, more, profiles } = data.traces;
  const duration = us => us < 1000 ? us + " µs" : us < 1e6 ? (us / 1000).toFixed(2) + " ms" : (us / 1e6).toFixed(3) + " s";
  const name = { text: "Text", semantic: "Semantic", combined: "Combined" };
  const source = { issues: "Issue list", selection: "Selection", similar: "Similarity API" };
  const cache = { hit: "Cache hit", miss: "Cache miss", shared: "Shared calculation" };
  const label = { application: "Handler", lookup: "Cache lookup", queue: "Encoder queue",
    model: "Model call", shared: "Shared wait", vectorSupport: "Check pgvector",
    issuePage: "Fetch results", rankedPage: "Rank and fetch", recount: "Count results", lexical: "Lexical ranking",
    nearest: "Vector ranking", statement: "Statement" };
  const group = stage => stage === "application" ? "Handler" :
    ["lookup","queue","model","shared"].includes(stage) ? "Embedding" : "PostgreSQL";
  function branch(title, kind, children) {
    return { title, kind, children, us: children.reduce((sum, c) => sum + c.us, 0) };
  }
  function stages(spans, combined) {
    const groups = [];
    for (const [stage, us] of spans) {
      const kind = group(stage);
      let parent = combined ? groups.find(f => f.kind === kind) : groups.at(-1);
      if (parent?.kind !== kind) {
        parent = branch(kind, kind, []);
        groups.push(parent);
      }
      parent.us += us;
      if (kind !== "Handler") parent.children.push({ title: label[stage], kind, us, children: [] });
    }
    return groups;
  }
  const describe = t => [new Date(t.at).toLocaleString(), name[t.mode], source[t.source], cache[t.cache],
    t.failed ? "Failed" : "", "#" + t.id.slice(0,8)].filter(Boolean).join(" · ");
  const summary = count.toLocaleString() + " of " + data.searches.count.toLocaleString() + " searches traced";
  panel.innerHTML = `<div class="stats-caption"><h3>Search flame graph</h3><span class="meta">${summary}</span></div>`;
  if (!items.length && offset) return loadPage(0);
  if (!count || !items.length) {
    panel.insertAdjacentHTML("beforeend", '<p class="meta">No traces in this period. Tracing starts with the first search after the update.</p>');
    return;
  }
  if (state.pinned && state.pinned.at < data.series[0].at) {
    state.pinned = null;
    if (offset) return loadPage(0);
  }
  if (state.page) {
    state.pinned = items[0];
    state.page = false;
  }
  const current = state.pinned || items[0];
  const choices = state.pinned && !items.some(t => t.id === current.id) ? [current, ...items] : items;
  panel.insertAdjacentHTML("beforeend", `<div class="trace-tools">
    <div role="group" aria-label="Trace view">
    <button data-view="slowest" aria-pressed="${!state.all && !state.pinned}">Slowest</button>
    <button data-view="all" aria-pressed="${state.all}">All requests</button></div>
    <select aria-label="Choose a request"><option value="" disabled>Choose a request…</option>
      ${choices.map(t => `<option value="${esc(t.id)}">${duration(t.us)} · ${esc(describe(t))}</option>`).join("")}
    </select>
    ${offset || more ? `<div class="row"><button data-prev ${offset ? "" : "disabled"} aria-label="Previous requests">‹</button>
      <span class="meta">${offset+1}–${offset+items.length}</span>
      <button data-next ${more ? "" : "disabled"} aria-label="More requests">›</button></div>` : ""}
    </div><div class="trace-summary"><strong></strong><span class="meta"></span></div>
    <div class="flame" role="group" aria-label="Search stages"></div>
    <div class="trace-foot"><span class="meta"></span><button hidden>Reset zoom</button></div>
    <details><summary>Stage timings</summary><div class="trace-rows"></div></details>`);
  const select = panel.querySelector("select");
  select.value = state.pinned?.id ?? "";
  function choose(all, pinned) {
    state.all = all;
    state.page = false;
    state.pinned = pinned;
    traceGraph(panel, data, state, loadPage);
  }
  panel.querySelector("[data-view=slowest]").onclick = () => {
    if (offset) { state.all = false; state.pinned = null; loadPage(0); }
    else choose(false, null);
  };
  panel.querySelector("[data-view=all]").onclick = () => choose(true, null);
  select.onchange = () => choose(false, choices.find(t => t.id === select.value));
  if (offset || more) {
    const next = delta => { state.all = false; state.page = true; loadPage(offset + delta); };
    panel.querySelector("[data-prev]").onclick = () => next(-data.traces.pageSize);
    panel.querySelector("[data-next]").onclick = () => next(data.traces.pageSize);
  }
  const root = state.all ? branch("All requests", "Root",
    Object.entries(profiles).filter(([, p]) => p.count).map(([mode,p]) =>
      branch(name[mode] + " · " + p.count, "Mode", stages(Object.entries(p.stages), true)))) :
    branch(name[current.mode] + " search", "Root", stages(current.spans, false));
  panel.querySelector(".trace-summary strong").textContent = duration(root.us);
  panel.querySelector(".trace-summary span").textContent = state.all
    ? "Cumulative time across " + count + " searches · Grouped by mode and stage" : describe(current);
  const plot = panel.querySelector(".flame"), note = panel.querySelector(".trace-foot span");
  const reset = panel.querySelector(".trace-foot button"), rows = panel.querySelector(".trace-rows");
  const info = f => f.title + " · " + duration(f.us) + " · " + (100 * f.us / root.us).toFixed(2) + "% of total";
  function draw(focus) {
    plot.replaceChildren();
    reset.hidden = focus === root;
    const hint = focus !== root ? "Zoomed to " + info(focus) :
      (state.all ? "Width shows cumulative time." : "Time runs from left to right.") + " Select a block to zoom.";
    note.textContent = hint;
    let levels = 0;
    function place(frame, left, depth) {
      levels = Math.max(levels, depth + 1);
      const bar = document.createElement("button");
      bar.dataset.kind = frame.kind;
      bar.style.left = (100 * left / focus.us) + "%";
      bar.style.width = (100 * frame.us / focus.us) + "%";
      bar.style.bottom = (depth * 32) + "px";
      bar.title = info(frame);
      bar.setAttribute("aria-label", bar.title);
      const text = document.createElement("span");
      text.textContent = frame.title;
      const value = document.createElement("span");
      value.textContent = " · " + duration(frame.us);
      bar.append(text, value);
      bar.onmouseenter = bar.onfocus = () => { note.textContent = bar.title; };
      bar.onmouseleave = bar.onblur = () => { note.textContent = hint; };
      bar.onclick = () => draw(frame === focus ? root : frame);
      plot.append(bar);
      for (const child of frame.children) {
        place(child, left, depth + 1);
        left += child.us;
      }
    }
    place(focus, 0, 0);
    plot.style.height = levels * 32 + "px";
  }
  function list(frame, path) {
    if (frame.children.length) {
      for (const child of frame.children) list(child, [...path, frame.title]);
    } else {
      const button = document.createElement("button");
      button.textContent = [...path.slice(1), info(frame)].join(" › ");
      button.onclick = () => draw(frame);
      rows.append(button);
    }
  }
  list(root, []);
  reset.onclick = () => draw(root);
  draw(root);
}
