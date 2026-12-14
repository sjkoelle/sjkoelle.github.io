"use strict";

window.juneauFormat = (() => {
  const delimiters = [
    {left: "$$", right: "$$", display: true},
    {left: "\\[", right: "\\]", display: true},
    {left: "\\(", right: "\\)", display: false},
    {left: "$", right: "$", display: false},
  ];
  const mathOptions = {delimiters, trust: false, throwOnError: false, maxExpand: 1000, maxSize: 20};
  const md = window.markdownit?.({html: false, linkify: false}).disable(["image"]);
  if (md) {
    md.inline.ruler.before("escape", "juneau_math", (state, silent) => {
      const delimiter = delimiters.find(({left}) => state.src.startsWith(left, state.pos));
      if (!delimiter) return false;
      const start = state.pos + delimiter.left.length;
      if (delimiter.left === "$" && /\s/.test(state.src[start] || "")) return false;
      let close = state.src.indexOf(delimiter.right, start);
      while (close >= 0 && delimiter.right === "$" && state.src[close - 1] === "\\") {
        close = state.src.indexOf(delimiter.right, close + 1);
      }
      if (close <= start || close + delimiter.right.length > state.posMax) return false;
      const expression = state.src.slice(start, close);
      if (delimiter.left === "$" && (expression.includes("\n") || /\s$/.test(expression))) return false;
      if (!silent) {
        const token = state.push("juneau_math", "", 0);
        token.content = expression;
        token.meta = delimiter;
      }
      state.pos = close + delimiter.right.length;
      return true;
    });
    md.renderer.rules.juneau_math = (tokens, index) => {
      const token = tokens[index];
      return '<span class="juneau-math" data-tex="' + md.utils.escapeHtml(token.content) +
        '" data-display="' + token.meta.display + '">' +
        md.utils.escapeHtml(token.meta.left + token.content + token.meta.right) + "</span>";
    };
  }

  function message(node, value) {
    const source = typeof value === "string" ? value : "";
    node.classList.add("juneau-rich");
    if (!md) {
      node.textContent = source;
      window.renderMathInElement?.(node, mathOptions);
      return node;
    }
    node.innerHTML = md.render(source);
    if (window.katex) {
      for (const math of node.querySelectorAll(".juneau-math")) {
        window.katex.render(math.dataset.tex, math, {...mathOptions, displayMode: math.dataset.display === "true"});
      }
    }
    return node;
  }

  function quote(node, value) {
    // Chen and Buja, Eq. (8), PDF p. 11. The extraction splits the fraction and summation.
    node.textContent = (value || "").replace(
      /(^|\n)1[ \t]*\r?\nN[ \t]*\r?\nN[ \t]*\r?\nX[ \t]*\r?\ni=1[ \t]*\r?\nNK[′’']\(i\)[ \t]*\.[ \t]*\r?\n\(8\)[ \t]*\r?\n(The pointwise criteria )NK[′’']\(i\)(?= lend themselves for diagnostic plots)/g,
      (_, prefix, prose) => prefix + String.raw`\[\frac{1}{N}\sum_{i=1}^{N} N_{K'}(i).\tag{8}\]` +
        "\n" + prose + String.raw`\(N_{K'}(i)\)`
    );
    window.renderMathInElement?.(node, mathOptions);
    return node;
  }

  return {message, quote};
})();
