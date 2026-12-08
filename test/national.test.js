// Clubs de Ligue A à N3 : catalogue, regroupement pro + association, synchronisation depuis l'export national.
process.env.SESSION_SECRET = "test-secret-test-secret-test-secret-test-secret";
process.env.ADMIN_EMAILS = "boss@example.org";
process.env.APP_URL = "https://app.test";
delete process.env.DATABASE_URL; delete process.env.VERCEL;

import test from "node:test";
import assert from "node:assert/strict";
import { call, fakeFfvb, mockRes, writeOpts } from "./helpers.js";

const { q, ready } = await import("../lib/db.js");
const { buildCatalog, divisionOf } = await import("../lib/catalog.js");
const { parseExport, currentSeason } = await import("../lib/ffvb.js");
const { syncNational } = await import("../lib/sync.js");
const { createSession } = await import("../lib/auth.js");
const { default: admin } = await import("../api/admin.js");
const { default: data } = await import("../api/data.js");

const HEAD = "Entité;Jo;Match;Date;Heure;EQA_no;EQA_nom;EQB_no;EQB_nom;Set;Score;Total;Salle;Arb1;Arb2;\n";
const CSV = HEAD + [
  "AALNV;01;D1M001;2026-10-03;20:00;0757777;PARIS Volley;0337145;AS ILLACAISE VB;3/0;25-10,25-10,25-10;75-30;SALLE A;;;",
  "AALNV;02;D1M002;2026-10-10;20:00;0929372;PLESSIS-ROBINSON Volley-Ball;0757777;PARIS Volley;1/3;;;SALLE B;;;",
  "ABCCS;01;2MA001;2026-10-04;;0758425;PARIS VOLLEY CLUB;0600001;AUTRE CLUB N2;;;;SALLE C;;;",
  "ABCCS;01;3MA001;2026-10-05;;0758425;PARIS VOLLEY CLUB 2;0600002;xxxxx;;;;SALLE D;;;",
  "ABCCS;01;EAA001;2026-10-06;;0757777;PARIS Volley;0929372;PLESSIS-ROBINSON Volley-Ball;;;;SALLE E;;;",
  "ABCCS;01;TST001;2026-10-07;;0600003;TEST;0600004;TEST 2;;;;;;;"
].join("\n") + "\n";
const bytes = new TextEncoder().encode(CSV);

async function adminCookie() {
  await ready();
  const res = mockRes(); await createSession(res, "boss@example.org", "Boss");
  return decodeURIComponent(String(res.getHeader("set-cookie")).split(";")[0].split("=").slice(1).join("="));
}

test("division d'après le code de match", () => {
  const exp = { D1M001: "LAM", D2M010: "LBM", D1F003: "LAF", EMA007: "ELM", EFB002: "ELF", "2MB006": "N2M", "2FA001": "N2F", "3MH004": "N3M", "3FC001": "N3F",
    EAA001: null, TST001: null, COM050: null, CNM001: null };
  for (const [code, d] of Object.entries(exp)) assert.equal(divisionOf(code), d, code);
});

test("catalogue : un club par n° FFVB, nom de sa division la plus haute, sans adversaire indéfini", () => {
  const cat = buildCatalog(parseExport(CSV));
  const by = Object.fromEntries(cat.map(c => [c.num, c]));
  assert.equal(by["0757777"].name, "PARIS Volley");
  assert.equal(by["0757777"].divs, "LAM");                       // EAA (espoirs) n'est pas une division suivie
  assert.equal(by["0758425"].divs, "N2M,N3M");
  assert.equal(by["0758425"].name, "PARIS VOLLEY CLUB");         // nom pris dans la division la plus haute (N2)
  assert.ok(!by["0600003"], "les poules hors Ligue A à N3 sont ignorées");
  assert.ok(!cat.some(c => /^x+$/i.test(c.name)));
});

test("clubs nationaux : regroupement pro + association, synchro depuis l'export national, une seule entité", async () => {
  const season = currentSeason();
  await ready();
  const { storeCatalog } = await import("../lib/sync.js");
  await storeCatalog(season, buildCatalog(parseExport(CSV)));
  const cookie = await adminCookie();
  const post = body => call(admin, writeOpts(cookie, body));

  // refus : n° inconnu du catalogue, puis doublon dans la demande
  assert.equal((await post({ action: "addCatalogClubs", groups: [["0999999"]] })).status, 400);
  assert.equal((await post({ action: "addCatalogClubs", groups: [["0757777"], ["0757777"]] })).status, 409);

  // Paris Volley (pro, 0757777) + Paris Volley Club (association, 0758425) = UN club
  assert.equal((await post({ action: "addCatalogClubs", groups: [["0757777", "0758425"]] })).status, 200);
  assert.deepEqual((await q("SELECT id, kind FROM clubs WHERE id = '0757777'")), [{ id: "0757777", kind: "national" }]);
  assert.equal((await post({ action: "addCatalogClubs", groups: [["0758425"]] })).status, 409);   // déjà regroupé

  const results = await syncNational(season, fakeFfvb(bytes));
  assert.deepEqual(results.map(r => [r.club, r.ok, r.rows]), [["0757777", true, 5]]);   // D1M001, D1M002, 2MA001, 3MA001 et EAA001 (espoirs : 0757777 y joue aussi)
  const dataRes = await call(data);
  const club = dataRes.json.clubs.find(c => c.id === "0757777");
  assert.equal(club.kind, "national");
  const ms = dataRes.json.matches.filter(m => m.club === "0757777");
  assert.ok(ms.every(m => m.aId === "0757777" || m.bId === "0757777"), "le n° de l'association est ramené à celui de l'entité");
  assert.ok(ms.some(m => m.aName === "PARIS VOLLEY CLUB"), "les noms d'équipes restent ceux du fichier");

  // le catalogue exposé à l'admin ne propose plus de n° déjà suivis (filtrage côté page) et reste lisible
  const view = await call(admin, { headers: { cookie: `session=${cookie}` } });
  assert.equal(view.status, 200);
  assert.ok(view.json.catalog.length >= 3 && view.json.clubNumbers.some(n => n.num === "0758425"));

  // un éditeur n'a pas le droit d'ajouter des clubs
  await q("INSERT INTO users (email, role) VALUES ('ed@example.org', 'editor') ON CONFLICT DO NOTHING");
  const res = mockRes(); await createSession(res, "ed@example.org", "Ed");
  const edCookie = decodeURIComponent(String(res.getHeader("set-cookie")).split(";")[0].split("=").slice(1).join("="));
  assert.equal((await call(admin, writeOpts(edCookie, { action: "addCatalogClubs", groups: [["0929372"]] }))).status, 403);

  // supprimer le club supprime aussi ses n° regroupés
  assert.equal((await post({ action: "deleteClub", id: "0757777" })).status, 200);
  assert.equal((await q("SELECT count(*)::int AS n FROM club_numbers"))[0].n, 0);
});
