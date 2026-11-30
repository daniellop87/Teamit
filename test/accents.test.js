import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDb, migrate, MIGRATIONS_DIR } from '../src/db.js';
import { seedDefaultTeam } from '../src/seed.js';
import { ensureAuditTeam } from '../src/audit.js';

const SQL = readFileSync(join(MIGRATIONS_DIR, '016_agent_names_accents.sql'), 'utf8');

test('una instalacion nueva crea los agentes con tildes', () => {
  const db = openDb(':memory:');
  migrate(db); seedDefaultTeam(db); ensureAuditTeam(db);
  const name = (id) => db.prepare('SELECT name, title FROM agents WHERE id = ?').get(id);
  assert.equal(name('docs').name, 'Documentación Técnica');
  assert.equal(name('backups-monitor').name, 'Backups y Monitorización');
  assert.equal(name('soporte-n1').title, 'Técnico de soporte nivel 1');
  assert.equal(name('aud-id').title, 'Auditor de identidad y Microsoft 365', 'solo la primera letra pasa a minuscula');
});

test('la migracion renombra los agentes con el texto original y respeta los editados', () => {
  const db = openDb(':memory:');
  migrate(db); // sin agentes todavia: la migracion 016 no hace nada
  const ins = db.prepare("INSERT INTO agents (id, name, title, department, manager_id, system_prompt, created_at) VALUES (?, ?, ?, 'seguridad_soporte', NULL, 'x', 0)");
  ins.run('docs', 'Documentacion Tecnica', 'Responsable de documentacion tecnica');
  ins.run('soporte-n1', 'Soporte N1', 'Mi cargo personalizado');
  db.exec(SQL); // como en una base creada antes de la migracion
  const row = (id) => db.prepare('SELECT name, title FROM agents WHERE id = ?').get(id);
  assert.deepEqual({ ...row('docs') }, { name: 'Documentación Técnica', title: 'Responsable de documentación técnica' });
  assert.equal(row('soporte-n1').title, 'Mi cargo personalizado', 'lo editado no se toca');
});
