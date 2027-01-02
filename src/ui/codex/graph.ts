import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY, type SimulationLinkDatum, type SimulationNodeDatum } from "d3-force";
import { t as tr } from "../../i18n";
import { lessonMark, makeButton, textNode } from "../components";
import { matches, type ParsedCodex, relationSearchText, str, strArray } from "./data";
import { local, rerender } from "./store";

/* ------------------------------------------------------- relation graph */
/* Dependency-free force-directed layout: entities as deco diamonds, pair
   relations as directed edges, group relations as dashed cliques. Nodes are
   draggable; a plain click jumps to the entity sheet. */

type GraphNs = "char" | "loc" | "thing" | "other";

interface GraphNode extends SimulationNodeDatum {
  id: string;
  name: string;
  ns: GraphNs;
  x: number;
  y: number;
}

interface GraphEdge {
  a: string;
  b: string;
  kind: string;
  state: string;
  directed: boolean;
  group: boolean;
  /** Fan-out index among edges sharing the same unordered pair. */
  lane: number;
  lanes: number;
}

const GRAPH_W = 520;
const GRAPH_H = 360;
/** Hardest zoom-in the camera allows (viewBox width in layout units). */
const GRAPH_MIN_W = 180;
const NODE_CLEAR = 14;
const SVG_NS = "http://www.w3.org/2000/svg";

function nsOf(ref: string): GraphNs {
  if (ref.startsWith("char:")) return "char";
  if (ref.startsWith("loc:")) return "loc";
  if (ref.startsWith("thing:")) return "thing";
  return "other";
}

function buildGraph(
  parsed: ParsedCodex,
  nameOf: (ref: string) => string,
): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const nodeIds = new Set<string>();
  const raw: Omit<GraphEdge, "lane" | "lanes">[] = [];
  for (const r of parsed.relations) {
    if (!matches(local.query, ...relationSearchText(r, nameOf))) continue;
    const kind = str(r["kind"]);
    const stateText = str(r["state"]);
    if (r["type"] === "group") {
      const members = strArray(r["members"]);
      for (let i = 0; i < members.length; i++) {
        for (let j = i + 1; j < members.length; j++) {
          raw.push({ a: members[i]!, b: members[j]!, kind, state: stateText, directed: false, group: true });
        }
      }
      members.forEach((m) => nodeIds.add(m));
    } else {
      const a = str(r["a"]);
      const b = str(r["b"]);
      if (!a || !b) continue;
      raw.push({ a, b, kind, state: stateText, directed: true, group: false });
      nodeIds.add(a);
      nodeIds.add(b);
    }
  }
  // Fan out parallel edges (A→B and B→A, or several kinds) into lanes so
  // they curve apart instead of overlapping.
  const laneCounts = new Map<string, number>();
  const pairKey = (a: string, b: string): string => (a < b ? `${a}\0${b}` : `${b}\0${a}`);
  for (const e of raw) laneCounts.set(pairKey(e.a, e.b), (laneCounts.get(pairKey(e.a, e.b)) ?? 0) + 1);
  const laneUsed = new Map<string, number>();
  const edges: GraphEdge[] = raw.map((e) => {
    const key = pairKey(e.a, e.b);
    const lane = laneUsed.get(key) ?? 0;
    laneUsed.set(key, lane + 1);
    return { ...e, lane, lanes: laneCounts.get(key) ?? 1 };
  });
  const nodes: GraphNode[] = [...nodeIds].map((id) => ({
    id,
    name: nameOf(id),
    ns: nsOf(id),
    // NaN lets d3's deterministic phyllotaxis initializer place them.
    x: NaN,
    y: NaN,
  }));
  return { nodes, edges };
}

/** d3-force layout, run to completion synchronously. d3 seeds positions and
 * jiggle from a fixed LCG, so the layout is deterministic for a given codex.
 * Positions stay at natural force scale (labels readable at 1:1), and the
 * camera below frames them instead of shrinking the layout to fit. */
function layoutGraph(nodes: GraphNode[], edges: GraphEdge[]): void {
  if (nodes.length === 0) return;
  const ids = new Set(nodes.map((n) => n.id));
  const links: SimulationLinkDatum<GraphNode>[] = edges
    .filter((e) => ids.has(e.a) && ids.has(e.b) && e.a !== e.b)
    .map((e) => ({ source: e.a, target: e.b }));
  const sim = forceSimulation(nodes)
    .force("link", forceLink<GraphNode, SimulationLinkDatum<GraphNode>>(links)
      .id((d) => d.id)
      .distance(85)
      .strength(0.55))
    .force("charge", forceManyBody().strength(-220))
    .force("collide", forceCollide(34))
    .force("x", forceX(GRAPH_W / 2).strength(0.05))
    .force("y", forceY(GRAPH_H / 2).strength(0.09))
    .stop();
  sim.tick(300);
}

function edgePath(a: GraphNode, b: GraphNode, e: GraphEdge): string {
  const ddx = b.x - a.x;
  const ddy = b.y - a.y;
  const d = Math.max(0.15, Math.hypot(ddx, ddy));
  const ux = ddx / d;
  const uy = ddy / d;
  // Perpendicular fan offset for parallel edges.
  const off = (e.lane - (e.lanes - 1) / 2) * 18;
  const mx = (a.x + b.x) / 2 - uy * off;
  const my = (a.y + b.y) / 2 + ux * off;
  // Pull endpoints back so arrowheads clear the diamond.
  const ax = a.x + ux * NODE_CLEAR;
  const ay = a.y + uy * NODE_CLEAR;
  const bx = b.x - ux * (e.directed ? NODE_CLEAR + 3 : NODE_CLEAR);
  const by = b.y - uy * (e.directed ? NODE_CLEAR + 3 : NODE_CLEAR);
  return off === 0
    ? `M ${ax.toFixed(1)} ${ay.toFixed(1)} L ${bx.toFixed(1)} ${by.toFixed(1)}`
    : `M ${ax.toFixed(1)} ${ay.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${bx.toFixed(1)} ${by.toFixed(1)}`;
}

function svgEl<K extends keyof SVGElementTagNameMap>(tag: K): SVGElementTagNameMap[K] {
  return document.createElementNS(SVG_NS, tag);
}

export function renderRelationGraph(
  host: HTMLElement,
  parsed: ParsedCodex,
  nameOf: (ref: string) => string,
): void {
  const { nodes, edges } = buildGraph(parsed, nameOf);
  if (nodes.length === 0) {
    host.appendChild(textNode(
      local.query ? tr("ui.tabs.codexTab.renderRelationGraph.noRelationMatchesTheSearch") : tr("ui.tabs.codexTab.renderRelationGraph.noRelationsToChartYet"),
      "lmb-empty",
    ));
    return;
  }
  layoutGraph(nodes, edges);
  const byId = new Map(nodes.map((node) => [node.id, node] as const));

  // Label-inclusive bounds of the settled layout, in natural units.
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const n of nodes) {
    minX = Math.min(minX, n.x);
    maxX = Math.max(maxX, n.x);
    minY = Math.min(minY, n.y);
    maxY = Math.max(maxY, n.y);
  }
  const PAD = 46;
  const bbox = { x: minX - PAD, y: minY - PAD, w: maxX - minX + PAD * 2, h: maxY - minY + PAD * 2 };

  const svg = svgEl("svg");
  svg.setAttribute("class", "lmb-graph");
  svg.setAttribute("preserveAspectRatio", "xMidYMid slice");

  /* Camera: the viewBox is a movable window over the layout. Drag the
     background to pan, pinch or scroll or the corner tools to zoom. The
     default framing shows the whole web only while its labels stay
     readable, otherwise it opens on a readable window at the center. */
  let aspect = GRAPH_W / GRAPH_H;
  const cam = { cx: bbox.x + bbox.w / 2, cy: bbox.y + bbox.h / 2, w: Math.max(bbox.w, GRAPH_W) };
  const clampNum = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
  const fitW = (): number => Math.max(bbox.w, bbox.h * aspect);
  const maxW = (): number => fitW() * 1.4 + 160;
  const applyCamera = (): void => {
    const h = cam.w / aspect;
    svg.setAttribute(
      "viewBox",
      `${(cam.cx - cam.w / 2).toFixed(1)} ${(cam.cy - h / 2).toFixed(1)} ${cam.w.toFixed(1)} ${h.toFixed(1)}`,
    );
  };
  const clampCenter = (): void => {
    cam.cx = clampNum(cam.cx, bbox.x - cam.w / 4, bbox.x + bbox.w + cam.w / 4);
    const h = cam.w / aspect;
    cam.cy = clampNum(cam.cy, bbox.y - h / 4, bbox.y + bbox.h + h / 4);
  };
  const zoomAt = (clientX: number, clientY: number, factor: number): void => {
    const p = toSvgPoint(clientX, clientY);
    const newW = clampNum(cam.w / factor, GRAPH_MIN_W, maxW());
    const scale = newW / cam.w;
    cam.cx = p.x + (cam.cx - p.x) * scale;
    cam.cy = p.y + (cam.cy - p.y) * scale;
    cam.w = newW;
    clampCenter();
    applyCamera();
  };
  const fitCamera = (): void => {
    cam.cx = bbox.x + bbox.w / 2;
    cam.cy = bbox.y + bbox.h / 2;
    cam.w = clampNum(fitW(), GRAPH_MIN_W, maxW());
    applyCamera();
  };
  applyCamera();
  requestAnimationFrame(() => {
    if (!svg.isConnected) return;
    const r = svg.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) aspect = r.width / r.height;
    // Readability cap: never open zoomed out past ~1.15 layout units per
    // screen pixel, big webs start on a legible window instead.
    cam.w = clampNum(fitW(), GRAPH_MIN_W, Math.max(r.width * 1.15, 340));
    clampCenter();
    applyCamera();
  });
  // Window resizes bend the element's aspect: keep the viewBox aspect in
  // step or the "slice" fitting starts cropping and skewing the framing.
  const graphRo = new ResizeObserver(() => {
    if (!svg.isConnected) {
      graphRo.disconnect();
      return;
    }
    const r = svg.getBoundingClientRect();
    if (r.width > 2 && r.height > 2) {
      aspect = r.width / r.height;
      clampCenter();
      applyCamera();
    }
  });
  graphRo.observe(svg);

  const defs = svgEl("defs");
  const marker = svgEl("marker");
  marker.setAttribute("id", "lmb-arrow");
  marker.setAttribute("viewBox", "0 0 8 8");
  marker.setAttribute("refX", "7");
  marker.setAttribute("refY", "4");
  marker.setAttribute("markerWidth", "7");
  marker.setAttribute("markerHeight", "7");
  marker.setAttribute("orient", "auto-start-reverse");
  const arrow = svgEl("path");
  arrow.setAttribute("d", "M 0 0.5 L 8 4 L 0 7.5 z");
  arrow.setAttribute("class", "lmb-graph-arrow");
  marker.appendChild(arrow);
  defs.appendChild(marker);
  svg.appendChild(defs);

  const edgeLayer = svgEl("g");
  const nodeLayer = svgEl("g");
  svg.append(edgeLayer, nodeLayer);

  // Tapping an edge prints the relation here - hover tooltips don't exist on
  // touch, and a 1px line is no hit target anyway.
  const detail = document.createElement("div");
  detail.className = "lmb-graph-detail";
  let selectedEdge: SVGGElement | null = null;

  const edgePaths: { visible: SVGPathElement; hit: SVGPathElement; edge: GraphEdge }[] = [];
  for (const e of edges) {
    const a = byId.get(e.a);
    const b = byId.get(e.b);
    if (!a || !b) continue;
    const g = svgEl("g");
    g.setAttribute("class", "lmb-graph-edgeg");
    const path = svgEl("path");
    path.setAttribute("class", `lmb-graph-edge${e.group ? tr("ui.tabs.codexTab.renderRelationGraph.group") : ""}`);
    path.setAttribute("d", edgePath(a, b, e));
    if (e.directed) path.setAttribute("marker-end", "url(#lmb-arrow)");
    const hit = svgEl("path");
    hit.setAttribute("class", "lmb-graph-hit");
    hit.setAttribute("d", edgePath(a, b, e));
    const story = e.group
      ? `${nameOf(e.a)} · ${nameOf(e.b)}${e.kind ? ` [${e.kind}]` : ""}: ${e.state}`
      : `${nameOf(e.a)} → ${nameOf(e.b)}${e.kind ? ` [${e.kind}]` : ""}: ${e.state}`;
    const tip = svgEl("title");
    tip.textContent = story;
    hit.appendChild(tip);
    hit.addEventListener("click", () => {
      selectedEdge?.classList.remove("selected");
      selectedEdge = g;
      g.classList.add("selected");
      detail.replaceChildren();
      const names = document.createElement("b");
      names.textContent = e.group
        ? `${nameOf(e.a)} · ${nameOf(e.b)}`
        : `${nameOf(e.a)} → ${nameOf(e.b)}`;
      detail.append(names, document.createTextNode(`${e.kind ? ` [${e.kind}] ` : " "}${e.state}`));
    });
    g.append(path, hit);
    edgeLayer.appendChild(g);
    edgePaths.push({ visible: path, hit, edge: e });
  }

  const refreshEdgesFor = (id: string): void => {
    for (const { visible, hit, edge } of edgePaths) {
      if (edge.a !== id && edge.b !== id) continue;
      const a = byId.get(edge.a);
      const b = byId.get(edge.b);
      if (!a || !b) continue;
      const d = edgePath(a, b, edge);
      visible.setAttribute("d", d);
      hit.setAttribute("d", d);
    }
  };

  const toSvgPoint = (clientX: number, clientY: number): { x: number; y: number } => {
    const ctm = svg.getScreenCTM();
    if (!ctm) return { x: 0, y: 0 };
    const pt = new DOMPoint(clientX, clientY).matrixTransform(ctm.inverse());
    return { x: pt.x, y: pt.y };
  };

  for (const node of nodes) {
    const g = svgEl("g");
    g.setAttribute("class", `lmb-graph-node ${node.ns}`);
    g.setAttribute("transform", `translate(${node.x.toFixed(1)}, ${node.y.toFixed(1)})`);
    const rect = svgEl("rect");
    rect.setAttribute("x", "-7.5");
    rect.setAttribute("y", "-7.5");
    rect.setAttribute("width", "15");
    rect.setAttribute("height", "15");
    rect.setAttribute("rx", "2");
    rect.setAttribute("transform", "rotate(45)");
    const label = svgEl("text");
    label.setAttribute("y", "22");
    label.setAttribute("text-anchor", "middle");
    label.textContent = node.name.length > 14 ? `${node.name.slice(0, 13)}…` : node.name;
    const tip = svgEl("title");
    tip.textContent = tr("ui.tabs.codexTab.renderRelationGraph.value", { name: node.name, id: node.id });
    g.append(rect, label, tip);

    // Drag to rearrange; a sub-threshold drag counts as a click and opens
    // the entity sheet.
    let dragging = false;
    let moved = 0;
    g.addEventListener("pointerdown", (ev) => {
      dragging = true;
      moved = 0;
      g.setPointerCapture(ev.pointerId);
      ev.preventDefault();
    });
    g.addEventListener("pointermove", (ev) => {
      if (!dragging) return;
      const p = toSvgPoint(ev.clientX, ev.clientY);
      moved += Math.hypot(p.x - node.x, p.y - node.y);
      node.x = p.x;
      node.y = p.y;
      g.setAttribute("transform", `translate(${node.x.toFixed(1)}, ${node.y.toFixed(1)})`);
      refreshEdgesFor(node.id);
    });
    g.addEventListener("pointerup", () => {
      const wasClick = moved < 5;
      dragging = false;
      if (wasClick && node.ns !== "other") {
        local.subtab = "entities";
        local.expandedEntity = node.id;
        local.entityDraft = null;
        rerender();
      }
    });
    g.addEventListener("pointercancel", () => { dragging = false; });
    nodeLayer.appendChild(g);
  }

  // Background pan and pinch zoom. Pointer capture starts only after real
  // movement, so plain taps still reach the edges and diamonds underneath.
  const pointers = new Map<number, { x: number; y: number }>();
  const captured = new Set<number>();
  let pinch: { dist: number; w: number } | null = null;
  svg.addEventListener("pointerdown", (e) => {
    if ((e.target as Element | null)?.closest?.(".lmb-graph-node")) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = { dist: Math.max(8, Math.hypot(a.x - b.x, a.y - b.y)), w: cam.w };
    }
  });
  svg.addEventListener("pointermove", (e) => {
    const prev = pointers.get(e.pointerId);
    if (!prev) return;
    const cur = { x: e.clientX, y: e.clientY };
    pointers.set(e.pointerId, cur);
    if (!captured.has(e.pointerId) && Math.hypot(cur.x - prev.x, cur.y - prev.y) > 3) {
      try { svg.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
      captured.add(e.pointerId);
    }
    if (pinch && pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const dist = Math.max(8, Math.hypot(a.x - b.x, a.y - b.y));
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const targetW = clampNum(pinch.w * (pinch.dist / dist), GRAPH_MIN_W, maxW());
      zoomAt(mid.x, mid.y, cam.w / targetW);
      return;
    }
    // Convert both points through the SVG's own transform so a pixel of
    // cursor travel is exactly a pixel of graph travel at any element size.
    // Deriving the scale from the element width alone drifts once a window
    // resize bends the element's aspect away from the viewBox's.
    const p0 = toSvgPoint(prev.x, prev.y);
    const p1 = toSvgPoint(cur.x, cur.y);
    cam.cx -= p1.x - p0.x;
    cam.cy -= p1.y - p0.y;
    clampCenter();
    applyCamera();
  });
  const endPointer = (e: PointerEvent): void => {
    pointers.delete(e.pointerId);
    captured.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
  };
  svg.addEventListener("pointerup", endPointer);
  svg.addEventListener("pointercancel", endPointer);
  svg.addEventListener("wheel", (e) => {
    e.preventDefault();
    zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.0018));
  }, { passive: false });

  const tools = document.createElement("div");
  tools.className = "lmb-graph-tools";
  const viewCenter = (): { x: number; y: number } => {
    const r = svg.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  };
  tools.append(
    makeButton("−", () => { const c = viewCenter(); zoomAt(c.x, c.y, 1 / 1.4); }, { small: true, title: tr("ui.tabs.codexTab.renderRelationGraph.zoomOut") }),
    makeButton("+", () => { const c = viewCenter(); zoomAt(c.x, c.y, 1.4); }, { small: true, title: tr("ui.tabs.codexTab.renderRelationGraph.zoomIn") }),
    makeButton(tr("ui.tabs.codexTab.renderRelationGraph.fit"), fitCamera, { small: true, title: tr("ui.tabs.codexTab.renderRelationGraph.frameTheWholeWeb") }),
  );

  const wrap = document.createElement("div");
  wrap.className = "lmb-graph-wrap";
  lessonMark(wrap, "codex.rel.graph");
  wrap.appendChild(svg);
  wrap.appendChild(tools);
  host.appendChild(wrap);
  host.appendChild(detail);

  const legend = document.createElement("div");
  legend.className = "lmb-spine-legend";
  const present = new Set(nodes.map((node) => node.ns));
  const entries: { ns: GraphNs; label: string }[] = [
    { ns: "char", label: tr("ui.tabs.codexTab.entries.character") },
    { ns: "loc", label: tr("ui.tabs.codexTab.entries.location") },
    { ns: "thing", label: tr("ui.tabs.codexTab.entries.thing") },
  ];
  for (const e of entries) {
    if (!present.has(e.ns)) continue;
    const item = document.createElement("span");
    item.className = "lmb-spine-key";
    const swatch = document.createElement("span");
    swatch.className = `lmb-graph-swatch ${e.ns}`;
    item.append(swatch, document.createTextNode(e.label));
    legend.appendChild(item);
  }
  host.appendChild(legend);
  host.appendChild(textNode(
    tr("ui.tabs.codexTab.renderRelationGraph.tapAnEdgeForTheStoryTap"),
    "lmb-help",
  ));
}
