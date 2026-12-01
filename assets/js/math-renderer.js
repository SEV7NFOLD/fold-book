"use strict";

(() => {
  const NS = "http://www.w3.org/2000/svg";
  const COLORS = ["#c7e74a", "#68b9ff", "#ff9a62", "#bd8cf2"];
  function el(name, attrs = {}) {
    const node = document.createElementNS(NS, name);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
    return node;
  }
  function bound(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }
  function renderPlot(container, spec) {
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new Error("Plot data must be an object.");
    const series = (Array.isArray(spec.series) ? spec.series : []).slice(0, 4).map((entry) => {
      const points = (Array.isArray(entry.points) ? entry.points : []).slice(0, 120)
        .map((point) => ({ x: Number(point.x), y: Number(point.y) }))
        .filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y));
      if (!points.length) throw new Error("Each series needs numeric x and y points.");
      return { label: String(entry.label || "Series"), points };
    });
    if (!series.length) throw new Error("Add at least one plot series.");
    const points = series.flatMap((entry) => entry.points);
    let xMin = bound(spec.xMin, Math.min(...points.map((point) => point.x)));
    let xMax = bound(spec.xMax, Math.max(...points.map((point) => point.x)));
    let yMin = bound(spec.yMin, Math.min(...points.map((point) => point.y)));
    let yMax = bound(spec.yMax, Math.max(...points.map((point) => point.y)));
    if (xMin === xMax) { xMin -= 1; xMax += 1; }
    if (yMin === yMax) { yMin -= 1; yMax += 1; }
    if (xMax < xMin || yMax < yMin) throw new Error("Plot bounds are invalid.");
    const width = 640, height = 360, pad = { left: 58, right: 22, top: 32, bottom: 48 };
    const plotWidth = width - pad.left - pad.right, plotHeight = height - pad.top - pad.bottom;
    const px = (x) => pad.left + ((x - xMin) / (xMax - xMin)) * plotWidth;
    const py = (y) => pad.top + ((yMax - y) / (yMax - yMin)) * plotHeight;
    const svg = el("svg", { viewBox: "0 0 " + width + " " + height, role: "img", "aria-label": String(spec.title || "Study graph") });
    const title = el("title"); title.textContent = String(spec.title || "Study graph"); svg.append(title);
    for (let tick = 0; tick <= 4; tick += 1) {
      const x = pad.left + plotWidth * tick / 4, y = pad.top + plotHeight * tick / 4;
      svg.append(el("line", { x1: x, y1: pad.top, x2: x, y2: height - pad.bottom, class: "eco-plot-grid" }));
      svg.append(el("line", { x1: pad.left, y1: y, x2: width - pad.right, y2: y, class: "eco-plot-grid" }));
      const xTick = el("text", { x, y: height - pad.bottom + 18, "text-anchor": "middle", class: "eco-plot-tick" });
      xTick.textContent = (xMin + (xMax - xMin) * tick / 4).toPrecision(3).replace(/\.?0+$/, "");
      const yTick = el("text", { x: pad.left - 8, y: y + 4, "text-anchor": "end", class: "eco-plot-tick" });
      yTick.textContent = (yMax - (yMax - yMin) * tick / 4).toPrecision(3).replace(/\.?0+$/, "");
      svg.append(xTick, yTick);
    }
    const axisX = xMin <= 0 && xMax >= 0 ? px(0) : pad.left;
    const axisY = yMin <= 0 && yMax >= 0 ? py(0) : height - pad.bottom;
    svg.append(el("line", { x1: axisX, y1: pad.top, x2: axisX, y2: height - pad.bottom, class: "eco-plot-axis" }));
    svg.append(el("line", { x1: pad.left, y1: axisY, x2: width - pad.right, y2: axisY, class: "eco-plot-axis" }));
    series.forEach((entry, index) => {
      const d = entry.points.map((point, pointIndex) => (pointIndex ? "L" : "M") + px(point.x).toFixed(2) + "," + py(point.y).toFixed(2)).join(" ");
      svg.append(el("path", { d, class: "eco-plot-series", stroke: COLORS[index] }));
    });
    const xLabel = el("text", { x: pad.left + plotWidth / 2, y: height - 5, "text-anchor": "middle", class: "eco-plot-label" });
    xLabel.textContent = String(spec.xLabel || "x");
    const yLabel = el("text", { x: 13, y: pad.top + plotHeight / 2, transform: "rotate(-90 13 " + (pad.top + plotHeight / 2) + ")", "text-anchor": "middle", class: "eco-plot-label" });
    yLabel.textContent = String(spec.yLabel || "y"); svg.append(xLabel, yLabel);
    const caption = document.createElement("figcaption"); caption.className = "eco-plot-caption";
    const heading = document.createElement("strong"); heading.textContent = String(spec.title || "Graph"); caption.append(heading);
    series.forEach((entry, index) => {
      const key = document.createElement("span"); key.className = "eco-plot-key";
      key.style.setProperty("--plot-color", COLORS[index]); key.textContent = entry.label; caption.append(key);
    });
    container.replaceChildren(svg, caption);
  }

  let loader;
  function loadMathJax() {
    if (window.MathJax && window.MathJax.startup && window.MathJax.startup.promise) return Promise.resolve(window.MathJax);
    if (loader) return loader;
    window.MathJax = {
      tex: { inlineMath: [["$", "$"], ["\\(", "\\)"]], displayMath: [["$$", "$$"], ["\\[", "\\]"]], processEscapes: true },
      options: { skipHtmlTags: ["script", "noscript", "style", "textarea", "pre", "code"] },
      startup: { typeset: false },
    };
    loader = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://cdn.jsdelivr.net/npm/mathjax@3.2.2/es5/tex-chtml.js";
      script.async = true;
      script.onload = () => resolve(window.MathJax);
      script.onerror = () => reject(new Error("Math typesetting library did not load."));
      document.head.append(script);
    });
    return loader;
  }
  window.renderFoldBookPlot = renderPlot;
  window.typesetFoldBookMath = async (container) => {
    if (!container || !/(\$\$|\\\[|\\\(|\$[^$\n]+\$)/.test(container.textContent || "")) return;
    try {
      const math = await loadMathJax();
      await math.startup.promise;
      await math.typesetPromise([container]);
    } catch (error) {
      console.warn("Math rendering is unavailable:", error.message);
    }
  };
})();