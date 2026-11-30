#!/usr/bin/env node
/* İndirme raporu (App Store Connect API). Sahip isteği (30 Kasım 2026): "kaç indirme var".
 *
 *   node araclar/rapor.mjs --islem analitik-ac [--kuru]      # Analytics raporlarını bir kez açar (YAZAR)
 *   node araclar/rapor.mjs --islem analitik                  # açılmış raporlardan günlük indirmeleri okur
 *   node araclar/rapor.mjs --islem satis --satici 12345678 [--tarih 2026-11-24]   # günlük satış raporu (okur)
 *
 * Yalnızca TOPLAM sayılar yazılır (depo ve günlükleri herkese açık): tarih, tür, adet. Kişisel veri yok.
 * Apple belgesi: POST /v1/analyticsReportRequests (accessType ONGOING), GET /v1/apps/{id}/analyticsReportRequests,
 * /v1/analyticsReportRequests/{id}/reports, /v1/analyticsReports/{id}/instances,
 * /v1/analyticsReportInstances/{id}/segments; GET /v1/salesReports (vendorNumber zorunlu). */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { apiIstemci, jwt } from "./magaza-kayit.mjs";

const API = "https://api.appstoreconnect.apple.com";

// Sekmeyle ayrılmış tabloyu nesnelere çevirir (başlık satırı + satırlar)
export function tablo(metin) {
  const [bas, ...satirlar] = metin.replace(/\r/g, "").split("\n").filter(Boolean);
  if (!bas) return [];
  const ad = bas.split("\t").map((s) => s.trim());
  return satirlar.map((s) => Object.fromEntries(s.split("\t").map((v, i) => [ad[i], v.trim()])));
}

// Satış raporu "Product Type Identifier": 1, 1F, 1T, F1 ilk indirme; 7, 7F, 7T, F7 güncelleme; 3, 3F, 3T yeniden indirme
const TUR = (t) => (/^(1|1F|1T|F1)$/.test(t) ? "ilk indirme" : /^(7|7F|7T|F7)$/.test(t) ? "güncelleme" : /^(3|3F|3T|F3)$/.test(t) ? "yeniden indirme" : `tür ${t}`);

const sayi = (v) => Number(v) || 0;
// fetch, Content-Encoding: gzip ise dosyayı kendisi açar: gzip imzası (1f 8b) yoksa düz metin
export const ac = (b) => (b[0] === 0x1f && b[1] === 0x8b ? gunzipSync(b) : b).toString("utf8");

export function satisOzeti(satirlar, appleId) {
  const top = {};
  // Aynı satıcıdaki başka uygulamalar sayılmasın: uygulama sütunu yoksa durulur
  if (satirlar.length && !("Apple Identifier" in satirlar[0])) throw new Error("satış raporunda 'Apple Identifier' sütunu yok");
  for (const s of satirlar) {
    if (s["Apple Identifier"] !== appleId) continue;
    const k = TUR(s["Product Type Identifier"] ?? "");
    top[k] = (top[k] ?? 0) + sayi(s.Units);
  }
  return top;
}

// Analytics "App Downloads" tablosu: tarih × indirme türü → toplam
export function indirmeOzeti(satirlar) {
  const top = {};
  for (const s of satirlar) {
    const k = `${s.Date ?? "?"} · ${s["Download Type"] ?? "?"}`;
    top[k] = (top[k] ?? 0) + sayi(s.Counts);
  }
  return top;
}

export async function rapor({ fetch: f = fetch, token, bundleId, islem, satici, tarih, kuru = true, log = console.log }) {
  if (!["analitik-ac", "analitik", "satis"].includes(islem)) throw new Error("işlem 'analitik-ac', 'analitik' ya da 'satis' olmalı");
  const api = apiIstemci(f, token);
  // Bütün sayfalar (links.next): sonuç sessizce eksik kalmasın
  const hepsi = async (yol) => {
    const sonuc = [];
    for (let y = yol; y; ) {
      const j = await api("GET", y);
      sonuc.push(...j.data);
      y = j.links?.next ? j.links.next.replace(API, "") : null;
    }
    return sonuc;
  };
  const app = (await api("GET", `/v1/apps?filter[bundleId]=${encodeURIComponent(bundleId)}`)).data[0];
  if (!app) throw new Error(`Uygulama bulunamadı: ${bundleId}`);

  if (islem === "satis") {
    if (!/^\d{6,12}$/.test(satici ?? "")) throw new Error("satış raporu için satıcı numarası (Vendor Number, rakam) gerekli");
    if (tarih && !/^\d{4}-\d{2}-\d{2}$/.test(tarih)) throw new Error("tarih YYYY-AA-GG olmalı");
    const q = `filter[frequency]=DAILY&filter[reportType]=SALES&filter[reportSubType]=SUMMARY&filter[version]=1_1&filter[vendorNumber]=${satici}${tarih ? `&filter[reportDate]=${tarih}` : ""}`;
    // Yanıt gzip'li TSV'dir; apiIstemci JSON beklediği için doğrudan istenir
    const r = await f(`${API}/v1/salesReports?${q}`, { method: "GET", headers: { authorization: `Bearer ${token}`, accept: "application/a-gzip" } });
    if (!r.ok) throw new Error(`satış raporu → ${r.status}: ${(await r.text()).slice(0, 300)}`);
    const ozet = satisOzeti(tablo(ac(Buffer.from(await r.arrayBuffer()))), app.id);
    log(`Satış raporu ${tarih ?? "(son gün)"}: ${JSON.stringify(ozet)}`);
    return ozet;
  }

  // Apple kullanılmayan isteği durdurur (stoppedDueToInactivity): durmuş istek açık sayılmaz
  const istekler = (await hepsi(`/v1/apps/${app.id}/analyticsReportRequests?filter[accessType]=ONGOING`))
    .filter((i) => !i.attributes?.stoppedDueToInactivity);
  if (islem === "analitik-ac") {
    if (istekler.length) { log(`Zaten açık: ${istekler.map((i) => i.id).join(", ")}`); return; }
    const govde = { data: { type: "analyticsReportRequests", attributes: { accessType: "ONGOING" }, relationships: { app: { data: { type: "apps", id: app.id } } } } };
    log(`${kuru ? "[kuru] " : ""}POST /v1/analyticsReportRequests ${JSON.stringify(govde.data.attributes)}`);
    if (kuru) { log("Kuru çalıştırma bitti; hiçbir şey değişmedi."); return; }
    const yeni = (await api("POST", "/v1/analyticsReportRequests", govde)).data;
    log(`Bitti: analitik rapor isteği açıldı (${yeni.id}). Apple raporları 1-2 günde üretir.`);
    return;
  }

  // analitik
  if (!istekler.length) throw new Error("Açık analitik rapor isteği yok; önce 'analitik-ac'.");
  const toplam = {};
  for (const istek of istekler) {
    const raporlar = (await hepsi(`/v1/analyticsReportRequests/${istek.id}/reports?limit=200`))
      .filter((r) => /App Downloads/i.test(r.attributes?.name ?? "") && /Standard/i.test(r.attributes?.name ?? ""));
    for (const r of raporlar) {
      const ornekler = await hepsi(`/v1/analyticsReports/${r.id}/instances?filter[granularity]=DAILY&limit=200`);
      log(`${r.attributes.name}: ${ornekler.length} günlük örnek`);
      for (const o of ornekler) {
        for (const p of await hepsi(`/v1/analyticsReportInstances/${o.id}/segments?limit=200`)) {
          // Önceden imzalı adres: yetki başlığı gönderilmez; yalnızca https
          if (!/^https:\/\//.test(p.attributes?.url ?? "")) throw new Error("parça adresi https değil");
          const d = await f(p.attributes.url, { method: "GET" });
          if (!d.ok) throw new Error(`parça indirilemedi → ${d.status}`);
          for (const [k, v] of Object.entries(indirmeOzeti(tablo(ac(Buffer.from(await d.arrayBuffer()))))))
            toplam[k] = (toplam[k] ?? 0) + v;
        }
      }
    }
  }
  if (!Object.keys(toplam).length) log("Henüz rapor yok (Apple ilk raporları 1-2 günde üretir).");
  for (const k of Object.keys(toplam).sort()) log(`${k}: ${toplam[k]}`);
  return toplam;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = process.argv.slice(2);
  const deger = (ad) => { const i = arg.indexOf(ad); return i < 0 ? undefined : arg[i + 1]; };
  const e = process.env, temiz = (s = "") => s.replace(/\s/g, "");
  for (const ad of ["ASC_KEY_ID", "ASC_ISSUER_ID", "ASC_KEY_P8"]) if (!e[ad]) { console.error(`Eksik gizli bilgi: ${ad}`); process.exit(1); }
  try {
    await rapor({ token: jwt({ keyId: temiz(e.ASC_KEY_ID), issuerId: temiz(e.ASC_ISSUER_ID), p8: e.ASC_KEY_P8 }),
      bundleId: JSON.parse(readFileSync(new URL("../capacitor.config.json", import.meta.url), "utf8")).appId,
      islem: deger("--islem"), satici: deger("--satici"), tarih: deger("--tarih"), kuru: arg.includes("--kuru") });
  } catch (err) { console.error(err.message); process.exit(1); }
}
