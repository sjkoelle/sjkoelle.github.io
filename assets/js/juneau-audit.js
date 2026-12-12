"use strict";

(() => {
  const workspace = document.getElementById("juneau-workspace");
  const open = document.getElementById("open-juneau");
  const fileInput = document.getElementById("juneau-file");
  const status = document.getElementById("juneau-status");
  const reportPanel = document.getElementById("juneau-report");
  const search = document.getElementById("juneau-search");
  const list = document.getElementById("juneau-citations");
  const detail = document.getElementById("juneau-detail");
  let citations = [];
  let selected;
  let importVersion = 0;

  const costPanel = document.getElementById("juneau-cost");
  const costTotal = document.getElementById("juneau-cost-total");
  const costRows = document.getElementById("juneau-cost-rows");
  const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD",
    minimumFractionDigits: 2, maximumFractionDigits: 6 });
  const costLabels = {
    cached_input: "Cached input (reads)",
    uncached_input: "Uncached input",
    cache_write_input: "Input cache writes",
    cached_output: "Cached output",
    uncached_output: "Uncached output (includes reasoning)",
  };

  function legacyBreakdown(metrics) {
    const usage = metrics.usage;
    if (!usage) return undefined;
    let tokens, rates, recorded;
    if (usage.input_tokens_details && metrics.estimated_usd_at_pilot_rates != null) {
      const input = usage.input_tokens;
      const cached = usage.input_tokens_details.cached_tokens ?? 0;
      const writes = usage.input_tokens_details.cache_write_tokens ?? 0;
      tokens = [cached, input - cached - writes, writes, 0, usage.output_tokens];
      rates = input > 272000 ? [0.02, 0.20, 0.25, 0, 0.75] : [0.01, 0.10, 0.125, 0, 0.50];
      recorded = Number(metrics.estimated_usd_at_pilot_rates);
    } else if (usage.promptTokenCount != null && metrics.estimated_usd_at_standard_rates != null) {
      const cached = usage.cachedContentTokenCount ?? 0;
      tokens = [cached, usage.promptTokenCount - cached, 0, 0,
        (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0)];
      rates = [0.075, 1.50, 0, 0, 7.50];
      recorded = Number(metrics.estimated_usd_at_standard_rates);
    } else {
      return undefined;
    }
    if (tokens.some((value) => !Number.isSafeInteger(value) || value < 0)) return undefined;
    const costs = tokens.map((value, index) => value * rates[index] / 1e6);
    if (Math.abs(costs.reduce((sum, cost) => sum + cost, 0) - recorded) > 1e-8) return undefined;
    return Object.fromEntries(Object.keys(costLabels).map((key, index) => [
      key, { tokens: tokens[index], estimated_usd: costs[index] },
    ]));
  }

  function drawCosts() {
    if (!costPanel) return;
    const totals = Object.fromEntries(Object.keys(costLabels).map((key) => [key, { tokens: 0, cost: 0 }]));
    let priced = 0;
    let unknown = 0;
    for (const citation of citations) {
      for (const turn of citation.conversation) {
        const metrics = turn?.response?.metrics;
        if (!metrics) continue;
        const meter = metrics.cost_breakdown ?? legacyBreakdown(metrics);
        const known = meter && Object.keys(costLabels).every((key) => {
          const item = meter[key];
          return item && Number.isSafeInteger(item.tokens) && item.tokens >= 0 &&
            item.estimated_usd != null && Number.isFinite(Number(item.estimated_usd)) &&
            Number(item.estimated_usd) >= 0;
        });
        if (!known) {
          unknown++;
          continue;
        }
        priced++;
        for (const key of Object.keys(costLabels)) {
          totals[key].tokens += meter[key].tokens;
          totals[key].cost += Number(meter[key].estimated_usd);
        }
      }
    }
    costRows.replaceChildren();
    costPanel.hidden = false;
    if (!priced) {
      costTotal.textContent = "No priced model usage was recorded in this audit.";
      costRows.parentElement.hidden = true;
      return;
    }
    costRows.parentElement.hidden = false;
    const total = Object.values(totals).reduce((sum, item) => sum + item.cost, 0);
    const incomplete = unknown ? ` · ${unknown} additional exchanges lack a cost breakdown` : "";
    costTotal.textContent = `${currency.format(total)} estimated total · ${priced} metered exchanges${incomplete}`;
    for (const [key, label] of Object.entries(costLabels)) {
      const row = add(costRows, "tr", "");
      add(row, "th", label).scope = "row";
      add(row, "td", totals[key].tokens.toLocaleString());
      add(row, "td", currency.format(totals[key].cost));
    }
  }


  function add(parent, tag, text, className) {
    const element = document.createElement(tag);
    element.textContent = text ?? "";
    if (className) element.className = className;
    parent.append(element);
    return element;
  }

  function parseReport(text) {
    // Extract the native data block as text. Imported HTML never enters the DOM.
    const embedded = text.match(/<script\s+id="audit"\s+type="application\/json">([\s\S]*?)<\/script>/i);
    const report = JSON.parse(embedded ? embedded[1] : text);
    if (!Array.isArray(report?.citations) || !report.citations.every((citation) =>
      citation && typeof citation === "object" && typeof citation.number === "number" &&
      typeof citation.reference === "string" && typeof citation.status === "string" &&
      Array.isArray(citation.conversation)
    )) throw new Error("Invalid Juneau report");
    return report;
  }

  function drawDetail() {
    detail.replaceChildren();
    if (!selected) {
      add(detail, "p", "No citation selected.");
      return;
    }
    const citation = selected;
    add(detail, "h4", `Citation [${citation.number}] · manuscript p. ${citation.page}`);
    add(detail, "p", citation.reference, "juneau-source");
    add(detail, "blockquote", citation.context);
    add(detail, "h5", "Verdict");
    add(detail, "p", [citation.status, citation.rationale].filter(Boolean).join(" · "));
    add(detail, "h5", "Conversation");
    if (!citation.conversation.length) add(detail, "p", "No conversation recorded.");
    for (const turn of citation.conversation) {
      if (!turn || typeof turn !== "object") continue;
      const exchange = add(detail, "section", "", "juneau-turn");
      add(exchange, "h6", "Frontline");
      add(exchange, "p", turn.request);
      add(exchange, "h6", turn.source ? `Document agent · ${turn.source}` : "Document agent");
      const response = turn.response ?? {};
      if (response.answer) add(exchange, "p", response.answer);
      if (response.error) add(exchange, "p", response.error, "juneau-source");
      for (const evidence of Array.isArray(response.evidence) ? response.evidence : []) {
        if (!evidence || typeof evidence.text !== "string") continue;
        const pages = evidence.first_page === evidence.last_page ? evidence.first_page :
          `${evidence.first_page}–${evidence.last_page}`;
        const quote = add(exchange, "details", "", "juneau-evidence");
        quote.open = true;
        add(quote, "summary", evidence.location || `Source PDF · p. ${pages}`);
        add(quote, "blockquote", evidence.text);
      }
    }
  }

  function drawList() {
    list.replaceChildren();
    const term = search.value.trim().toLocaleLowerCase();
    for (const citation of citations) {
      const index = `[${citation.number}] ${citation.reference} ${citation.context} ${citation.status}`;
      if (!index.toLocaleLowerCase().includes(term)) continue;
      const button = add(list, "button", "");
      button.type = "button";
      button.setAttribute("aria-current", String(citation === selected));
      add(button, "strong", `[${citation.number}] · p. ${citation.page}`);
      add(button, "span", citation.status, "juneau-verdict");
      add(button, "span", citation.reference, "juneau-reference");
      button.addEventListener("click", () => {
        selected = citation;
        for (const item of list.querySelectorAll("button")) {
          item.setAttribute("aria-current", String(item === button));
        }
        drawDetail();
      });
    }
    if (!list.childElementCount) add(list, "p", "No matching citations.");
  }

  function clearReport() {
    citations = [];
    selected = undefined;
    search.value = "";
    list.replaceChildren();
    detail.replaceChildren();
    reportPanel.hidden = true;
    if (costPanel) {
      costPanel.hidden = true;
      costRows.replaceChildren();
      costTotal.textContent = "";
    }
  }

  open.addEventListener("click", () => {
    workspace.hidden = !workspace.hidden;
    open.setAttribute("aria-expanded", String(!workspace.hidden));
    if (!workspace.hidden) fileInput.focus();
  });
  search.addEventListener("input", drawList);

  fileInput.addEventListener("change", async () => {
    const file = fileInput.files[0];
    const version = ++importVersion;
    if (!file) return;
    clearReport();
    status.textContent = "Opening report…";
    try {
      if (file.size > 25 * 1024 * 1024) throw new Error("Report is too large");
      const report = parseReport(await file.text());
      if (version !== importVersion) return;
      citations = report.citations;
      selected = citations.find((citation) => citation.conversation.length) || citations[0];
      const dialogues = citations.filter((citation) => citation.conversation.length).length;
      status.textContent = `${file.name} · ${citations.length} citations · ${dialogues} with conversations`;
      drawList();
      drawDetail();
      drawCosts();
      reportPanel.hidden = false;
    } catch {
      if (version === importVersion) {
        status.textContent = "Choose a Juneau citation audit HTML or JSON file under 25 MB.";
      }
    } finally {
      if (version === importVersion) fileInput.value = "";
    }
  });

  document.getElementById("sign-out").addEventListener("click", () => {
    importVersion++;
    fileInput.value = "";
    clearReport();
    status.textContent = "";
    workspace.hidden = true;
    open.setAttribute("aria-expanded", "false");
  });
})();
