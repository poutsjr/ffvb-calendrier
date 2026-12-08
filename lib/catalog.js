// Catalogue des clubs engagés de la Ligue A à la Nationale 3, construit depuis l'export national (une seule requête FFVB).
import { FFVB_EXPORT, parseExport, validSeason } from "./ffvb.js";

export const NATIONAL_ENTITY = "ABCCS";               // « Compétitions Nationales SENIORS » : l'export de cette entité renvoie aussi la Ligue (AALNV)
const ENTITIES = new Set([NATIONAL_ENTITY, "AALNV"]);   // AALNV = Ligue Nationale de Volley (Ligue A et Ligue B)

/** Divisions suivies, de la plus haute à la plus basse (l'ordre sert à choisir le nom d'un club). */
export const DIVISIONS = [
  ["LAM", "Ligue A masculine"], ["LBM", "Ligue B masculine"], ["LAF", "Ligue A féminine"],
  ["ELM", "Élite masculine"], ["ELF", "Élite féminine"],
  ["N2M", "Nationale 2 masculine"], ["N2F", "Nationale 2 féminine"],
  ["N3M", "Nationale 3 masculine"], ["N3F", "Nationale 3 féminine"]
];
const RANK = Object.fromEntries(DIVISIONS.map(([k], i) => [k, i]));

/** Division d'un match d'après le préfixe de son code (D1M, D2M, D1F, EM?, EF?, 2M?, 2F?, 3M?, 3F?). */
export function divisionOf(code) {
  const p = String(code || "").slice(0, 3).toUpperCase();
  if (p === "D1M") return "LAM";
  if (p === "D2M") return "LBM";
  if (p === "D1F") return "LAF";
  if (/^EM[A-Z]$/.test(p)) return "ELM";
  if (/^EF[A-Z]$/.test(p)) return "ELF";
  if (/^2M[A-Z]$/.test(p)) return "N2M";
  if (/^2F[A-Z]$/.test(p)) return "N2F";
  if (/^3M[A-Z]$/.test(p)) return "N3M";
  if (/^3F[A-Z]$/.test(p)) return "N3F";
  return null;
}

const isTbd = (id, name) => !/^\d{4,10}$/.test(id) || /^x+$/i.test(name.trim());

/** Un club par n° FFVB : ses divisions et le nom qu'il porte dans sa division la plus haute. */
export function buildCatalog(records) {
  const clubs = new Map();
  for (const r of records) {
    if (!ENTITIES.has(r.entity)) continue;
    const d = divisionOf(r.code);
    if (!d) continue;
    for (const [id, name] of [[r.aId, r.aName], [r.bId, r.bName]]) {
      if (isTbd(id, name)) continue;
      const c = clubs.get(id) || { num: id, name, best: RANK[d], divs: new Set() };
      c.divs.add(d);
      if (RANK[d] < c.best) { c.best = RANK[d]; c.name = name; }
      clubs.set(id, c);
    }
  }
  return [...clubs.values()]
    .map(c => ({ num: c.num, name: c.name, divs: [...c.divs].sort((a, b) => RANK[a] - RANK[b]).join(",") }))
    .sort((a, b) => a.name.localeCompare(b.name, "fr"));
}

/** Export de toute la compétition nationale (toutes divisions, tous clubs) pour une saison. */
export async function fetchNationalExport(season, fetchImpl = fetch) {
  if (!validSeason(season)) throw new Error("saison invalide");
  const body = new URLSearchParams({ cal_saison: season, cal_codent: NATIONAL_ENTITY, cal_codpoule: "", cal_coddiv: "", cal_codtour: "",
    typ_edition: "E", type: "RES", rech_equipe: "" });
  const res = await fetchImpl(FFVB_EXPORT.replace("_club", ""), {
    method: "POST", body, redirect: "error", headers: { "User-Agent": "ffvb-calendrier" }, signal: AbortSignal.timeout(40_000)
  });
  if (!res.ok) throw new Error(`FFVB HTTP ${res.status}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.length > 8_000_000) throw new Error("réponse FFVB trop volumineuse");
  try { return new TextDecoder("utf-8", { fatal: true }).decode(buf); }
  catch { return new TextDecoder("windows-1252").decode(buf); }
}

export async function fetchNationalRecords(season, fetchImpl = fetch) {
  return parseExport(await fetchNationalExport(season, fetchImpl));
}
