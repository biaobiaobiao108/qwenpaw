// PEP 440 version parsing/comparison subset matching
// packaging.version.Version semantics for order comparisons.
// Returns null for invalid versions (packaging.InvalidVersion).

interface ParsedVersion {
  epoch: number;
  release: number[];
  pre: [string, number] | null; // [letter, number] letter in a|b|rc
  post: number | null;
  dev: number | null;
  local: Array<number | string> | null;
}

const VERSION_RE =
  /^\s*v?(?:(?<epoch>[0-9]+)!)?(?<release>[0-9]+(?:\.[0-9]+)*)(?<pre>[-._]?(?<pre_l>a|b|c|rc|alpha|beta|pre|preview)[-._]?(?<pre_n>[0-9]+)?)?(?<post>(?:-(?<post_n1>[0-9]+))|(?:[-._]?(?<post_l>post|rev|r)[-._]?(?<post_n2>[0-9]+)?))?(?<dev>[-._]?(?<dev_l>dev)[-._]?(?<dev_n>[0-9]+)?)?(?:\+(?<local>[a-z0-9]+(?:[-._][a-z0-9]+)*))?\s*$/i;

const PRE_LETTER: Record<string, string> = {
  a: "a",
  alpha: "a",
  b: "b",
  beta: "b",
  c: "rc",
  rc: "rc",
  pre: "rc",
  preview: "rc",
};

export function parseVersion(value: string): ParsedVersion | null {
  const m = VERSION_RE.exec(value);
  if (!m || !m.groups) return null;
  const g = m.groups;
  const pre =
    g["pre_l"] !== undefined
      ? [
          PRE_LETTER[g["pre_l"].toLowerCase()] as string,
          parseInt(g["pre_n"] ?? "0", 10),
        ]
      : null;
  let post: number | null = null;
  if (g["post_n1"] !== undefined) post = parseInt(g["post_n1"], 10);
  else if (g["post_l"] !== undefined) post = parseInt(g["post_n2"] ?? "0", 10);
  const dev = g["dev_l"] !== undefined ? parseInt(g["dev_n"] ?? "0", 10) : null;
  const local =
    g["local"] !== undefined
      ? g["local"]
          .toLowerCase()
          .split(/[-._]/)
          .map((seg) => (/^[0-9]+$/.test(seg) ? parseInt(seg, 10) : seg))
      : null;
  return {
    epoch: parseInt(g["epoch"] ?? "0", 10),
    release: (g["release"] as string).split(".").map((n) => parseInt(n, 10)),
    pre: pre as ParsedVersion["pre"],
    post,
    dev,
    local,
  };
}

// -Infinity / +Infinity sentinels for pre/post/dev/local slots, mirroring
// packaging's _cmpkey construction.
type KeyPart = number | string | KeyPart[] | null;

function cmpKey(
  v: ParsedVersion,
): [number, number[], KeyPart, KeyPart, KeyPart, KeyPart] {
  const release = [...v.release];
  while (release.length > 0 && release[release.length - 1] === 0) release.pop();
  let pre: KeyPart;
  if (v.pre === null && v.post === null && v.dev !== null) {
    pre = Number.NEGATIVE_INFINITY;
  } else if (v.pre === null) {
    pre = Number.POSITIVE_INFINITY;
  } else {
    pre = v.pre;
  }
  const post: KeyPart = v.post === null ? Number.NEGATIVE_INFINITY : v.post;
  const dev: KeyPart = v.dev === null ? Number.POSITIVE_INFINITY : v.dev;
  let local: KeyPart;
  if (v.local === null) {
    local = Number.NEGATIVE_INFINITY;
  } else {
    local = v.local.map((seg): KeyPart =>
      typeof seg === "number" ? [0, seg, ""] : [-1, 0, seg],
    );
  }
  return [v.epoch, release, pre, post, dev, local];
}

function comparePart(a: KeyPart, b: KeyPart): number {
  if (a === b) return 0;
  if (typeof a === "number" && typeof b === "number") return a < b ? -1 : 1;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (
      typeof a[0] === "number" &&
      typeof b[0] === "number" &&
      a.length === 3 &&
      b.length === 3
    ) {
      // local segment triple [negFlag, num, str]
      const aa = a as [number, number, string];
      const bb = b as [number, number, string];
      if (aa[0] !== bb[0]) return aa[0] < bb[0] ? -1 : 1;
      if (aa[1] !== bb[1]) return aa[1] < bb[1] ? -1 : 1;
      if (aa[2] === bb[2]) return 0;
      return aa[2] < bb[2] ? -1 : 1;
    }
    // pre pair [letter, number] or generic arrays: element-wise.
    const len = Math.max(a.length, b.length);
    for (let i = 0; i < len; i += 1) {
      const av = a[i];
      const bv = b[i];
      if (av === undefined) return -1;
      if (bv === undefined) return 1;
      if (Array.isArray(av) || Array.isArray(bv)) {
        const c = comparePart(av as KeyPart, bv as KeyPart);
        if (c !== 0) return c;
      } else if (av !== bv) {
        return (av as number) < (bv as number) ? -1 : 1;
      }
    }
    return 0;
  }
  // Mixed types: numbers (incl. infinities) sort before strings/arrays in
  // packaging only within the pre slot (-inf < letter < +inf); encode by
  // treating -inf as smallest and +inf as largest.
  const rank = (x: KeyPart): number =>
    typeof x === "number"
      ? x === Number.NEGATIVE_INFINITY
        ? -1
        : x === Number.POSITIVE_INFINITY
          ? 2
          : 0
      : 1;
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra < rb ? -1 : 1;
  return 0;
}

export function compareVersions(a: string, b: string): number | null {
  const va = parseVersion(a);
  const vb = parseVersion(b);
  if (va === null || vb === null) return null;
  const ka = cmpKey(va);
  const kb = cmpKey(vb);
  for (let i = 0; i < ka.length; i += 1) {
    const c = comparePart(ka[i] as KeyPart, kb[i] as KeyPart);
    if (c !== 0) return c;
  }
  return 0;
}
