const defaultDb = require('./database');
const { formatarReferenciaABNT } = require('./pesquisa-academica');

function normalizarDoi(valor) {
  const doi = String(valor || '').trim()
    .replace(/^https?:\/\/(dx\.)?doi\.org\//i, '')
    .replace(/^doi:\s*/i, '')
    .toLowerCase();
  return doi || null;
}

function normalizarOpenAlexId(valor) {
  const id = String(valor || '').trim();
  return id || null;
}

function textoLimitado(valor, limite = 20000) {
  return String(valor ?? '').trim().slice(0, limite);
}

function validarUrlHttps(valor) {
  if (!valor) return null;
  try {
    const url = new URL(String(valor));
    return url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

function criarBibliotecaAcademica({ db = defaultDb } = {}) {
  if (!db || typeof db.query !== 'function') {
    throw new TypeError('A biblioteca acadêmica precisa de uma conexão PostgreSQL compatível.');
  }

  async function initAcademicLibrary() {
    await db.query(`
      CREATE TABLE IF NOT EXISTS tcc_sources (
        id BIGSERIAL PRIMARY KEY,
        doi_normalized TEXT UNIQUE,
        openalex_id TEXT UNIQUE,
        title TEXT NOT NULL,
        authors JSONB NOT NULL DEFAULT '[]'::jsonb,
        publication_year INTEGER,
        journal TEXT,
        source_type TEXT,
        abstract TEXT,
        official_url TEXT,
        pdf_url TEXT,
        open_access BOOLEAN NOT NULL DEFAULT FALSE,
        license TEXT,
        metadata_provider TEXT,
        metadata_verified_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await db.query(`
      CREATE TABLE IF NOT EXISTS tcc_project_sources (
        project_id BIGINT NOT NULL REFERENCES tcc_projects(id) ON DELETE CASCADE,
        source_id BIGINT NOT NULL REFERENCES tcc_sources(id) ON DELETE CASCADE,
        reading_status TEXT NOT NULL DEFAULT 'to_read'
          CHECK (reading_status IN ('to_read','reading','read','discarded')),
        reading_notes TEXT NOT NULL DEFAULT '',
        added_by VARCHAR(64),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (project_id, source_id)
      );
    `);
    await db.query(`
      CREATE TABLE IF NOT EXISTS tcc_notes (
        id BIGSERIAL PRIMARY KEY,
        project_id BIGINT NOT NULL REFERENCES tcc_projects(id) ON DELETE CASCADE,
        source_id BIGINT REFERENCES tcc_sources(id) ON DELETE SET NULL,
        note_type TEXT NOT NULL DEFAULT 'general'
          CHECK (note_type IN ('summary','fichamento','concept','quote','chapter','general')),
        title TEXT NOT NULL DEFAULT '',
        chapter TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        citation TEXT NOT NULL DEFAULT '',
        page_label TEXT NOT NULL DEFAULT '',
        created_by VARCHAR(64),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await db.query(`
      CREATE TABLE IF NOT EXISTS tcc_evidence (
        id BIGSERIAL PRIMARY KEY,
        project_id BIGINT NOT NULL REFERENCES tcc_projects(id) ON DELETE CASCADE,
        source_id BIGINT NOT NULL REFERENCES tcc_sources(id) ON DELETE CASCADE,
        note_id BIGINT REFERENCES tcc_notes(id) ON DELETE SET NULL,
        claim_text TEXT NOT NULL,
        excerpt TEXT NOT NULL,
        page_label TEXT NOT NULL DEFAULT '',
        source_url TEXT,
        created_by VARCHAR(64),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await db.query('CREATE INDEX IF NOT EXISTS idx_tcc_project_sources_project ON tcc_project_sources(project_id, created_at DESC)');
    await db.query('CREATE INDEX IF NOT EXISTS idx_tcc_notes_project_created ON tcc_notes(project_id, created_at DESC)');
    await db.query('CREATE INDEX IF NOT EXISTS idx_tcc_notes_source ON tcc_notes(source_id) WHERE source_id IS NOT NULL');
    await db.query('CREATE INDEX IF NOT EXISTS idx_tcc_evidence_project_source ON tcc_evidence(project_id, source_id)');
    return true;
  }

  async function saveSource(source, { projectId, addedBy } = {}) {
    const title = textoLimitado(source?.titulo || source?.title, 2000);
    if (!title) throw new Error('O título da fonte é obrigatório.');
    const authors = Array.isArray(source.autores) ? source.autores : Array.isArray(source.authors) ? source.authors : [];
    const doi = normalizarDoi(source.doi);
    const openalexId = normalizarOpenAlexId(source.openAlexId || source.openalex_id || source.openAlexWorkId || source.idOpenAlex);
    const officialUrl = validarUrlHttps(source.urlPaginaArtigo || source.link || source.official_url);
    const pdfUrl = validarUrlHttps(source.pdfUrlVerificado || source.pdfUrl || source.pdf_url);
    const yearValue = Number(source.ano || source.publication_year);
    const year = Number.isInteger(yearValue) && yearValue >= 1400 && yearValue <= 2200 ? yearValue : null;
    const provider = textoLimitado(source.fonteDados || source.metadata_provider, 80) || null;

    let result;
    if (doi && openalexId) {
      result = await db.query(`
        INSERT INTO tcc_sources
          (doi_normalized, openalex_id, title, authors, publication_year, journal, source_type,
           abstract, official_url, pdf_url, open_access, license, metadata_provider, metadata_verified_at)
        VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9,$10,$11,$12,$13,NOW())
        ON CONFLICT (doi_normalized) DO UPDATE SET
          openalex_id=COALESCE(EXCLUDED.openalex_id,tcc_sources.openalex_id),
          title=EXCLUDED.title, authors=EXCLUDED.authors,
          publication_year=COALESCE(EXCLUDED.publication_year,tcc_sources.publication_year),
          journal=COALESCE(EXCLUDED.journal,tcc_sources.journal),
          source_type=COALESCE(EXCLUDED.source_type,tcc_sources.source_type),
          abstract=COALESCE(NULLIF(EXCLUDED.abstract,''),tcc_sources.abstract),
          official_url=COALESCE(EXCLUDED.official_url,tcc_sources.official_url),
          pdf_url=COALESCE(EXCLUDED.pdf_url,tcc_sources.pdf_url),
          open_access=(tcc_sources.open_access OR EXCLUDED.open_access),
          license=COALESCE(EXCLUDED.license,tcc_sources.license),
          metadata_provider=COALESCE(EXCLUDED.metadata_provider,tcc_sources.metadata_provider),
          metadata_verified_at=NOW(), updated_at=NOW()
        RETURNING *
      `, sourceParams());
      if (!result.rows[0]) {
        const byOpenAlex = await db.query('SELECT * FROM tcc_sources WHERE openalex_id = $1 LIMIT 1', [openalexId]);
        if (byOpenAlex.rows[0]) {
          const update = await db.query(`
            UPDATE tcc_sources SET doi_normalized=$2, title=$3, authors=$4::jsonb,
              publication_year=COALESCE($5,publication_year), journal=COALESCE($6,journal),
              source_type=COALESCE($7,source_type), abstract=COALESCE(NULLIF($8,''),abstract),
              official_url=COALESCE($9,official_url), pdf_url=COALESCE($10,pdf_url),
              open_access=(open_access OR $11), license=COALESCE($12,license),
              metadata_provider=COALESCE($13,metadata_provider), metadata_verified_at=NOW(), updated_at=NOW()
            WHERE id=$1 RETURNING *
          `, [byOpenAlex.rows[0].id, ...sourceParams()]);
          result = update;
        } else {
          throw new Error('Conflito ao consolidar DOI e identificador OpenAlex da fonte.');
        }
      }
    } else if (doi) {
      result = await db.query(`
        INSERT INTO tcc_sources
          (doi_normalized, openalex_id, title, authors, publication_year, journal, source_type,
           abstract, official_url, pdf_url, open_access, license, metadata_provider, metadata_verified_at)
        VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9,$10,$11,$12,$13,NOW())
        ON CONFLICT (doi_normalized) DO UPDATE SET
          openalex_id=COALESCE(EXCLUDED.openalex_id,tcc_sources.openalex_id),
          title=EXCLUDED.title, authors=EXCLUDED.authors,
          publication_year=COALESCE(EXCLUDED.publication_year,tcc_sources.publication_year),
          journal=COALESCE(EXCLUDED.journal,tcc_sources.journal),
          source_type=COALESCE(EXCLUDED.source_type,tcc_sources.source_type),
          abstract=COALESCE(NULLIF(EXCLUDED.abstract,''),tcc_sources.abstract),
          official_url=COALESCE(EXCLUDED.official_url,tcc_sources.official_url),
          pdf_url=COALESCE(EXCLUDED.pdf_url,tcc_sources.pdf_url),
          open_access=(tcc_sources.open_access OR EXCLUDED.open_access),
          license=COALESCE(EXCLUDED.license,tcc_sources.license),
          metadata_provider=COALESCE(EXCLUDED.metadata_provider,tcc_sources.metadata_provider),
          metadata_verified_at=NOW(), updated_at=NOW()
        RETURNING *
      `, sourceParams());
    } else if (openalexId) {
      result = await db.query(`
        INSERT INTO tcc_sources
          (doi_normalized, openalex_id, title, authors, publication_year, journal, source_type,
           abstract, official_url, pdf_url, open_access, license, metadata_provider, metadata_verified_at)
        VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9,$10,$11,$12,$13,NOW())
        ON CONFLICT (openalex_id) DO UPDATE SET
          doi_normalized=COALESCE(EXCLUDED.doi_normalized,tcc_sources.doi_normalized),
          title=EXCLUDED.title, authors=EXCLUDED.authors,
          publication_year=COALESCE(EXCLUDED.publication_year,tcc_sources.publication_year),
          journal=COALESCE(EXCLUDED.journal,tcc_sources.journal),
          source_type=COALESCE(EXCLUDED.source_type,tcc_sources.source_type),
          abstract=COALESCE(NULLIF(EXCLUDED.abstract,''),tcc_sources.abstract),
          official_url=COALESCE(EXCLUDED.official_url,tcc_sources.official_url),
          pdf_url=COALESCE(EXCLUDED.pdf_url,tcc_sources.pdf_url),
          open_access=(tcc_sources.open_access OR EXCLUDED.open_access),
          license=COALESCE(EXCLUDED.license,tcc_sources.license),
          metadata_provider=COALESCE(EXCLUDED.metadata_provider,tcc_sources.metadata_provider),
          metadata_verified_at=NOW(), updated_at=NOW()
        RETURNING *
      `, sourceParams());
    } else {
      throw new Error('A fonte precisa ter DOI ou identificador OpenAlex para evitar duplicações.');
    }

    const saved = result.rows[0];
    if (projectId !== undefined && projectId !== null) {
      await db.query(`
        INSERT INTO tcc_project_sources (project_id, source_id, added_by)
        VALUES ($1,$2,$3)
        ON CONFLICT (project_id, source_id) DO NOTHING
      `, [projectId, saved.id, addedBy ? String(addedBy).slice(0,64) : null]);
    }
    return saved;

    function sourceParams() {
      return [
        doi, openalexId, title, JSON.stringify(authors.map(a => textoLimitado(a, 300)).filter(Boolean)),
        year, textoLimitado(source.revista || source.journal, 500) || null,
        textoLimitado(source.tipo || source.source_type, 100) || null,
        textoLimitado(source.resumo || source.abstract, 30000),
        officialUrl, pdfUrl,
        Boolean(source.acessoAberto ?? source.open_access),
        textoLimitado(source.licenca || source.license, 300) || null,
        provider
      ];
    }
  }

  async function getUserProjects(userId, { limit = 20 } = {}) {
    const safeLimit = Math.min(50, Math.max(1, Number(limit) || 20));
    const result = await db.query(`
      SELECT id, title, objective, created_at
      FROM tcc_projects
      WHERE discord_user_id = $1
      ORDER BY created_at DESC
      LIMIT $2
    `, [String(userId), safeLimit]);
    return result.rows;
  }

  async function getOwnedProject(projectId, userId) {
    const result = await db.query(`
      SELECT id, title, objective, created_at
      FROM tcc_projects
      WHERE id = $1 AND discord_user_id = $2
      LIMIT 1
    `, [projectId, String(userId)]);
    return result.rows[0] || null;
  }

  async function listProjectBibliography(projectId, { limit = 50, offset = 0 } = {}) {
    const sources = await listProjectSources(projectId, { limit, offset });
    return sources.map(source => ({
      ...source,
      reference_abnt: formatarReferenciaABNT({
        autores: Array.isArray(source.authors) ? source.authors : [],
        ano: source.publication_year,
        titulo: source.title,
        revista: source.journal,
        link: source.official_url,
        doi: source.doi_normalized
      })
    }));
  }

  async function listProjectSources(projectId, { limit = 50, offset = 0 } = {}) {
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 50));
    const safeOffset = Math.max(0, Number(offset) || 0);
    const result = await db.query(`
      SELECT s.*, ps.reading_status, ps.reading_notes, ps.added_by, ps.created_at AS linked_at
      FROM tcc_project_sources ps
      JOIN tcc_sources s ON s.id = ps.source_id
      WHERE ps.project_id = $1
      ORDER BY ps.created_at DESC
      LIMIT $2 OFFSET $3
    `, [projectId, safeLimit, safeOffset]);
    return result.rows;
  }

  async function updateReadingStatus(projectId, sourceId, status, notes = '') {
    const allowed = new Set(['to_read', 'reading', 'read', 'discarded']);
    if (!allowed.has(status)) throw new Error('Status de leitura inválido.');
    const result = await db.query(`
      UPDATE tcc_project_sources
      SET reading_status=$3, reading_notes=$4, updated_at=NOW()
      WHERE project_id=$1 AND source_id=$2
      RETURNING *
    `, [projectId, sourceId, textoLimitado(status, 20), textoLimitado(notes, 5000)]);
    if (!result.rows.length) throw new Error('Esta fonte não está vinculada ao projeto informado.');
    return result.rows[0];
  }

  async function saveNote(note) {
    const projectId = note?.projectId;
    const content = textoLimitado(note?.content, 30000);
    if (!projectId) throw new Error('Informe o projeto da anotação.');
    if (!content) throw new Error('O conteúdo da anotação não pode ficar vazio.');
    const types = new Set(['summary', 'fichamento', 'concept', 'quote', 'chapter', 'general']);
    const noteType = types.has(note.noteType) ? note.noteType : 'general';
    const result = await db.query(`
      INSERT INTO tcc_notes
        (project_id, source_id, note_type, title, chapter, content, citation, page_label, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      RETURNING *
    `, [
      projectId, note.sourceId || null, noteType,
      textoLimitado(note.title, 500), textoLimitado(note.chapter, 300),
      content, textoLimitado(note.citation, 3000), textoLimitado(note.pageLabel, 100),
      note.createdBy ? String(note.createdBy).slice(0,64) : null
    ]);
    return result.rows[0];
  }

  async function listNotes(projectId, { sourceId, limit = 50, offset = 0 } = {}) {
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 50));
    const safeOffset = Math.max(0, Number(offset) || 0);
    const result = await db.query(`
      SELECT n.*, s.title AS source_title, s.doi_normalized
      FROM tcc_notes n
      LEFT JOIN tcc_sources s ON s.id = n.source_id
      WHERE n.project_id = $1 AND ($2::bigint IS NULL OR n.source_id = $2)
      ORDER BY n.created_at DESC
      LIMIT $3 OFFSET $4
    `, [projectId, sourceId || null, safeLimit, safeOffset]);
    return result.rows;
  }

  async function saveEvidence(evidence) {
    const claim = textoLimitado(evidence?.claimText, 5000);
    const excerpt = textoLimitado(evidence?.excerpt, 12000);
    if (!evidence?.projectId || !evidence?.sourceId) throw new Error('A evidência precisa estar vinculada a um projeto e a uma fonte.');
    if (!claim || !excerpt) throw new Error('Informe a afirmação e o trecho que a sustenta.');
    const result = await db.query(`
      INSERT INTO tcc_evidence
        (project_id, source_id, note_id, claim_text, excerpt, page_label, source_url, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      RETURNING *
    `, [
      evidence.projectId, evidence.sourceId, evidence.noteId || null,
      claim, excerpt, textoLimitado(evidence.pageLabel, 100),
      validarUrlHttps(evidence.sourceUrl),
      evidence.createdBy ? String(evidence.createdBy).slice(0,64) : null
    ]);
    return result.rows[0];
  }

  return {
    initAcademicLibrary,
    saveSource,
    getUserProjects,
    getOwnedProject,
    listProjectSources,
    listProjectBibliography,
    updateReadingStatus,
    saveNote,
    listNotes,
    saveEvidence
  };
}

const biblioteca = criarBibliotecaAcademica();

module.exports = {
  ...biblioteca,
  criarBibliotecaAcademica,
  normalizarDoi,
  validarUrlHttps
};
