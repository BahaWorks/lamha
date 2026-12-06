// Resolve Google News redirect links (news.google.com/rss/articles/…) to the publisher's own URL,
// so readers land on the outlet directly. Used only in the fetch build; results are cached.
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36";
const idOf = u => (u.match(/news\.google\.com\/(?:rss\/)?(?:articles|read)\/([^?/#]+)/) || [])[1];
const tm = ms => AbortSignal.timeout(ms);

function fromBase64(id) { // older ids carry the URL inside the base64 payload
  try {
    const raw = Buffer.from(id.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("latin1");
    const m = raw.match(/https?:\/\/[\x21-\x7e]+/);
    return m && !m[0].includes("AU_yqL") ? m[0].replace(/\xd2\x01.*$/, "") : null;
  } catch { return null; }
}

async function decodeOne(id) {
  const quick = fromBase64(id); if (quick) return quick;
  let sg, ts, info = "";
  for (const u of [`https://news.google.com/articles/${id}?hl=en-US&gl=US&ceid=US:en`, `https://news.google.com/rss/articles/${id}?hl=en-US&gl=US&ceid=US:en`]) {
    const r = await fetch(u, { headers: { "user-agent": UA, cookie: "CONSENT=YES+cb; SOCS=CAI", "accept-language": "en-US,en;q=0.9" }, signal: tm(12000) });
    const page = await r.text();
    sg = page.match(/data-n-a-sg="([^"]+)"/)?.[1]; ts = page.match(/data-n-a-ts="([^"]+)"/)?.[1];
    if (sg && ts) break;
    info = `${r.status} ${r.url.slice(0, 60)} ${(page.match(/<title>([^<]*)/) || [])[1] || page.slice(0, 80).replace(/\s+/g, " ")}`;
  }
  if (!sg || !ts) throw new Error("no signature: " + info);
  const inner = ["garturlreq", [["X", "X", ["X", "X"], null, null, 1, 1, "US:en", null, 1, null, null, null, null, null, 0, 1], "X", "X", 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0], id, Number(ts), sg];
  const body = "f.req=" + encodeURIComponent(JSON.stringify([[["Fbv4je", JSON.stringify(inner), null, "generic"]]]));
  const txt = await fetch("https://news.google.com/_/DotsSplashUi/data/batchexecute", { method: "POST", headers: { "user-agent": UA, "content-type": "application/x-www-form-urlencoded;charset=UTF-8" }, body, signal: tm(12000) }).then(r => r.text());
  const part = JSON.parse(txt.split("\n\n")[1]);
  const url = JSON.parse(part[0][2])[1];
  if (!/^https?:\/\//.test(url)) throw new Error("bad url");
  return url;
}

// map: { googleUrl: publisherUrl | "" (failed) }. Decodes up to `limit` new links, `conc` at a time.
export async function resolveGnews(urls, map, { limit = 200, conc = 4 } = {}) {
  const todo = [...new Set(urls)].filter(u => !(u in map) && idOf(u)).slice(0, limit);
  let ok = 0, fail = 0, i = 0;
  const worker = async () => {
    while (i < todo.length && !(fail >= 15 && ok === 0)) {
      const u = todo[i++];
      try { map[u] = await decodeOne(idOf(u)); ok++; } catch (e) { fail++; if (fail <= 3) console.warn("[gnews] decode failed:", e.message); }
      await new Promise(r => setTimeout(r, 300));
    }
  };
  await Promise.all(Array.from({ length: conc }, worker));
  return { ok, fail, pending: todo.length - ok - fail };
}
