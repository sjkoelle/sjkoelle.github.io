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
  let readySources = {};
  const citationPulls = new Set();
  const citationAnalyses = new Set();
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
      const metricsRows = Array.isArray(citation.model_usage) ? citation.model_usage :
        citation.conversation.map((turn) => turn?.response?.metrics);
      for (const metrics of metricsRows) {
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
    costTotal.textContent = `${currency.format(total)} estimated total · ${priced} metered model calls${incomplete}`;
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



  const runForm = document.getElementById("juneau-run");
  const runStatus = document.getElementById("juneau-run-status");
  const graphStatus = document.getElementById("juneau-graph-status");
  const submit = document.getElementById("juneau-submit");
  const api = document.querySelector('meta[name="juneau-api"]').content;
  const defaultStatus = "Choose a manuscript PDF and cited-PDF ZIP to start the online audit.";
  let credential;
  let runVersion = 0;
  let uploading = false;
  let trackedAudit;
  let selectedAudit;
  let latestRequested = false;
  const stateLabel = (state) => ({
    running: "In progress", succeeded: "Completed", timed_out: "Timed out",
    failed: "Failed", aborted: "Canceled", pending_redrive: "Waiting to resume",
  }[state] ?? state.replaceAll("_", " "));

  window.addEventListener("juneau:authenticated", (event) => {
    credential = event.detail;
    submit.disabled = uploading || Boolean(trackedAudit);
    const linkedAudit = new URL(window.location.href).searchParams.get("audit");
    if (/^[a-f0-9]{24}$/.test(linkedAudit) && !latestRequested) {
      showWorkspace();
      history.open = true;
      void openAudit(linkedAudit, undefined, status);
    }
    void loadHistory();
  });

  async function requestOnline(path, options = {}) {
    const headers = { ...options.headers };
    if (typeof credential === "string") headers.Authorization = `Bearer ${credential}`;
    const response = await fetch(api + path, {
      ...options, headers, cache: "no-store", credentials: "include", redirect: "error",
    });
    const data = await response.json();
    if (!response.ok) {
      const error = new Error(data.error || "Juneau couldn’t complete this request.");
      error.status = response.status;
      if (response.status === 403 && data.error === "Sign in as the dashboard owner." && credential) {
        window.dispatchEvent(new Event("juneau:session-expired"));
      }
      throw error;
    }
    return data;
  }

  const history = document.getElementById("juneau-history");
  const historyList = document.getElementById("juneau-history-list");
  const historyStatus = document.getElementById("juneau-history-status");
  const libraryPanel = document.getElementById("juneau-library");
  const libraryList = document.getElementById("juneau-library-list");
  const libraryStatus = document.getElementById("juneau-library-status");
  const pullForm = document.getElementById("juneau-pull-form");
  const pullAudit = document.getElementById("juneau-pull-audit");
  const pullButton = document.getElementById("juneau-pull-button");
  const pullStatus = document.getElementById("juneau-pull-status");
  let pullVersion = 0;
  let pullBusy = false;
  const paperSearch = document.getElementById("juneau-paper-search");
  const manuscriptInput = document.getElementById("juneau-manuscript");
  const sourcesInput = document.getElementById("juneau-sources");
  const rerunPanel = document.getElementById("juneau-rerun");
  const cacheSummary = document.getElementById("juneau-cache-summary");
  const auditDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
  let rerun;
  let papers = [];
  let viewVersion = 0;

  function selectRerun(audit) {
    rerun = audit;
    sourcesInput.value = "";
    sourcesInput.required = !audit;
    rerunPanel.hidden = !audit;
    document.getElementById("juneau-zip-label").textContent = audit ? "Replacement cited PDFs ZIP (optional)" : "Cited PDFs ZIP";
    document.getElementById("juneau-rerun-label").textContent = audit ?
      "Reusing the source bundle from " + audit.manuscript + " · " + auditDate.format(audit.created * 1000) + "." : "";
    submit.textContent = audit ? "Rerun citation audit" : "Run citation audit";
    runStatus.textContent = audit ? "Choose a revised manuscript PDF." : defaultStatus;
    if (audit) manuscriptInput.focus();
  }

  document.getElementById("juneau-rerun-clear").addEventListener("click", () => selectRerun());

  function showWorkspace() {
    workspace.hidden = false;
    open.setAttribute("aria-expanded", "true");
  }

  function watchAudit(id, name, initialState) {
    if (trackedAudit === id) return;
    trackedAudit = id;
    submit.disabled = true;
    graphStatus.hidden = true;
    const initialView = viewVersion;
    void (async () => {
      let review = initialState;
      try {
        while (trackedAudit === id) {
          if (!review) {
            try {
              review = await requestOnline("/reviews/" + id);
            } catch (error) {
              if (trackedAudit !== id) return;
              if (error.status === 401 || error.status === 403 || error.status === 404 || error.status === 410) throw error;
              runStatus.textContent = "Couldn’t check audit progress. Reconnecting…";
              await new Promise((resolve) => setTimeout(resolve, 10000));
              continue;
            }
          }
          if (trackedAudit !== id) return;
          const { state, graph, verified } = review;
          const title = name || "Citation audit";
          if (graph) {
            graphStatus.hidden = false;
            graphStatus.textContent = "Citation graph · " + graph.matched + " matched · " + graph.missing +
              " missing · " + graph.ambiguous + " ambiguous";
          }
          if (state === "succeeded") {
            runStatus.textContent = title + " · Audit complete.";
            if (selectedAudit === id || (initialView === viewVersion && !citations.length)) {
              await openAudit(id, name, status, review);
            }
            return;
          }
          if (!["running", "awaiting budget", "awaiting uploads", "pending_redrive"].includes(state)) {
            runStatus.textContent = title + " · " + stateLabel(state) + ".";
            return;
          }
          runStatus.textContent = title + " · " + (
            state === "awaiting budget" ? "Waiting for verification budget." :
            state === "awaiting uploads" ? "Starting audit…" :
            state === "pending_redrive" ? "Waiting to resume verification…" :
            graph ? (verified ?? 0) + " of " + graph.occurrences + " citation occurrences processed." :
            "Extracting citations and matching sources…"
          );
          review = undefined;
          await new Promise((resolve) => setTimeout(resolve, state === "awaiting budget" ? 20000 : 6000));
        }
      } catch (error) {
        if (trackedAudit === id) runStatus.textContent = error.message;
      } finally {
        if (trackedAudit === id) {
          trackedAudit = undefined;
          submit.disabled = !credential || uploading;
          if (history.open) void loadHistory();
          if (!libraryPanel.hidden) void loadLibrary();
        }
      }
    })();
  }

  async function openAudit(id, name, progress = historyStatus, review) {
    const current = ++viewVersion;
    selectedAudit = id;
    latestRequested = true;
    importVersion++;
    progress.textContent = name ? "Opening " + name + "…" : "Opening saved audit…";
    try {
      review ??= await requestOnline("/reviews/" + id);
      const { state, reportUrl } = review;
      if (current !== viewVersion) return;
      if (state !== "succeeded") {
        progress.textContent = "Audit status · " + stateLabel(state);
        if (["running", "awaiting budget", "pending_redrive"].includes(state)) {
          watchAudit(id, name, review);
          runStatus.focus();
        }
        return;
      }
      const response = await fetch(reportUrl, { cache: "no-store", credentials: "omit" });
      if (!response.ok) throw new Error("The saved audit could not be loaded.");
      const report = await response.json();
      const updates = await Promise.allSettled((review.analysisUrls || []).map(async (url) => {
        const response = await fetch(url, { cache: "no-store", credentials: "omit" });
        if (!response.ok) throw new Error("Could not load the citation analysis.");
        return response.json();
      }));
      const analyzed = new Map(updates.filter((result) => result.status === "fulfilled")
        .map(({value}) => [value.id, value]));
      report.citations = report.citations.map((citation) => analyzed.get(citation.id) ?? citation);
      if (current !== viewVersion) return;
      const title = name || report.manuscript || "Saved audit";
      displayReport(report, title, id, review.readySources);
      if (progress !== status) progress.textContent = "Opened " + title + ".";
      status.focus();
    } catch (error) {
      if (current === viewVersion) progress.textContent = error.message;
    }
  }

  let historyRequest;
  async function loadHistory({ openLatest = false } = {}) {
    if (!credential) return;
    const session = credential;
    if (historyRequest?.session !== session) {
      const promise = requestOnline("/audit-history");
      historyRequest = { session, promise };
      const release = () => { if (historyRequest?.promise === promise) historyRequest = undefined; };
      void promise.then(release, release);
    }
    try {
      const { audits } = await historyRequest.promise;
      if (session !== credential) return;
      const completed = audits.filter((audit) => audit.state === "succeeded");
      const currentPull = pullAudit.value || new URL(window.location.href).searchParams.get("audit");
      pullAudit.replaceChildren();
      if (!completed.length) add(pullAudit, "option", "No completed audits").value = "";
      for (const audit of completed) {
        add(pullAudit, "option", audit.manuscript + " · " + auditDate.format(audit.created * 1000)).value = audit.id;
      }
      if (completed.some((audit) => audit.id === currentPull)) pullAudit.value = currentPull;
      pullButton.disabled = pullBusy || !completed.length;
      const active = audits.find((audit) => ["running", "pending_redrive"].includes(audit.state));
      if (active) {
        showWorkspace();
        history.open = true;
        if (openLatest && !latestRequested) latestRequested = true;
        watchAudit(active.id, active.manuscript);
      } else if (openLatest && !latestRequested && !citations.length) {
        const latest = audits.find((audit) => audit.state === "succeeded");
        if (latest) void openAudit(latest.id, latest.manuscript, status);
      }
      historyList.replaceChildren();
      historyStatus.textContent = audits.length ? "" : "No online audits saved yet.";
      for (const audit of audits) {
        const card = add(historyList, "li");
        const meta = add(card, "article");
        add(meta, "strong", audit.manuscript, "juneau-collection-title");
        const info = add(meta, "div", "", "juneau-row-meta");
        add(info, "span", stateLabel(audit.state), "juneau-audit-state").dataset.state = audit.state;
        const when = add(info, "time", auditDate.format(audit.created * 1000));
        when.dateTime = new Date(audit.created * 1000).toISOString();
        const actions = add(card, "div", "", "juneau-row-actions");
        const view = add(actions, "a", audit.state === "succeeded" ? "Open audit" :
          audit.state === "running" ? "View progress" : "Check status", "juneau-action juneau-action-primary");
        view.href = auditUrl(audit.id).href;
        view.addEventListener("click", (event) => {
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          window.history.replaceState(null, "", view.href);
          void openAudit(audit.id, audit.manuscript);
        });
        if (audit.sourceBundleId && audit.state !== "running") {
          const again = add(actions, "button", "Rerun", "juneau-action");
          again.type = "button";
          again.addEventListener("click", () => selectRerun(audit));
        }
      }
    } catch (error) {
      if (session === credential) historyStatus.textContent = error.message;
    }
  }

  async function openPaper(paper, page, progress = libraryStatus) {
    const tab = window.open("about:blank", "_blank");
    if (tab) tab.opener = null;
    try {
      const { url } = await requestOnline("/papers/" + paper.sha256);
      const target = new URL(url);
      if (Number.isSafeInteger(page) && page > 0) target.hash = "page=" + page;
      if (tab) {
        tab.location.replace(target.href);
      } else {
        progress.textContent = "";
        const link = add(progress, "a", page ? "Open PDF page " + page : "Open " + paper.title);
        link.href = target.href;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
      }
    } catch (error) {
      if (tab) tab.close();
      progress.textContent = error.message;
    }
  }

  let bibliography;
  let bibtexByHash = new Map();

  function loadBibtex() {
    bibliography ??= fetch("/assets/data/juneau-papers.json?v=bibtex-1", {credentials: "omit"})
      .then((response) => response.ok ? response.json() : {papers: []})
      .then(({papers}) => {
        bibtexByHash = new Map(papers.flatMap((paper) => paper.bibtex ?
          paper.versions.map((version) => [version.sha256, paper.bibtex]) : []));
      })
      .catch(() => {});
    return bibliography;
  }

  function drawLibrary() {
    const query = paperSearch.value.trim().toLowerCase();
    const results = papers.filter((paper) => (paper.title + " " + paper.filename).toLowerCase().includes(query));
    libraryList.replaceChildren();
    libraryStatus.textContent = results.length ? results.length + (results.length === 1 ? " paper" : " papers") :
      (query ? "No matching papers." : "No PDFs saved yet.");
    for (const paper of results) {
      const card = add(libraryList, "li");
      const meta = add(card, "article");
      add(meta, "strong", paper.title, "juneau-collection-title");
      add(meta, "div", paper.manuscript ? "Manuscript" : paper.cataloged ? "Verified public source" : "Cited source", "juneau-row-meta");
      const bibtex = bibtexByHash.get(paper.sha256);
      if (bibtex) {
        const citation = add(meta, "details", "", "juneau-bibtex");
        add(citation, "summary", "BibTeX");
        add(add(citation, "pre"), "code", bibtex);
      }
      const button = add(add(card, "div", "", "juneau-row-actions"), "button", "Open PDF", "juneau-action");
      button.type = "button";
      button.addEventListener("click", () => void openPaper(paper));
    }
  }

  async function loadLibrary() {
    if (!credential) return;
    const session = credential;
    try {
      const [data] = await Promise.all([requestOnline("/paper-library"), loadBibtex()]);
      if (session !== credential) return;
      papers = data.papers;
      drawLibrary();
    } catch (error) {
      if (session === credential) libraryStatus.textContent = error.message;
    }
  }

  history.addEventListener("toggle", () => { if (history.open) void loadHistory(); });

  async function waitForPaperPull(path, start, current, pending) {
    let result = await requestOnline(path, start ? {method: "POST"} : {});
    while (current() && result.state === "running") {
      pending();
      await new Promise((resolve) => setTimeout(resolve, 6500));
      if (!current()) return;
      result = await requestOnline(path);
    }
    return current() ? result : undefined;
  }

  function applyReadySources(job, sources) {
    if (onlineJobId !== job || !sources) return;
    const selectedWasUnavailable = selected && verdictKey(selected) === "source unavailable";
    readySources = sources;
    if (selectedWasUnavailable && verdictFilter === "source unavailable" && readySources[selected.id]) {
      verdictFilter = "not analyzed";
    }
    drawVerdictFilters();
    drawList();
    drawDetail();
  }

  async function checkPaperPull(start = false) {
    const id = pullAudit.value;
    if (!credential || !id) return;
    const current = ++pullVersion;
    const path = "/reviews/" + id + "/pull";
    pullBusy = true;
    pullButton.disabled = true;
    try {
      const result = await waitForPaperPull(path, start, () => current === pullVersion, () => {
        pullStatus.textContent = "Checking public PDF links and adding verified papers…";
      });
      if (!result) return;
      if (result.state === "succeeded") {
        const {added, reused, unresolved, remaining} = result.summary;
        pullStatus.textContent = added + " added · " + reused + " already saved · " +
          unresolved + " unresolved." + (remaining ? " Pull again to check " + remaining + " more links." : "") +
          ((added || reused) ? " Open a Not analyzed citation to review it." : "");
        applyReadySources(id, result.readySources);
        await loadLibrary();
      } else if (result.state === "failed") {
        pullStatus.textContent = "The paper pull stopped. Try again.";
      } else {
        pullStatus.textContent = "";
      }
    } catch (error) {
      if (current === pullVersion) pullStatus.textContent = error.message;
    } finally {
      if (current === pullVersion) {
        pullBusy = false;
        pullButton.disabled = !credential || !pullAudit.value;
      }
    }
  }

  pullForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!pullBusy) void checkPaperPull(true);
  });
  pullAudit.addEventListener("change", () => void checkPaperPull());

  const auditsTab = document.getElementById("juneau-audits-tab");
  const libraryTab = document.getElementById("juneau-library-tab");
  const auditsPanel = document.getElementById("juneau-audits-panel");

  function activateTab(tab) {
    const librarySelected = tab === libraryTab;
    auditsPanel.hidden = librarySelected;
    libraryPanel.hidden = !librarySelected;
    for (const button of [auditsTab, libraryTab]) {
      button.setAttribute("aria-selected", String(button === tab));
      button.tabIndex = button === tab ? 0 : -1;
    }
    if (librarySelected) {
      void loadLibrary();
      if (!pullBusy) void checkPaperPull();
    }
  }

  for (const tab of [auditsTab, libraryTab]) {
    tab.addEventListener("click", () => activateTab(tab));
    tab.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === "Home" ? auditsTab : event.key === "End" ? libraryTab :
        tab === libraryTab ? auditsTab : libraryTab;
      activateTab(next);
      next.focus();
    });
  }
  paperSearch.addEventListener("input", drawLibrary);

  async function uploadFile(credentials, file) {
    const form = new FormData();
    for (const [name, value] of Object.entries(credentials.fields)) form.append(name, value);
    form.append("file", file);
    const response = await fetch(credentials.url, { method: "POST", body: form, credentials: "omit" });
    if (!response.ok) throw new Error(`Upload failed for ${file.name}. Check the file size or try again.`);
  }

  runForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!credential || uploading || trackedAudit) return;
    uploading = true;
    const version = ++runVersion;
    const input = new FormData(runForm);
    const name = input.get("manuscript").name;
    const sourceFile = input.get("sources");
    const sourceBundleId = sourceFile?.size ? undefined : rerun?.sourceBundleId;
    const previousAuditId = rerun?.id;
    viewVersion++;
    submit.disabled = true;
    fileInput.disabled = true;
    importVersion++;
    clearReport();
    graphStatus.hidden = true;
    status.textContent = "";
    runStatus.textContent = "Preparing the online upload…";
    try {
      const { jobId, uploads, resume } = await requestOnline("/uploads", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ manuscript: name, sourceBundleId, previousAuditId }),
      });
      if (version !== runVersion) return;
      if (!resume) {
        runStatus.textContent = sourceBundleId ? "Uploading the manuscript and using the saved source bundle…" :
          "Uploading the manuscript and source ZIP…";
        const files = [uploadFile(uploads.manuscript, input.get("manuscript"))];
        if (uploads.sources) files.push(uploadFile(uploads.sources, sourceFile));
        await Promise.all(files);
        if (version !== runVersion) return;
      }
      await requestOnline("/reviews/" + jobId, { method: "POST" });
      if (version !== runVersion) return;
      window.history.replaceState(null, "", auditUrl(jobId).href);
      selectedAudit = jobId;
      selectRerun();
      runForm.reset();
      history.open = true;
      watchAudit(jobId, name);
      void loadHistory();
    } catch (error) {
      if (version === runVersion) {
        runStatus.textContent = error.message;
        void loadHistory();
      }
    } finally {
      if (version === runVersion) {
        uploading = false;
        submit.disabled = !credential || Boolean(trackedAudit);
        fileInput.disabled = false;
      }
    }
  });


  let onlineJobId;
  const threads = new Map();
  const watchers = new Map();
  const drafts = new Map();
  const expandedTurns = new Map();
  const followUpModels = new Map([
    ["gpt-6-luna", "GPT-6 Luna"],
    ["gpt-6.1-terra", "GPT-6.1 Terra"],
    ["gpt-6.2-sol", "GPT-6.2 Sol"],
  ]);
  let followUpModel = "gpt-6-luna";
  let followUpSearch = false;

  function rich(parent, value) {
    const node = add(parent, "div", value ?? "");
    return window.juneauFormat?.message(node, value) || node;
  }

  function sourceQuote(parent, value) {
    const node = add(parent, "blockquote", value ?? "", "juneau-quote");
    return window.juneauFormat?.quote(node, value) || node;
  }

  function showEvidence(parent, evidence) {
    for (const span of Array.isArray(evidence) ? evidence : []) {
      if (!span || typeof span.text !== "string") continue;
      const pages = span.first_page === span.last_page ? span.first_page :
        `${span.first_page}–${span.last_page}`;
      const quote = add(parent, "details", "", "juneau-evidence");
      quote.open = true;
      add(quote, "summary", span.location ? "Copied PDF text · " + span.location :
        "Copied PDF text · p. " + pages);
      sourceQuote(quote, span.text);
      const page = Number(span.first_page);
      const hash = selected?.source_sha256;
      if (onlineJobId && /^[a-f0-9]{64}$/.test(hash) && Number.isSafeInteger(page) && page > 0) {
        const button = add(quote, "button", "View original PDF · p. " + page, "juneau-action");
        button.type = "button";
        const progress = add(quote, "div", "", "juneau-source");
        progress.setAttribute("role", "status");
        button.addEventListener("click", () => void openPaper({ sha256: hash }, page, progress));
      }
    }
  }

  function auditUrl(job, citation) {
    const url = new URL(window.location.href);
    url.searchParams.set("audit", job);
    if (citation) url.searchParams.set("citation", citation);
    else url.searchParams.delete("citation");
    return url;
  }

  function chatPath(job, id) {
    return `/reviews/${encodeURIComponent(job)}/citations/${encodeURIComponent(id)}/chat`;
  }

  function updateChat(job, citation, message) {
    if (job !== onlineJobId) return;
    const messages = threads.get(citation) || [];
    const position = messages.findIndex((item) => item.id === message.id);
    if (position >= 0) {
      const existing = messages[position];
      if (["answered", "failed"].includes(existing.state) && !["answered", "failed"].includes(message.state)) return;
      messages.splice(position, 1, message);
    } else {
      messages.push(message);
    }
    threads.set(citation, messages);
    if (selected?.id === citation) drawChatReplies();
  }

  function citeWebFinding(finding) {
    const numbers = new Map();
    const inserts = new Map();
    for (const source of finding.sources) {
      if (!/^https?:\/\/[^\s<>\\]+$/i.test(source.url)) continue;
      if (!numbers.has(source.url)) numbers.set(source.url, numbers.size + 1);
      const link = "[Web " + numbers.get(source.url) + "](<" + source.url + ">)";
      if (!inserts.has(source.end)) inserts.set(source.end, new Set());
      inserts.get(source.end).add(link);
    }
    const characters = Array.from(finding.text);
    for (const [index, links] of [...inserts].sort(([a], [b]) => b - a)) {
      characters.splice(index, 0, " " + [...links].join(" "));
    }
    return characters.join("");
  }

  function toolLabel(tool) {
    return tool === "output_segment" ? "Copy PDF text" : "Query the cited-paper agent";
  }

  function conversationTurn(parent, key, label, question, openByDefault) {
    const turn = add(parent, "details", "", "juneau-turn");
    turn.open = expandedTurns.get(key) ?? openByDefault;
    const heading = add(turn, "summary");
    heading.addEventListener("click", () => expandedTurns.set(key, !turn.open));
    add(heading, "strong", label);
    if (question) add(heading, "span", question.replace(/\s+/g, " ").trim());
    return turn;
  }

  function drawChatReplies() {
    const node = detail.querySelector(".juneau-chat-replies");
    if (!node || !selected) return;
    const messages = threads.get(selected.id) || [];
    node.replaceChildren();
    for (const [index, message] of messages.entries()) {
      const labels = {sending: "You · Sending", pending: "You · In progress",
        failed: "You · Failed", send_failed: "You · Failed"};
      const thread = conversationTurn(node, selected.id + "/chat/" + message.id,
        labels[message.state] || "You", message.question, index === messages.length - 1);
      const author = add(thread, "div", "", "juneau-user-message");
      add(author, "h6", "You");
      rich(author, message.question);
      const modelName = followUpModels.get(message.model);
      const responder = message.responder === "frontline" ? "Frontline reviewer" : "Document agent";
      add(thread, "h6", modelName ? responder + " · " + modelName : responder);
      if (message.state === "answered") {
        rich(thread, message.response?.answer);
        showEvidence(thread, message.response?.evidence);
        if (message.documentExchange) {
          const exchange = message.documentExchange;
          const consultation = add(thread, "details", "", "juneau-tool-trace");
          consultation.open = true;
          const name = followUpModels.get(exchange.model);
          add(consultation, "summary", "Tool trace · " + toolLabel(exchange.tool) + (name ? " · " + name : ""));
          rich(consultation, exchange.question);
          if (exchange.response) {
            if (exchange.response.answer) rich(consultation, exchange.response.answer);
            showEvidence(consultation, exchange.response.evidence);
          } else {
            add(consultation, "p", exchange.error, "juneau-source");
          }
        } else if (message.responder === "frontline") {
          add(thread, "p", "PDF tools · Used the evidence already in this conversation", "juneau-source");
        }
        if (message.webFindings?.length || message.webError) {
          add(thread, "h6", "Web research");
          for (const finding of message.webFindings || []) rich(thread, citeWebFinding(finding));
          if (message.webError) add(thread, "p", message.webError, "juneau-source");
        }
        const usage = message.model_usage || [];
        if (usage.length) {
          const tokens = usage.flatMap((call) => Object.values(call.cost_breakdown || {}))
            .reduce((sum, part) => sum + Number(part.estimated_usd || 0), 0);
          const search = usage.reduce((sum, call) => sum + Number(call.web_search_usd || 0), 0);
          add(thread, "p", "Follow-up estimated cost · " + currency.format(tokens + search) +
            (search ? " · Web searches " + currency.format(search) : ""), "juneau-source");
        }
      } else {
        const label = message.state === "sending" ? "Sending…" :
          message.state === "pending" ? (message.responder === "frontline" ?
            "Frontline reviewer is checking the citation…" : "Reading the cited PDF…") : message.error;
        add(thread, "p", label, "juneau-source");
      }
    }
    const form = detail.querySelector(".juneau-compose");
    if (form) form.querySelector("button").disabled = messages.some(
      (message) => ["sending", "pending"].includes(message.state)
    );
  }

  function watchChat(job, citation, messageId) {
    if (watchers.has(messageId)) return;
    const watcher = (async () => {
      for (let attempt = 0; attempt < 104 && job === onlineJobId; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 6000));
        if (job !== onlineJobId) return;
        try {
          const message = await requestOnline(chatPath(job, citation) + `?message=${messageId}`);
          updateChat(job, citation, message);
          if (message.state !== "pending") return;
        } catch (error) {
          if (error.status && error.status !== 429 && error.status < 500) throw error;
        }
      }
      if (job === onlineJobId) void loadChat(job, citation);
    })();
    watchers.set(messageId, watcher);
    watcher.catch((error) => {
      if (job === onlineJobId && selected?.id === citation) {
        const statusNode = detail.querySelector(".juneau-chat-status");
        if (statusNode) statusNode.textContent = error.message;
      }
    }).finally(() => watchers.delete(messageId));
  }

  async function loadChat(job, id) {
    try {
      const data = await requestOnline(chatPath(job, id));
      if (job !== onlineJobId) return;
      const messages = data.messages;
      // Retain a reply that arrived while the history request was in flight.
      const merged = new Map(messages.map((message) => [message.id, message]));
      for (const message of threads.get(id) || []) {
        const older = merged.get(message.id);
        if (!older || (older.state === "pending" && ["answered", "failed"].includes(message.state))) {
          merged.set(message.id, message);
        }
      }
      threads.set(id, [...merged.values()]);
      if (selected?.id === id) drawChatReplies();
      for (const message of merged.values()) {
        if (message.state === "pending") watchChat(job, id, message.id);
      }
    } catch (error) {
      if (job === onlineJobId && selected?.id === id) {
        const statusNode = detail.querySelector(".juneau-chat-status");
        if (statusNode) statusNode.textContent = error.message;
      }
    }
  }

  function drawComposer(citation) {
    if (!onlineJobId) return;
    const job = onlineJobId;
    const thread = add(detail, "div", "", "juneau-chat-replies");
    thread.setAttribute("aria-live", "polite");
    const form = add(detail, "form", "", "juneau-compose");
    const label = add(form, "label", "Ask the frontline reviewer");
    label.htmlFor = "juneau-follow-up";
    const input = add(form, "textarea", "");
    input.id = "juneau-follow-up";
    input.rows = 3;
    input.maxLength = 2000;
    input.required = true;
    input.placeholder = "Ask a follow-up about this citation";
    input.value = drafts.get(citation.id) || "";
    input.addEventListener("input", () => drafts.set(citation.id, input.value));
    const options = add(form, "div", "", "juneau-follow-up-options");
    const modelLabel = add(options, "label", "Frontline model");
    const modelSelect = add(modelLabel, "select");
    for (const [id, name] of followUpModels) add(modelSelect, "option", name).value = id;
    modelSelect.value = followUpModel;
    modelSelect.addEventListener("change", () => { followUpModel = modelSelect.value; });
    const webLabel = add(options, "label");
    const web = add(webLabel, "input");
    web.type = "checkbox";
    web.checked = followUpSearch;
    web.addEventListener("change", () => { followUpSearch = web.checked; });
    add(webLabel, "span", "Search the web");
    const button = add(form, "button", "Send", "juneau-action juneau-action-primary");
    button.type = "submit";
    const notice = add(form, "p", "", "juneau-chat-status");
    notice.setAttribute("role", "status");
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const question = input.value.trim();
      if (!question || !credential || button.disabled) return;
      const model = modelSelect.value;
      const searchWeb = web.checked;
      const earlier = threads.get(citation.id)?.find((message) => message.state === "send_failed" &&
        message.question === question && message.model === model && message.searchWeb === searchWeb);
      const id = earlier?.id ?? crypto.randomUUID().replaceAll("-", "");
      const submitted = { id, question, model, searchWeb, state: "sending", responder: "frontline" };
      notice.textContent = "";
      updateChat(job, citation.id, submitted);
      try {
        const message = await requestOnline(chatPath(job, citation.id), {
          method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({id, question, model, searchWeb}),
        });
        if (job !== onlineJobId) return;
        if (drafts.get(citation.id)?.trim() === question) drafts.delete(citation.id);
        const liveInput = selected?.id === citation.id && detail.querySelector("#juneau-follow-up");
        if (liveInput && liveInput.value.trim() === question) liveInput.value = "";
        updateChat(job, citation.id, message);
        if (message.state === "pending") watchChat(job, citation.id, message.id);
      } catch (error) {
        updateChat(job, citation.id, { ...submitted, state: "send_failed", error: error.message });
      }
    });
    drawChatReplies();
    void loadChat(job, citation.id);
  }

  function displayReport(report, name, jobId, knownSources = {}) {
    if (onlineJobId !== jobId) {
      threads.clear();
      drafts.clear();
      expandedTurns.clear();
    }
    onlineJobId = jobId;
    readySources = knownSources;
    const url = new URL(window.location.href);
    const selectedId = jobId && url.searchParams.get("audit") === jobId ?
      url.searchParams.get("citation") || selected?.id : selected?.id;
    citations = report.citations;
    const firstVerdict = verdictOrder.find((key) => citations.some((citation) => verdictKey(citation) === key));
    selected = citations.find((citation) => citation.id === selectedId) ||
      citations.find((citation) => verdictKey(citation) === firstVerdict);
    const dialogues = citations.filter((citation) => citation.conversation.length).length;
    status.textContent = `${name} · ${citations.length} citations · ${dialogues} with conversations`;
    drawVerdictFilters();
    drawList();
    drawDetail();
    drawCosts();
    renderCacheSummary(report.cache);
    reportPanel.hidden = false;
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

  function renderCacheSummary(fallback) {
    const metrics = citations.flatMap((row) => row.model_usage || [])
      .filter((call) => call.model === "gpt-6-luna" && call.usage?.input_tokens_details);
    const reads = metrics.map((call) => call.usage.input_tokens_details.cached_tokens || 0);
    cacheSummary.hidden = !metrics.length && !fallback;
    if (!metrics.length && fallback) {
      cacheSummary.textContent = fallback.requests ?
        fallback.hits + " of " + fallback.requests + " metered document-agent calls used cached input · " +
        fallback.cachedInputTokens.toLocaleString() + " tokens read · " + fallback.cacheWriteTokens.toLocaleString() +
        " tokens written. Configured cache window " + fallback.ttlMinutes + " min." :
        "No document-agent cache measurements recorded.";
    } else if (metrics.length) {
      const read = reads.reduce((sum, count) => sum + count, 0);
      const written = metrics.reduce((sum, call) => sum + (call.usage.input_tokens_details.cache_write_tokens || 0), 0);
      cacheSummary.textContent = reads.filter(Boolean).length + " of " + metrics.length +
        " metered document-agent calls used cached input · " + read.toLocaleString() +
        " tokens read · " + written.toLocaleString() + " tokens written. Configured cache window 30 min.";
    }
  }

  async function analyzeCitation(citation, job, button, notice) {
    const key = job + "/" + citation.id;
    if (citationAnalyses.has(key)) return;
    citationAnalyses.add(key);
    button.disabled = true;
    notice.textContent = "Analyzing this citation…";
    const current = () => onlineJobId === job && !!credential;
    const path = "/reviews/" + job + "/citations/" + encodeURIComponent(citation.id) + "/analyze";
    try {
      const result = await waitForPaperPull(path, true, current, () => {
        notice.textContent = "The frontline reviewer and document agent are checking this citation…";
      });
      if (!result) return;
      if (result.state === "succeeded" && result.citation) {
        const updated = result.citation;
        citations = citations.map((row) => row.id === citation.id ? updated : row);
        if (selected?.id === citation.id) {
          selected = updated;
          if (verdictFilter === "not analyzed") verdictFilter = verdictKey(updated);
        }
        const dialogues = citations.filter((row) => row.conversation.length).length;
        const name = status.textContent.split(" · ")[0];
        status.textContent = name + " · " + citations.length + " citations · " + dialogues + " with conversations";
        drawVerdictFilters();
        drawList();
        if (selected?.id === updated.id) drawDetail();
        renderCacheSummary();
        drawCosts();
      } else {
        notice.textContent = result.error || "The citation analysis stopped. Try again.";
      }
    } catch (error) {
      notice.textContent = error.message;
    } finally {
      citationAnalyses.delete(key);
      button.disabled = false;
      if (current() && selected?.id === citation.id && verdictKey(selected) === "not analyzed" && !button.isConnected) {
        drawDetail();
        const message = detail.querySelector(".juneau-citation-actions p");
        if (message) message.textContent = notice.textContent;
      }
    }
  }

  function drawCitationPaperActions(citation) {
    const job = onlineJobId;
    const paper = readySources[citation.id];
    const actions = add(detail, "div", "", "juneau-citation-actions");
    const notice = add(actions, "p", "", "juneau-source");
    notice.setAttribute("role", "status");
    const button = add(actions, "button", paper ? "Open source PDF" : "Pull paper", paper ? "juneau-action" : "juneau-action juneau-action-primary");
    button.type = "button";
    if (paper) {
      const run = add(actions, "button", "Analyze citation", "juneau-action juneau-action-primary");
      run.type = "button";
      const key = job + "/" + citation.id;
      run.disabled = citationAnalyses.has(key);
      run.addEventListener("click", () => void analyzeCitation(citation, job, run, notice));
      if (paper.lookup?.tool === "web_search") {
        const cost = paper.lookup.estimatedUsd;
        notice.textContent = (paper.lookup.engine === "codex" ? "Found by Codex live search" : "Found by web search") +
          (cost != null ? " · " + currency.format(Number(cost)) + " estimated" : "") + ".";
      }
      button.addEventListener("click", () => void openPaper(paper, undefined, notice));
      return;
    }
    const key = job + "/" + citation.id;
    button.disabled = citationPulls.has(key);
    if (button.disabled) notice.textContent = "Looking for the cited paper…";
    button.addEventListener("click", async () => {
      if (citationPulls.has(key)) return;
      citationPulls.add(key);
      button.disabled = true;
      notice.textContent = "Looking for the cited paper…";
      const path = "/reviews/" + job + "/pull?citation=" + encodeURIComponent(citation.id);
      try {
        const result = await waitForPaperPull(path, true, () => job === onlineJobId && !!credential, () => {});
        if (!result) return;
        if (result.readySources?.[citation.id]) {
          applyReadySources(job, result.readySources);
          if (!libraryPanel.hidden) void loadLibrary();
        } else if (result.state === "failed") {
          notice.textContent = "The paper pull stopped. Try again.";
        } else {
          notice.textContent = result.papers?.length ?
            "Found more than one possible edition. Check the Paper library." :
            (result.lookup?.tool === "web_search" ? "Web search found no PDF Juneau could verify." :
              "Juneau couldn’t verify a public PDF for this reference.");
          if (result.lookup?.estimatedUsd != null) {
            notice.textContent += " Search cost " + currency.format(Number(result.lookup.estimatedUsd)) + ".";
          }
        }
      } catch (error) {
        notice.textContent = error.message;
      } finally {
        citationPulls.delete(key);
        button.disabled = false;
        const visible = job === onlineJobId && selected?.id === citation.id &&
          detail.querySelector(".juneau-citation-actions");
        if (visible && !readySources[citation.id] && visible !== actions) {
          visible.querySelector("button").disabled = false;
          visible.querySelector("p").textContent = notice.textContent;
        }
      }
    });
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
    sourceQuote(detail, citation.context);
    add(detail, "h5", "Verdict");
    const verdict = verdictKey(citation);
    rich(detail, verdict === "not analyzed" ? "Not analyzed · Source PDF saved. This citation is ready for review." :
      [citation.status, citation.rationale].filter(Boolean).join(" · "));
    if (onlineJobId && ["source unavailable", "not analyzed"].includes(verdict)) drawCitationPaperActions(citation);
    add(detail, "h5", "Conversation");
    if (!citation.conversation.length) add(detail, "p", "No conversation recorded.");
    for (const [index, turn] of citation.conversation.entries()) {
      if (!turn || typeof turn !== "object") continue;
      const exchange = conversationTurn(detail, citation.id + "/audit/" + index,
        "Frontline", turn.request, index === citation.conversation.length - 1);
      add(exchange, "h6", "Frontline");
      rich(exchange, turn.request);
      add(exchange, "h6", turn.source ? `Document agent · ${turn.source}` : "Document agent");
      const response = turn.response ?? {};
      const tool = turn.tool || (response.answer ? "ask_document" :
        response.evidence?.length ? "output_segment" : undefined);
      if (tool) add(exchange, "p", "Tool trace · " + toolLabel(tool), "juneau-source");
      if (response.answer) rich(exchange, response.answer);
      if (response.error) add(exchange, "p", response.error, "juneau-source");
      showEvidence(exchange, response.evidence);
    }
    drawComposer(citation);
  }


  const filters = document.getElementById("juneau-verdict-filters");
  const resultCount = document.getElementById("juneau-result-count");
  const verdictLabels = new Map([
    ["supported", "Supported"],
    ["partly supported", "Partly supported"],
    ["unsupported", "Unsupported"],
    ["uncertain", "Uncertain"],
    ["source unavailable", "Source unavailable"],
    ["not analyzed", "Not analyzed"],
    ["pending", "Pending"],
    ["other", "Other verdicts"],
  ]);
  const verdictOrder = ["unsupported", "partly supported", "uncertain", "source unavailable",
    "not analyzed", "pending", "supported", "other"];
  let verdictFilter = "all";

  function verdictKey(citation) {
    const key = citation.status.trim().toLowerCase();
    if (key === "source unavailable" && readySources[citation.id]) return "not analyzed";
    return verdictLabels.has(key) ? key : "other";
  }

  function drawVerdictFilters() {
    filters.replaceChildren();
    const counts = new Map([...verdictLabels.keys()].map((key) => [key, 0]));
    for (const citation of citations) {
      const key = verdictKey(citation);
      counts.set(key, counts.get(key) + 1);
    }
    const options = [["all", "All citations", citations.length],
      ...[...verdictLabels]
        .filter(([key]) => key !== "other" || counts.get(key))
        .map(([key, label]) => [key, label, counts.get(key)])];
    for (const [key, label, count] of options) {
      const button = add(filters, "button", "", "juneau-verdict-filter");
      button.type = "button";
      button.dataset.verdict = key;
      button.disabled = count === 0;
      button.setAttribute("aria-pressed", String(verdictFilter === key));
      add(button, "strong", count.toLocaleString());
      add(button, "span", label);
      button.addEventListener("click", () => {
        verdictFilter = key;
        for (const item of filters.querySelectorAll("button")) {
          item.setAttribute("aria-pressed", String(item === button));
        }
        drawList(true);
      });
    }
  }

  function addCitationRow(group, citation) {
    const button = add(group, "button", "", "juneau-citation-row");
    button.type = "button";
    button.setAttribute("aria-current", String(citation === selected));
    add(button, "strong", `[${citation.number}] · p. ${citation.page}`);
    const label = verdictLabels.get(verdictKey(citation));
    const badge = add(button, "span", verdictKey(citation) === "other" ? citation.status : label, "juneau-verdict");
    badge.dataset.verdict = verdictKey(citation);
    add(button, "span", citation.reference, "juneau-reference");
    button.addEventListener("click", () => {
      selected = citation;
      if (onlineJobId) window.history.replaceState(null, "", auditUrl(onlineJobId, citation.id).href);
      for (const item of list.querySelectorAll("button")) {
        item.setAttribute("aria-current", String(item === button));
      }
      drawDetail();
    });
  }

  function drawList(selectMatch = false) {
    list.replaceChildren();
    const term = search.value.trim().toLocaleLowerCase();
    const groups = new Map(verdictOrder.map((key) => [key, []]));
    for (const citation of citations) {
      const key = verdictKey(citation);
      if (verdictFilter !== "all" && key !== verdictFilter) continue;
      const index = `[${citation.number}] ${citation.reference} ${citation.context} ${verdictKey(citation)}`;
      if (index.toLocaleLowerCase().includes(term)) groups.get(key).push(citation);
    }
    const matches = [...groups.values()].flat();
    if (selectMatch && !matches.includes(selected)) {
      selected = matches[0];
      drawDetail();
    }
    resultCount.textContent = `${matches.length} of ${citations.length} citations shown`;
    for (const [key, rows] of groups) {
      if (!rows.length) continue;
      const group = add(list, "section", "", "juneau-citation-group");
      if (verdictFilter === "all") {
        add(group, "h5", `${verdictLabels.get(key)} · ${rows.length}`, "juneau-citation-group-heading");
      }
      for (const citation of rows) addCitationRow(group, citation);
    }
    if (!matches.length) add(list, "p", "No matching citations.");
  }

  function clearReport() {
    onlineJobId = undefined;
    threads.clear();
    drafts.clear();
    expandedTurns.clear();
    citations = [];
    readySources = {};
    citationPulls.clear();
    citationAnalyses.clear();
    selected = undefined;
    verdictFilter = "all";
    filters.replaceChildren();
    resultCount.textContent = "";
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
    if (!workspace.hidden) {
      if (!auditsPanel.hidden) manuscriptInput.focus();
      history.open = true;
      void loadHistory({ openLatest: true });
    }
  });
  search.addEventListener("input", () => drawList());

  fileInput.addEventListener("change", async () => {
    const file = fileInput.files[0];
    const version = ++importVersion;
    if (!file) return;
    selectedAudit = undefined;
    viewVersion++;
    clearReport();
    status.textContent = "Opening report…";
    try {
      if (file.size > 25 * 1024 * 1024) throw new Error("Report is too large");
      const report = parseReport(await file.text());
      if (version !== importVersion) return;
      displayReport(report, file.name);
    } catch {
      if (version === importVersion) {
        status.textContent = "Choose a Juneau citation audit HTML or JSON file under 25 MB.";
      }
    } finally {
      if (version === importVersion) fileInput.value = "";
    }
  });

  window.addEventListener("juneau:signed-out", () => {
    importVersion++;
    runVersion++;
    latestRequested = false;
    trackedAudit = undefined;
    pullVersion++;
    pullBusy = false;
    pullButton.disabled = true;
    pullAudit.replaceChildren();
    pullStatus.textContent = "";
    selectedAudit = undefined;
    uploading = false;
    viewVersion++;
    credential = undefined;
    history.open = false;
    activateTab(auditsTab);
    historyList.replaceChildren();
    libraryList.replaceChildren();
    paperSearch.value = "";
    papers = [];
    followUpModel = "gpt-6-luna";
    followUpSearch = false;
    selectRerun();
    submit.disabled = true;
    fileInput.disabled = false;
    graphStatus.hidden = true;
    runForm.reset();
    runStatus.textContent = defaultStatus;
    fileInput.value = "";
    clearReport();
    status.textContent = "";
    workspace.hidden = true;
    open.setAttribute("aria-expanded", "false");
  });
})();
