/**
 * Echo neutralization for security checks.
 *
 * Many servers echo their input back ("no results for '<input>'", "failed to
 * fetch <url>"). A detector that scans the raw response then "finds" the attack
 * payload itself, e.g. the metadata URL, "/etc/passwd", or a run of 5000 "A"s
 * that looks like a secret key. Every echo-sensitive check scans the text
 * returned by responseTextWithoutEcho instead.
 */

/** All forms in which a sent string may come back inside a response. */
function echoForms(sent: string): string[] {
  const forms = new Set<string>([sent]);
  const json = JSON.stringify(sent).slice(1, -1); // as embedded in a JSON string
  forms.add(json);
  forms.add(JSON.stringify(json).slice(1, -1)); // JSON inside JSON text content
  try {
    forms.add(encodeURIComponent(sent));
    forms.add(encodeURI(sent));
  } catch {
    // lone surrogates: skip the encoded forms
  }
  return [...forms].filter((f) => f.length > 0).sort((a, b) => b.length - a.length);
}

/** Collect every string (object keys included) in a response, depth-first. */
function collectStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 50 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    out.push(value);
  } else if (typeof value === 'number' || typeof value === 'boolean') {
    out.push(String(value));
  } else if (Array.isArray(value)) {
    for (const v of value) collectStrings(v, out, depth + 1);
  } else if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        // Keep "key: value" together so labelled secrets stay matchable.
        out.push(`${k}: ${String(v)}`);
        // Also emit the raw string on its own line so line-anchored detectors
        // (e.g. a passwd line starting "root:" in a text content block) still
        // match the start of the value.
        if (typeof v === 'string') out.push(v);
      } else {
        out.push(k);
        collectStrings(v, out, depth + 1);
      }
    }
  }
}

/** Collect every string value in the arguments we sent. */
export function sentStrings(args: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown, depth = 0): void => {
    if (depth > 50 || v === null || v === undefined) return;
    if (typeof v === 'string') out.push(v);
    else if (Array.isArray(v)) v.forEach((x) => walk(x, depth + 1));
    else if (typeof v === 'object') Object.values(v as Record<string, unknown>).forEach((x) => walk(x, depth + 1));
  };
  walk(args);
  // Very short strings ("a", "1") would erase unrelated text; they cannot carry a payload anyway.
  return out.filter((s) => s.length >= 4);
}

/**
 * Flatten a tool response into plain text (one line per string, keys included)
 * with every occurrence of the sent strings removed.
 */
export function responseTextWithoutEcho(response: unknown, sent: string[]): string {
  const strings: string[] = [];
  collectStrings(response, strings);
  let text = strings.join('\n');
  // Replace longest forms first across all sent strings, so a short arg
  // ("test") can't break up a longer payload that contains it.
  const forms = [...new Set(sent.flatMap((s) => echoForms(s)))].sort((a, b) => b.length - a.length);
  for (const form of forms) {
    text = text.split(form).join(' [echo] ');
  }
  return text;
}
