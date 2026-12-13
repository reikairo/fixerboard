function statisticsPage() {
  nav("statistics");
  const ranges = { "1h": "1 hour", "24h": "24 hours", "7d": "7 days", "30d": "30 days" };
  const initial = new URLSearchParams(location.search).get("range");
  let period = Object.hasOwn(ranges, initial) ? initial : "24h";
  const number = value => value.toLocaleString("en-US");
  const time = ms => ms == null ? "—" : ms < 1000 ? ms + " ms" : (ms / 1000).toFixed(2) + " s";
  const bytes = n => n == null ? "—" : n >= 2 ** 30 ? (n / 2 ** 30).toFixed(2) + " GiB" : (n / 2 ** 20).toFixed(1) + " MiB";
  const percent = (n, total) => total ? Math.round(100 * n / total) + "%" : "—";
  const metric = (title, value, note) => `<div><span>${title}</span><strong>${value}</strong><small>${note}</small></div>`;
  const details = rows => `<dl>${rows.map(([label, value]) => `<div><dt>${label}</dt><dd>${value}</dd></div>`).join("")}</dl>`;
  app.innerHTML = `<section class="stats">
    <div class="titlebar"><div><h2>Search performance</h2><div class="meta" id="stats-time">Loading statistics…</div></div>
    <div class="row"><div role="group" aria-label="Time range">${Object.entries(ranges).map(([range, label]) =>
      `<button data-range="${range}">${label}</button>`).join("")}</div>
    <button id="stats-refresh">Refresh</button></div></div>
    <div id="stats-body"></div></section>`;
  const content = app.querySelector("#stats-body");
  const refresh = app.querySelector("#stats-refresh");
  const status = app.querySelector("#stats-time");
  const controls = app.querySelectorAll("[data-range]");
  function chart(data, title, keys, format) {
    const series = data.series;
    const date = at => new Date(at).toLocaleString(undefined, {
      ...(data.range === "1h" ? {} : { month: "short", day: "numeric" }),
      hour: "2-digit", minute: "2-digit",
    });
    const peak = Math.max(0, ...series.flatMap(s => keys.map(([key]) => s[key] ?? 0)));
    const hasValues = series.some(s => keys.some(([key]) => s[key] != null && (key !== "count" || s.count)));
    const step = 600 / series.length;
    const y = value => 142 - 133 * value / Math.max(1, peak);
    const marks = keys.map(([key], k) => {
      const color = k ? "var(--cyan)" : "var(--violet)";
      return series.map((s, i) => {
        if (s[key] == null) return "";
        const x = (i + .5) * step, top = y(s[key]);
        if (key === "count") return `<rect x="${x-step*.34}" y="${top}" width="${step*.68}" height="${142-top}" rx="1.5" fill="var(--cyan)"/>`;
        const previous = series[i - 1]?.[key];
        return (previous == null ? "" : `<line x1="${x-step}" y1="${y(previous)}" x2="${x}" y2="${top}" stroke="${color}" stroke-width="2"/>`) +
          `<circle cx="${x}" cy="${top}" r="${k ? 2.8 : 4.5}" fill="${color}"/>`;
      }).join("");
    }).join("");
    const tooltips = series.map((s, i) => `<rect x="${i*step}" width="${step}" height="146" fill="transparent"><title>${esc(date(s.at))} · ${
      keys.map(([key, label]) => label + " " + format(s[key])).join(" · ")}</title></rect>`).join("");
    return `<section class="card"><div class="stats-caption"><h3>${title}</h3>
      <span class="meta">${keys.length === 2 ? '<b>p95</b> · <b>p50</b>' : "Per " + data.bucketMinutes + " min"}</span></div>
      ${hasValues ? `<div class="stats-plot"><span>${format(peak)}</span><span>0</span>
        <svg viewBox="0 0 600 150" preserveAspectRatio="none" role="img" aria-label="${title}, peak ${format(peak)}">
        <path d="M0 9H600M0 75H600M0 142H600" fill="none" stroke="var(--edge)"/>${marks}${tooltips}</svg></div>`
        : '<div class="stats-empty">No searches in this period</div>'}
      <div class="stats-axis"><span>${esc(date(series[0].at))}</span><span>${esc(date(data.generatedAt))}</span></div></section>`;
  }
  let snapshot, paging = false, traceState = { all: false };
  function render(data) {
    const { searches: all, index, server, cache } = data;
    const reused = all.hit + all.shared, requests = reused + all.miss;
    const eta = index.etaMinutes;
    const columns = [
      ["Requests","count",number], ["p50","p50Ms",time], ["p95","p95Ms",time], ["Max","maxMs",time],
      ["Queue","queueMs",time], ["Model","modelMs",time], ["Shared wait","sharedMs",time],
      ["SQL","sqlMs",time], ["Errors","errors",number],
    ];
    const modes = Object.entries(data.modes).map(([mode, row]) =>
      `<tr><th scope="row">${esc(mode)}</th>${columns.map(([, key, format]) => `<td>${format(row[key])}</td>`).join("")}</tr>`).join("");
    content.innerHTML = `<div class="card stats-overview">
      ${metric("Searches", number(all.count), number(all.errors) + " failed")}
      ${metric("Median latency", time(all.p50Ms), "p95 " + time(all.p95Ms))}
      ${metric("Embeddings reused", percent(reused, requests), number(all.hit) + " cached · " + number(all.shared) + " shared")}
      ${metric("Index ready", percent(index.ready, index.total), number(index.ready) + " of " + number(index.total) + " fragments")}
      </div><section class="card trace-panel"></section>
      <div class="stats-pair">
      ${chart(data, "Server latency", [["p95Ms","p95"],["p50Ms","p50"]], time)}
      ${chart(data, "Search volume", [["count","Requests"]], number)}</div>
      <section class="card stats-modes"><h3>Search by mode</h3><div class="stats-scroll" tabindex="0">
      <table aria-label="Search by mode"><thead><tr><th>Mode</th>${columns.map(([name]) => `<th>${name}</th>`).join("")}</tr></thead>
      <tbody>${modes}</tbody></table></div>
      <p class="meta">Queue, model, shared wait and SQL are averages per search. Shared wait measures time spent waiting for an identical request. Percentiles are approximate.</p></section>
      <div class="stats-pair"><section class="card"><h3>Indexing</h3><div class="meta">${esc(index.model)}</div>
      <progress aria-label="Indexed fragments" value="${index.ready}" max="${index.total || 1}"></progress>
      ${details([["Waiting",number(index.waiting)],["Fragments saved", number(index.indexed)],["Indexing errors",number(index.errors)],
        ["Last 15 minutes",index.perMinute.toFixed(2) + " fragments/min"],
        ["Current run",index.activePerMinute == null ? "—" : index.activePerMinute.toFixed(2) + " fragments/min"],
        ["Estimated time left",eta === 0 ? "Up to date" : eta == null ? "—" : eta + " min"]])}
      </section><section class="card"><h3>Server</h3>
      ${details([["CPU · " + server.cpuCount + " logical cores",server.cpuPercent == null ? "—" : server.cpuPercent + "%"],
        ["Memory used",bytes(server.memoryBytes) + " / " + bytes(server.totalMemoryBytes)],["Model disk reads · last minute",bytes(server.modelReadBytes)],
        ["Database",bytes(server.databaseBytes)],["Vector table",bytes(server.vectorBytes)],
        ["Query cache",cache ? cache.entries + " / " + cache.capacity + " vectors" : "Disabled"],
        ["Embedding requests pending",cache ? cache.pending : "—"]])}</section></div>
      <p class="meta">Server resources and index coverage show current values. A dash means no measurement is available. Statistics contain no search text.</p>`;
    traceGraph(content.querySelector(".trace-panel"), data, traceState, page => {
      void update(page, snapshot);
    });
  }
  let controller;
  async function update(offset = 0, frozen = null) {
    controller?.abort();
    const request = controller = new AbortController();
    for (const button of controls) button.setAttribute("aria-pressed", String(button.dataset.range === period));
    refresh.disabled = true;
    try {
      const query = new URLSearchParams({ range: period, offset, snapshot: frozen || "new" });
      const data = await api("statistics?" + query, undefined, request.signal);
      if (request.signal.aborted) return;
      snapshot = data.snapshot;
      paging = !!frozen;
      render(data);
      status.textContent = "Updated " + new Date(data.generatedAt).toLocaleTimeString() +
        (paging ? " · Paused while browsing traces. Refresh for new searches." : " · Refreshes every minute");
    } catch (error) {
      if (request.signal.aborted) return;
      if (error.status === 409 && frozen) {
        traceState = { all: false };
        return update();
      }
      if (error.status === 401 || error.status === 403) { content.replaceChildren(); location.replace("/"); return; }
      status.textContent = "Could not update statistics. " + error.message;
    } finally {
      if (!request.signal.aborted) refresh.disabled = false;
    }
  }
  for (const button of controls) button.onclick = () => {
    snapshot = null;
    traceState = { all: false };
    period = button.dataset.range;
    history.replaceState(null, "", "?range=" + period);
    content.replaceChildren();
    status.textContent = "Loading statistics…";
    void update();
  };
  refresh.onclick = () => {
    if (paging) traceState = { all: false };
    void update();
  };
  setInterval(() => { if (!paging && !document.hidden && !refresh.disabled) void update(); }, 60000);
  return update();
}
