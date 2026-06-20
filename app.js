const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const bcrypt = require('bcrypt');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '10mb' }));
app.use(express.static('public'));

const VOLUME_PATH = process.env.RAILWAY_VOLUME_MOUNT_PATH || '/data';
const BACKUP_DIR = path.join(VOLUME_PATH, 'backups');

const dbPath = process.env.DATABASE_PATH || './database.db';
const db = new sqlite3.Database(dbPath);

// ========== 1. CREAR TABLAS ==========
db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE,
    password TEXT,
    is_admin INTEGER DEFAULT 0
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS matches (
    id TEXT PRIMARY KEY,
    date TEXT,
    home TEXT,
    away TEXT,
    stage TEXT,
    match_datetime TEXT
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS votes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    match_id TEXT,
    vote TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, match_id)
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS results (
    match_id TEXT PRIMARY KEY,
    result TEXT
  )`);
});

// ========== MIGRACIONES (columnas nuevas) ==========
db.serialize(() => {
  db.run(`ALTER TABLE votes ADD COLUMN home_goals INTEGER`, (err) => {
    if (err && !err.message.includes('duplicate column')) console.error(err);
  });
  db.run(`ALTER TABLE votes ADD COLUMN away_goals INTEGER`, (err) => {
    if (err && !err.message.includes('duplicate column')) console.error(err);
  });
  db.run(`ALTER TABLE results ADD COLUMN home_goals INTEGER`, (err) => {
    if (err && !err.message.includes('duplicate column')) console.error(err);
  });
  db.run(`ALTER TABLE results ADD COLUMN away_goals INTEGER`, (err) => {
    if (err && !err.message.includes('duplicate column')) console.error(err);
  });
});

// Crear usuario admin por defecto si no existe (admin / admin123)
const crearAdminPorDefecto = async () => {
  db.get("SELECT id FROM users WHERE name = ?", ["admin"], async (err, row) => {
    if (!row) {
      const hash = await bcrypt.hash("admin123", 10);
      db.run("INSERT INTO users (name, password, is_admin) VALUES (?, ?, ?)",
        ["admin", hash, 1]);
      console.log("✅ Usuario admin creado: admin / admin123");
    }
  });
};

// ========== 2. CARGAR PARTIDOS DESDE OPENFOOTBALL (solo una vez) ==========
async function cargarPartidosDesdeAPI() {
  return new Promise((resolve, reject) => {
    db.get("SELECT COUNT(*) as count FROM matches", async (err, row) => {
      if (err) return reject(err);
      if (row.count > 0) {
        console.log("✅ Los partidos ya existen en la BD.");
        return resolve();
      }
      console.log("🌐 Descargando calendario del Mundial 2026...");
      try {
        const respuesta = await fetch('https://cdn.jsdelivr.net/gh/openfootball/worldcup.json@master/2026/worldcup.json');
        if (!respuesta.ok) throw new Error(`HTTP ${respuesta.status}`);
        const datos = await respuesta.json();
        const insert = db.prepare(`INSERT INTO matches (id, date, home, away, stage, match_datetime) VALUES (?, ?, ?, ?, ?, ?)`);
        for (const partido of datos.matches) {
          const idPartido = `wc_${partido.date}_${partido.team1}_${partido.team2}`.replace(/\s/g, '_');
          const fechaHora = `${partido.date}T${partido.time?.split(' ')[0] || '12:00'}:00`;
          const fechaISO = new Date(fechaHora).toISOString();
          insert.run(idPartido, partido.date, partido.team1, partido.team2, partido.round || partido.group || "Fase de grupos", fechaISO);
        }
        insert.finalize();
        console.log(`✅ Se cargaron ${datos.matches.length} partidos.`);
        resolve();
      } catch (error) {
        console.error("❌ Error cargando partidos:", error);
        reject(error);
      }
    });
  });
}

// ========== 3. ACTUALIZAR RESULTADOS (API-Football, cada 30 min) ==========
const API_FOOTBALL_KEY = '9dd5c5fc800b524e41ec228fbcd61d1b'; // 👈 Reemplázala con tu clave de RapidAPI
const API_FOOTBALL_HOST = 'v3.football.api-sports.io';
const WORLD_CUP_LEAGUE_ID = 1;
const WORLD_CUP_SEASON = 2026;

async function actualizarResultadosAutomaticos() {
  console.log("🔄 Actualizando resultados desde API-Football...");
  try {
    const url = `https://${API_FOOTBALL_HOST}/fixtures?league=${WORLD_CUP_LEAGUE_ID}&season=${WORLD_CUP_SEASON}&status=FT`;
    const response = await fetch(url, {
      headers: { 'x-apisports-key': API_FOOTBALL_KEY }
    });
    const data = await response.json();
    if (!data.response) return;
    let actualizados = 0;
    for (const partido of data.response) {
      if (partido.fixture.status.short === 'FT') {
        let resultado = null;
        if (partido.goals.home > partido.goals.away) resultado = 'home';
        else if (partido.goals.home < partido.goals.away) resultado = 'away';
        else if (partido.goals.home === partido.goals.away) resultado = 'draw';
        if (resultado) {
          const matchId = partido.fixture.id.toString();
          db.run(`INSERT OR REPLACE INTO results (match_id, result) VALUES (?, ?)`, [matchId, resultado]);
          actualizados++;
        }
      }
    }
    console.log(`✅ Resultados actualizados: ${actualizados} partidos finalizados.`);
  } catch (error) {
    console.error("❌ Error actualizando resultados:", error);
  }
}

// ========== 4. MIDDLEWARE DE AUTENTICACIÓN ==========
const sesiones = {}; // { token: { userId, isAdmin } }

function authMiddleware(req, res, next) {
  const token = req.headers.authorization;
  if (!token) return res.status(401).json({ error: 'No autorizado' });
  const sesion = sesiones[token];
  if (!sesion) return res.status(401).json({ error: 'Sesión inválida' });
  req.userId = sesion.userId;
  req.isAdmin = sesion.isAdmin;
  next();
}

// ========== 5. RUTAS DE AUTENTICACIÓN ==========
app.post('/api/register', async (req, res) => {
  const { name, password, isAdmin } = req.body;
  if (!name || !password) return res.status(400).json({ error: 'Faltan datos' });
  db.get("SELECT id FROM users WHERE name = ?", [name], async (err, row) => {
    if (row) return res.status(400).json({ error: 'El nombre ya existe' });
    const hash = await bcrypt.hash(password, 10);
    db.run("INSERT INTO users (name, password, is_admin) VALUES (?, ?, ?)",
      [name, hash, isAdmin ? 1 : 0], function (err) {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ id: this.lastID, name, isAdmin: !!isAdmin });
      });
  });
});

app.post('/api/login', (req, res) => {
  const { name, password } = req.body;
  db.get("SELECT id, name, password, is_admin FROM users WHERE name = ?", [name], async (err, user) => {
    if (err || !user) return res.status(401).json({ error: 'Credenciales inválidas' });
    const match = await bcrypt.compare(password, user.password);
    if (!match) return res.status(401).json({ error: 'Credenciales inválidas' });
    const token = Math.random().toString(36).substring(2) + Date.now() + Math.random();
    sesiones[token] = { userId: user.id, isAdmin: user.is_admin === 1 };
    res.json({ token, userId: user.id, name: user.name, isAdmin: user.is_admin === 1 });
  });
});

app.post('/api/logout', authMiddleware, (req, res) => {
  const token = req.headers.authorization;
  delete sesiones[token];
  res.json({ success: true });
});

// ========== 6. RUTAS PROTEGIDAS ==========
app.get('/api/matches', authMiddleware, (req, res) => {
  db.all('SELECT * FROM matches ORDER BY match_datetime', (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows);
  });
});

app.post('/api/matches/datetime', authMiddleware, (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: 'Solo admin' });
  const { matchId, datetime } = req.body;
  db.run("UPDATE matches SET match_datetime = ? WHERE id = ?", [datetime, matchId], function (err) {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ success: true });
  });
});

app.post('/api/vote', authMiddleware, (req, res) => {
  const { matchId, vote, homeGoals, awayGoals } = req.body;
  if (!matchId) return res.status(400).json({ error: 'Faltan datos' });

  const hg = parseInt(homeGoals);
  const ag = parseInt(awayGoals);
  const tieneGoles = !isNaN(hg) && !isNaN(ag) && hg >= 0 && ag >= 0;
  let finalVote = vote;
  if (tieneGoles) {
    finalVote = hg > ag ? 'home' : (hg < ag ? 'away' : 'draw');
  }
  if (!finalVote) return res.status(400).json({ error: 'Faltan datos' });

  db.get("SELECT match_datetime FROM matches WHERE id = ?", [matchId], (err, match) => {
    if (err || !match) return res.status(404).json({ error: 'Partido no existe' });
    const deadline = new Date(match.match_datetime);
    if (new Date() > deadline) {
      return res.status(403).json({ error: 'Votación cerrada por fecha/hora' });
    }
    db.get("SELECT id FROM votes WHERE user_id = ? AND match_id = ?", [req.userId, matchId], (err, existing) => {
      if (existing) return res.status(403).json({ error: 'Ya votaste en este partido' });
      db.run("INSERT INTO votes (user_id, match_id, vote, home_goals, away_goals) VALUES (?, ?, ?, ?, ?)",
        [req.userId, matchId, finalVote, tieneGoles ? hg : null, tieneGoles ? ag : null], function (err) {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ success: true });
      });
    });
  });
});

app.get('/api/votes', authMiddleware, (req, res) => {
  db.all("SELECT match_id, vote, home_goals, away_goals FROM votes WHERE user_id = ?", [req.userId], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    const votesMap = {};
    rows.forEach(row => {
      votesMap[row.match_id] = { vote: row.vote, homeGoals: row.home_goals, awayGoals: row.away_goals };
    });
    res.json(votesMap);
  });
});

app.get('/api/votes/community', authMiddleware, (req, res) => {
  db.all(`
    SELECT v.match_id, v.vote, v.home_goals, v.away_goals, u.name as user_name
    FROM votes v
    JOIN users u ON v.user_id = u.id
    JOIN matches m ON v.match_id = m.id
    WHERE m.match_datetime < datetime('now')
    ORDER BY v.match_id, u.name
  `, (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    const community = {};
    for (const row of rows) {
      if (!community[row.match_id]) {
        community[row.match_id] = { total: 0, home: 0, draw: 0, away: 0, votes: [] };
      }
      const c = community[row.match_id];
      c.total++;
      c[row.vote]++;
      c.votes.push({
        userName: row.user_name,
        vote: row.vote,
        homeGoals: row.home_goals,
        awayGoals: row.away_goals
      });
    }
    for (const matchId in community) {
      const c = community[matchId];
      c.homePct = Math.round((c.home / c.total) * 100);
      c.drawPct = Math.round((c.draw / c.total) * 100);
      c.awayPct = Math.round((c.away / c.total) * 100);
    }
    res.json(community);
  });
});

app.get('/api/results', authMiddleware, (req, res) => {
  db.all('SELECT match_id, result, home_goals, away_goals FROM results', (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    const map = {};
    rows.forEach(r => {
      map[r.match_id] = { result: r.result, homeGoals: r.home_goals, awayGoals: r.away_goals };
    });
    res.json(map);
  });
});

app.post('/api/results', authMiddleware, (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: 'Solo admin' });
  const { matchId, result, homeGoals, awayGoals } = req.body;
  if (!matchId) return res.status(400).json({ error: 'Faltan datos' });
  if (result === null) {
    db.run("DELETE FROM results WHERE match_id = ?", [matchId], (err) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ success: true });
    });
  } else {
    const hg = parseInt(homeGoals);
    const ag = parseInt(awayGoals);
    db.run("INSERT OR REPLACE INTO results (match_id, result, home_goals, away_goals) VALUES (?, ?, ?, ?)",
      [matchId, result, isNaN(hg) ? null : hg, isNaN(ag) ? null : ag], function (err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ success: true });
    });
  }
});

app.get('/api/leaderboard', authMiddleware, (req, res) => {
  db.all(`
    SELECT u.id, u.name,
      SUM(
        CASE
          WHEN r.result IS NULL THEN 0
          WHEN v.home_goals IS NOT NULL AND r.home_goals IS NOT NULL
               AND v.home_goals = r.home_goals AND v.away_goals = r.away_goals THEN 3
          WHEN v.vote = r.result THEN 1
          ELSE 0
        END
      ) as points,
      SUM(CASE WHEN v.home_goals IS NOT NULL AND r.home_goals IS NOT NULL
               AND v.home_goals = r.home_goals AND v.away_goals = r.away_goals THEN 1 ELSE 0 END) as exactos,
      SUM(CASE WHEN r.result IS NOT NULL AND v.vote = r.result
               AND NOT (v.home_goals IS NOT NULL AND r.home_goals IS NOT NULL
               AND v.home_goals = r.home_goals AND v.away_goals = r.away_goals) THEN 1 ELSE 0 END) as aciertos
    FROM users u
    LEFT JOIN votes v ON u.id = v.user_id
    LEFT JOIN results r ON v.match_id = r.match_id
    GROUP BY u.id
    ORDER BY points DESC, exactos DESC, u.name
  `, (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows);
  });
});

app.get('/api/users', authMiddleware, (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: 'Solo admin' });
  db.all('SELECT id, name, is_admin FROM users', (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows);
  });
});

app.delete('/api/users/:id', authMiddleware, (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: 'Solo admin' });
  const userId = req.params.id;
  db.run("DELETE FROM votes WHERE user_id = ?", [userId]);
  db.run("DELETE FROM users WHERE id = ?", [userId], function (err) {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ success: true });
  });
});

// ========== SINCRONIZAR PARTIDOS (ELIMINATORIAS) ==========
app.post('/api/admin/sync-matches', authMiddleware, async (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: 'Solo admin' });
  try {
    const respuesta = await fetch('https://cdn.jsdelivr.net/gh/openfootball/worldcup.json@master/2026/worldcup.json');
    if (!respuesta.ok) throw new Error(`HTTP ${respuesta.status}`);
    const datos = await respuesta.json();
    const insert = db.prepare(`INSERT OR IGNORE INTO matches (id, date, home, away, stage, match_datetime) VALUES (?, ?, ?, ?, ?, ?)`);
    let nuevos = 0;
    for (const partido of datos.matches) {
      const idPartido = `wc_${partido.date}_${partido.team1}_${partido.team2}`.replace(/\s/g, '_');
      const fechaHora = `${partido.date}T${partido.time?.split(' ')[0] || '12:00'}:00`;
      const fechaISO = new Date(fechaHora).toISOString();
      insert.run(idPartido, partido.date, partido.team1, partido.team2,
        partido.round || partido.group || "Fase de grupos", fechaISO,
        function() { if (this.changes > 0) nuevos++; });
    }
    insert.finalize(() => {
      res.json({ success: true, total: datos.matches.length, nuevos });
    });
  } catch (error) {
    console.error("Error sincronizando partidos:", error);
    res.status(500).json({ error: error.message });
  }
});

// ========== BACKUP / RESTORE / CSV ==========
app.get('/api/admin/backup', authMiddleware, (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: 'Solo admin' });
  const queries = {
    users: "SELECT id, name, is_admin FROM users",
    matches: "SELECT * FROM matches",
    votes: "SELECT * FROM votes",
    results: "SELECT * FROM results"
  };
  const backup = { timestamp: new Date().toISOString(), version: '2.0' };
  let completed = 0;
  const total = Object.keys(queries).length;
  for (const [key, sql] of Object.entries(queries)) {
    db.all(sql, (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      backup[key] = rows;
      completed++;
      if (completed === total) {
        const fecha = new Date().toISOString().split('T')[0];
        res.setHeader('Content-Disposition', `attachment; filename="backup_porra_${fecha}.json"`);
        res.setHeader('Content-Type', 'application/json');
        res.json(backup);
      }
    });
  }
});

app.post('/api/admin/restore', authMiddleware, (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: 'Solo admin' });
  const backup = req.body;
  if (!backup || !backup.matches || !backup.votes || !backup.results) {
    return res.status(400).json({ error: 'Formato de backup inválido' });
  }
  const insertados = { matches: 0, votes: 0, results: 0 };
  db.serialize(() => {
    if (backup.matches.length) {
      const stmtM = db.prepare(`INSERT OR IGNORE INTO matches (id, date, home, away, stage, match_datetime) VALUES (?, ?, ?, ?, ?, ?)`);
      for (const m of backup.matches) {
        stmtM.run(m.id, m.date, m.home, m.away, m.stage, m.match_datetime, function() {
          if (this.changes > 0) insertados.matches++;
        });
      }
      stmtM.finalize();
    }
    if (backup.votes.length) {
      const stmtV = db.prepare(`INSERT OR IGNORE INTO votes (user_id, match_id, vote, home_goals, away_goals, created_at) VALUES (?, ?, ?, ?, ?, ?)`);
      for (const v of backup.votes) {
        stmtV.run(v.user_id, v.match_id, v.vote, v.home_goals || null, v.away_goals || null, v.created_at, function() {
          if (this.changes > 0) insertados.votes++;
        });
      }
      stmtV.finalize();
    }
    if (backup.results.length) {
      const stmtR = db.prepare(`INSERT OR IGNORE INTO results (match_id, result, home_goals, away_goals) VALUES (?, ?, ?, ?)`);
      for (const r of backup.results) {
        stmtR.run(r.match_id, r.result, r.home_goals || null, r.away_goals || null, function() {
          if (this.changes > 0) insertados.results++;
        });
      }
      stmtR.finalize();
    }
    res.json({ success: true, insertados });
  });
});

app.get('/api/admin/export-csv', authMiddleware, (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: 'Solo admin' });
  db.all(`
    SELECT u.name as jugador, m.date as fecha, m.home as local, m.away as visitante, m.stage as fase,
           v.vote as pronostico_resultado, v.home_goals as pronostico_local, v.away_goals as pronostico_visitante,
           r.result as resultado_real, r.home_goals as goles_local, r.away_goals as goles_visitante,
           CASE
             WHEN r.result IS NULL THEN ''
             WHEN v.home_goals IS NOT NULL AND r.home_goals IS NOT NULL
                  AND v.home_goals = r.home_goals AND v.away_goals = r.away_goals THEN 3
             WHEN v.vote = r.result THEN 1
             ELSE 0
           END as puntos
    FROM users u
    LEFT JOIN votes v ON u.id = v.user_id
    LEFT JOIN matches m ON v.match_id = m.id
    LEFT JOIN results r ON v.match_id = r.match_id
    WHERE v.id IS NOT NULL
    ORDER BY u.name, m.match_datetime
  `, (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    const headers = ['Jugador','Fecha','Local','Visitante','Fase','Pronostico','Goles Local P','Goles Visitante P','Resultado','Goles Local R','Goles Visitante R','Puntos'];
    let csv = headers.join(',') + '\n';
    for (const r of rows) {
      csv += [r.jugador, r.fecha, r.local, r.visitante, r.fase, r.pronostico_resultado,
              r.pronostico_local ?? '', r.pronostico_visitante ?? '', r.resultado_real ?? '',
              r.goles_local ?? '', r.goles_visitante ?? '', r.puntos].map(v => `"${v}"`).join(',') + '\n';
    }
    const fecha = new Date().toISOString().split('T')[0];
    res.setHeader('Content-Disposition', `attachment; filename="porra_mundial_${fecha}.csv"`);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.send('﻿' + csv);
  });
});

// ========== BACKUP AUTOMÁTICO ==========
async function backupAutomatico() {
  try {
    if (!fs.existsSync(BACKUP_DIR)) {
      fs.mkdirSync(BACKUP_DIR, { recursive: true });
    }
    const backup = { timestamp: new Date().toISOString(), version: '2.0' };
    const tablas = ['users', 'matches', 'votes', 'results'];
    for (const tabla of tablas) {
      const sql = tabla === 'users' ? "SELECT id, name, is_admin FROM users" : `SELECT * FROM ${tabla}`;
      backup[tabla] = await new Promise((resolve, reject) => {
        db.all(sql, (err, rows) => err ? reject(err) : resolve(rows));
      });
    }
    const fecha = new Date().toISOString().split('T')[0];
    const ruta = path.join(BACKUP_DIR, `backup_porra_${fecha}.json`);
    fs.writeFileSync(ruta, JSON.stringify(backup, null, 2));
    console.log(`✅ Backup automático guardado: ${ruta}`);
    const archivos = fs.readdirSync(BACKUP_DIR).filter(f => f.startsWith('backup_porra_')).sort();
    while (archivos.length > 30) {
      fs.unlinkSync(path.join(BACKUP_DIR, archivos.shift()));
    }
  } catch (error) {
    console.error("❌ Error en backup automático:", error);
  }
}

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ========== 7. INICIAR SERVIDOR ==========
crearAdminPorDefecto();
cargarPartidosDesdeAPI()
  .then(() => {
    actualizarResultadosAutomaticos();
    setInterval(actualizarResultadosAutomaticos, 30 * 60 * 1000);
    backupAutomatico();
    setInterval(backupAutomatico, 24 * 60 * 60 * 1000);
  })
  .catch(console.error);

app.listen(PORT, () => {
  console.log(`🚀 Servidor en http://localhost:${PORT}`);
});