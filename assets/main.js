/* GitHub Pages friendly: plain JS + D3 + TopoJSON via CDN.
   - black background
   - white world outline
   - purple conference dots (from CSV coordinates)
   - white labels (abbr)
   - rectangular tooltip on hover
   - clustering for near-overlapping points; labels distributed around dot
   - click pins tooltip and shows full details for all conferences in that cluster
*/

(() => {
  const CSV_URL = "./data/conferences.csv";
  const WORLD_URL = "https://cdn.jsdelivr.net/npm/world-atlas@2/land-110m.json";

  const svg = d3.select("#map");
  const tooltip = document.getElementById("tooltip");

  /** app state */
  const state = {
    land: null,
    recordsRaw: [],
    records: [],        // flattened (one per coordinate pair)
    clusters: [],
    pinnedClusterId: null,
  };

  // Global: ESC closes pinned tooltip (do this once, not per re-render)
  window.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (!state.pinnedClusterId) return;
    state.pinnedClusterId = null;
    hideTooltip();
    render();
  });

  /** ---------- utilities ---------- */

  function escapeHtml(value) {
    const s = String(value ?? "");
    return s
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#039;");
  }

  function splitByPlus(s) {
    // For multi-location strings: "A (main) + B (satellite)"
    return String(s ?? "")
      .split("+")
      .map(x => x.trim())
      .filter(Boolean);
  }

  function splitCoordinatePairs(s) {
    // "lat, lon; lat, lon"
    return String(s ?? "")
      .split(";")
      .map(x => x.trim())
      .filter(Boolean);
  }

  function parseLatLon(pair) {
    const parts = String(pair).split(",").map(x => x.trim());
    if (parts.length < 2) return null;
    const lat = Number(parts[0]);
    const lon = Number(parts[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    return { lat, lon };
  }

  function topicsToTags(topicsStr) {
    const tokens = String(topicsStr ?? "")
      .split(/\s+/)
      .map(t => t.trim())
      .filter(t => t.startsWith("#"));
    const uniq = Array.from(new Set(tokens));
    return uniq.slice(0, 12); // to keep tooltip compact
  }

  function rectToPageXY(svgEl, x, y) {
    const rect = svgEl.getBoundingClientRect();
    return { pageX: rect.left + x, pageY: rect.top + y };
  }

  function setTooltipPosition(pageX, pageY) {
    // keep tooltip within viewport
    const pad = 10;
    const maxX = window.innerWidth - pad;
    const maxY = window.innerHeight - pad;

    tooltip.classList.remove("hidden");
    tooltip.style.left = `${Math.min(pageX + 12, maxX)}px`;
    tooltip.style.top  = `${Math.min(pageY + 12, maxY)}px`;

    // after render, if overflow, nudge back
    const box = tooltip.getBoundingClientRect();
    let left = parseFloat(tooltip.style.left);
    let top  = parseFloat(tooltip.style.top);

    if (box.right > window.innerWidth - pad) left -= (box.right - (window.innerWidth - pad));
    if (box.bottom > window.innerHeight - pad) top -= (box.bottom - (window.innerHeight - pad));
    if (left < pad) left = pad;
    if (top < pad) top = pad;

    tooltip.style.left = `${left}px`;
    tooltip.style.top  = `${top}px`;
  }

  function hideTooltip() {
    tooltip.classList.add("hidden");
    tooltip.setAttribute("aria-hidden", "true");
    tooltip.classList.remove("tooltip--hover", "tooltip--pinned");
    tooltip.innerHTML = "";
  }

  function setTooltipPinned(pinned) {
    tooltip.classList.toggle("tooltip--pinned", pinned);
    tooltip.classList.toggle("tooltip--hover", !pinned);
    tooltip.setAttribute("aria-hidden", pinned ? "false" : "true");
  }

  function labelOffset(i, n) {
    // Fixed, readable positions for small clusters; radial fallback for bigger.
    const base = [
      { dx: 12, dy: 0,  anchor: "start"  }, // right
      { dx: -12,dy: 0,  anchor: "end"    }, // left
      { dx: 0,  dy: -14,anchor: "middle" }, // top
      { dx: 0,  dy: 16, anchor: "middle" }, // bottom
      { dx: 12, dy: -14,anchor: "start"  }, // top-right
      { dx: -12,dy: -14,anchor: "end"    }, // top-left
      { dx: 12, dy: 16, anchor: "start"  }, // bottom-right
      { dx: -12,dy: 16, anchor: "end"    }, // bottom-left
    ];

    if (n <= base.length) return base[i];

    const angle = (i / n) * Math.PI * 2;
    const r = 16;
    const dx = Math.cos(angle) * r;
    const dy = Math.sin(angle) * r;
    return { dx, dy, anchor: dx >= 0 ? "start" : "end" };
  }

  function forceAvoidMarkers(markers) {
    let nodes = [];
    function force(alpha) {
      nodes.forEach((n) => {
        const labelRadius = Math.max(n.width, n.height) / 2;
        markers.forEach((m) => {
          const dx = n.x - m.x;
          const dy = n.y - m.y;
          const dist = Math.hypot(dx, dy) || 1e-6;
          const minDist = m.r + labelRadius + 12;
          if (dist < minDist) {
            const push = ((minDist - dist) / dist) * 0.7 * alpha;
            n.vx += dx * push;
            n.vy += dy * push;
          }
        });
      });
    }
    force.initialize = (_) => { nodes = _; };
    return force;
  }

  function layoutLabels(labels, width, height, markers) {
    const collisionPad = 10;
    const bgPad = 3;
    const nodes = [];
    labels.each(function (d) {
      const g = d3.select(this);
      const text = g.select("text");
      const line = g.select("line");
      const rect = g.select("rect");
      const x = Number(text.attr("x"));
      const y = Number(text.attr("y"));
      const box = text.node().getBBox();
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;

      nodes.push({
        d,
        text,
        line,
        rect,
        x: cx,
        y: cy,
        tx: cx,
        ty: cy,
        width: box.width + collisionPad,
        height: box.height + collisionPad,
        xOffset: cx - x,
        yOffset: cy - y,
        markerX: d.x0,
        markerY: d.y0,
        markerR: d.markerR,
      });
    });

    const sim = d3.forceSimulation(nodes)
      .force("x", d3.forceX(d => d.tx).strength(0.6))
      .force("y", d3.forceY(d => d.ty).strength(0.6))
      .force("collide", d3.forceCollide(d => Math.hypot(d.width, d.height) / 2).iterations(2))
      .force("charge", d3.forceManyBody().strength(-6))
      .force("avoid", forceAvoidMarkers(markers))
      .stop();

    for (let i = 0; i < 220; i += 1) sim.tick();

    // final pairwise separation pass to eliminate overlaps
    for (let iter = 0; iter < 6; iter += 1) {
      let moved = false;
      for (let i = 0; i < nodes.length; i += 1) {
        const a = nodes[i];
        for (let j = i + 1; j < nodes.length; j += 1) {
          const b = nodes[j];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const overlapX = (a.width + b.width) / 2 - Math.abs(dx);
          const overlapY = (a.height + b.height) / 2 - Math.abs(dy);
          if (overlapX > 0 && overlapY > 0) {
            const sepX = overlapX / 2 + 2;
            const sepY = overlapY / 2 + 2;
            const dirX = dx === 0 ? ((i + j) % 2 === 0 ? 1 : -1) : Math.sign(dx);
            const dirY = dy === 0 ? ((i + j) % 2 === 0 ? -1 : 1) : Math.sign(dy);
            if (overlapX < overlapY) {
              a.x -= dirX * sepX;
              b.x += dirX * sepX;
            } else {
              a.y -= dirY * sepY;
              b.y += dirY * sepY;
            }
            moved = true;
          }
        }
      }
      if (!moved) break;
    }

    nodes.forEach((n) => {
      const pad = 6;
      const halfW = n.width / 2;
      const halfH = n.height / 2;
      let cx = Math.max(pad + halfW, Math.min(width - pad - halfW, n.x));
      let cy = Math.max(pad + halfH, Math.min(height - pad - halfH, n.y));
      for (let i = 0; i < 3; i += 1) {
        let moved = false;
        const labelRadius = Math.max(n.width, n.height) / 2;
        markers.forEach((m) => {
          const dx = cx - m.x;
          const dy = cy - m.y;
          const dist = Math.hypot(dx, dy) || 1e-6;
          const minDist = m.r + labelRadius + 12;
          if (dist < minDist) {
            const k = (minDist - dist) / dist;
            cx += dx * k;
            cy += dy * k;
            moved = true;
          }
        });
        if (!moved) break;
        cx = Math.max(pad + halfW, Math.min(width - pad - halfW, cx));
        cy = Math.max(pad + halfH, Math.min(height - pad - halfH, cy));
      }
      const textX = cx - n.xOffset;
      const textY = cy - n.yOffset;
      n.text.attr("x", textX).attr("y", textY);
      n.line.attr("x2", textX).attr("y2", textY);

      const box = n.text.node().getBBox();
      n.rect
        .attr("x", box.x - bgPad)
        .attr("y", box.y - bgPad)
        .attr("width", box.width + bgPad * 2)
        .attr("height", box.height + bgPad * 2);
    });
  }

  /** ---------- tooltip html ---------- */

  function conferenceHtml(conf) {
    const abbr = escapeHtml(conf.abbr);
    const full = escapeHtml(conf.full_name);
    const loc  = escapeHtml(conf.location);
    const dates = escapeHtml(conf.dates);
    const url  = conf.url_2025 ? escapeHtml(conf.url_2025) : "";

    const tags = topicsToTags(conf.topics)
      .map(t => `<span class="tag">${escapeHtml(t)}</span>`)
      .join("");

    const linkHtml = url
      ? `<div class="conf__meta"><span class="k">URL:</span> <a href="${url}" target="_blank" rel="noopener noreferrer">${abbr}</a></div>`
      : "";

    return `
      <div class="conf">
        <div class="conf__abbr">${abbr}</div>
        <div class="conf__full">${full}</div>
        <div class="conf__meta"><span class="k">Где:</span> ${loc}</div>
        <div class="conf__meta"><span class="k">Даты:</span> ${dates}</div>
        ${linkHtml}
        ${tags ? `<div class="conf__tags">${tags}</div>` : ""}
      </div>
    `;
  }

  function tooltipHtmlForCluster(cluster, mode) {
    // mode: "hover" | "pinned"
    const n = cluster.members.length;

    if (n === 1) {
      const conf = cluster.members[0];
      const header = `
        <div class="tooltip__header">
          <div class="tooltip__title">${escapeHtml(conf.abbr)}</div>
          ${mode === "pinned" ? `<button class="tooltip__close" data-action="close">×</button>` : ""}
        </div>
      `;
      return header + conferenceHtml(conf);
    }

    if (mode === "hover") {
      const list = cluster.members
        .slice(0, 8)
        .map(m => `<span class="tag">${escapeHtml(m.abbr)}</span>`)
        .join("");
      const more = n > 8 ? `<span class="tag">+${n - 8}</span>` : "";
      return `
        <div class="tooltip__header">
          <div class="tooltip__title">${n} конференции в одной точке</div>
        </div>
        <div class="conf__meta" style="margin-top:0;color:rgba(255,255,255,0.8)">
          Клик по точке — показать детали.
        </div>
        <div class="conf__tags" style="margin-top:10px">${list}${more}</div>
      `;
    }

    // pinned: show full list
    const header = `
      <div class="tooltip__header">
        <div class="tooltip__title">${n} конференции в одной точке</div>
        <button class="tooltip__close" data-action="close">×</button>
      </div>
    `;

    return header + cluster.members.map(conferenceHtml).join("");
  }

  /** ---------- clustering ---------- */

  function clusterByDistance(points, thresholdPx) {
    const clusters = [];
    const thr2 = thresholdPx * thresholdPx;

    for (const p of points) {
      let best = null;

      for (const c of clusters) {
        const dx = p.x - c.x;
        const dy = p.y - c.y;
        if (dx*dx + dy*dy <= thr2) {
          best = c;
          break;
        }
      }

      if (!best) {
        clusters.push({
          id: `c${clusters.length}`,
          x: p.x,
          y: p.y,
          members: [p],
        });
      } else {
        best.members.push(p);
        // update centroid (simple incremental mean)
        const n = best.members.length;
        best.x = best.x + (p.x - best.x) / n;
        best.y = best.y + (p.y - best.y) / n;
      }
    }

    return clusters;
  }

  /** ---------- data prep ---------- */

  function flattenCsvRows(rows) {
    const out = [];
    rows.forEach((row, rowIdx) => {
      const coordPairs = splitCoordinatePairs(row.coordinates);
      const locParts   = splitByPlus(row.location);
      coordPairs.forEach((pair, i) => {
        const ll = parseLatLon(pair);
        if (!ll) return;
        out.push({
          _rid: `${rowIdx}:${i}`, // internal id
          abbr: row.abbr,
          full_name: row.full_name,
          location: (locParts[i] || row.location || "").trim(),
          dates: row.dates,
          topics: row.topics,
          url_2025: row.url_2025,
          lat: ll.lat,
          lon: ll.lon,
        });
      });
    });
    return out;
  }

  /** ---------- render ---------- */

  function render() {
    if (!state.land) return;

    const width = Math.max(320, window.innerWidth);
    const preferredHeight = Math.round(width * 0.55);
    const height = Math.max(320, Math.min(window.innerHeight, preferredHeight));

    svg
      .attr("width", width)
      .attr("height", height);

    svg.selectAll("*").remove();

    const projection = d3.geoMercator();
    const path = d3.geoPath(projection);

    const southLimit = -60;
    const northLimit = 85;
    const clipFeature = {
      type: "Feature",
      geometry: {
        type: "Polygon",
        coordinates: [[
          [-180, southLimit],
          [ 180, southLimit],
          [ 180, northLimit],
          [-180, northLimit],
          [-180, southLimit],
        ]],
      },
    };

    // Fit to visible lat range to crop Antarctica.
    projection.fitSize([width, height], clipFeature);
    projection.clipExtent([[0, 0], [width, height]]);

    // map layers
    const gMap = svg.append("g").attr("class", "g-map");
    const gMarkers = svg.append("g").attr("class", "g-markers");
    const gLabels = svg.append("g").attr("class", "g-labels");

    gMap.append("rect")
      .attr("class", "frame")
      .attr("x", 0)
      .attr("y", 0)
      .attr("width", width)
      .attr("height", height);

    gMap.append("path")
      .datum(state.land)
      .attr("class", "land")
      .attr("d", path);

    // project conference points
    const points = state.records
      .map(r => {
        const xy = projection([r.lon, r.lat]);
        if (!xy) return null;
        const [x, y] = xy;
        if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
        return { ...r, x, y };
      })
      .filter(Boolean);

    // cluster close points
    const clusters = clusterByDistance(points, 12);
    state.clusters = clusters;

    // markers
    const markers = gMarkers.selectAll("circle")
      .data(clusters, d => d.id)
      .enter()
      .append("circle")
      .attr("class", d => {
        const base = ["marker"];
        if (d.members.length > 1) base.push("marker--cluster");
        if (state.pinnedClusterId === d.id) base.push("marker--pinned");
        return base.join(" ");
      })
      .attr("cx", d => d.x)
      .attr("cy", d => d.y)
      .attr("r", d => 4 + Math.min(3, d.members.length - 1));

    // labels (distributed around cluster center)
    const labelData = [];
    const markerList = clusters.map(c => ({
      x: c.x,
      y: c.y,
      r: 4 + Math.min(3, c.members.length - 1),
    }));

    clusters.forEach(c => {
      const markerR = 4 + Math.min(3, c.members.length - 1);
      c.members.forEach((m, i) => {
        const off = labelOffset(i, c.members.length);
        labelData.push({
          clusterId: c.id,
          abbr: m.abbr,
          x0: c.x,
          y0: c.y,
          x: c.x + off.dx,
          y: c.y + off.dy,
          anchor: off.anchor,
          markerR,
        });
      });
    });

    const labels = gLabels.selectAll("g.label")
      .data(labelData, d => `${d.clusterId}:${d.abbr}`)
      .enter()
      .append("g")
      .attr("class", "label");

    labels.append("line")
      .attr("x1", d => d.x0)
      .attr("y1", d => d.y0)
      .attr("x2", d => d.x)
      .attr("y2", d => d.y);

    labels.append("rect")
      .attr("class", "label-bg")
      .attr("rx", 4)
      .attr("ry", 4);

    labels.append("text")
      .attr("x", d => d.x)
      .attr("y", d => d.y)
      .attr("text-anchor", d => d.anchor)
      .attr("dy", "0.35em")
      .text(d => d.abbr);

    layoutLabels(labels, width, height, markerList);

    /** interactions */

    function showHoverTooltip(event, cluster) {
      if (state.pinnedClusterId) return; // don't override pinned
      tooltip.innerHTML = tooltipHtmlForCluster(cluster, "hover");
      setTooltipPinned(false);
      const { pageX, pageY } = rectToPageXY(svg.node(), cluster.x, cluster.y);
      setTooltipPosition(pageX, pageY);
    }

    function showPinnedTooltip(cluster, useEventPos, event) {
      tooltip.innerHTML = tooltipHtmlForCluster(cluster, "pinned");
      setTooltipPinned(true);

      // position: either near cursor (first click) or near cluster center (re-render)
      if (useEventPos && event) {
        setTooltipPosition(event.clientX, event.clientY);
      } else {
        const { pageX, pageY } = rectToPageXY(svg.node(), cluster.x, cluster.y);
        setTooltipPosition(pageX, pageY);
      }
    }

    markers
      .on("mousemove", (event, d) => {
        if (state.pinnedClusterId) return;
        showHoverTooltip(event, d);
      })
      .on("mouseover", (event, d) => {
        if (state.pinnedClusterId) return;
        showHoverTooltip(event, d);
      })
      .on("mouseout", () => {
        if (state.pinnedClusterId) return;
        hideTooltip();
      })
      .on("click", (event, d) => {
        event.stopPropagation();

        if (state.pinnedClusterId === d.id) {
          state.pinnedClusterId = null;
          hideTooltip();
          render(); // refresh marker style
          return;
        }

        state.pinnedClusterId = d.id;
        showPinnedTooltip(d, true, event);
        render(); // refresh marker style
      });

    // background click closes pinned tooltip
    svg.on("click", () => {
      if (!state.pinnedClusterId) return;
      state.pinnedClusterId = null;
      hideTooltip();
      render();
    });

    // tooltip close button
    tooltip.onclick = (e) => {
      const target = e.target;
      if (!(target instanceof HTMLElement)) return;
      if (target.dataset.action !== "close") return;
      state.pinnedClusterId = null;
      hideTooltip();
      render();
    };

    // If tooltip is pinned, keep it visible after resize/re-render
    if (state.pinnedClusterId) {
      const pinned = clusters.find(c => c.id === state.pinnedClusterId);
      if (pinned) showPinnedTooltip(pinned, false, null);
    }
  }

  /** ---------- load ---------- */

  Promise.all([
    d3.json(WORLD_URL),
    d3.csv(CSV_URL),
  ]).then(([world, csv]) => {
    // world-atlas land-110m.json: objects.land
    const land = topojson.feature(world, world.objects.land);
    state.land = land;

    state.recordsRaw = csv;
    state.records = flattenCsvRows(csv);

    render();

    window.addEventListener("resize", () => {
      hideTooltip();
      render();
    });
  }).catch((err) => {
    console.error(err);
    hideTooltip();
    tooltip.classList.remove("hidden");
    tooltip.classList.add("tooltip--pinned");
    tooltip.innerHTML = `
      <div class="tooltip__header">
        <div class="tooltip__title">Ошибка загрузки данных</div>
      </div>
      <div class="conf__full">
        Проверьте, что файл <code>data/conferences.csv</code> существует, а GitHub Pages отдает сайт по HTTPS.
      </div>
      <div class="conf__full" style="margin-top:8px">${escapeHtml(String(err))}</div>
    `;
    setTooltipPosition(16, 16);
  });
})();
