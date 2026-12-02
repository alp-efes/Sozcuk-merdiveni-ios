#!/usr/bin/env node
/* Bulut derlemelerinin bıraktığı geliştirme sertifikalarını listeler ya da iptal eder (App Store Connect API).
 *
 *   node araclar/sertifika.mjs --islem liste|temizle [--kuru] [--sinir N] [--birak K]
 *   --sinir N: bulut sertifikası N'den azsa bir şey yapmaz; --birak K: en yeni K tanesini (bitiş tarihine göre) bırakır.
 *
 * Neden (18 Kasım 2026, derleme 13): her TestFlight derlemesi yeni bir makinede arşivlenir ve Xcode
 * otomatik imzada hesaba yeni bir "Apple Development" sertifikası ekler. Sınır dolunca arşiv durur
 * ("Your account has reached the maximum number of certificates").
 * temizle YALNIZCA API anahtarıyla oluşturulmuş (adında "Created via API" geçen) GELİŞTİRME
 * sertifikalarını iptal eder; sahibin kendi Mac'inde oluşturduğu sertifikaya ve dağıtım
 * sertifikalarına dokunmaz. Gizli bilgiler ortamdan; yalnızca sertifika.yml ve testflight.yml, testflight ortamında.
 * Apple belgesi: GET /v1/certificates, DELETE /v1/certificates/{id}. */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { apiIstemci, jwt } from "./magaza-kayit.mjs";

const GELISTIRME = ["DEVELOPMENT", "IOS_DEVELOPMENT"];
export const bulutSertifikasi = (s) => GELISTIRME.includes(s.attributes?.certificateType)
  && /Created via API/i.test(`${s.attributes?.name ?? ""} ${s.attributes?.displayName ?? ""}`);

export async function sertifika({ fetch: f = fetch, token, islem, kuru = true, sinir = 0, birak = 0, log = console.log }) {
  if (!["liste", "temizle"].includes(islem)) throw new Error("işlem 'liste' ya da 'temizle' olmalı");
  if (![sinir, birak].every((n) => Number.isInteger(n) && n >= 0)) throw new Error("sınır ve bırak 0 ya da pozitif tam sayı olmalı");
  const api = apiIstemci(f, token);
  const hepsi = (await api("GET", "/v1/certificates?limit=200&fields[certificates]=name,displayName,certificateType,platform,expirationDate")).data;
  for (const s of hepsi) {
    const a = s.attributes ?? {};
    // Depo herkese açık, günlükler de: bulut dışı sertifikanın adı (kişi adı) yazılmaz
    const ad = bulutSertifikasi(s) ? ` · ${a.name ?? "-"}` : "";
    log(`${bulutSertifikasi(s) ? "[bulut] " : "        "}${a.certificateType} · ${s.id}${ad} · ${String(a.expirationDate ?? "").slice(0, 10)}`);
  }
  const bulut = hepsi.filter(bulutSertifikasi);
  log(`Toplam ${hepsi.length}; bulut geliştirme sertifikası ${bulut.length}.`);
  if (islem === "liste") return;
  if (bulut.length < sinir) { log(`Sınırın (${sinir}) altında; temizlik gerekmiyor.`); return; }
  // En yeni K tanesi (en geç bitiş) bırakılır: az önceki derlemenin sertifikası
  const silinecek = [...bulut].sort((a, b) => String(b.attributes?.expirationDate ?? "").localeCompare(String(a.attributes?.expirationDate ?? ""))).slice(birak);
  for (const s of silinecek) {
    log(`${kuru ? "[kuru] " : ""}DELETE /v1/certificates/${s.id}`);
    if (!kuru) await api("DELETE", `/v1/certificates/${s.id}`);
  }
  log(kuru ? "Kuru çalıştırma bitti; hiçbir şey değişmedi." : `Bitti: ${silinecek.length} bulut geliştirme sertifikası iptal edildi.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = process.argv.slice(2);
  // Bayrak var ama değeri yoksa (son argüman ya da ardından başka bayrak) dur: --birak değersiz 0 sayılıp hepsini silmesin
  const deger = (ad) => { const i = arg.indexOf(ad); if (i < 0) return undefined;
    const v = arg[i + 1]; if (v === undefined || v.startsWith("--")) { console.error(`${ad} değer ister`); process.exit(1); } return v; };
  const e = process.env, temiz = (s = "") => s.replace(/\s/g, "");
  for (const ad of ["ASC_KEY_ID", "ASC_ISSUER_ID", "ASC_KEY_P8"]) if (!e[ad]) { console.error(`Eksik gizli bilgi: ${ad}`); process.exit(1); }
  const sayi = (ad) => (deger(ad) === undefined ? 0 : Number(deger(ad)));
  const secenek = { islem: deger("--islem"), kuru: arg.includes("--kuru"), sinir: sayi("--sinir"), birak: sayi("--birak") };
  try {
    await sertifika({ token: jwt({ keyId: temiz(e.ASC_KEY_ID), issuerId: temiz(e.ASC_ISSUER_ID), p8: e.ASC_KEY_P8 }), ...secenek });
  } catch (err) { console.error(err.message); process.exit(1); }
}
