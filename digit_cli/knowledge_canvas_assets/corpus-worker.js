"use strict";

const key = (text) => text.normalize("NFC").toLowerCase().replaceAll("ё", "е");
const stop = new Set(["как", "что", "это", "где", "для", "мне", "про", "есть", "такое", "можно", "надо", "нужно"]);
const words = (text) => (key(text).match(/[\p{L}\p{N}-]{2,}/gu) || []).filter((word) => !stop.has(word));
let cached = null;

function corpus() {
  if (!cached) cached = fetch("./corpus.json.gz").then(async (response) => {
    if (!response.ok || !response.body) throw new Error("Публичный корпус пока недоступен.");
    return new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).json();
  }).catch((error) => { cached = null; throw error; });
  return cached;
}

self.onmessage = async ({ data: { id, action, query, path, heading, offset, marker, direct } }) => {
  try {
    const docs = await corpus();
    let result;
    if (action === "sections") {
      result = Object.entries(docs[path]?.sections || {}).map(([title, parts]) => ({ title, count: parts.length }));
    } else if (action === "section") {
      const parts = docs[path]?.sections[heading] || [];
      result = { heading, passages: parts.slice(offset, offset + 8), offset, limit: 8, more: offset + 8 < parts.length };
    } else if (action === "citation") {
      const parts = docs[path]?.sections[heading] || [];
      const index = marker ? parts.findIndex((text) => text.includes(marker)) : -1;
      result = index < 0 ? null : { title: docs[path].title, text: parts.slice(index, index + 4).join("\n") };
    } else {
      const terms = [...new Set(words(query))].slice(0, 10);
      let best = null;
      const phrased = terms.join(" ");
      for (const [url, document] of Object.entries(docs)) {
        for (const [section, passages] of Object.entries(document.sections)) {
          for (const text of passages) {
            if (direct) {
              const opening = key(text).replace(/^[\s>*]+/u, "").replaceAll("**", "");
              // A definition must start with the whole term and a separator,
              // not just mention it somewhere in a heading or paragraph.
              if (!opening.startsWith(phrased + " — ") && !opening.startsWith(phrased + " – ")) continue;
            }
            const target = new Set(words(section + " " + text));
            if (!terms.length || !terms.every((term) => target.has(term))) continue;
            const score = (key(text).includes(phrased) ? 5 : 0) + (key(section).includes(phrased) ? 2 : 0)
              + Math.min(1, text.length / 180) - Math.max(0, text.length - 400) / 4000;
            if (!best || score > best.score) best = { path: url, title: document.title, heading: section, text, score, terms };
          }
        }
      }
      result = best;
    }
    self.postMessage({ id, result });
  } catch (error) {
    self.postMessage({ id, error: error.message });
  }
};
