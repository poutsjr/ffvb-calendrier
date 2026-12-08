// Synchronisation des matchs FFVB vers la base.
import { q, ready } from "./db.js";
import { buildCatalog, fetchNationalRecords } from "./catalog.js";
import { currentSeason, fetchExport, matchId, parseExport, validSeason } from "./ffvb.js";

const pause = ms => new Promise(r => setTimeout(r, ms));

/** Saisons à synchroniser : la saison en cours + celles ajoutées par un admin (ex. 2025/2026). */
export async function seasonsToSync() {
  await ready();
  const extra = (await q("SELECT season FROM sync_seasons ORDER BY season")).map(r => r.season).filter(validSeason);
  return [...new Set([currentSeason(), ...extra])];
}

/**
 * Remplace, en une seule instruction atomique, les matchs d'un club pour une saison par ceux de l'export.
 * L'export FFVB est complet pour un club + une saison : un match disparu de l'export disparaît de la base.
 * Si l'export est vide ou illisible, la base n'est PAS modifiée (l'erreur est notée dans « sources »).
 */
export async function syncClubSeason(clubId, season, fetchImpl = fetch) {
  await ready();
  try {
    return await storeMatches(clubId, season, parseExport(await fetchExport(clubId, season, fetchImpl)));
  } catch (err) { return await recordError(clubId, season, err); }
}

async function recordError(clubId, season, err) {
  const msg = String(err && err.message || err).slice(0, 300);
  await q(
    `INSERT INTO sources (club_id, season, row_count, status, error) VALUES ($1,$2, 0, 'error', $3)
     ON CONFLICT (club_id, season) DO UPDATE SET status = 'error', error = $3`,
    [clubId, season, msg]
  );
  return { club: clubId, season, ok: false, error: msg };
}

/** Écrit (atomiquement) les matchs d'un club pour une saison et note la fraîcheur de la source. */
async function storeMatches(clubId, season, records) {
  const rows = records.map(r => ({
    mid: matchId(r), entity: r.entity, code: r.code, jo: r.jo, day: r.date, time: r.time,
    a_id: r.aId, a_name: r.aName, b_id: r.bId, b_name: r.bName,
    set_score: r.set, points: r.score, total: r.total, venue: r.venue
  }));
  // Une seule instruction (donc atomique) : les matchs de l'export sont insérés ou mis à jour, ceux qui n'y sont plus sont supprimés.
  // (Un DELETE + INSERT dans la même instruction ne se voient pas : d'où ce schéma upsert + « NOT IN ».)
  await q(
    `WITH payload AS (
       SELECT * FROM jsonb_to_recordset($3::jsonb) AS x(mid text, entity text, code text, jo text, day text, time text, a_id text, a_name text,
                                                       b_id text, b_name text, set_score text, points text, total text, venue text)
     ), ins AS (
       INSERT INTO matches (club_id, season, mid, entity, code, jo, day, time, a_id, a_name, b_id, b_name, set_score, points, total, venue)
       SELECT $1, $2, mid, entity, code, jo, day::date, time, a_id, a_name, b_id, b_name, set_score, points, total, venue FROM payload
       ON CONFLICT (club_id, season, mid) DO UPDATE SET entity = EXCLUDED.entity, code = EXCLUDED.code, jo = EXCLUDED.jo, day = EXCLUDED.day,
         time = EXCLUDED.time, a_id = EXCLUDED.a_id, a_name = EXCLUDED.a_name, b_id = EXCLUDED.b_id, b_name = EXCLUDED.b_name,
         set_score = EXCLUDED.set_score, points = EXCLUDED.points, total = EXCLUDED.total, venue = EXCLUDED.venue
       RETURNING 1
     )
     DELETE FROM matches WHERE club_id = $1 AND season = $2 AND mid NOT IN (SELECT mid FROM payload)`,
    [clubId, season, JSON.stringify(rows)]
  );
  await q(
    `INSERT INTO sources (club_id, season, fetched_at, row_count, status, error) VALUES ($1,$2, now(), $3, 'ok', NULL)
     ON CONFLICT (club_id, season) DO UPDATE SET fetched_at = now(), row_count = $3, status = 'ok', error = NULL`,
    [clubId, season, rows.length]
  );
  return { club: clubId, season, ok: true, rows: rows.length };
}

/** Remplace le catalogue (clubs de Ligue A à N3 de la saison) : upsert puis suppression de ceux qui n'y sont plus. */
export async function storeCatalog(season, catalog) {
  await q(
    `WITH p AS (SELECT * FROM jsonb_to_recordset($2::jsonb) AS x(num text, name text, divs text)),
          ins AS (INSERT INTO catalog (num, name, divs, season) SELECT num, name, divs, $1 FROM p
                  ON CONFLICT (num) DO UPDATE SET name = EXCLUDED.name, divs = EXCLUDED.divs, season = EXCLUDED.season RETURNING 1)
     DELETE FROM catalog WHERE num NOT IN (SELECT num FROM p)`,
    [season, JSON.stringify(catalog)]
  );
}

/**
 * Clubs « nationaux » : leurs rencontres de Ligue A à N3 viennent de l'export national (une requête pour tous les clubs).
 * Les n° FFVB regroupés dans l'entité (structure pro + association) comptent pour le même club.
 */
export async function syncNational(season, fetchImpl = fetch, { only } = {}) {
  await ready();
  const clubs = (await q("SELECT id FROM clubs WHERE enabled AND kind = 'national' ORDER BY sort, id")).map(r => r.id).filter(id => !only || !only.club || only.club === id);
  if (!clubs.length && only && only.club) return [];
  let records;
  try { records = await fetchNationalRecords(season, fetchImpl); }
  catch (err) { const out = []; for (const id of clubs) out.push(await recordError(id, season, err)); return out; }
  if (season === currentSeason()) await storeCatalog(season, buildCatalog(records));   // le catalogue reflète la saison en cours
  const extra = await q("SELECT num, club_id FROM club_numbers");
  const results = [];
  for (const id of clubs) {
    const nums = new Set([id, ...extra.filter(e => e.club_id === id).map(e => e.num)]);
    const mine = records.filter(r => nums.has(r.aId) || nums.has(r.bId));
    try { results.push(await storeMatches(id, season, mine)); } catch (err) { results.push(await recordError(id, season, err)); }
  }
  return results;
}

/** Synchronise tous les clubs actifs pour toutes les saisons à suivre (séquentiel, poli envers la FFVB). */
export async function syncAll(fetchImpl = fetch, { only } = {}) {
  await ready();
  const clubs = (await q("SELECT id FROM clubs WHERE enabled AND kind = 'full' ORDER BY sort, id")).map(r => r.id);
  const seasons = await seasonsToSync();
  const results = [];
  for (const club of clubs) {
    if (only && only.club && only.club !== club) continue;
    for (const season of seasons) {
      if (only && only.season && only.season !== season) continue;
      if (results.length) await pause(600);
      results.push(await syncClubSeason(club, season, fetchImpl));
    }
  }
  for (const season of seasons) {
    if (only && only.season && only.season !== season) continue;
    results.push(...await syncNational(season, fetchImpl, { only }));
  }
  return results;
}
