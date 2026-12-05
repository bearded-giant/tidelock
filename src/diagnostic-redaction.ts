export const secretKey = /secret|password|token|authorization|cookie|api[_-]?key|access[_-]?key/i;

const pairPattern =
  /(?<![\w.-])(["']?)([A-Za-z_][\w.-]*)\1(\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[^\s,;}]+)/g;

// A non-secret key's value is rescanned, since it can hold a secret pair ("refused: token=x").
function redactPairs(text: string): string {
  const pattern = new RegExp(pairPattern.source, "g");
  let out = "";
  let last = 0;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const [whole, , key = "", , value = ""] = match;
    const valueStart = match.index + whole.length - value.length;
    if (!secretKey.test(key)) {
      pattern.lastIndex = valueStart;
      continue;
    }
    const quote = value[0];
    out += text.slice(last, valueStart);
    out += quote === '"' || quote === "'" ? `${quote}[redacted]${quote}` : "[redacted]";
    last = match.index + whole.length;
  }
  return out + text.slice(last);
}

export function redactDiagnosticText(text: string): string {
  const prefixed = text
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g,
      "[redacted]",
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted]")
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]+|gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g,
      "[redacted]",
    );
  return redactPairs(prefixed).replace(
    /(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{32,}={0,2}(?![A-Za-z0-9+/_-])/g,
    (value) =>
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value) ? value : "[redacted]",
  );
}
