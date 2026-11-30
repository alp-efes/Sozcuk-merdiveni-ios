/* İndirme raporu: ağsız, sahte fetch ile. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { test } from "node:test";
import { ac, indirmeOzeti, rapor, satisOzeti, tablo } from "../araclar/rapor.mjs";

const TSV_SATIS = "Provider\tSKU\tApple Identifier\tProduct Type Identifier\tUnits\n" +
  "APPLE\tsm\tA1\t1F\t7\nAPPLE\tsm\tA1\t7F\t2\nAPPLE\tsm\tA1\t3F\t1\nAPPLE\tbaska\tZ9\t1F\t50\n";
const TSV_ANALITIK = "Date\tDownload Type\tTerritory\tCounts\n2026-11-24\tFirst-time download\tTR\t5\n" +
  "2026-11-24\tFirst-time download\tDE\t1\n2026-11-24\tRedownload\tTR\t2\n2026-11-25\tFirst-time download\tTR\t3\n";

test("tablo ve özetler: yalnızca bu uygulama, türlere göre toplam", () => {
  assert.deepEqual(satisOzeti(tablo(TSV_SATIS), "A1"), { "ilk indirme": 7, "güncelleme": 2, "yeniden indirme": 1 });
  assert.deepEqual(indirmeOzeti(tablo(TSV_ANALITIK)), {
    "2026-11-24 · First-time download": 6, "2026-11-24 · Redownload": 2, "2026-11-25 · First-time download": 3 });
});

function sahte({ acik = true } = {}) {
  const istekler = [];
  const json = (j) => ({ ok: true, status: 200, text: async () => JSON.stringify(j) });
  const gz = (t) => ({ ok: true, status: 200, arrayBuffer: async () => gzipSync(t) });
  const f = async (url, { method, headers, body }) => {
    istekler.push({ method, url, yetki: !!headers?.authorization, body: body && JSON.parse(body) });
    const yol = url.replace("https://api.appstoreconnect.apple.com", "");
    if (yol.startsWith("/v1/apps?")) return json({ data: [{ id: "A1" }] });
    if (yol.startsWith("/v1/apps/A1/analyticsReportRequests")) return json({ data: acik ? [{ id: "Q1" }] : [] });
    if (yol.startsWith("/v1/analyticsReportRequests/Q1/reports")) return json({ data: [
      { id: "R1", attributes: { name: "App Downloads Standard" } }, { id: "R2", attributes: { name: "App Sessions Standard" } }] });
    if (yol.startsWith("/v1/analyticsReports/R1/instances")) return json({ data: [{ id: "I1" }] });
    if (yol.startsWith("/v1/analyticsReportInstances/I1/segments")) return json({ data: [{ attributes: { url: "https://s3.example/p1" } }] });
    if (url === "https://s3.example/p1") return gz(TSV_ANALITIK);
    if (yol.startsWith("/v1/salesReports")) return gz(TSV_SATIS);
    if (method === "POST") return json({ data: { id: "Q9" } });
    throw new Error("beklenmeyen " + url);
  };
  return { f, istekler };
}
const calistir = (s, a) => { const { f, istekler } = sahte(s); return rapor({ fetch: f, token: "t", bundleId: "x.y", log: () => {}, ...a }).then((r) => ({ r, istekler })); };

test("analitik: yalnızca App Downloads raporu okunur; imzalı parçaya yetki başlığı gitmez; yazma yok", async () => {
  const { r, istekler } = await calistir({}, { islem: "analitik" });
  assert.equal(r["2026-11-24 · First-time download"], 6);
  assert.ok(!istekler.some((i) => i.url.includes("R2")));
  assert.equal(istekler.find((i) => i.url === "https://s3.example/p1").yetki, false);
  assert.ok(istekler.every((i) => i.method === "GET"));
  await assert.rejects(calistir({ acik: false }, { islem: "analitik" }), /analitik-ac/);
});

test("analitik-ac: kuru yazmaz, zaten açıksa yazmaz, gerçek kipte ONGOING ister", async () => {
  assert.ok((await calistir({ acik: false }, { islem: "analitik-ac", kuru: true })).istekler.every((i) => i.method === "GET"));
  assert.ok((await calistir({ acik: true }, { islem: "analitik-ac", kuru: false })).istekler.every((i) => i.method === "GET"));
  const { istekler } = await calistir({ acik: false }, { islem: "analitik-ac", kuru: false });
  const post = istekler.find((i) => i.method === "POST");
  assert.deepEqual(post.body.data.attributes, { accessType: "ONGOING" });
  assert.equal(post.body.data.relationships.app.data.id, "A1");
});

test("satis: satıcı numarası ve tarih denetlenir; yalnızca okur", async () => {
  await assert.rejects(calistir({}, { islem: "satis" }), /satıcı numarası/);
  await assert.rejects(calistir({}, { islem: "satis", satici: "12345678", tarih: "24.11.2026" }), /YYYY/);
  const { r, istekler } = await calistir({}, { islem: "satis", satici: "12345678", tarih: "2026-11-24" });
  assert.deepEqual(r, { "ilk indirme": 7, "güncelleme": 2, "yeniden indirme": 1 });
  assert.ok(istekler.every((i) => i.method === "GET"));
  assert.match(istekler.find((i) => i.url.includes("salesReports")).url, /vendorNumber\]=12345678.*reportDate\]=2026-11-24/);
});

test("iş akışı: yalnızca elle, main, testflight ortamı, kuru varsayılan, yeni gizli bilgi adı yok", () => {
  const w = readFileSync(new URL("../.github/workflows/rapor.yml", import.meta.url), "utf8");
  assert.match(w, /^on:\n  workflow_dispatch:/m);
  assert.doesNotMatch(w, /^  (push|pull_request|pull_request_target|schedule):/m);
  assert.match(w, /^    environment: testflight$/m);
  assert.match(w, /^    if: github\.ref == 'refs\/heads\/main'$/m);
  assert.match(w, /^      kuru:\n(?:        .*\n)*?        default: true$/m);
  const tf = readFileSync(new URL("../.github/workflows/testflight.yml", import.meta.url), "utf8");
  for (const ad of w.match(/secrets\.\w+/g)) assert.ok(tf.includes(ad), `${ad} testflight.yml'de yok`);
});

test("boş tablo, gzipsiz parça, eksik uygulama sütunu, boş sayı", () => {
  assert.deepEqual(tablo(""), []);
  assert.equal(ac(Buffer.from("a\tb\n1\t2\n")), "a\tb\n1\t2\n");
  assert.equal(ac(gzipSync("x")), "x");
  assert.throws(() => satisOzeti(tablo("Units\tProduct Type Identifier\n5\t1F\n"), "A1"), /Apple Identifier/);
  assert.deepEqual(indirmeOzeti(tablo("Date\tDownload Type\tCounts\n2026-11-24\tX\t\n")), { "2026-11-24 · X": 0 });
});

test("analitik: sayfalar izlenir; durmuş istek açık sayılmaz; https olmayan parça reddedilir", async () => {
  const json = (j) => ({ ok: true, status: 200, text: async () => JSON.stringify(j) });
  const yap = ({ durmus = false, adres = "https://s3.example/p" } = {}) => async (url, { method }) => {
    const yol = url.replace("https://api.appstoreconnect.apple.com", "");
    if (yol.startsWith("/v1/apps?")) return json({ data: [{ id: "A1" }] });
    if (yol.startsWith("/v1/apps/A1/analyticsReportRequests")) return json({ data: [{ id: "Q1", attributes: { stoppedDueToInactivity: durmus } }] });
    if (yol.startsWith("/v1/analyticsReportRequests/Q1/reports")) return json({ data: [{ id: "R1", attributes: { name: "App Downloads Standard" } }] });
    if (yol.includes("/instances") && !yol.includes("sayfa2")) return json({ data: [{ id: "I1" }], links: { next: "https://api.appstoreconnect.apple.com/v1/analyticsReports/R1/instances?sayfa2" } });
    if (yol.includes("sayfa2")) return json({ data: [{ id: "I2" }] });
    if (yol.includes("/segments")) return json({ data: [{ attributes: { url: adres } }] });
    if (url === adres) return { ok: true, status: 200, arrayBuffer: async () => gzipSync("Date\tDownload Type\tCounts\n2026-11-24\tFirst-time download\t2\n") };
    if (method === "POST") return json({ data: { id: "Q2" } });
    throw new Error("beklenmeyen " + url);
  };
  const r = await rapor({ fetch: yap(), token: "t", bundleId: "x.y", islem: "analitik", log: () => {} });
  assert.equal(r["2026-11-24 · First-time download"], 4);   // iki sayfa, iki örnek
  await assert.rejects(rapor({ fetch: yap({ durmus: true }), token: "t", bundleId: "x.y", islem: "analitik", log: () => {} }), /analitik-ac/);
  await assert.rejects(rapor({ fetch: yap({ adres: "http://s3.example/p" }), token: "t", bundleId: "x.y", islem: "analitik", log: () => {} }), /https/);
});
