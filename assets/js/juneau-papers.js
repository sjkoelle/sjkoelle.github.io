"use strict";

(async () => {
  const input = document.getElementById("paper-search");
  const status = document.getElementById("paper-status");
  const results = document.getElementById("paper-results");

  function add(parent, tag, text = "") {
    const el = document.createElement(tag);
    el.textContent = text;
    parent.append(el);
    return el;
  }

  try {
    const response = await fetch("/assets/data/juneau-papers.json?v=bibtex-1");
    if (!response.ok) throw new Error("The catalog could not be loaded.");
    const { papers } = await response.json();
    function draw() {
      const terms = input.value.toLowerCase().trim().split(/\s+/);
      const matches = papers.filter(paper => {
        const haystack = [paper.title, ...paper.authors, paper.doi, paper.identifier, paper.year, paper.venue].join(" ").toLowerCase();
        return terms.every(term => haystack.includes(term));
      });
      results.replaceChildren();
      status.textContent = matches.length ? matches.length + (matches.length === 1 ? " paper" : " papers") :
        "No matching papers.";
      for (const paper of matches) {
        const card = add(results, "article");
        add(card, "h3", paper.title);
        add(card, "p", paper.authors.join(", ") + " · " + paper.venue + " · " + paper.year);
        if (paper.doi) add(card, "a", "DOI " + paper.doi).href = "https://doi.org/" + paper.doi;
        if (paper.publication) add(card, "a", paper.identifier || "Publication").href = paper.publication;
        const copies = add(card, "ul");
        for (const version of paper.versions) {
          const item = add(copies, "li");
          const link = add(item, "a", version.edition);
          link.className = "juneau-action";
          link.href = version.url;
        }
        if (paper.bibtex) {
          const citation = add(card, "details");
          citation.open = true;
          add(citation, "summary", "BibTeX");
          add(add(citation, "pre"), "code", paper.bibtex);
          const copy = add(citation, "button", "Copy BibTeX");
          copy.type = "button";
          copy.className = "juneau-action";
          copy.addEventListener("click", async () => {
            try {
              await navigator.clipboard.writeText(paper.bibtex);
              copy.textContent = "Copied";
            } catch {
              copy.textContent = "Select the BibTeX to copy";
            }
          });
        }
      }
    }
    input.addEventListener("input", draw);
    draw();
  } catch (error) {
    status.textContent = error.message;
  }
})();
