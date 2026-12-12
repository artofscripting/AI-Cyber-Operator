// Line diff shared by the server (change summaries for Claude) and the browser (diff view).
// Myers' algorithm on the part that differs, after trimming the common start and end.

/** Split text into lines; a final newline does not make an extra empty line. */
export function splitLines(text) {
  if (text === null || text === undefined || text === "") return [];
  const lines = String(text).replace(/\r\n?/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/**
 * Myers' shortest edit script between two line arrays, or null when it needs more than
 * `maxEdits` edits (the caller then shows the whole block as replaced).
 * Memory grows with the square of the edit count, which the limit keeps small.
 */
function myers(a, b, maxEdits) {
  const n = a.length;
  const m = b.length;
  const limit = Math.min(n + m, maxEdits);
  const off = limit + 1;
  const v = new Int32Array(2 * limit + 3);
  const trace = [];
  for (let d = 0; d <= limit; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2)); // v[k] for k in [-d-1, d+1], before step d
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) return backtrack(a, b, trace);
    }
  }
  return null;
}

function backtrack(a, b, trace) {
  const ops = [];
  let x = a.length;
  let y = b.length;
  for (let d = trace.length - 1; d >= 0; d--) {
    const saved = trace[d];
    const at = (k) => saved[k + d + 1];
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = d === 0 ? 0 : at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ op: "=", text: a[x - 1] });
      x--;
      y--;
    }
    if (d > 0) {
      if (x === prevX) ops.push({ op: "+", text: b[y - 1] });
      else ops.push({ op: "-", text: a[x - 1] });
    }
    x = prevX;
    y = prevY;
  }
  return ops.reverse();
}

/**
 * Compare two texts line by line. Returns { ops, added, removed }, where ops is a list of
 * { op: "=" | "-" | "+", text }. `before` may be null (a new file).
 */
export function lineDiff(before, after, { maxEdits = 1500 } = {}) {
  const a = splitLines(before);
  const b = splitLines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const middle = myers(midA, midB, maxEdits) ?? [...midA.map((text) => ({ op: "-", text })), ...midB.map((text) => ({ op: "+", text }))];
  const ops = [...a.slice(0, start).map((text) => ({ op: "=", text })), ...middle, ...a.slice(endA).map((text) => ({ op: "=", text }))];
  let added = 0;
  let removed = 0;
  for (const o of ops) {
    if (o.op === "+") added++;
    else if (o.op === "-") removed++;
  }
  return { ops, added, removed };
}

/**
 * Group a diff into hunks with `context` unchanged lines around each change.
 * Each hunk is { aStart, bStart, lines: [{ op, text }] } with 1-based line numbers.
 */
export function hunks(ops, context = 3) {
  const n = ops.length;
  const show = new Uint8Array(n); // within `context` lines of a change
  let last = -Infinity;
  for (let i = 0; i < n; i++) {
    if (ops[i].op !== "=") last = i;
    if (i - last <= context) show[i] = 1;
  }
  last = Infinity;
  for (let i = n - 1; i >= 0; i--) {
    if (ops[i].op !== "=") last = i;
    if (last - i <= context) show[i] = 1;
  }
  const out = [];
  let current = null;
  let aLine = 1;
  let bLine = 1;
  for (let i = 0; i < n; i++) {
    const o = ops[i];
    if (show[i]) {
      if (!current) out.push((current = { aStart: aLine, bStart: bLine, lines: [] }));
      current.lines.push(o);
    } else {
      current = null;
    }
    if (o.op !== "+") aLine++;
    if (o.op !== "-") bLine++;
  }
  return out;
}

/** A unified diff as text (for Claude), cut to `maxChars`. */
export function unifiedText(ops, { context = 2, maxChars = 3000 } = {}) {
  const parts = [];
  for (const hunk of hunks(ops, context)) {
    parts.push(`@@ line ${hunk.aStart} @@`);
    for (const line of hunk.lines) parts.push(`${line.op === "=" ? " " : line.op}${line.text}`);
  }
  const text = parts.join("\n");
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n[... diff shortened ...]` : text;
}
